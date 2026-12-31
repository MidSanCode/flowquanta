import { useEffect, useState } from 'react';
import {
	compileProject,
	getProfile,
	getProfileCapabilities,
	listProfiles,
	type EntryMode,
	type ProfileId,
	type Project,
} from '@flowquanta/compiler';
import { AppManifestSchema, type UiDoc } from '@flowquanta/ir';
import { compileFullStack, compileSplitWebProject } from '@flowquanta/profiles-react';
import { runTestCases, type RuntimeTestCaseDocument } from '@flowquanta/runtime';
import { exportBrowserProject, sha256, type ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { serializeLgdfJson } from '@flowquanta/lgdf/format';
import { usePageAI } from './ai-workspace';
import { isReactFullstackProfile } from './profile-options';
import './release.css';
export type Suite = RuntimeTestCaseDocument & { path: string };
type Props = {
	project: Project;
	profileId: ProfileId;
	setProfileId: (profileId: ProfileId) => void;
	pages: UiDoc[];
	suites: Suite[];
	adapter: ProjectFileAdapter | undefined;
	update: (patch: Partial<Pick<Project, 'entryMode' | 'entryFlow'>> & { suites?: Suite[] }) => void;
};
function record(raw: string) {
	const v: unknown = JSON.parse(raw);
	if (!v || Array.isArray(v) || typeof v !== 'object') throw Error('请输入 JSON 对象');
	return v as Record<string, unknown>;
}
function referencedFlows(pages: readonly UiDoc[]) {
	return [
		...new Set(
			pages.flatMap((page) =>
				page.actions.flatMap((action) => (action.kind === 'callFlow' ? [action.flowId] : [])),
			),
		),
	].map((flowId) => ({ flowId }));
}
export function ReleasePanel({
	project,
	profileId,
	setProfileId,
	pages,
	suites,
	adapter,
	update,
}: Props) {
	const { config, skills } = usePageAI();
	const entry = project.entryFlow ?? project.flows[0]!.id;
	const [flowId, choose] = useState(entry),
		[web, include] = useState(false),
		[split, setSplit] = useState(false),
		[folder, setFolder] = useState('release');
	const [name, setName] = useState(''),
		[inputs, input] = useState('{}'),
		[expected, expect] = useState('{}'),
		[editing, edit] = useState<{ path: string; i: number }>();
	const [message, say] = useState(''),
		[busy, wait] = useState(false),
		[results, show] = useState<{ name: string; passed: boolean; message?: string }[]>([]);
	const rows = suites.flatMap((s) => s.cases.map((c, i) => ({ s, c, i })));
	const profiles = listProfiles();
	const selectedProfile = getProfile(profileId);
	const capabilities = getProfileCapabilities(profileId);
	const entryModes = capabilities?.entryModes ?? [];
	const fullstackTarget = isReactFullstackProfile(profileId) ? profileId : undefined;
	const canIncludeReact = !!fullstackTarget && entryModes.includes('http');
	useEffect(() => {
		if (web && !canIncludeReact) include(false);
	}, [web, canIncludeReact]);
	function reset() {
		setName('');
		input('{}');
		expect('{}');
		edit(undefined);
	}
	function change(next: Suite[]) {
		update({ suites: next });
		reset();
		show([]);
		say('用例已更新。保存工程后写入磁盘。');
	}
	function apply() {
		try {
			const c = {
				name: name.trim() || `用例 ${rows.length + 1}`,
				inputs: record(inputs),
				expectedOutputs: record(expected),
			};
			const dest = editing
				? suites.find((s) => s.path === editing.path)
				: suites.find((s) => s.flowId === flowId);
			if (!dest)
				change([...suites, { flowId, path: `spec/tests/${crypto.randomUUID()}.json`, cases: [c] }]);
			else
				change(
					suites.map((s) =>
						s === dest
							? {
									...s,
									cases: editing
										? s.cases.map((v, j) => (j === editing.i ? c : v))
										: [...s.cases, c],
								}
							: s,
					),
				);
		} catch (err) {
			say(`无法保存用例：${String(err)}`);
		}
	}
	async function perform(action: 'test' | 'export' | 'archive') {
		if (busy) return;
		wait(true);
		say('处理中…');
		show([]);
		try {
			if (action === 'archive') {
				if (adapter) say(`已打包磁盘版本：${await exportBrowserProject(adapter)} 和校验文件`);
				return;
			}
			const report = [];
			for (const suite of suites) {
				const f = project.flows.find((f) => f.id === suite.flowId);
				if (!f) throw Error(`用例引用了不存在的流程 ${suite.flowId}`);
				for (const { name, passed, message } of await runTestCases(f, suite.cases, {
					flows: project.flows,
					timeoutMs: 5000,
				}))
					report.push({ name: `${f.name} / ${name}`, passed, ...(message ? { message } : {}) });
			}
			show(report);
			const passed = report.filter((r) => r.passed).length,
				summary = report.length ? `${passed} / ${report.length} 通过` : '未配置测试';
			if (action === 'test') {
				say(summary);
				return;
			}
			if (!adapter) throw Error('请先保存工程');
			if (!/^[a-zA-Z0-9_-]{1,64}$/.test(folder)) throw Error('目录名仅允许字母、数字、_ 和 -');
			if (!selectedProfile) throw Error(`Profile「${profileId || '未选择'}」未注册，无法导出。`);
			if (web && !canIncludeReact)
				throw Error('React 全栈仅支持具备 HTTP 入口能力的 TypeScript 或 Python Profile。');
			if (split && !web) throw Error('请先启用 React 页面生成，再选择前后端分离模式。');
			const product =
				split && fullstackTarget
					? compileSplitWebProject(
							project,
							pages,
							AppManifestSchema.parse({
								name: 'FlowQuanta Web App',
								version: '0.1.0',
								backend: fullstackTarget,
								frontend: 'react',
								apiBasePath: '/api',
								flows: referencedFlows(pages),
								databaseAdapter: 'memory',
							}),
						)
					: web && fullstackTarget
						? compileFullStack(project, pages, fullstackTarget, skills, config.budget)
						: compileProject(project, profileId);
			const hash = await sha256(
				new TextEncoder().encode(JSON.stringify(product.files.map((f) => [f.path, f.content]))),
			);
			const dest = `dist/${folder}`;
			const ok = !!product.files.length && passed === report.length;
			const diagnostics = product.diagnostics.map((d) => d.code);
			if (ok) {
				for (const file of product.files) {
					const path = `${dest}/${file.path}`;
					await adapter.mkdir(path.slice(0, path.lastIndexOf('/')));
					await adapter.writeText(path, file.content);
				}
			}
			await adapter.mkdir('work/history');
			await adapter.writeText(
				`work/history/${Date.now()}-${crypto.randomUUID()}.json`,
				serializeLgdfJson({
					timestamp: new Date().toISOString(),
					model: config.model || null,
					profileId,
					hash,
					entry,
					ok,
					diagnostics,
					tests: report.length,
					passed,
				}),
			);
			say(
				[
					summary,
					ok ? `已写入 ${dest}/ · ${hash.slice(0, 12)}` : '未导出，请检查失败用例和诊断。',
					...product.diagnostics.map((d) => d.message),
					...(ok ? product.files.map((f) => f.path) : []),
				].join('\n'),
			);
		} catch (e) {
			say(String(e));
		} finally {
			wait(false);
		}
	}
	return (
		<section className="release" aria-label="测试与导出">
			<div className="page-tools">
				<h3>测试用例 · {rows.length}</h3>
				<button disabled={busy || !rows.length} onClick={() => void perform('test')}>
					运行全部
				</button>
				{!rows.length && <p>添加输入和预期输出，检查每次修改是否影响结果。</p>}
				{rows.map(({ s, c, i }) => (
					<div className="case-row" key={`${s.path}:${i}`}>
						<button
							disabled={busy}
							onClick={() => {
								choose(s.flowId);
								setName(c.name ?? '');
								input(JSON.stringify(c.inputs, null, 2));
								expect(JSON.stringify(c.expectedOutputs, null, 2));
								edit({ path: s.path, i });
							}}
						>
							{c.name || `用例 ${i + 1}`}
							<small>{s.flowId}</small>
						</button>
						<button
							disabled={busy}
							aria-label={`删除 ${c.name ?? i + 1}`}
							onClick={() =>
								change(
									suites.map((t) =>
										t === s ? { ...t, cases: t.cases.filter((_, j) => i !== j) } : t,
									),
								)
							}
						>
							删除
						</button>
					</div>
				))}
			</div>
			<div className="page-tools">
				<h3>{editing ? '编辑用例' : '新建用例'}</h3>
				<label>
					测试流程
					<select disabled={!!editing} value={flowId} onChange={(e) => choose(e.target.value)}>
						{project.flows.map((f) => (
							<option key={f.id} value={f.id}>
								{f.name}
							</option>
						))}
					</select>
				</label>
				<label>
					名称
					<input
						value={name}
						placeholder="例如：空列表"
						onChange={(e) => setName(e.target.value)}
					/>
				</label>
				<label>
					输入 JSON
					<textarea rows={4} value={inputs} onChange={(e) => input(e.target.value)} />
				</label>
				<label>
					预期输出 JSON
					<textarea rows={4} value={expected} onChange={(e) => expect(e.target.value)} />
				</label>
				<div>
					<button className="accept" disabled={busy} onClick={apply}>
						{editing ? '应用修改' : '添加用例'}
					</button>{' '}
					{editing && <button onClick={reset}>取消</button>}
				</div>
				<p>这里用解释器运行，不执行自定义代码。CLI 本地回退不隔离网络和文件，只能用于可信工程。</p>
			</div>
			<div className="page-tools">
				<h3>导出设置</h3>
				<label>
					后端语言
					<select
						value={profileId}
						onChange={(e) => {
							const next = e.target.value;
							const candidate = getProfile(next);
							if (candidate?.metadata.experimental && !window.confirm(
								`${candidate.metadata.displayName} 是实验性 Profile，生成结果尚未由目标工具链验证。仍要导出吗？`,
							)) return;
							setProfileId(next);
							if (
								!isReactFullstackProfile(next) ||
								!getProfileCapabilities(next)?.entryModes.includes('http')
							)
								include(false);
						}}
					>
						{!selectedProfile && (
							<option value={profileId} disabled>
								{profileId || '未选择'}（Profile 未注册）
							</option>
						)}
						{profiles.map((profile) => (
							<option key={profile.metadata.id} value={profile.metadata.id}>
								{profile.metadata.experimental ? `⚠ ${profile.metadata.displayName}（实验性）` : profile.metadata.displayName}
							</option>
						))}
					</select>
				</label>
				<label>
					<input
						type="checkbox"
						disabled={!pages.length || !canIncludeReact}
						checked={web}
						onChange={(e) => include(e.target.checked)}
					/>
					包含 React 页面（{pages.length}）
				</label>
				<label>
					<input
						type="checkbox"
						disabled={!web || !canIncludeReact}
						checked={split}
						onChange={(event) => setSplit(event.target.checked)}
					/>
					前后端分离（OpenAPI + 独立部署模板）
				</label>
				{split && (
					<p>
						使用 spec/app.json 的 AppManifest 契约；UI 快速入口采用默认 /api、memory、无认证配置。
					</p>
				)}
				{!canIncludeReact && (
					<p>React 全栈仅对具备 HTTP 入口能力的 TypeScript / Python Profile 开放。</p>
				)}
				<label>
					默认入口
					<select value={entry} onChange={(e) => update({ entryFlow: e.target.value })}>
						{project.flows.map((f) => (
							<option key={f.id} value={f.id}>
								{f.name}
							</option>
						))}
					</select>
				</label>
				<label>
					入口模式
					<select
						value={web ? 'http' : (project.entryMode ?? 'script')}
						disabled={web || !selectedProfile}
						onChange={(e) => update({ entryMode: e.target.value as EntryMode })}
					>
						<option value="script" disabled={!entryModes.includes('script')}>
							脚本{entryModes.includes('script') ? '' : '（当前 Profile 不支持）'}
						</option>
						<option value="cli" disabled={!entryModes.includes('cli')}>
							CLI{entryModes.includes('cli') ? '' : '（当前 Profile 不支持）'}
						</option>
						<option value="http" disabled={!entryModes.includes('http')}>
							HTTP 服务{entryModes.includes('http') ? '' : '（当前 Profile 不支持）'}
						</option>
					</select>
				</label>
				{selectedProfile && !entryModes.includes(project.entryMode ?? 'script') && !web && (
					<p role="status">
						{selectedProfile.metadata.displayName} 不支持当前入口模式「
						{project.entryMode ?? 'script'}」，请选择可用模式。
					</p>
				)}
				<label>
					输出目录 · dist/
					<input value={folder} onChange={(e) => setFolder(e.target.value)} />
				</label>
				<button
					className="accept"
					disabled={busy || !adapter || !selectedProfile}
					onClick={() => void perform('export')}
				>
					测试并导出代码
				</button>
				<button disabled={busy || !adapter} onClick={() => void perform('archive')}>
					打包磁盘版本 · LGDF
				</button>
				<p>{adapter ? '代码会覆盖同名文件。打包前请保存工程。' : '先在桌面端保存工程，再导出。'}</p>
				<pre role="status">{message}</pre>
				{results.map((r, i) => (
					<p key={i} className={r.passed ? 'pass' : 'fail'}>
						{r.passed ? '通过' : '失败'} · {r.name}
						<br />
						{r.message}
					</p>
				))}
			</div>
		</section>
	);
}
