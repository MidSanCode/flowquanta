import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
	Generator,
	walkStatements as walk,
	OpenAIProvider,
	endpoint,
	exampleSchema,
	type Log,
	type Context,
	type NL,
	type Review,
} from '@flowquanta/ai';
import { builtInSkills, parseSkill, mergeSkills, validId, type Skill } from '@flowquanta/skills';
import {
	saveBrowserSkillsConfig,
	writeBrowserSkill,
	type ProjectFileAdapter,
} from '@flowquanta/lgdf/browser';
import { TypeRefSchema, type Statement } from '@flowquanta/ir';
import type { ProfileId, Project } from '@flowquanta/compiler';
import {
	readAiConnections,
	removeAiConnection,
	selectAiConnection,
	upsertAiConnection,
	type AiConnection,
} from './ai-connections';
import { useEditorStore } from './flow-store';
import { toAiLanguage } from './profile-options';
import './ai.css';

const defaults = { baseUrl: '', model: '', schema: true, budget: 4000 };
export type AiActivity = {
	operation: string;
	status: 'running' | 'succeeded' | 'failed';
	startedAt: number;
	finishedAt?: number;
	detail?: string;
};
function local<T>(name: string, empty: T): T {
	try {
		return JSON.parse(localStorage.getItem('flowquanta.' + name) ?? 'null') ?? empty;
	} catch {
		return empty;
	}
}
function store(name: string, value: unknown) {
	localStorage.setItem('flowquanta.' + name, JSON.stringify(value));
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Adapter = (path: string) => ProjectFileAdapter;
const preview = (s: Skill) =>
	[s.raw, ...Object.entries(s.extras).map(([p, v]) => `\n${p}\n${v}`)].join('\n');
const approved = (s: Skill) =>
	s.source === '内置' || local<string[]>('approved', []).includes(s.sha256);
function approve(s: Skill) {
	store('approved', [...new Set([...local<string[]>('approved', []), s.sha256])]);
}
async function readOne(fs: ProjectFileAdapter, root: string, source: Skill['source'], id: string) {
	const path = (p: string) => (root ? `${root}/${p}` : p);
	const entries = await fs.list!(root);
	if (!entries.some((e) => !e.isDirectory && e.name === 'SKILL.md'))
		throw Error('目录中没有 SKILL.md');
	return parseSkill(await fs.readText(path('SKILL.md')), source, id, async (p) => {
		const [dir, file] = p.split('/');
		if (
			!entries.some((e) => e.isDirectory && e.name === dir) ||
			!(await fs.list!(path(dir!))).some((e) => !e.isDirectory && e.name === file)
		)
			throw Error('引用不存在：' + p);
		return fs.readText(path(p));
	});
}
function useWorkspace(project: Project, language: ProfileId, adapter: Adapter) {
	const aiLanguage = toAiLanguage(language);
	const root = useEditorStore((s) => s.projectPath),
		flow = useEditorStore((s) => s.flow);
	const [connectionState, setConnectionState] = useState(() =>
		readAiConnections(local('providers', null), local('provider', defaults)),
	);
	const config =
		connectionState.connections.find((item) => item.id === connectionState.activeId) ??
		connectionState.connections[0]!;
	const [skills, setSkills] = useState<Skill[]>([]),
		[notice, notify] = useState(''),
		[busy, setBusy] = useState(false);
	const [activity, setActivity] = useState<AiActivity>();
	const taskActive = useRef(false);
	const [logs, setLogs] = useState(() => local<Log[]>('logs', []));
	const [globalPath, setGlobal] = useState('');
	const [reload, refresh] = useState(0);
	function persistConnections(next: ReturnType<typeof readAiConnections>) {
		setConnectionState(next);
		store('providers', next);
		store('provider', next.connections.find((item) => item.id === next.activeId) ?? defaults);
	}
	function configure(
		next: Omit<AiConnection, 'id' | 'name'> & Partial<Pick<AiConnection, 'id' | 'name'>>,
	) {
		const updated = upsertAiConnection(
			connectionState,
			{ ...config, ...next, id: next.id ?? config.id, name: next.name ?? config.name },
			false,
		);
		persistConnections(updated);
	}
	function selectConnection(id: string) {
		persistConnections(selectAiConnection(connectionState, id));
	}
	function addConnection() {
		const connection: AiConnection = {
			...defaults,
			id: crypto.randomUUID().replaceAll('-', '').slice(0, 20),
			name: '新渠道',
		};
		persistConnections(upsertAiConnection(connectionState, connection, true));
	}
	function deleteConnection(id: string) {
		persistConnections(removeAiConnection(connectionState, id));
	}
	async function runTask<T>(operation: string, task: () => Promise<T>): Promise<T> {
		if (taskActive.current) throw new Error('已有 AI 任务正在运行');
		taskActive.current = true;
		const startedAt = Date.now();
		setBusy(true);
		setActivity({ operation, status: 'running', startedAt, detail: '准备中' });
		try {
			const result = await task();
			setActivity({
				operation,
				status: 'succeeded',
				startedAt,
				finishedAt: Date.now(),
				detail: '任务完成',
			});
			return result;
		} catch (error) {
			setActivity({
				operation,
				status: 'failed',
				startedAt,
				finishedAt: Date.now(),
				detail: errorText(error),
			});
			throw error;
		} finally {
			taskActive.current = false;
			setBusy(false);
		}
	}
	function updateActivity(detail: string) {
		setActivity((current) => (current?.status === 'running' ? { ...current, detail } : current));
	}
	useEffect(() => {
		let active = true;
		void (async () => {
			const items = await builtInSkills(),
				issues: string[] = [];
			let prefs = local<{ enabled: string[]; order: string[]; disabled: string[] }>('skillPrefs', {
				enabled: [],
				order: [],
				disabled: [],
			});
			async function scan(fs: ProjectFileAdapter, path: string, source: Skill['source']) {
				const entries = await fs.list!(path);
				for (const dir of entries.filter((e) => e.isDirectory && validId.test(e.name))) {
					try {
						items.push(
							await readOne(fs, path ? path + '/' + dir.name : dir.name, source, dir.name),
						);
					} catch (e) {
						issues.push(`${dir.name}: ${errorText(e)}`);
					}
				}
			}
			if (isTauri())
				try {
					const dir = await invoke<string>('skills_directory');
					if (active) setGlobal(dir);
					await scan(adapter(dir), '', '全局');
				} catch (e) {
					issues.push(errorText(e));
				}
			if (root) {
				const fs = adapter(root);
				try {
					prefs = JSON.parse(await fs.readText('spec/config.json')).skills ?? {};
					if ((await fs.list!('spec')).some((e) => e.isDirectory && e.name === 'skills'))
						await scan(fs, 'spec/skills', '项目');
				} catch (e) {
					issues.push(errorText(e));
				}
			}
			if (!active) return;
			setSkills(
				mergeSkills(items, prefs.order ?? []).map((s) => ({
					...s,
					enabled:
						approved(s) &&
						!prefs.disabled?.includes(s.id) &&
						(s.enabled || !!prefs.enabled?.includes(s.id)),
				})),
			);
			if (issues.length) notify(issues.join('；'));
		})().catch((e) => {
			if (active) notify(errorText(e));
		});
		return () => {
			active = false;
		};
	}, [root, adapter, reload]);
	async function persist(next: Skill[]) {
		const ids = next.map((s) => s.id),
			enabled = next.filter((s) => s.enabled).map((s) => s.id);
		try {
			if (root) await saveBrowserSkillsConfig(adapter(root), ids, enabled, ids);
			else
				store('skillPrefs', {
					enabled,
					order: ids,
					disabled: ids.filter((id) => !enabled.includes(id)),
				});
			setSkills(next);
			notify('已保存技能设置');
		} catch (e) {
			notify(errorText(e));
		}
	}
	const record = useCallback((entry: Log) => {
		const next = [entry, ...local<Log[]>('logs', [])].slice(0, 150);
		setLogs(next);
		try {
			store('logs', next);
		} catch {
			notify('日志存储已满');
		}
	}, []);
	const provider = useMemo(
		() =>
			new OpenAIProvider({
				baseUrl: config.baseUrl,
				schema: config.schema,
				transport: (baseUrl, body) => invoke('ai_chat', { baseUrl, body }),
			}),
		[config],
	);
	const generator = useMemo(
		() =>
			new Generator(provider, (job) => invoke<string[]>('verify_ai_helper', { ...job }), record),
		[provider],
	);
	function context(): Context | undefined {
		if (!aiLanguage) return undefined;
		const symbols: string[] = [];
		for (const doc of project.flows)
			for (const n of walk(doc.body))
				if (n.kind === 'nl' && n.generated) symbols.push(n.generated.symbol);
		return {
			language: aiLanguage,
			skills,
			model: config.model,
			budget: config.budget,
			scope: config.baseUrl,
			policy: project.commentPolicy ?? 'user-first',
			tags: [project.entryMode ?? 'script'],
			models: project.models ?? [],
			symbols,
		};
	}
	const aiSupported = !!aiLanguage;
	const ready = !!(aiSupported && config.baseUrl && config.model && isTauri());
	async function suggest(nodes: Statement[]) {
		if (!aiLanguage) {
			notify('当前 Profile 暂不支持 AI 生成；仅 TypeScript、Python 和 Go 可使用 AI 后端。');
			return;
		}
		if (!ready) {
			notify('请在桌面端 AI 设置中配置模型');
			useEditorStore.getState().setPane('ai-settings');
			return;
		}
		const ctx = context();
		if (!ctx) return;
		let count = 0;
		const state = useEditorStore.getState;
		try {
			await runTask('批量补全流程注释', async () => {
				for (let index = 0; index < nodes.length; index++) {
					const n = nodes[index]!;
					setActivity((current) =>
						current
							? { ...current, detail: `处理节点 ${index + 1}/${nodes.length} · ${n.id}` }
							: current,
					);
					if (root !== state().projectPath || flow.id !== state().flow.id) break;
					const patch = await generator.suggest(n, ctx);
					if (
						patch &&
						root === state().projectPath &&
						flow.id === state().flow.id &&
						walk(state().flow.body).some((currentNode) => currentNode.id === n.id)
					) {
						state().update(n.id, patch);
						count++;
					}
				}
				notify(`已补全 ${count} 条注释。已有注释、锁定或请求失败的节点会跳过。`);
			});
		} catch (error) {
			notify(errorText(error));
		}
	}
	return {
		config,
		configure,
		connections: connectionState.connections,
		selectConnection,
		addConnection,
		deleteConnection,
		skills,
		notice,
		notify,
		busy,
		setBusy,
		activity,
		runTask,
		updateActivity,
		logs,
		globalPath,
		root,
		adapter,
		persist,
		refresh,
		provider,
		generator,
		context,
		suggest,
		ready,
		aiSupported,
		record,
		flow,
		language,
	};
}
const Ai = createContext<ReturnType<typeof useWorkspace> | null>(null);
export function usePageAI() {
	return useContext(Ai)!;
}
export function SkillsPanel() {
	const a = useContext(Ai)!;
	const [selected, select] = useState(''),
		[pending, stage] = useState<Skill>();
	const [scope, setScope] = useState<'项目' | '全局'>(a.root ? '项目' : '全局');
	const current = pending ?? a.skills.find((s) => s.id === selected) ?? a.skills[0];
	async function load(file?: File) {
		try {
			if (file) {
				if (file.size > 524288) throw Error('文件过大');
				stage(await parseSkill(await file.text(), scope));
			} else {
				const dir = await invoke<string | null>('select_project_directory', {
					title: '选择包含 SKILL.md 的文件夹',
				});
				if (dir) stage(await readOne(a.adapter(dir), '', scope, dir.split(/[\\/]/).pop()!));
			}
		} catch (e) {
			a.notify(errorText(e));
		}
	}
	async function confirm(s: Skill) {
		try {
			if (pending) {
				const root = s.source === '项目' ? a.root : a.globalPath;
				if (!root) throw Error('请在桌面应用中打开目标目录');
				const fs = a.adapter(root),
					path = (s.source === '项目' ? 'spec/skills/' : '') + s.id;
				if (a.skills.some((x) => x.source === s.source && x.id === s.id))
					throw Error('同名技能已存在，请更改 ID');
				if (s.source === '项目') await writeBrowserSkill(fs, s.id, s.raw);
				else {
					await fs.mkdir(path);
					await fs.writeText(`${path}/SKILL.md`, s.raw);
				}
				for (const [p, t] of Object.entries(s.extras)) {
					await fs.mkdir(`${path}/${p.split('/')[0]}`);
					await fs.writeText(`${path}/${p}`, t);
				}
				stage(undefined);
				select(s.id);
				a.refresh((i) => i + 1);
			}
			approve(s);
			await a.persist(mergeSkills([...a.skills, { ...s, enabled: true }]));
		} catch (e) {
			a.notify(errorText(e));
		}
	}
	return (
		<section className="ai-page">
			<h2>Skills</h2>
			<p>按优先级从高到低注入文本。项目同名技能优先，引用和模板只作文本，不执行脚本。</p>
			<div className="ai-actions">
				<select
					aria-label="导入位置"
					value={scope}
					onChange={(e) => setScope(e.target.value as typeof scope)}
				>
					<option>全局</option>
					{a.root && <option>项目</option>}
				</select>
				<label className="ai-file">
					导入 SKILL.md
					<input
						type="file"
						accept=".md"
						onChange={(e) => {
							const f = e.target.files?.[0];
							if (f) void load(f);
							e.target.value = '';
						}}
					/>
				</label>
				<button disabled={!isTauri()} onClick={() => void load()}>
					导入目录
				</button>
			</div>
			<p role="status">{a.notice}</p>
			{!pending &&
				a.skills.map((s, i) => (
					<div key={s.id} className="ai-row">
						<button aria-pressed={s === current} onClick={() => select(s.id)}>
							{s.name} · {s.source} · {s.priority}
						</button>
						<button
							disabled={!i || a.skills[i - 1]?.priority !== s.priority}
							onClick={() => {
								const list = [...a.skills];
								list.splice(i, 1);
								list.splice(i - 1, 0, s);
								void a.persist(list);
							}}
						>
							上移
						</button>
						<button
							onClick={() => {
								if (!s.enabled && !approved(s)) {
									select(s.id);
									a.notify('请先阅读下方全文，再确认启用。');
									return;
								}
								void a.persist(a.skills.map((x) => (x === s ? { ...s, enabled: !s.enabled } : x)));
							}}
						>
							{s.enabled ? '停用' : '启用'}
						</button>
					</div>
				))}
			{current && (
				<>
					<h3>
						{current.name} · {current.version}
					</h3>
					<p>以下为完整内容。匹配的正文、摘要和引用可能发送给模型。</p>
					<pre>{preview(current)}</pre>
					<div className="ai-actions">
						{(pending || !approved(current)) && (
							<button onClick={() => void confirm(current)}>
								{pending ? `确认导入到${current.source}并启用` : '已阅读，确认启用'}
							</button>
						)}
						{pending && <button onClick={() => stage(undefined)}>取消</button>}
					</div>
				</>
			)}
		</section>
	);
}
export function CommentAction({ node }: { node: Statement }) {
	const a = useContext(Ai)!;
	return (
		<button
			className="text-button"
			disabled={
				a.busy ||
				!!node.comment?.trim() ||
				node.commentLocked ||
				!a.aiSupported ||
				a.context()?.policy !== 'user-first'
			}
			title={
				a.aiSupported
					? '发送节点标签、操作、意图、变量类型与匹配的技能，不发送请求或文件内容'
					: '当前 Profile 尚未接入 AI 后端，不能生成注释'
			}
			onClick={() => void a.suggest([node])}
		>
			AI 建议
		</button>
	);
}
export function CompleteComments() {
	const a = useContext(Ai)!;
	return (
		<button
			title={
				a.aiSupported
					? '发送当前流程的节点摘要和匹配技能，补全后自动更新代码'
					: '当前 Profile 尚未接入 AI 后端，不能生成注释'
			}
			disabled={a.busy || !a.aiSupported || a.context()?.policy !== 'user-first'}
			onClick={() => void a.suggest(walk(a.flow.body))}
		>
			{a.busy ? '处理中…' : '补注释并生成'}
		</button>
	);
}
export function NLPanel({ node: n }: { node: NL }) {
	const a = useContext(Ai)!,
		update = useEditorStore((s) => s.update);
	const [review, setReview] = useState<Review>(),
		[draft, edit] = useState(''),
		[error, warn] = useState('');
	const [json, setJson] = useState(() =>
		JSON.stringify(
			{
				inputTypes: n.inputTypes,
				outputType: n.outputType,
				constraints: n.constraints,
				examples: n.examples,
			},
			null,
			2,
		),
	);
	const ctx = a.context();
	const key = JSON.stringify([
		n,
		a.language,
		a.config,
		ctx?.symbols ?? [],
		ctx?.models ?? [],
		a.skills.map((s) => [s.sha256, s.enabled]),
	]);
	const [stamp, mark] = useState('');
	const result = key === stamp ? review : undefined;
	const generated = result?.generated ?? n.generated;
	function changeJson(text: string) {
		setJson(text);
		try {
			const v = JSON.parse(text);
			if (
				!v.inputTypes ||
				Array.isArray(v.inputTypes) ||
				typeof v.inputTypes !== 'object' ||
				!Array.isArray(v.constraints) ||
				!v.constraints.every((x: unknown) => typeof x === 'string')
			)
				throw Error();
			const inputTypes = Object.fromEntries(
				Object.entries(v.inputTypes).map(([k, t]) => [k, TypeRefSchema.parse(t)]),
			);
			update(n.id, {
				inputTypes,
				outputType: TypeRefSchema.parse(v.outputType),
				constraints: v.constraints,
				examples: exampleSchema.array().parse(v.examples),
			});
			warn('');
		} catch {
			warn('请检查类型和示例，示例需要 inputs 和 expected。');
		}
	}
	async function run(mode: 'generate' | 'retry' | 'edit') {
		if (!a.aiSupported) {
			a.notify('当前 Profile 暂不支持 AI 生成；仅 TypeScript、Python 和 Go 可使用 AI 后端。');
			return;
		}
		if (!a.ready) {
			useEditorStore.getState().setPane('ai-settings');
			a.notify('请先配置服务和模型。');
			return;
		}
		const ctx = a.context();
		if (!ctx) return;
		try {
			await a.runTask(
				mode === 'generate'
					? '生成并验证节点实现'
					: mode === 'retry'
						? '重新生成节点实现'
						: '验证编辑后的实现',
				async () => {
					a.updateActivity('正在请求模型并校验候选实现');
					const next = await a.generator.generate(n, ctx, {
						retry: mode === 'retry',
						...(mode === 'edit' && generated ? { edited: { ...generated, code: draft } } : {}),
					});
					mark(key);
					setReview(next);
					edit(next.generated?.code ?? '');
				},
			);
		} catch (e) {
			a.notify(errorText(e));
		}
	}
	return (
		<section className="ai-inspect">
			{!a.aiSupported && (
				<p role="status">
					当前 Profile「{a.language}」尚未接入 @flowquanta/ai。节点说明仍可编辑，但不会发送 AI
					生成请求。
				</p>
			)}
			<label>
				<input
					type="checkbox"
					checked={!!n.locked}
					onChange={(e) => update(n.id, { locked: e.target.checked })}
				/>{' '}
				锁定实现
			</label>
			<fieldset disabled={n.locked || a.busy}>
				<label>
					任务描述
					<textarea
						rows={3}
						value={n.intent}
						onChange={(e) => update(n.id, { intent: e.target.value })}
					/>
				</label>
				<label>
					结果变量
					<input
						placeholder="例如 result"
						value={n.assignTo ?? ''}
						onChange={(e) => update(n.id, { assignTo: e.target.value || undefined })}
					/>
				</label>
				<label>
					类型、约束与示例 · JSON
					<textarea
						className="ai-code"
						rows={9}
						value={json}
						onChange={(e) => changeJson(e.target.value)}
					/>
				</label>
				{error && <p role="alert">{error}</p>}
				<details>
					<summary>指定技能（仅限已启用）</summary>
					{a.skills
						.filter((s) => s.enabled)
						.map((s) => (
							<label key={s.id}>
								<input
									type="checkbox"
									checked={!!n.skills?.includes(s.id)}
									onChange={(e) =>
										update(n.id, {
											skills: e.target.checked
												? [...(n.skills ?? []), s.id]
												: n.skills?.filter((id) => id !== s.id),
										})
									}
								/>
								{s.name}
							</label>
						))}
				</details>
				<p>
					至少填写一组输入与期望值。模型会收到意图、类型、示例、约束、模型结构、已有符号和匹配技能，修复时还会收到候选代码与诊断。请勿填写密钥。
				</p>
				<div className="ai-actions">
					<button
						disabled={!a.aiSupported || !!error || !n.intent.trim()}
						onClick={() => void run('generate')}
					>
						{a.busy
							? '处理中…'
							: !a.aiSupported
								? '此 Profile 不支持 AI'
								: a.ready
									? '生成并验证'
									: '配置 AI'}
					</button>
					{result && (
						<button disabled={!!error} onClick={() => void run('retry')}>
							重新请求
						</button>
					)}
				</div>
			</fieldset>
			{result && (
				<p role="status">
					{result.status === 'verified'
						? result.cached
							? '已复用本次会话的验证结果'
							: '示例通过，请在采纳前审阅代码和副作用。'
						: '需人工检查'}{' '}
					{result.diagnostics.join('；')}
				</p>
			)}
			{generated && (
				<>
					<strong>
						{generated.language} ·{' '}
						{result ? '候选实现' : generated.status === 'verified' ? '已采纳' : '待本机复验'}
					</strong>
					<textarea
						aria-label="实现代码"
						className="ai-code"
						rows={10}
						readOnly={n.locked || !result || a.busy}
						value={result ? draft : generated.code}
						onChange={(e) => edit(e.target.value)}
					/>
					<details>
						<summary>测试、假设与依赖</summary>
						<pre>
							{JSON.stringify(
								{
									tests: generated.tests,
									assumptions: generated.assumptions,
									deps: generated.deps,
								},
								null,
								2,
							)}
						</pre>
					</details>
					{result && (
						<div className="ai-actions">
							<button
								disabled={
									n.locked ||
									a.busy ||
									!!error ||
									!result.generated ||
									result.status !== 'verified' ||
									draft !== generated.code
								}
								onClick={() => {
									update(n.id, { generated });
									setReview(undefined);
								}}
							>
								采纳实现
							</button>
							<button
								disabled={a.busy || n.locked || !draft.trim() || !result.generated}
								onClick={() => void run('edit')}
							>
								验证编辑
							</button>
						</div>
					)}
				</>
			)}
		</section>
	);
}
export function WorkspaceAI({
	project,
	language,
	adapter,
	children,
}: {
	project: Project;
	language: ProfileId;
	adapter: Adapter;
	children: ReactNode;
}) {
	const value = useWorkspace(project, language, adapter);
	return <Ai.Provider value={value}>{children}</Ai.Provider>;
}

export function AiNavStatus() {
	const a = useContext(Ai)!;
	const setPane = useEditorStore((state) => state.setPane);
	const activity = a.activity;
	const label =
		activity?.status === 'running'
			? `${activity.operation}${activity.detail ? ` · ${activity.detail}` : ''}`
			: activity?.status === 'failed'
				? `上次 AI 任务失败：${activity.detail ?? '未知错误'}`
				: activity?.status === 'succeeded'
					? `${activity.operation} · 已完成`
					: a.ready
						? `AI 已就绪 · ${a.config.name}`
						: 'AI 未配置';
	return (
		<button
			className={`ai-nav-status ${activity?.status ?? (a.ready ? 'ready' : 'idle')}`}
			aria-label={`打开 AI 工作台：${label}`}
			onClick={() => setPane('ai')}
		>
			<span className="ai-nav-dot" aria-hidden="true" />
			<span>{label}</span>
		</button>
	);
}

export function AiSettings() {
	const a = useContext(Ai)!;
	const [form, set] = useState(a.config),
		[key, setKey] = useState('');
	const [models, setModels] = useState<string[]>([]);
	useEffect(() => {
		set(a.config);
		setKey('');
		setModels([]);
	}, [a.config.id]);
	async function save(test: boolean) {
		try {
			await a.runTask(test ? '测试模型连接' : '保存模型渠道设置', async () => {
				if (!isTauri()) throw Error('请使用桌面应用保存密钥和连接模型');
				a.updateActivity(test ? '正在发送最小连通性请求' : '正在保存渠道配置');
				const baseUrl = endpoint(form.baseUrl.trim()),
					model = form.model.trim();
				if (
					(test && !model) ||
					!Number.isSafeInteger(form.budget) ||
					form.budget < 0 ||
					form.budget > 32000
				)
					throw Error('请检查模型名和预算（0–32000）；连接测试需要先选择模型');
				if (key) {
					await invoke('save_ai_key', { baseUrl, key });
					setKey('');
				}
				const next = { ...form, baseUrl, model, name: form.name.trim() || '未命名渠道' };
				a.configure(next);
				set(next);
				if (test) {
					const start = Date.now();
					let tokens = 0,
						ok = false;
					try {
						const p = new OpenAIProvider({
							baseUrl,
							transport: (url, body) => invoke('ai_chat', { baseUrl: url, body }),
						});
						const result = await p.chat([{ role: 'user', content: 'Reply OK' }], {
							model,
							temperature: 0,
						});
						tokens = result.usage.total;
						ok = true;
					} finally {
						a.record({
							time: new Date().toISOString(),
							model,
							operation: 'test',
							elapsed: Date.now() - start,
							tokens,
							nodeId: '',
							skillsUsed: [],
							warnings: [],
							ok,
						});
					}
				}
				a.notify(test ? '连接成功，模型已响应。' : '已保存设置。');
			});
		} catch (e) {
			a.notify(errorText(e));
		}
	}
	async function discoverModels() {
		try {
			await a.runTask('拉取可用模型列表', async () => {
				if (!isTauri()) throw Error('模型发现仅在桌面端运行');
				a.updateActivity('正在读取服务端模型目录');
				const baseUrl = endpoint(form.baseUrl.trim());
				if (key) {
					await invoke('save_ai_key', { baseUrl, key });
					setKey('');
				}
				const found = await invoke<string[]>('ai_list_models', { baseUrl });
				if (!Array.isArray(found) || found.some((item) => typeof item !== 'string'))
					throw Error('模型列表格式无效');
				setModels(found);
				if (found.length && !form.model.trim()) set({ ...form, model: found[0]! });
				a.notify(
					found.length ? `找到 ${found.length} 个模型。` : '服务已响应，但没有返回可用模型。',
				);
			});
		} catch (e) {
			a.notify(errorText(e));
		}
	}
	return (
		<section className="ai-page">
			<header className="ai-page-heading">
				<div>
					<h2>AI 渠道与模型</h2>
					<p>管理多个 OpenAI 兼容渠道。API Key 只写入系统凭据存储，不进入项目文件或浏览器存储。</p>
				</div>
				<div className="ai-actions">
					<button
						onClick={a.addConnection}
						disabled={a.busy || a.connections.length >= 24}
						title={a.connections.length >= 24 ? '最多保存 24 个 AI 渠道' : undefined}
					>
						添加渠道
					</button>
					{a.connections.length > 1 && (
						<button onClick={() => a.deleteConnection(form.id)}>删除当前渠道</button>
					)}
				</div>
			</header>
			<label className="ai-channel-picker">
				当前渠道
				<select
					value={form.id}
					disabled={a.busy}
					onChange={(event) => a.selectConnection(event.target.value)}
				>
					{a.connections.map((connection) => (
						<option key={connection.id} value={connection.id}>
							{connection.name} · {connection.baseUrl || '未配置'}
						</option>
					))}
				</select>
			</label>
			<div className="ai-grid">
				<label>
					渠道名称
					<input value={form.name} onChange={(e) => set({ ...form, name: e.target.value })} />
				</label>
				<label>
					API Base URL
					<input
						placeholder="https://api.example.com/v1"
						value={form.baseUrl}
						onChange={(e) => {
							setKey('');
							set({ ...form, baseUrl: e.target.value });
						}}
					/>
				</label>
				<label>
					模型
					<input value={form.model} onChange={(e) => set({ ...form, model: e.target.value })} />
				</label>
				<label>
					API Key
					<input
						autoComplete="off"
						type="password"
						placeholder="留空沿用已保存的密钥"
						value={key}
						onChange={(e) => setKey(e.target.value)}
					/>
				</label>
				<label>
					技能预算（token）
					<input
						type="number"
						min={0}
						max={32000}
						value={form.budget}
						onChange={(e) => set({ ...form, budget: Number(e.target.value) })}
					/>
				</label>
			</div>
			{models.length > 0 && (
				<label className="ai-channel-picker">
					从服务模型列表选择
					<select
						value={models.includes(form.model) ? form.model : ''}
						onChange={(event) => set({ ...form, model: event.target.value })}
					>
						<option value="">手动输入的模型</option>
						{models.map((model) => (
							<option key={model} value={model}>
								{model}
							</option>
						))}
					</select>
				</label>
			)}
			<label>
				<input
					type="checkbox"
					checked={form.schema}
					onChange={(e) => set({ ...form, schema: e.target.checked })}
				/>{' '}
				使用 JSON Schema，关闭后使用 JSON 对象模式
			</label>
			<div className="ai-actions">
				<button disabled={a.busy || !form.baseUrl.trim()} onClick={() => void discoverModels()}>
					{a.activity?.status === 'running' && a.activity.operation === '拉取可用模型列表'
						? '正在读取模型…'
						: '拉取模型列表'}
				</button>
				<button disabled={a.busy} onClick={() => void save(false)}>
					保存设置
				</button>
				<button disabled={a.busy} onClick={() => void save(true)}>
					保存并测试连接
				</button>
			</div>
			<p role="status">{a.notice || '连接测试仅发送 “Reply OK”，不发送项目内容。'}</p>
			<p>
				渠道使用 OpenAI 兼容的 `/models` 与 `/chat/completions` 接口；本地 HTTP
				仅允许回环地址，远程服务必须 HTTPS。
			</p>
			{!a.aiSupported && (
				<p role="status">
					当前 Profile「{a.language}」尚未接入
					@flowquanta/ai；节点生成与注释补全不可用，不会自动发起模型请求。
				</p>
			)}
		</section>
	);
}

export function AiDashboard() {
	const a = useContext(Ai)!;
	const setPane = useEditorStore((state) => state.setPane);
	const activity = a.activity;
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		setNow(Date.now());
		if (activity?.status !== 'running') return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [activity?.startedAt, activity?.status]);
	const duration = activity ? Math.max(0, (activity.finishedAt ?? now) - activity.startedAt) : 0;
	return (
		<section className="ai-page ai-dashboard">
			<header className="ai-page-heading">
				<div>
					<h2>AI 工作台</h2>
					<p>查看当前渠道、生成任务进度和本机调用记录。</p>
				</div>
				<button onClick={() => setPane('ai-settings')}>管理渠道与模型</button>
			</header>
			<section className="ai-status-panel" aria-live="polite">
				<strong>
					{activity?.status === 'running'
						? '任务运行中'
						: activity?.status === 'failed'
							? '任务失败'
							: activity?.status === 'succeeded'
								? '任务已完成'
								: '等待任务'}
				</strong>
				<p>
					{activity
						? `${activity.operation} · ${activity.detail ?? '正在准备请求'}`
						: '生成或校验时，当前任务阶段会显示在这里。'}
				</p>
				{activity && <small aria-hidden="true">耗时 {duration} ms</small>}
			</section>
			<section className="ai-status-panel">
				<h3>当前渠道</h3>
				<p>
					{a.config.name} · {a.config.model || '尚未选择模型'}
				</p>
				<p>{a.config.baseUrl || '尚未配置服务地址'}</p>
				<p role="status">
					{a.ready
						? '已就绪'
						: a.aiSupported
							? '需要配置服务和模型'
							: `Profile「${a.language}」尚未接入 AI 后端`}
				</p>
				{a.aiSupported && (
					<button
						disabled={a.busy || !a.ready || a.context()?.policy !== 'user-first'}
						onClick={() => void a.suggest(walk(a.flow.body))}
					>
						{a.busy ? '处理中…' : '为当前流程补全缺失注释'}
					</button>
				)}
			</section>
			<section className="ai-history">
				<h3>最近调用</h3>
				{!a.logs.length && <p>还没有请求。只记录用量与技能标识，不保存提示词或模型输出。</p>}
				{a.logs.slice(0, 20).map((log, index) => (
					<details key={`${log.time}-${index}`}>
						<summary>
							{new Date(log.time).toLocaleString()} · {log.operation} · {log.ok ? '成功' : '失败'} ·{' '}
							{log.tokens} tokens · {log.elapsed} ms
						</summary>
						<p>
							{log.model}
							{log.nodeId ? ` · 节点 ${log.nodeId}` : ''}
						</p>
						{log.warnings.length > 0 && <p>{log.warnings.join('；')}</p>}
					</details>
				))}
			</section>
		</section>
	);
}
