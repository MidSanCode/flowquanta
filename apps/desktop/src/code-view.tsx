import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import type { editor } from 'monaco-editor';
import {
	compileProject,
	getProfile,
	locateNode,
	nodeAtLine,
	type ProfileId,
	type Project,
} from '@flowquanta/compiler';
import { exportBrowserProject, type ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { useEditorStore } from './flow-store';
import { CompleteComments } from './ai-workspace';
import { monacoLanguageForProfile } from './profile-options';

const Editor = lazy(() => import('./local-editor'));
type Props = {
	project: Project;
	target: ProfileId;
	dark: boolean;
	adapter?: ProjectFileAdapter | undefined;
	pick: (flowId: string, nodeId: string) => void;
};

export function CodeView({ project, target, dark, adapter, pick }: Props) {
	const { flow, selectedId } = useEditorStore();
	const compiled = useMemo(
		() => (getProfile(target) ? compileProject(project, target) : undefined),
		[project, target],
	);
	const files = compiled?.files ?? [];
	const diagnostics = compiled?.diagnostics ?? [];
	const [path, setPath] = useState('');
	const [message, setMessage] = useState('');
	const [busy, setBusy] = useState(false);
	const [instance, setInstance] = useState<editor.IStandaloneCodeEditor>();
	const location = locateNode(files, flow.id, selectedId ?? flow.body[0]?.id ?? '');
	const file = files.find((item) => item.path === path) ?? location?.file ?? files[0];
	const range = location?.file === file ? location?.range : undefined;
	useEffect(() => {
		setPath('');
		setMessage('');
	}, [target, flow.id, selectedId]);
	useEffect(() => {
		if (!instance?.getModel() || !file) return;
		const clicks = instance.onMouseDown((event) => {
			const match = nodeAtLine(file, event.target.position?.lineNumber ?? 0);
			if (match) pick(match.flowId, match.nodeId);
		});
		const marks = instance.createDecorationsCollection();
		if (range) {
			instance.revealLineInCenterIfOutsideViewport(range.startLine);
			marks.set([
				{
					range: {
						startLineNumber: range.startLine,
						startColumn: 1,
						endLineNumber: range.endLine,
						endColumn: 1,
					},
					options: { isWholeLine: true, className: 'mapped-lines' },
				},
			]);
		}
		return () => {
			clicks.dispose();
			marks.clear();
		};
	}, [instance, file, range, pick]);
	async function save(archive: boolean) {
		if (!adapter || busy) return;
		setBusy(true);
		setMessage('正在导出…');
		try {
			if (archive) {
				const result = await exportBrowserProject(adapter);
				setMessage(`已打包磁盘上的工程：${result} 和 .sha256`);
			} else {
				const root = `dist/${target}`;
				for (const item of files) {
					const path = `${root}/${item.path}`;
					await adapter.mkdir(path.slice(0, path.lastIndexOf('/')));
					await adapter.writeText(path, item.content);
				}
				setMessage(`已导出 ${files.length} 个文件到 ${root}/`);
			}
		} catch (error) {
			setMessage(`导出失败：${String(error)}`);
		} finally {
			setBusy(false);
		}
	}
	return (
		<section className="code-view" aria-label="生成代码">
			<div className="code-actions">
				<span>
					{file?.path ?? '无法生成'}
					{range && ` : ${range.startLine}–${range.endLine}`}
				</span>
				<CompleteComments />
				<button disabled={!adapter || busy || !files.length} onClick={() => void save(false)}>
					导出代码
				</button>
				<button
					disabled={!adapter || busy}
					title="先保存修改，再打包磁盘上的工程"
					onClick={() => void save(true)}
				>
					打包 LGDF
				</button>
			</div>
			<div className="code-split">
				<nav aria-label="生成的文件">
					{files.map((item) => (
						<button
							key={item.path}
							title={item.path}
							aria-current={item === file ? 'page' : undefined}
							onClick={() => setPath(item.path)}
						>
							{item.path}
						</button>
					))}
				</nav>
				<div className="code-editor">
					{file && (
						<Suspense fallback="加载代码编辑器…">
							<Editor
								key={file.path}
								theme={dark ? 'vs-dark' : 'light'}
								language={
									file.path.endsWith('.json')
										? 'json'
										: file.path.endsWith('.toml') || file.path.endsWith('.mod')
											? 'plaintext'
											: monacoLanguageForProfile(target)
								}
								value={file.content}
								onMount={setInstance}
								options={{
									readOnly: true,
									automaticLayout: true,
									minimap: { enabled: false },
									fontSize: 12,
									scrollBeyondLastLine: false,
									lineNumbersMinChars: 3,
									padding: { top: 10 },
								}}
							/>
						</Suspense>
					)}
				</div>
			</div>
			{diagnostics.length > 0 && (
				<div className="code-diagnostics">
					{diagnostics.map((item, i) => (
						<div key={i}>
							{item.nodeId && `${item.nodeId}：`}
							{item.message}
						</div>
					))}
				</div>
			)}
			{!compiled && (
				<div className="code-diagnostics" role="alert">
					Profile「{target || '未选择'}」未注册，无法生成代码。请从顶部选择已注册的 Profile。
				</div>
			)}
			<div className="code-status" role="status">
				{message ||
					(adapter
						? '只读预览。导出将覆盖同名代码；打包前请先保存工程。'
						: '只读预览。请先在桌面端保存工程，再导出代码或打包。')}
			</div>
		</section>
	);
}
