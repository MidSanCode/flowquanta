import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { mkdir } from '@tauri-apps/plugin-fs';
import { useStore } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
const Editor = React.lazy(() => import('./local-editor'));
import { CodeView } from './code-view';
import { PageEditor } from './page-editor';
import { ReleasePanel } from './release-panel';
import {
	WorkspaceAI,
	AiSettings,
	AiDashboard,
	AiNavStatus,
	SkillsPanel,
	CommentAction,
	NLPanel,
} from './ai-workspace';
import { getProfile, listProfiles, type ProfileId } from '@flowquanta/compiler';
import { validateFlow, type FlowDoc, type Statement } from '@flowquanta/ir';
import { executeFlow, type ExecuteResult } from '@flowquanta/runtime';
import { saveBrowserTarget, type ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { parseLgdfJson, serializeLgdfJson } from '@flowquanta/lgdf/format';
import { FlowCanvas, flowNodeTitles as kindTitle } from '@flowquanta/editor-ui';
import { blankFlow, useEditorStore, useHistoryStore, type NodeKind } from './flow-store';
import {
	getDefaultProfileId,
	getStatementSupportReason,
	isBuiltInProfile,
} from './profile-options';
import { createTauriProjectAdapter } from './project-adapter';
import {
	createProjectStorage,
	loadProject,
	projectEditSignature,
	saveProject,
	validateProjectFlows,
	type ProjectSources as Sources,
} from './project-service';
import './styles.css';
import '@flowquanta/editor-ui/styles.css';

const iconPaths: Record<string, string> = {
	flow: 'M4 5h6v5H4zM14 14h6v5h-6zM10 7.5h3a2 2 0 0 1 2 2V14M7 10v5a2 2 0 0 0 2 2h5',
	file: 'M6 3h8l4 4v14H6zM14 3v5h5M9 12h6M9 16h6',
	plus: 'M12 5v14M5 12h14',
	save: 'M4 4h13l3 3v13H4zM8 4v6h8V4M8 20v-7h8v7',
	undo: 'M9 7 4 12l5 5M4 12h10a6 6 0 0 1 6 6',
	redo: 'm15 7 5 5-5 5m5-5H10a6 6 0 0 0-6 6',
	search: 'M10 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16ZM16 16l5 5',
	settings:
		'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7ZM19 13.5v-3l-2-.5-.8-1.8 1.1-1.7-2.1-2.1-1.7 1.1-1.8-.8-.5-2h-3l-.5 2-1.8.8-1.7-1.1-2.1 2.1 1.1 1.7-.8 1.8-2 .5v3l2 .5.8 1.8-1.1 1.7 2.1 2.1 1.7-1.1 1.8.8.5 2h3l.5-2 1.8-.8 1.7 1.1 2.1-2.1-1.1-1.7.8-1.8z',
	trash: 'M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m3 4v5m6-5v5',
	chevron: 'm8 10 4 4 4-4',
	close: 'm6 6 12 12M18 6 6 18',
	branch: 'M6 4v5a3 3 0 0 0 3 3h6a3 3 0 0 1 3 3v5M6 4v5a3 3 0 0 1 3 3h6a3 3 0 0 0 3-3V4',
	comment:
		'M20 11.5a7.5 7.5 0 0 1-8 7.5 8.4 8.4 0 0 1-3-.6L4 20l1.5-4A7 7 0 0 1 4 11.5 7.5 7.5 0 0 1 12 4a7.5 7.5 0 0 1 8 7.5Z',
	sun: 'M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4m0-12.8L17 7M7 17l-1.4 1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
	moon: 'M20.5 15.5A8.5 8.5 0 0 1 8.5 3.5 8.5 8.5 0 1 0 20.5 15.5Z',
};
function Icon({ name, size = 17 }: { name: string; size?: number }): React.JSX.Element {
	return (
		<svg
			aria-hidden="true"
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d={iconPaths[name] ?? iconPaths.flow} />
		</svg>
	);
}

const palettes: Record<string, string> = {
	let: 'data',
	assign: 'data',
	if: 'control',
	switch: 'control',
	foreach: 'control',
	while: 'control',
	try: 'exception',
	nl: 'ai',
	http: 'integration',
	file: 'integration',
	return: 'terminal',
	note: 'note',
};
const slotEntries = (
	statement: Statement,
): { name: string; title: string; items: Statement[] }[] => {
	const node = statement as unknown as Record<string, unknown>;
	if (node.kind === 'if')
		return [
			{ name: 'then', title: '满足条件', items: node.then as Statement[] },
			{ name: 'else', title: '否则', items: node.else as Statement[] },
		];
	if (node.kind === 'switch')
		return [
			...(node.cases as { match: unknown; body: Statement[] }[]).map((item, index) => ({
				name: `case_${index}`,
				title: `分支 ${index + 1}`,
				items: item.body,
			})),
			{ name: 'default', title: '默认分支', items: node.default as Statement[] },
		];
	if (node.kind === 'foreach')
		return [{ name: 'body', title: '每项执行', items: node.body as Statement[] }];
	if (node.kind === 'while' || node.kind === 'doWhile')
		return [{ name: 'body', title: '循环体', items: node.body as Statement[] }];
	if (node.kind === 'try')
		return [
			{ name: 'body', title: '尝试', items: node.body as Statement[] },
			...(node.catch
				? [{ name: 'catch', title: '捕获错误', items: (node.catch as { body: Statement[] }).body }]
				: []),
			{ name: 'finally', title: '总是执行', items: node.finally as Statement[] },
		];
	return [];
};
function summary(statement: Statement): string {
	const n = statement as unknown as Record<string, unknown>;
	if (n.kind === 'let') return `${String(n.name)} ← 表达式`;
	if (n.kind === 'if') return '按条件进入不同执行槽';
	if (n.kind === 'switch') return '按值匹配分支后执行';
	if (n.kind === 'foreach') return `逐项处理 ${String(n.item)}`;
	if (n.kind === 'while') return '条件成立时重复执行';
	if (n.kind === 'return') return '结束流程并返回';
	if (n.kind === 'nl') return String(n.intent);
	if (n.kind === 'note') return String(n.text);
	if (n.kind === 'http') return `${String(n.method)} 请求`;
	if (n.kind === 'file') return `文件${String(n.op)}`;
	return kindTitle[String(n.kind)] ?? String(n.kind);
}

function findStatement(nodes: Statement[], id: string): Statement | undefined {
	for (const item of nodes) {
		if (item.id === id) return item;
		for (const slot of slotEntries(item)) {
			const nested = findStatement(slot.items, id);
			if (nested) return nested;
		}
	}
	return undefined;
}

const nodePalette: { kind: NodeKind; title: string; group: string }[] = [
	{ kind: 'let', title: '赋值', group: '数据' },
	{ kind: 'assign', title: '更新变量', group: '数据' },
	{ kind: 'if', title: '条件分支', group: '控制' },
	{ kind: 'switch', title: '多路分支', group: '控制' },
	{ kind: 'foreach', title: '遍历集合', group: '控制' },
	{ kind: 'while', title: '条件循环', group: '控制' },
	{ kind: 'try', title: '异常处理', group: '控制' },
	{ kind: 'return', title: '返回结果', group: '流程' },
	{ kind: 'note', title: '说明', group: '流程' },
	{ kind: 'nl', title: '自然语言', group: '集成' },
	{ kind: 'http', title: 'HTTP 请求', group: '集成' },
	{ kind: 'file', title: '文件操作', group: '集成' },
];
const profiles = listProfiles();
const defaultProfileId = getDefaultProfileId();

async function saveProfileTarget(
	adapter: ProjectFileAdapter,
	target: ProfileId,
	entry?: { entryFlow: string; entryMode: 'script' | 'http' | 'cli' },
): Promise<void> {
	if (isBuiltInProfile(target)) {
		await saveBrowserTarget(adapter, target, entry);
		return;
	}
	let config: Record<string, unknown> = {};
	try {
		config = parseLgdfJson<Record<string, unknown>>(await adapter.readText('spec/config.json'));
	} catch {
		// New or incomplete projects can be initialized here.
	}
	config.targets = profiles.map((profile) => profile.metadata.id);
	if (!getProfile(target)?.metadata.experimental) config.defaultTarget = target;
	if (entry) {
		config.entryFlow = entry.entryFlow;
		config.entryMode = entry.entryMode;
	}
	await adapter.writeText('spec/config.json', serializeLgdfJson(config));
}

function Toolbar({
	dark,
	onToggleTheme,
	target,
	setTarget,
	sources,
	setSources,
	isDirty,
	onMarkSaved,
	onSavingChange,
}: {
	dark: boolean;
	onToggleTheme: () => void;
	target: ProfileId;
	setTarget: (target: ProfileId) => void;
	sources: Sources;
	setSources: (sources: Sources) => void;
	isDirty: boolean;
	onMarkSaved: (signature: string) => void;
	onSavingChange: (saving: boolean) => void;
}): React.JSX.Element {
	const flow = useEditorStore((state) => state.flow);
	const projectName = useEditorStore((state) => state.projectName);
	const projectPath = useEditorStore((state) => state.projectPath);
	const setFlow = useEditorStore((state) => state.setFlow);
	const setProject = useEditorStore((state) => state.setProject);
	const history = useStore(useHistoryStore);
	const [message, setMessage] = useState('尚未保存');
	const [isSaving, setIsSaving] = useState(false);
	const currentSignatureRef = useRef(projectEditSignature(sources, flow));
	currentSignatureRef.current = projectEditSignature(sources, flow);
	const confirmDiscard = (): boolean =>
		!isDirty || window.confirm('当前项目有未保存修改。继续操作将丢弃它们，是否继续？');
	const openDirectory = async (title = '选择 LGDF 项目文件夹'): Promise<string | null> => {
		return invoke<string | null>('select_project_directory', { title });
	};
	const doOpen = async (): Promise<void> => {
		const signatureAtStart = currentSignatureRef.current;
		if (!confirmDiscard()) return;
		try {
			const root = await openDirectory();
			if (!root) return;
			const loaded = await loadProject(createTauriProjectAdapter(root));
			if (
				currentSignatureRef.current !== signatureAtStart &&
				!window.confirm('选择目录期间当前项目又发生了修改。继续打开会丢弃这些修改，是否继续？')
			)
				return;
			setSources(loaded.sources);
			setFlow(loaded.entry);
			useHistoryStore.getState().clear();
			setProject(loaded.info.display_name || loaded.info.name, root);
			const configuredTarget: unknown = loaded.config.defaultTarget;
			const configuredProfile =
				typeof configuredTarget === 'string' ? getProfile(configuredTarget) : undefined;
			setTarget(
				configuredProfile && !configuredProfile.metadata.experimental
					? configuredProfile.metadata.id
					: defaultProfileId,
			);
			onMarkSaved(projectEditSignature(loaded.sources, loaded.entry));
			setMessage('已打开项目');
		} catch (error) {
			setMessage(`打开失败：${error instanceof Error ? error.message : String(error)}`);
		}
	};
	const doSave = async (): Promise<void> => {
		if (isSaving) return;
		setIsSaving(true);
		onSavingChange(true);
		const savedSignature = projectEditSignature(sources, flow);
		try {
			const flowsToSave = sources.flows.length
				? sources.flows.map((candidate) => (candidate.id === flow.id ? flow : candidate))
				: [flow];
			const validationErrors = validateProjectFlows(flowsToSave);
			if (validationErrors.length) {
				const first = validationErrors[0]!;
				setMessage(`校验失败 · ${first.flowName}：${first.diagnostic.message}`);
				return;
			}
			let root = projectPath;
			if (!root) {
				const parent = await openDirectory('选择新 LGDF 工程的父目录');
				if (!parent) return;
				const folderName = window.prompt(
					'为新 LGDF 项目命名（仅小写字母、数字、-、_）',
					flow.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-'),
				);
				if (!folderName) return;
				if (!/^[a-z0-9_-]+$/.test(folderName)) throw Error('项目名称无效。');
				root = `${parent}/${folderName}`;
				await mkdir(root, { recursive: true });
				await createProjectStorage(
					createTauriProjectAdapter(root),
					folderName,
					projectName === '未命名项目' ? folderName : projectName,
				);
				setProject(projectName === '未命名项目' ? folderName : projectName, root);
			}
			await saveProject(createTauriProjectAdapter(root), sources, {
				target,
				entryFlow: sources.entryFlow ?? flow.id,
				entryMode: sources.entryMode ?? 'script',
				saveTarget: saveProfileTarget,
			});
			onMarkSaved(savedSignature);
			setMessage(`已保存 · ${new Date().toLocaleTimeString()}`);
		} catch (error) {
			setMessage(`保存失败：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setIsSaving(false);
			onSavingChange(false);
		}
	};
	const createNew = (): void => {
		const name = window.prompt('流程名称', 'main');
		if (!name) return;
		if (!confirmDiscard()) return;
		const previousSignature = currentSignatureRef.current;
		const nextFlow = blankFlow(name);
		const nextSources: Sources = { flows: [], paths: new Map() };
		setFlow(nextFlow);
		useHistoryStore.getState().clear();
		setSources(nextSources);
		setProject('未命名项目', null);
		// A new flow has no persisted baseline; keep it visibly dirty until checked and saved.
		onMarkSaved(previousSignature);
		setMessage('新建流程');
	};
	return (
		<header className="toolbar">
			<div className="brand">
				<div className="brand-symbol">
					<Icon name="flow" size={20} />
				</div>
				<span>FlowQuanta</span>
				<span className="brand-divider" />
			</div>
			<div className="project-title">
				<span className="project-dot" />
				<strong>{projectName}</strong>
				<span className="path-caption">
					{projectPath ? projectPath.split(/[\\/]/).slice(-2).join('/') : '本地工作区'}
				</span>
			</div>
			<div className="toolbar-spacer" />
			<div className="toolbar-actions">
				<button className="toolbar-button" onClick={createNew} disabled={isSaving}>
					<Icon name="plus" />
					新建流程
				</button>
				<button className="toolbar-button" onClick={() => void doOpen()} disabled={isSaving}>
					<Icon name="file" />
					打开
				</button>
				<button className="toolbar-button save-button" onClick={() => void doSave()}>
					<Icon name="save" />
					校验并保存
				</button>
				<span className={`save-status ${isDirty ? 'is-dirty' : ''}`} aria-live="polite">
					{isDirty ? '未保存修改' : message}
				</span>
				<button
					className="icon-button theme-toggle"
					title={dark ? '切换到浅色主题' : '切换到深色主题'}
					aria-label={dark ? '切换到浅色主题' : '切换到深色主题'}
					onClick={onToggleTheme}
				>
					<Icon name={dark ? 'sun' : 'moon'} />
				</button>
				<span className="toolbar-separator" />
				<label className="target-picker">
					<span>目标</span>
					<select
						value={target}
						onChange={(event) => {
							const next = event.target.value;
							if (
								getProfile(next)?.metadata.experimental &&
								!window.confirm(
									`${getProfile(next)?.metadata.displayName} 是实验性 Profile，发射能力可能未由目标工具链验证。仅此次会话选择，不会设为项目默认。继续？`,
								)
							)
								return;
							setTarget(next);
							if (projectPath)
								void saveProfileTarget(createTauriProjectAdapter(projectPath), next)
									.then(() => setMessage('目标语言已保存到项目配置。'))
									.catch((error: unknown) =>
										setMessage(
											`目标配置保存失败：${error instanceof Error ? error.message : String(error)}`,
										),
									);
						}}
					>
						{!getProfile(target) && (
							<option value={target} disabled>
								{target || '未选择'}（Profile 未注册）
							</option>
						)}
						{profiles.map((profile) => (
							<option key={profile.metadata.id} value={profile.metadata.id}>
								{profile.metadata.experimental
									? `⚠ ${profile.metadata.displayName}（实验性）`
									: profile.metadata.displayName}
							</option>
						))}
					</select>
					<Icon name="chevron" size={14} />
				</label>
				<button
					className="icon-button"
					title="撤销"
					aria-label="撤销"
					disabled={!history.pastStates.length}
					onClick={() => history.undo()}
				>
					<Icon name="undo" />
				</button>
				<button
					className="icon-button"
					title="重做"
					aria-label="重做"
					disabled={!history.futureStates.length}
					onClick={() => history.redo()}
				>
					<Icon name="redo" />
				</button>
			</div>
		</header>
	);
}

function NodePalette({
	profileId,
	flows,
	onSelectFlow,
	disabled,
}: {
	profileId: ProfileId;
	flows: FlowDoc[];
	onSelectFlow: (flowId: string) => void;
	disabled?: boolean;
}): React.JSX.Element {
	const add = useEditorStore((state) => state.add);
	const selectedId = useEditorStore((state) => state.selectedId);
	const flow = useEditorStore((state) => state.flow);
	const projectName = useEditorStore((state) => state.projectName);
	const projectPath = useEditorStore((state) => state.projectPath);
	const [view, setView] = useState<'nodes' | 'project'>('nodes');
	const [query, setQuery] = useState('');
	const groups = ['数据', '控制', '流程', '集成'];
	const matchingNodes = nodePalette.filter(
		(item) =>
			item.title.toLowerCase().includes(query.trim().toLowerCase()) ||
			item.kind.toLowerCase().includes(query.trim().toLowerCase()),
	);
	return (
		<aside className="left-panel">
			<div className="left-tabs">
				<button className={view === 'nodes' ? 'tab-active' : ''} onClick={() => setView('nodes')}>
					<Icon name="plus" size={15} />
					节点
				</button>
				<button
					className={view === 'project' ? 'tab-active' : ''}
					onClick={() => setView('project')}
				>
					<Icon name="file" size={15} />
					项目
				</button>
			</div>
			{view === 'nodes' ? (
				<>
					<div className="panel-search">
						<Icon name="search" size={15} />
						<input
							aria-label="搜索节点"
							placeholder="搜索节点"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
						/>
					</div>
					{groups.map((group) => (
						<section className="palette-group" key={group}>
							<h2>{group}</h2>
							{matchingNodes
								.filter((item) => item.group === group)
								.map((item) => {
									const reason = getStatementSupportReason(profileId, item.kind);
									return (
										<button
											className="palette-item"
											key={item.kind}
											disabled={!!reason}
											title={reason ?? `添加${item.title}节点`}
											onClick={() => add(item.kind)}
										>
											<span className={`palette-dot ${palettes[item.kind]}`}>
												<Icon name={item.kind === 'if' ? 'branch' : 'flow'} size={15} />
											</span>
											<span>{item.title}</span>
											<span className="add-hint">{reason ? '不支持' : '+'}</span>
										</button>
									);
								})}
						</section>
					))}
					<div className="palette-footnote">
						<span className="quiet-dot" />
						选择节点后可在右侧编辑字段与注释。
						{selectedId && <span className="selected-id">当前：{selectedId}</span>}
					</div>
				</>
			) : (
				<div className="project-tree">
					<div className="project-tree-head">
						<strong>{projectName}</strong>
						<small>{projectPath ? 'LGDF 工程' : '本地工作区'}</small>
					</div>
					<div className="tree-section-label">流程</div>
					{flows.map((candidate) => (
						<button
							className={`tree-item ${candidate.id === flow.id ? 'is-current' : ''}`}
							key={candidate.id}
							aria-current={candidate.id === flow.id ? 'page' : undefined}
							disabled={disabled}
							onClick={() => onSelectFlow(candidate.id)}
						>
							<Icon name="flow" size={14} />
							<span>{candidate.name}</span>
							<small>Flow</small>
						</button>
					))}
					<div className="tree-section-label">数据模型</div>
					<div className="tree-empty">还没有数据模型</div>
					<div className="tree-section-label">页面</div>
					<div className="tree-empty">页面 IR 将在 M6 接入</div>
					<div className="tree-section-label">目标语言</div>
					<div className="target-chips">
						{profiles.map((profile) => (
							<span key={profile.metadata.id} aria-current={profile.metadata.id === profileId}>
								{profile.metadata.displayName}
							</span>
						))}
					</div>
					<div className="project-tree-foot">项目文件由 LGDF 管理。保存后可从磁盘重新打开。</div>
				</div>
			)}
		</aside>
	);
}

function Canvas(): React.JSX.Element {
	const flow = useEditorStore((state) => state.flow);
	const selectedId = useEditorStore((state) => state.selectedId);
	const select = useEditorStore((state) => state.select);
	const reorder = useEditorStore((state) => state.reorder);
	return (
		<FlowCanvas
			flow={flow}
			selectedId={selectedId}
			onSelect={select}
			onReorder={reorder}
			onAddFirst={() => useEditorStore.getState().add('if')}
		/>
	);
}

function ExprEditor({
	title,
	value,
	onChange,
}: {
	title: string;
	value: unknown;
	onChange: (next: unknown) => void;
}): React.JSX.Element {
	const [draft, setDraft] = useState(JSON.stringify(value ?? null, null, 2));
	const [error, setError] = useState('');
	useEffect(() => {
		setDraft(JSON.stringify(value ?? null, null, 2));
		setError('');
	}, [value]);
	return (
		<label className="field-block">
			<span className="field-title">
				{title}
				<small>表达式 AST · JSON</small>
			</span>
			<div className={`expression-editor ${error ? 'has-error' : ''}`}>
				<Suspense fallback={<div className="monaco-loading">加载表达式编辑器…</div>}>
					<Editor
						height="112px"
						language="json"
						theme={localStorage.getItem('flowquanta.theme') === 'dark' ? 'vs-dark' : 'light'}
						value={draft}
						onChange={(text) => {
							const next = text ?? '';
							setDraft(next);
							try {
								const parsed: unknown = JSON.parse(next);
								setError('');
								onChange(parsed);
							} catch {
								setError('表达式不是有效 JSON，修正后会自动保存。');
							}
						}}
						options={{
							minimap: { enabled: false },
							lineNumbers: 'off',
							folding: false,
							scrollBeyondLastLine: false,
							fontSize: 11,
							tabSize: 2,
							padding: { top: 8, bottom: 8 },
							wordWrap: 'on',
							overviewRulerLanes: 0,
							hideCursorInOverviewRuler: true,
							scrollbar: { vertical: 'hidden', horizontal: 'hidden' },
						}}
					/>
				</Suspense>
			</div>
			{error && <small className="field-error">{error}</small>}
		</label>
	);
}

function Inspector({ profileId }: { profileId: ProfileId }): React.JSX.Element {
	const flow = useEditorStore((state) => state.flow);
	const selectedId = useEditorStore((state) => state.selectedId);
	const update = useEditorStore((state) => state.update);
	const remove = useEditorStore((state) => state.remove);
	const addChild = useEditorStore((state) => state.addChild);
	const statement = selectedId ? findStatement(flow.body, selectedId) : undefined;
	if (!statement)
		return (
			<aside className="inspector empty-inspector">
				<div className="inspector-empty-mark">
					<Icon name="flow" size={23} />
				</div>
				<h2>选择一个节点</h2>
				<p>在画布上选择流程步骤，编辑字段、表达式与注释。</p>
				<div className="inspector-shortcut">
					<kbd>Ctrl</kbd>
					<span>+</span>
					<kbd>Z</kbd>
					<span>撤销最近修改</span>
				</div>
			</aside>
		);
	const node = statement as unknown as Record<string, unknown>;
	const exprKeys = [
		'cond',
		'value',
		'init',
		'expr',
		'target',
		'collection',
		'url',
		'path',
		'query',
		'prompt',
	].filter((key) => key in node);
	const slots = slotEntries(statement);
	const unsupportedReason = getStatementSupportReason(profileId, statement.kind);
	return (
		<aside className="inspector">
			<div className="inspector-heading">
				<div>
					<span className="inspector-kicker">节点检查器</span>
					<h2>{kindTitle[statement.kind] ?? statement.kind}</h2>
				</div>
				<button
					className="icon-button danger-icon"
					aria-label="删除节点"
					title="删除节点"
					onClick={() => remove(statement.id)}
				>
					<Icon name="trash" />
				</button>
			</div>
			<div className="inspector-body">
				{unsupportedReason && (
					<div role="status" title={unsupportedReason}>
						此节点当前不可由所选 Profile 生成：{unsupportedReason}
					</div>
				)}
				<div className="node-identity">
					<span className={`palette-dot ${palettes[statement.kind] ?? 'data'}`}>
						<Icon name={statement.kind === 'if' ? 'branch' : 'flow'} size={15} />
					</span>
					<div>
						<strong>{summary(statement)}</strong>
						<small>{statement.id}</small>
					</div>
				</div>
				<label className="field-block">
					<span className="field-title">节点标题</span>
					<input
						value={String(node.label ?? '')}
						placeholder={kindTitle[statement.kind] ?? statement.kind}
						onChange={(event) => update(statement.id, { label: event.target.value || undefined })}
					/>
				</label>
				{statement.kind === 'let' && (
					<>
						<label className="field-block">
							<span className="field-title">变量名</span>
							<input
								value={String(node.name ?? '')}
								onChange={(event) => update(statement.id, { name: event.target.value })}
							/>
						</label>
						<label className="field-block">
							<span className="field-title">变量类型</span>
							<select
								value={typeof node.type === 'string' ? node.type : 'string'}
								onChange={(event) => update(statement.id, { type: event.target.value })}
							>
								<option>string</option>
								<option>number</option>
								<option>integer</option>
								<option>boolean</option>
								<option>any</option>
							</select>
						</label>
					</>
				)}
				{statement.kind === 'foreach' && (
					<label className="field-block">
						<span className="field-title">当前项变量</span>
						<input
							value={String(node.item ?? '')}
							onChange={(event) => update(statement.id, { item: event.target.value })}
						/>
					</label>
				)}
				{statement.kind === 'nl' && <NLPanel key={statement.id} node={statement} />}
				{statement.kind === 'note' && (
					<label className="field-block">
						<span className="field-title">说明文字</span>
						<textarea
							value={String(node.text ?? '')}
							rows={3}
							onChange={(event) => update(statement.id, { text: event.target.value })}
						/>
					</label>
				)}
				{exprKeys.map((key) => (
					<ExprEditor
						key={key}
						title={
							{
								cond: '执行条件',
								value: statement.kind === 'return' ? '返回值' : '表达式',
								init: '初始值',
								expr: '表达式',
								target: '赋值目标',
								collection: '集合表达式',
								url: '请求地址',
								path: '文件路径',
								query: '查询语句',
								prompt: '提示词',
							}[key] ?? key
						}
						value={node[key]}
						onChange={(value) => update(statement.id, { [key]: value })}
					/>
				))}
				{slots.length > 0 && (
					<section className="slot-editor">
						<div className="section-title">
							<span>嵌套槽位</span>
							<small>子节点只能放在所属结构块内</small>
						</div>
						{slots.map((slot) => (
							<div className="slot-edit-row" key={slot.name}>
								<div className="slot-edit-heading">
									<strong>{slot.title}</strong>
									<span>{slot.items.length} 项</span>
								</div>
								<div className="slot-edit-items">
									{slot.items.map((item) => (
										<button
											key={item.id}
											className={item.id === selectedId ? 'child-current' : ''}
											onClick={() => useEditorStore.getState().select(item.id)}
										>
											<span className={`mini-dot ${palettes[item.kind] ?? 'data'}`} />
											{kindTitle[item.kind] ?? item.kind}
											<span className="mini-node-id">{item.id}</span>
										</button>
									))}
									{slot.items.length === 0 && <span className="empty-slot-copy">还没有步骤</span>}
								</div>
								<select
									className="add-child-select"
									defaultValue=""
									onChange={(event) => {
										if (event.target.value)
											addChild(statement.id, slot.name, event.target.value as NodeKind);
										event.target.value = '';
									}}
									aria-label={`向${slot.title}添加节点`}
								>
									<option value="">＋ 添加到此槽位</option>
									{nodePalette.map((item) => {
										const reason = getStatementSupportReason(profileId, item.kind);
										return (
											<option key={item.kind} value={item.kind} disabled={!!reason} title={reason}>
												{item.title}
												{reason ? '（当前 Profile 不支持）' : ''}
											</option>
										);
									})}
								</select>
							</div>
						))}
					</section>
				)}
				<section className="comment-section">
					<div className="section-title">
						<span>节点注释</span>
						<span className="comment-source">
							{node.comment ? '用户注释' : node.autoComment ? 'AI 建议' : '尚无注释'}
						</span>
					</div>
					<textarea
						rows={3}
						value={String(node.comment ?? '')}
						placeholder={
							node.autoComment
								? `AI 建议：${String(node.autoComment)}`
								: '描述这一步做什么，或为什么需要它…'
						}
						onChange={(event) => update(statement.id, { comment: event.target.value || undefined })}
					/>
					<div className="comment-controls">
						<label>
							<input
								type="checkbox"
								checked={Boolean(node.commentLocked)}
								onChange={(event) => update(statement.id, { commentLocked: event.target.checked })}
							/>
							锁定注释
						</label>
						<CommentAction node={statement} />
					</div>
				</section>
				{statement.autoComment && !statement.comment && (
					<button
						className="text-button"
						onClick={() => update(statement.id, { comment: statement.autoComment })}
					>
						转为用户注释并编辑
					</button>
				)}
				<div className="inspector-footnote">AI 建议仅发送节点摘要和匹配技能。用户注释优先。</div>
			</div>
		</aside>
	);
}

function ProblemsPanel(): React.JSX.Element {
	const flow = useEditorStore((state) => state.flow);
	const select = useEditorStore((state) => state.select);
	const selectedId = useEditorStore((state) => state.selectedId);
	const [tab, setTab] = useState<'issues' | 'run'>('issues');
	const [inputText, setInputText] = useState('{}');
	const [runResult, setRunResult] = useState<ExecuteResult | null>(null);
	const [running, setRunning] = useState(false);
	const [breakpoints, setBreakpoints] = useState<string[]>([]);
	const [selectedTrace, setSelectedTrace] = useState<number | null>(null);
	const diagnostics = validateFlow(flow);
	const errors = diagnostics.filter((item) => item.severity === 'error');
	const run = async (pauseAfterSteps?: number): Promise<void> => {
		setRunning(true);
		try {
			const inputs = JSON.parse(inputText) as Record<string, unknown>;
			const next =
				pauseAfterSteps !== undefined && runResult?.paused && runResult.resume
					? await runResult.resume()
					: await executeFlow(flow, inputs, {
							...(pauseAfterSteps !== undefined ? { pauseAfterSteps } : {}),
							...(breakpoints.length ? { breakpoints } : {}),
						});
			setRunResult(next);
			setSelectedTrace(next.trace.length ? next.trace.length - 1 : null);
		} catch (error) {
			setRunResult({
				outputs: {},
				trace: [],
				error: {
					code: 'INPUT_JSON',
					message: error instanceof Error ? error.message : String(error),
				},
				steps: 0,
				varsSnapshot: {},
			});
		} finally {
			setRunning(false);
		}
	};
	return (
		<section className={`bottom-panel ${tab === 'run' ? 'bottom-panel-running' : ''}`}>
			<div className="bottom-tabs">
				<button className={tab === 'issues' ? 'is-active' : ''} onClick={() => setTab('issues')}>
					问题{' '}
					<span className={errors.length ? 'issue-count has-errors' : 'issue-count'}>
						{diagnostics.length}
					</span>
				</button>
				<button className={tab === 'run' ? 'is-active' : ''} onClick={() => setTab('run')}>
					运行与测试
				</button>
				<span className="bottom-spacer" />
				<span className={`validation-badge ${errors.length ? 'has-errors' : 'valid'}`}>
					<span />
					{errors.length ? `${errors.length} 个错误` : '结构校验通过'}
				</span>
			</div>
			{tab === 'issues' ? (
				<div className="problem-list">
					{diagnostics.length ? (
						diagnostics.map((item, index) => (
							<button
								className={`problem-row ${item.severity}`}
								key={`${item.code}-${item.nodeId}-${index}`}
								onClick={() => item.nodeId && select(item.nodeId)}
							>
								<span className="problem-mark">{item.severity === 'error' ? '!' : 'i'}</span>
								<span className="problem-message">{item.message}</span>
								<span className="problem-code">{item.code}</span>
								<span className="problem-node">{item.nodeId ?? 'Flow'}</span>
							</button>
						))
					) : (
						<div className="no-problems">
							<span className="no-problem-mark">✓</span>
							当前没有问题。选择节点继续编辑，或添加新的流程步骤。
						</div>
					)}
				</div>
			) : (
				<div className="run-workspace">
					<div className="run-input">
						<div className="run-input-head">
							<strong>输入数据</strong>
							<span>JSON</span>
						</div>
						<textarea
							aria-label="运行输入 JSON"
							value={inputText}
							onChange={(event) => setInputText(event.target.value)}
							spellCheck={false}
						/>
						<div className="run-actions">
							<button className="run-button" disabled={running} onClick={() => void run()}>
								{running ? '运行中…' : '运行流程'}
							</button>
							<button
								className="run-step-button"
								disabled={running}
								onClick={() => void run((runResult?.steps ?? 0) + 1)}
							>
								{runResult?.paused ? '下一步' : '逐步预览'}
							</button>
						</div>
						<button
							className={`breakpoint-toggle ${selectedId && breakpoints.includes(selectedId) ? 'enabled' : ''}`}
							disabled={!selectedId}
							onClick={() =>
								selectedId &&
								setBreakpoints((current) =>
									current.includes(selectedId)
										? current.filter((id) => id !== selectedId)
										: [...current, selectedId],
								)
							}
						>
							{selectedId
								? `${breakpoints.includes(selectedId) ? '移除' : '在'} ${selectedId} ${breakpoints.includes(selectedId) ? '断点' : '设断点'}`
								: '先在画布选择一个节点来设置断点'}
						</button>
					</div>
					<div className="run-output">
						<div className="run-input-head">
							<strong>运行结果</strong>
							{runResult && <span>{runResult.steps} 步</span>}
						</div>
						{runResult ? (
							<>
								<div className={`run-result-status ${runResult.error ? 'failed' : 'passed'}`}>
									{runResult.error
										? `${runResult.error.code} · ${runResult.error.message}`
										: runResult.paused
											? '已暂停 · 可继续单步检查'
											: '运行完成'}
								</div>
								{!runResult.error && (
									<pre>
										{JSON.stringify(
											runResult.outputs,
											(_key, value) =>
												value instanceof Map ? Object.fromEntries(value.entries()) : value,
											2,
										)}
									</pre>
								)}
								<div className="trace-list">
									{runResult.trace.slice(-12).map((entry, index) => {
										const traceIndex =
											runResult.trace.length - Math.min(12, runResult.trace.length) + index;
										return (
											<button
												key={`${entry.nodeId}-${index}`}
												className={selectedTrace === traceIndex ? 'is-current' : ''}
												onClick={() => {
													setSelectedTrace(traceIndex);
													select(entry.nodeId);
												}}
											>
												<span className={`trace-status ${entry.status}`} />
												{entry.nodeId}
												<small>{entry.kind}</small>
											</button>
										);
									})}
								</div>
								{runResult.trace.length > 0 && (
									<pre className="vars-snapshot">
										变量快照：
										{JSON.stringify(
											runResult.trace[selectedTrace ?? runResult.trace.length - 1]?.varsSnapshot ??
												{},
											null,
											2,
										)}
									</pre>
								)}
							</>
						) : (
							<div className="run-result-empty">运行后会显示 Flow 输出、节点轨迹和变量快照。</div>
						)}
					</div>
				</div>
			)}
		</section>
	);
}

function App(): React.JSX.Element {
	const [dark, setDark] = useState(() => localStorage.getItem('flowquanta.theme') === 'dark');
	const toggleTheme = (): void =>
		setDark((current) => {
			const next = !current;
			localStorage.setItem('flowquanta.theme', next ? 'dark' : 'light');
			return next;
		});
	const activePane = useEditorStore((state) => state.activePane);
	const wide = ['pages', 'release', 'cloud', 'ai', 'ai-settings'].includes(activePane);
	const setPane = useEditorStore((state) => state.setPane);
	useEffect(() => {
		const handle = (event: KeyboardEvent): void => {
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
				event.preventDefault();
				document.querySelector<HTMLButtonElement>('.save-button')?.click();
			}
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
				event.preventDefault();
				document.querySelector<HTMLInputElement>('.panel-search input')?.focus();
			}
		};
		window.addEventListener('keydown', handle);
		return () => window.removeEventListener('keydown', handle);
	}, []);
	const [target, setTarget] = useState<ProfileId>(defaultProfileId);
	const [savingProject, setSavingProject] = useState(false);
	const [sources, setSources] = useState<Sources>({ flows: [], paths: new Map() });
	const { flow, projectPath, select, setFlow } = useEditorStore();
	const project = useMemo(
		() => ({
			...sources,
			flows: sources.flows.length
				? sources.flows.map((f) => (f.id === flow.id ? flow : f))
				: [flow],
		}),
		[sources, flow],
	);
	const currentSignature = useMemo(() => projectEditSignature(project, flow), [project, flow]);
	const [savedSignature, setSavedSignature] = useState<string>();
	useEffect(() => {
		if (savedSignature === undefined) setSavedSignature(currentSignature);
	}, [currentSignature, savedSignature]);
	const isDirty = savedSignature !== undefined && savedSignature !== currentSignature;
	function selectProjectFlow(flowId: string) {
		const doc = project.flows.find((f) => f.id === flowId);
		if (!doc || doc.id === flow.id) return;
		setSources(project);
		setFlow(doc);
		useHistoryStore.getState().clear();
	}
	function pick(flowId: string, nodeId: string) {
		selectProjectFlow(flowId);
		select(nodeId);
	}
	return (
		<WorkspaceAI
			key={projectPath ?? 'new'}
			project={project}
			adapter={createTauriProjectAdapter}
			language={target}
		>
			<main className={`app-shell ${dark ? 'theme-dark' : ''}`}>
				<Toolbar
					dark={dark}
					onToggleTheme={toggleTheme}
					target={target}
					setTarget={setTarget}
					sources={project}
					setSources={setSources}
					isDirty={isDirty}
					onMarkSaved={setSavedSignature}
					onSavingChange={setSavingProject}
				/>
				<div className={wide ? 'workspace page-workspace' : 'workspace'}>
					{!wide && (
						<NodePalette
							profileId={target}
							flows={project.flows}
							onSelectFlow={selectProjectFlow}
							disabled={savingProject}
						/>
					)}
					<section className="work-area">
						<nav className="workspace-tabs">
							<button
								className={activePane === 'flow' ? 'is-active' : ''}
								onClick={() => setPane('flow')}
							>
								<Icon name="flow" size={15} />
								流程画布 <span className="tab-unsaved" hidden={!isDirty} />
							</button>
							<button
								className={activePane === 'pages' ? 'is-active' : ''}
								onClick={() => setPane('pages')}
							>
								页面
							</button>
							<button
								className={activePane === 'code' ? 'is-active' : ''}
								onClick={() => setPane('code')}
							>
								<Icon name="file" size={14} />
								生成代码
							</button>
							<button
								className={activePane === 'skills' ? 'is-active' : ''}
								onClick={() => setPane('skills')}
							>
								<Icon name="settings" size={14} />
								Skills
							</button>
							<button
								className={activePane === 'ai' ? 'is-active' : ''}
								onClick={() => setPane('ai')}
							>
								AI 工作台
							</button>
							<button
								className={activePane === 'ai-settings' ? 'is-active' : ''}
								onClick={() => setPane('ai-settings')}
							>
								AI 设置
							</button>
							<AiNavStatus />
							<button
								className={activePane === 'release' ? 'is-active' : ''}
								onClick={() => setPane('release')}
							>
								测试与导出
							</button>
							<button
								className={activePane === 'cloud' ? 'is-active' : ''}
								onClick={() => setPane('cloud')}
							>
								协作
							</button>
							<span className="workspace-tab-fill" />
						</nav>
						<div className="main-surface">
							{activePane === 'cloud' ? (
								<section className="page-empty" aria-label="云端协作">
									<h2>云端协作 · 未连接</h2>
									<p>当前工程仅在本机编辑。未配置云服务，不会上传文件。</p>
									<div>
										{['登录', '项目列表', '成员管理', '同步'].map((label) => (
											<button disabled key={label}>
												{label}
											</button>
										))}
									</div>
									<p>
										<button onClick={() => setPane('flow')}>返回本地画布</button>
									</p>
								</section>
							) : activePane === 'release' ? (
								<ReleasePanel
									project={project}
									profileId={target}
									setProfileId={setTarget}
									suites={project.suites ?? []}
									pages={project.pages ?? []}
									adapter={projectPath ? createTauriProjectAdapter(projectPath) : undefined}
									update={(patch) => setSources({ ...project, ...patch })}
								/>
							) : activePane === 'pages' ? (
								<PageEditor
									project={project}
									pages={project.pages ?? []}
									adapter={projectPath ? createTauriProjectAdapter(projectPath) : undefined}
									update={(pages, extra) =>
										setSources({
											...project,
											pages,
											flows: extra ? [...project.flows, extra] : project.flows,
										})
									}
								/>
							) : activePane === 'flow' ? (
								<Canvas />
							) : activePane === 'code' ? (
								<CodeView
									project={project}
									target={target}
									dark={dark}
									adapter={projectPath ? createTauriProjectAdapter(projectPath) : undefined}
									pick={pick}
								/>
							) : activePane === 'ai-settings' ? (
								<AiSettings />
							) : activePane === 'ai' ? (
								<AiDashboard />
							) : (
								<SkillsPanel />
							)}
							{!wide && <ProblemsPanel />}
						</div>
					</section>
					{!wide && <Inspector profileId={target} />}
				</div>
			</main>
		</WorkspaceAI>
	);
}

createRoot(document.getElementById('root')!).render(
	<React.StrictMode>
		<App />
	</React.StrictMode>,
);
