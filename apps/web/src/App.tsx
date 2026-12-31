import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import {
	HttpCloudClient,
	type Event as CloudEvent,
	type Member,
	type Project as CloudProject,
	type Snapshot,
} from '@flowquanta/cloud-api';
import { compileProject } from '@flowquanta/compiler';
import { FlowDocSchema, validateFlow, type FlowDoc } from '@flowquanta/ir';
import {
	exportBrowserProject,
	loadBrowserSources,
	registerBrowserAsset,
} from '@flowquanta/lgdf/browser';
import { executeFlow, type ExecuteResult } from '@flowquanta/runtime';
import { seedTodoWeb } from './fixtures/todo-web';
import { createWorkspaceAdapter } from './storage/idb-adapter';
import { ProjectCatalog, type LocalProjectRecord } from './storage/project-catalog';
import type { PersistenceMode } from './storage/project-catalog';
import {
	pullProjectText,
	pushProjectText,
	resolveProjectTextConflict,
	assertCloudIdentity,
	syncStateForCloudLink,
} from './local/cloud-sync';
import { readFiniteProjectEventReplay } from './local/cloud-tools';
import { importLocalLgdfProject } from './local/project-import';
import { ProjectGeneration } from './local/project-generation';
import { FlowSelector } from './local/flow-selector';
import {
	flowDraftMatchesBase,
	invalidateSyncedFlowDrafts,
	restoreFlowDraft,
	saveFlowDraft,
} from './local/flow-drafts';
import { FlowCanvas } from '@flowquanta/editor-ui';
import type { NodeKind } from '@flowquanta/editor';
import { readFlowForCanvas, reorderFlowRoot } from './local/flow-canvas-adapter';
import {
	addFlowRootStep,
	FlowStructureEditor,
	removeFlowRootStep,
} from './local/flow-structure-editor';
import {
	advanceMockAgent,
	commitCandidateToDraft,
	createOfflineProject,
	createProjectDraft,
	copyBytesToArrayBuffer,
	generateFlowCandidate,
	initialAgentState,
	interjectAgent,
	projectSlug,
	startMockAgent,
	stopAgent,
	type AgentState,
	type CreationMode,
	type ReverseCandidate,
} from './local/flow-workbench';

const questionnaire = [
	['name', '工程名称', '例如：会议助理'],
	['goal', '想解决什么问题？', '例如：整理会议记录'],
	['language', '偏好的语言', '例如：TypeScript'],
] as const;
type WebTarget = 'typescript' | 'python' | 'go';
export function App(): ReactNode {
	const [adapter, setAdapter] = useState<ProjectFileAdapter>(() => createWorkspaceAdapter());
	const [catalog] = useState(() => new ProjectCatalog());
	const [localProjects, setLocalProjects] = useState<LocalProjectRecord[]>([]);
	const [persistence, setPersistence] = useState<PersistenceMode>('volatile');
	const [activeProject, setActiveProject] = useState<LocalProjectRecord>();
	const projectGeneration = useRef(new ProjectGeneration());
	const eventReplayController = useRef<AbortController | undefined>(undefined);
	const invalidateProjectCallbacks = (): void => {
		projectGeneration.current.activate();
		eventReplayController.current?.abort();
	};
	const activateProject = (project: LocalProjectRecord): void => {
		invalidateProjectCallbacks();
		setActiveProject(project);
	};
	const apiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.trim() ?? '';
	const [draft, setDraft] = useState('');
	const [editorMode, setEditorMode] = useState<'visual' | 'json'>('visual');
	const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
	const [newStepKind, setNewStepKind] = useState<NodeKind>('note');
	const [draftPending, setDraftPending] = useState(false);
	const [flowPath, setFlowPath] = useState('assets/flow/add_todo.flow.json');
	const [flowChoices, setFlowChoices] = useState<{ path: string; name: string }[]>([]);
	const [target, setTarget] = useState<WebTarget>('typescript');
	const [input, setInput] = useState('整理会议记录');
	const [result, setResult] = useState<ExecuteResult>();
	const [diagnostics, setDiagnostics] = useState<string[]>([]);
	const [message, setMessage] = useState('正在打开离线工程…');
	const [token, setToken] = useState<string>(
		() => sessionStorage.getItem('flowquanta.accessToken') ?? '',
	);
	const [email, setEmail] = useState('');
	const [password, setPassword] = useState('');
	const [cloudProjects, setCloudProjects] = useState<CloudProject[]>([]);
	const [selectedCloudProjectId, setSelectedCloudProjectId] = useState('');
	const [cloudBusy, setCloudBusy] = useState(false);
	const [projectImportBusy, setProjectImportBusy] = useState(false);
	const [cloudUserId, setCloudUserId] = useState('');
	const [cloudMembers, setCloudMembers] = useState<Member[]>([]);
	const [cloudSnapshots, setCloudSnapshots] = useState<Snapshot[]>([]);
	const [cloudEvents, setCloudEvents] = useState<CloudEvent[]>([]);
	const [mergedConflictDrafts, setMergedConflictDrafts] = useState<Record<string, string>>({});
	const [inviteRole, setInviteRole] = useState<'editor' | 'viewer'>('editor');
	const [inviteToken, setInviteToken] = useState('');
	const [acceptInviteToken, setAcceptInviteToken] = useState('');
	const [snapshotName, setSnapshotName] = useState('');
	const [creationMode, setCreationMode] = useState<CreationMode>('quick');
	const [answers, setAnswers] = useState<Record<string, string>>({});
	const [showCreate, setShowCreate] = useState(false);
	const [agent, setAgent] = useState<AgentState>(initialAgentState);
	const [interjection, setInterjection] = useState('');
	const [code, setCode] = useState('');
	const [codeLanguage, setCodeLanguage] = useState('typescript');
	const [candidate, setCandidate] = useState<ReverseCandidate>();
	const cloud = apiBase ? new HttpCloudClient(apiBase, () => token || undefined) : undefined;

	useEffect(() => {
		void (async () => {
			try {
				let authenticatedUserId: string | undefined;
				if (token && cloud) {
					try {
						authenticatedUserId = (await cloud.me()).id;
					} catch {
						// A stale/invalid session cannot unlock account-linked local project buffers.
					}
				}
				setCloudUserId(authenticatedUserId ?? '');
				let projects = await catalog.list(authenticatedUserId);
				let selected = projects[0];
				let selectedAdapter = adapter;
				if (!selected) {
					await seedTodoWeb(adapter);
					selected = {
						id: 'flowquanta-web',
						name: '待办示例工程',
						updatedAt: Date.now(),
						...(authenticatedUserId ? { localOwnerUserId: authenticatedUserId } : {}),
					};
					await catalog.save(selected);
					projects = await catalog.list(authenticatedUserId);
				} else {
					selectedAdapter = createWorkspaceAdapter(selected.id);
					setAdapter(selectedAdapter);
				}
				setLocalProjects(projects);
				setPersistence(catalog.persistence);
				activateProject(selected);
				setMergedConflictDrafts(selected.pendingMergeDrafts ?? {});
				setSelectedCloudProjectId(selected.cloudProjectId ?? '');
				setCloudUserId(selected.cloudUserId ?? '');
				const loaded = await loadBrowserSources(selectedAdapter);
				setFlowChoices(
					loaded.flows.map(({ path, data }) => ({
						path,
						name:
							typeof data === 'object' &&
							data !== null &&
							'name' in data &&
							typeof data.name === 'string'
								? data.name
								: path,
					})),
				);
				const restored = restoreFlowDraft(selected, loaded.flows);
				const selectedFlow = loaded.flows.find((flow) => flow.path === restored?.path);
				const parsed = FlowDocSchema.safeParse(selectedFlow?.data);
				if (!parsed.success) throw new Error('内置示例 Flow 校验失败');
				if (restored) {
					setFlowPath(restored.path);
					setDraft(restored.text);
				}
				setDraftPending(false);
				setTarget(loaded.config.defaultTarget ?? 'typescript');
				setMessage(
					catalog.persistence === 'indexeddb'
						? `已打开“${selected.name}”；本地项目目录保存在 IndexedDB。`
						: `已打开“${selected.name}”；当前浏览器使用易失性内存回退，关闭页面后数据不会保留。`,
				);
			} catch (error) {
				setMessage(error instanceof Error ? error.message : '工程加载失败');
			}
		})();
	}, [catalog]);

	useEffect(() => {
		if (agent.status !== 'running') return;
		const timer = window.setInterval(() => setAgent((state) => advanceMockAgent(state)), 900);
		return () => window.clearInterval(timer);
	}, [agent.status]);

	useEffect(() => {
		if (!draftPending || !activeProject) return;
		const generation = projectGeneration.current.capture();
		const timer = window.setTimeout(() => {
			if (!projectGeneration.current.isCurrent(generation)) return;
			const updated = {
				...activeProject,
				...(cloudUserId && !activeProject.localOwnerUserId
					? { localOwnerUserId: cloudUserId }
					: {}),
				...saveFlowDraft(activeProject, flowPath, draft),
				updatedAt: Date.now(),
			};
			void catalog
				.save(updated)
				.then(async () => {
					if (!projectGeneration.current.isCurrent(generation)) return;
					activateProject(updated);
					setLocalProjects(await catalog.list(cloudUserId || undefined));
					setPersistence(catalog.persistence);
					setDraftPending(false);
				})
				.catch((error: unknown) => {
					setMessage(
						error instanceof Error
							? `本地草稿自动保存失败：${error.message}`
							: '本地草稿自动保存失败。',
					);
				});
		}, 450);
		return () => window.clearTimeout(timer);
	}, [activeProject, catalog, draft, draftPending, flowPath]);

	useEffect(() => {
		if (!activeProject) return;
		const generation = projectGeneration.current.capture();
		const previous = activeProject.pendingMergeDrafts ?? {};
		if (JSON.stringify(previous) === JSON.stringify(mergedConflictDrafts)) return;
		const timer = window.setTimeout(() => {
			if (!projectGeneration.current.isCurrent(generation)) return;
			const updated = {
				...activeProject,
				...(cloudUserId && !activeProject.localOwnerUserId
					? { localOwnerUserId: cloudUserId }
					: {}),
				pendingMergeDrafts: mergedConflictDrafts,
				updatedAt: Date.now(),
			};
			void catalog
				.save(updated)
				.then(async () => {
					if (!projectGeneration.current.isCurrent(generation)) return;
					activateProject(updated);
					setLocalProjects(await catalog.list(cloudUserId || undefined));
					setPersistence(catalog.persistence);
				})
				.catch((error: unknown) => {
					setMessage(
						error instanceof Error
							? `合并草稿本地保存失败：${error.message}`
							: '合并草稿本地保存失败。',
					);
				});
		}, 450);
		return () => window.clearTimeout(timer);
	}, [activeProject, catalog, mergedConflictDrafts]);

	const flowBase = activeProject?.sync?.base[flowPath]?.content;
	const hasCloudUnsyncedDraft =
		Boolean(activeProject?.cloudProjectId) &&
		(flowBase === undefined || !flowDraftMatchesBase(draft, flowBase));
	const hasPendingMergeDraft = Object.values(mergedConflictDrafts).some(
		(value) => value.trim().length > 0,
	);
	const shouldWarnBeforeClose =
		persistence === 'volatile' ||
		draftPending ||
		hasPendingMergeDraft ||
		hasCloudUnsyncedDraft ||
		cloudBusy;
	useEffect(() => {
		if (!shouldWarnBeforeClose) return;
		const warn = (event: BeforeUnloadEvent): void => {
			event.preventDefault();
			event.returnValue = '';
		};
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	}, [shouldWarnBeforeClose]);

	const persistPendingLocalDraft = async (): Promise<void> => {
		if (!activeProject) return;
		const mergesChanged =
			JSON.stringify(activeProject.pendingMergeDrafts ?? {}) !==
			JSON.stringify(mergedConflictDrafts);
		if (!draftPending && !mergesChanged) return;
		const updated = {
			...activeProject,
			...(cloudUserId && !activeProject.localOwnerUserId ? { localOwnerUserId: cloudUserId } : {}),
			...(draftPending ? saveFlowDraft(activeProject, flowPath, draft) : {}),
			pendingMergeDrafts: mergedConflictDrafts,
			updatedAt: Date.now(),
		};
		await catalog.save(updated);
		activateProject(updated);
		setLocalProjects(await catalog.list(cloudUserId || undefined));
		setPersistence(catalog.persistence);
		if (draftPending) setDraftPending(false);
	};

	const saveDraft = async (): Promise<FlowDoc | undefined> => {
		const generation = projectGeneration.current.capture();
		try {
			const rawFlow = JSON.parse(draft) as unknown;
			const parsed = FlowDocSchema.parse(rawFlow);
			const errors = validateFlow(parsed)
				.filter((item) => item.severity === 'error')
				.map((item) => item.message);
			setDiagnostics(errors);
			if (errors.length) return undefined;
			await registerBrowserAsset(adapter, flowPath, draft, {
				type: 'text',
				mime: 'application/json',
			});
			if (!projectGeneration.current.isCurrent(generation)) return undefined;
			if (activeProject) {
				const updated = {
					...activeProject,
					...(cloudUserId && !activeProject.localOwnerUserId
						? { localOwnerUserId: cloudUserId }
						: {}),
					...saveFlowDraft(activeProject, flowPath, draft),
					updatedAt: Date.now(),
				};
				await catalog.save(updated);
				if (!projectGeneration.current.isCurrent(generation)) return undefined;
				activateProject(updated);
				setLocalProjects(await catalog.list(cloudUserId || undefined));
				setPersistence(catalog.persistence);
			}
			setDraftPending(false);
			setMessage('Flow 已通过 IR 校验。');
			return parsed;
		} catch (error) {
			setDiagnostics([error instanceof Error ? error.message : 'JSON 无效']);
			return undefined;
		}
	};
	const run = async (): Promise<void> => {
		const current = await saveDraft();
		if (current)
			setResult(await executeFlow(current, { task: input }, { timeoutMs: 1000, maxSteps: 1000 }));
	};
	const preview = async (): Promise<void> => {
		const current = await saveDraft();
		if (!current) return;
		const generated = compileProject(
			{ flows: [current], entryFlow: current.id, entryMode: 'script' },
			target,
		);
		setMessage(
			generated.diagnostics.length
				? generated.diagnostics.map((item) => item.message).join('；')
				: `确定性预览已生成 ${generated.files.length} 个文件（不会执行）。`,
		);
	};
	const exportProject = async (): Promise<void> => {
		try {
			if (!(await saveDraft())) return;
			const path = await exportBrowserProject(adapter);
			const bytes = await adapter.readBytes(path);
			const checksum = await adapter.readText(`${path}.sha256`);
			const link = document.createElement('a');
			link.href = URL.createObjectURL(
				new Blob([copyBytesToArrayBuffer(bytes)], { type: 'application/zip' }),
			);
			link.download = path.split('/').at(-1) ?? 'project.lgdf';
			link.click();
			setTimeout(() => URL.revokeObjectURL(link.href), 1000);
			const checksumLink = document.createElement('a');
			checksumLink.href = URL.createObjectURL(
				new Blob([checksum], { type: 'text/plain;charset=utf-8' }),
			);
			checksumLink.download = `${link.download}.sha256`;
			checksumLink.click();
			setTimeout(() => URL.revokeObjectURL(checksumLink.href), 1000);
			setMessage(`已导出 ${link.download}；浏览器不会执行生成代码。`);
		} catch (error) {
			setMessage(error instanceof Error ? error.message : '导出失败');
		}
	};
	const login = async (): Promise<void> => {
		if (!cloud) return;
		try {
			const session = await cloud.login(email, password);
			sessionStorage.setItem('flowquanta.accessToken', session.accessToken);
			setToken(session.accessToken);
			const authenticated = new HttpCloudClient(apiBase, () => session.accessToken);
			setCloudProjects(await authenticated.projects());
			const userId = (await authenticated.me()).id;
			setCloudUserId(userId);
			const visibleProjects = await catalog.list(userId);
			setLocalProjects(visibleProjects);
			if (
				(activeProject?.cloudUserId && activeProject.cloudUserId !== userId) ||
				(activeProject?.localOwnerUserId && activeProject.localOwnerUserId !== userId)
			) {
				invalidateProjectCallbacks();
				setActiveProject(undefined);
				setDraft('');
				setDraftPending(false);
				setMergedConflictDrafts({});
				setFlowChoices([]);
				setCloudMembers([]);
				setCloudSnapshots([]);
				setCloudEvents([]);
				setMessage('已切换账户；旧账户关联工程已从当前视图锁定。');
			}
			setSelectedCloudProjectId('');
			setMessage('已连接平台服务端；本地工程仍不会自动上传。');
		} catch {
			setMessage('登录失败：请检查服务端、凭据与 CORS 配置。');
		}
	};
	const createProject = async (): Promise<void> => {
		invalidateProjectCallbacks();
		const created = createProjectDraft(creationMode, answers);
		const projectId = `flowquanta-project-${projectSlug(created.name)}-${Date.now()}`;
		const projectAdapter = createWorkspaceAdapter(projectId);
		try {
			await persistPendingLocalDraft();
			setDraft(await createOfflineProject(projectAdapter, created));
			setDraftPending(false);
			setAdapter(projectAdapter);
			const savedRecord = {
				id: projectId,
				name: created.name,
				updatedAt: Date.now(),
				...(cloudUserId ? { localOwnerUserId: cloudUserId } : {}),
			};
			await catalog.save(savedRecord);
			activateProject(savedRecord);
			setMergedConflictDrafts({});
			setSelectedCloudProjectId('');
			setLocalProjects(await catalog.list(cloudUserId || undefined));
			setPersistence(catalog.persistence);
			setFlowPath('assets/flow/main.flow.json');
			setFlowChoices([{ path: 'assets/flow/main.flow.json', name: 'main' }]);
			const requestedTarget = created.answers.language?.toLowerCase();
			setTarget(
				requestedTarget === 'python' || requestedTarget === 'go' ? requestedTarget : 'typescript',
			);
			setResult(undefined);
			setDiagnostics([]);
			setMessage(`${created.name} 已创建并保存到本地 LGDF；问卷回答没有发送到任何 AI provider。`);
			setShowCreate(false);
			setAgent(startMockAgent());
		} catch (error) {
			setMessage(error instanceof Error ? error.message : '创建本地工程失败');
		}
	};
	const importProjectFile = async (file?: File): Promise<void> => {
		if (!file) return;
		invalidateProjectCallbacks();
		setProjectImportBusy(true);
		try {
			await persistPendingLocalDraft();
			if (file.size > 8 * 1024 * 1024) throw new Error('LGDF ZIP 超过 8 MiB 导入限制。');
			const imported = await importLocalLgdfProject(
				new Uint8Array(await file.arrayBuffer()),
				catalog,
				(id) => createWorkspaceAdapter(id),
				undefined,
				cloudUserId || undefined,
			);
			setAdapter(imported.adapter);
			activateProject(imported.record);
			setMergedConflictDrafts({});
			setLocalProjects(await catalog.list(cloudUserId || undefined));
			setPersistence(catalog.persistence);
			setSelectedCloudProjectId('');
			setDraft(imported.draft);
			setDraftPending(false);
			setFlowPath(imported.flowPath);
			setFlowChoices(imported.flows);
			setTarget(
				imported.defaultTarget === 'python' || imported.defaultTarget === 'go'
					? imported.defaultTarget
					: 'typescript',
			);
			setResult(undefined);
			setDiagnostics([]);
			setMessage(
				`已校验并导入“${imported.infoName}”，在新的本地项目目录中重新打开。LGDF 内资源哈希已验证；外置 .sha256 sidecar 未提供且未校验。`,
			);
		} catch (error) {
			setMessage(
				error instanceof Error
					? `LGDF 导入失败：${error.message}；现有项目未覆盖。`
					: 'LGDF 导入失败；现有项目未覆盖。',
			);
		} finally {
			setProjectImportBusy(false);
		}
	};
	const reopenProject = async (project: LocalProjectRecord): Promise<void> => {
		if (
			(project.cloudUserId && project.cloudUserId !== cloudUserId) ||
			(project.localOwnerUserId && project.localOwnerUserId !== cloudUserId)
		) {
			setMessage('此云端关联工程不属于当前登录账户，已阻止打开。');
			return;
		}
		invalidateProjectCallbacks();
		try {
			await persistPendingLocalDraft();
			const latestProject =
				(await catalog.list(cloudUserId || undefined)).find((record) => record.id === project.id) ??
				project;
			const nextAdapter = createWorkspaceAdapter(latestProject.id);
			const loaded = await loadBrowserSources(nextAdapter);
			setFlowChoices(
				loaded.flows.map(({ path, data }) => ({
					path,
					name:
						typeof data === 'object' &&
						data !== null &&
						'name' in data &&
						typeof data.name === 'string'
							? data.name
							: path,
				})),
			);
			const restored = restoreFlowDraft(latestProject, loaded.flows);
			const selectedFlow = loaded.flows.find((flow) => flow.path === restored?.path);
			const parsed = FlowDocSchema.safeParse(selectedFlow?.data);
			if (!parsed.success) throw new Error('所选工程没有可打开的有效 Flow。');
			setAdapter(nextAdapter);
			activateProject(latestProject);
			setMergedConflictDrafts(latestProject.pendingMergeDrafts ?? {});
			setSelectedCloudProjectId(latestProject.cloudProjectId ?? '');
			setCloudUserId(latestProject.cloudUserId ?? '');
			if (restored) setDraft(restored.text);
			setDraftPending(false);
			setFlowPath(restored?.path ?? 'assets/flow/main.flow.json');
			setTarget(loaded.config.defaultTarget ?? 'typescript');
			setResult(undefined);
			setDiagnostics([]);
			setMessage(`已打开本地工程“${latestProject.name}”。`);
		} catch (error) {
			setMessage(error instanceof Error ? error.message : '打开本地工程失败');
		}
	};
	const linkCloudProject = async (): Promise<void> => {
		if (!activeProject || !selectedCloudProjectId) return;
		if (!cloud || !cloudUserId) return;
		try {
			const linked = {
				...activeProject,
				localOwnerUserId: activeProject.localOwnerUserId ?? cloudUserId,
				cloudProjectId: selectedCloudProjectId,
				cloudUserId,
				sync: syncStateForCloudLink(
					activeProject.sync,
					activeProject.cloudProjectId,
					activeProject.cloudUserId,
					selectedCloudProjectId,
					cloudUserId,
				),
			};
			await catalog.save(linked);
			activateProject(linked);
			setLocalProjects(await catalog.list(cloudUserId || undefined));
			setMessage(
				'云端项目已关联；尚未读取或写入云端内容。云端仅同步 Flow/UI/Page JSON，不是完整 LGDF 工程。',
			);
		} catch (error) {
			setMessage(
				error instanceof Error ? `关联失败：${error.message}` : '关联失败；本地项目记录未变更。',
			);
		}
	};
	const syncProject = async (direction: 'pull' | 'push'): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId || cloudBusy) return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			if (!(await saveDraft())) throw new Error('当前 Flow 未通过校验；已停止同步。');
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			const sync =
				direction === 'pull'
					? await pullProjectText(cloud, activeProject.cloudProjectId, adapter, activeProject.sync)
					: await pushProjectText(cloud, activeProject.cloudProjectId, adapter, activeProject.sync);
			if (!projectGeneration.current.isCurrent(generation)) return;
			const updated = {
				...invalidateSyncedFlowDrafts(activeProject, activeProject.sync?.base ?? {}, sync.base),
				sync,
				updatedAt: Date.now(),
			};
			await catalog.save(updated);
			if (!projectGeneration.current.isCurrent(generation)) return;
			activateProject(updated);
			setLocalProjects(await catalog.list(cloudUserId || undefined));
			if (direction === 'pull') {
				const loaded = await loadBrowserSources(adapter);
				const current = loaded.flows.find((flow) => flow.path === flowPath);
				const parsed = FlowDocSchema.safeParse(current?.data);
				if (parsed.success && current) setDraft(current.text);
			}
			setMessage(
				direction === 'pull'
					? `拉取完成：${Object.keys(sync.conflicts).length} 个冲突，${sync.skipped.length} 个本地资源未同步。`
					: `推送完成：${Object.keys(sync.conflicts).length} 个冲突，${sync.skipped.length} 个本地资源未同步。`,
			);
		} catch (error) {
			setMessage(
				error instanceof Error
					? `同步停止：${error.message}；本地文件仍保留。`
					: '同步失败；本地文件仍保留。',
			);
		} finally {
			setCloudBusy(false);
		}
	};
	const autoSyncOnReconnect = async (): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId || !activeProject.sync || cloudBusy) return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			if (!(await saveDraft())) throw new Error('Flow 校验未通过；本次自动同步已停止。');
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			const pulled = await pullProjectText(
				cloud,
				activeProject.cloudProjectId,
				adapter,
				activeProject.sync,
			);
			const sync = await pushProjectText(cloud, activeProject.cloudProjectId, adapter, pulled);
			if (!projectGeneration.current.isCurrent(generation)) return;
			const updated = {
				...invalidateSyncedFlowDrafts(activeProject, activeProject.sync?.base ?? {}, sync.base),
				sync,
				updatedAt: Date.now(),
			};
			await catalog.save(updated);
			if (!projectGeneration.current.isCurrent(generation)) return;
			activateProject(updated);
			setLocalProjects(await catalog.list(cloudUserId || undefined));
			const loaded = await loadBrowserSources(adapter);
			const current = loaded.flows.find((flow) => flow.path === flowPath);
			const parsed = FlowDocSchema.safeParse(current?.data);
			if (parsed.success && current) setDraft(current.text);
			setMessage(
				`网络恢复后完成安全同步：${Object.keys(sync.conflicts).length} 个冲突待处理；本地冲突版本保留。`,
			);
		} catch (error) {
			setMessage(
				error instanceof Error
					? `网络恢复自动同步停止：${error.message}；本地数据仍保留。`
					: '网络恢复自动同步失败；本地数据仍保留。',
			);
		} finally {
			setCloudBusy(false);
		}
	};
	useEffect(() => {
		const onOnline = (): void => {
			void autoSyncOnReconnect();
		};
		window.addEventListener('online', onOnline);
		return () => window.removeEventListener('online', onOnline);
	}, [activeProject, adapter, autoSyncOnReconnect, cloud, cloudBusy, draft, flowPath]);
	const resolveCloudConflict = async (
		path: string,
		choice: 'local' | 'remote' | 'merge',
	): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId || !activeProject.sync) return;
		const generation = projectGeneration.current.capture();
		try {
			if (!(await saveDraft())) throw new Error('当前 Flow 未通过校验；冲突版本未变更。');
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			const sync = await resolveProjectTextConflict(
				cloud,
				activeProject.cloudProjectId,
				adapter,
				activeProject.sync,
				path,
				choice,
				choice === 'merge' ? mergedConflictDrafts[path] : undefined,
			);
			if (!projectGeneration.current.isCurrent(generation)) return;
			const pendingMergeDrafts = { ...(activeProject.pendingMergeDrafts ?? {}) };
			if (choice === 'merge') delete pendingMergeDrafts[path];
			const updated = {
				...invalidateSyncedFlowDrafts(activeProject, activeProject.sync?.base ?? {}, sync.base),
				sync,
				pendingMergeDrafts,
				updatedAt: Date.now(),
			};
			await catalog.save(updated);
			if (!projectGeneration.current.isCurrent(generation)) return;
			activateProject(updated);
			setLocalProjects(await catalog.list(cloudUserId || undefined));
			if (choice === 'merge') setMergedConflictDrafts(pendingMergeDrafts);
			const loaded = await loadBrowserSources(adapter);
			const current = loaded.flows.find((flow) => flow.path === flowPath);
			const parsed = FlowDocSchema.safeParse(current?.data);
			if (parsed.success && current) setDraft(current.text);
			setMessage(
				choice === 'remote' ? `已接受云端版本：${path}` : `已将本地版本作为新修订推送：${path}`,
			);
		} catch (error) {
			setMessage(
				error instanceof Error
					? `冲突未解除：${error.message}；两个版本均保留。`
					: '冲突未解除；两个版本均保留。',
			);
		}
	};
	const loadCloudProjectTools = async (): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId) return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			const [members, snapshots] = await Promise.all([
				cloud.members(activeProject.cloudProjectId),
				cloud.snapshots(activeProject.cloudProjectId),
			]);
			if (!projectGeneration.current.isCurrent(generation)) return;
			setCloudMembers(members);
			setCloudSnapshots(snapshots);
			setMessage(`已读取 ${members.length} 位成员和 ${snapshots.length} 个快照。`);
		} catch (error) {
			setMessage(
				error instanceof Error ? `云端工具读取失败：${error.message}` : '云端工具读取失败。',
			);
		} finally {
			if (projectGeneration.current.isCurrent(generation)) setCloudBusy(false);
		}
	};
	const createCloudInvite = async (): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId) return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			const invite = await cloud.invite(activeProject.cloudProjectId, inviteRole);
			if (!projectGeneration.current.isCurrent(generation)) return;
			setInviteToken(invite.token);
			setMessage(`已创建 ${invite.role} 邀请；请把邀请码交给受邀成员。`);
		} catch (error) {
			setMessage(error instanceof Error ? `创建邀请失败：${error.message}` : '创建邀请失败。');
		} finally {
			if (projectGeneration.current.isCurrent(generation)) setCloudBusy(false);
		}
	};
	const acceptCloudInvite = async (): Promise<void> => {
		if (!cloud || !acceptInviteToken.trim()) return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			const member = await cloud.accept(acceptInviteToken.trim());
			if (!projectGeneration.current.isCurrent(generation)) return;
			setAcceptInviteToken('');
			setMessage(`已接受邀请，当前账号角色：${member.role}。`);
			if (activeProject?.cloudProjectId && activeProject.cloudUserId === cloudUserId)
				setCloudMembers(await cloud.members(activeProject.cloudProjectId));
			setCloudProjects(await cloud.projects());
		} catch (error) {
			setMessage(error instanceof Error ? `接受邀请失败：${error.message}` : '接受邀请失败。');
		} finally {
			if (projectGeneration.current.isCurrent(generation)) setCloudBusy(false);
		}
	};
	const removeCloudMember = async (userId: string): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId) return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			await cloud.removeMember(activeProject.cloudProjectId, userId);
			if (!projectGeneration.current.isCurrent(generation)) return;
			setCloudMembers(await cloud.members(activeProject.cloudProjectId));
			setMessage(`已移除成员 ${userId}。`);
		} catch (error) {
			setMessage(error instanceof Error ? `移除成员失败：${error.message}` : '移除成员失败。');
		} finally {
			if (projectGeneration.current.isCurrent(generation)) setCloudBusy(false);
		}
	};
	const createCloudSnapshot = async (): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId || !snapshotName.trim()) return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			await cloud.snapshot(activeProject.cloudProjectId, snapshotName.trim());
			if (!projectGeneration.current.isCurrent(generation)) return;
			setCloudSnapshots(await cloud.snapshots(activeProject.cloudProjectId));
			setSnapshotName('');
			setMessage('云端快照已创建。');
		} catch (error) {
			setMessage(error instanceof Error ? `创建快照失败：${error.message}` : '创建快照失败。');
		} finally {
			if (projectGeneration.current.isCurrent(generation)) setCloudBusy(false);
		}
	};
	const restoreCloudSnapshot = async (snapshot: Snapshot): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId || !activeProject.sync) return;
		if (
			!window.confirm(
				`将云端项目恢复到“${snapshot.name}”（快照 r${snapshot.revision}）。这会创建新的云端修订，并立即尝试安全拉取；本地编辑仍按冲突规则保留。继续？`,
			)
		)
			return;
		const generation = projectGeneration.current.capture();
		setCloudBusy(true);
		try {
			if (!(await saveDraft())) throw new Error('当前 Flow 未通过校验；快照未恢复。');
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			const restored = await cloud.restore(activeProject.cloudProjectId, snapshot.id);
			if (!projectGeneration.current.isCurrent(generation)) return;
			setCloudProjects((projects) =>
				projects.map((project) => (project.id === restored.id ? restored : project)),
			);
			try {
				const sync = await pullProjectText(
					cloud,
					activeProject.cloudProjectId,
					adapter,
					activeProject.sync,
				);
				const updated = {
					...invalidateSyncedFlowDrafts(activeProject, activeProject.sync?.base ?? {}, sync.base),
					sync,
					updatedAt: Date.now(),
				};
				await catalog.save(updated);
				activateProject(updated);
				setLocalProjects(await catalog.list(cloudUserId || undefined));
				const loaded = await loadBrowserSources(adapter);
				const current = loaded.flows.find((flow) => flow.path === flowPath);
				const parsed = FlowDocSchema.safeParse(current?.data);
				if (parsed.success && current) setDraft(current.text);
				setMessage(
					`云端已恢复并安全拉取；当前修订 r${restored.revision}，${Object.keys(sync.conflicts).length} 个本地冲突待处理。`,
				);
			} catch (error) {
				setMessage(
					error instanceof Error
						? `云端已恢复到新修订 r${restored.revision}，但本地拉取失败：${error.message}；本地数据未清除。`
						: `云端已恢复到新修订 r${restored.revision}，本地拉取失败；本地数据未清除。`,
				);
			}
		} catch (error) {
			setMessage(error instanceof Error ? `快照恢复失败：${error.message}` : '快照恢复失败。');
		} finally {
			if (projectGeneration.current.isCurrent(generation)) setCloudBusy(false);
		}
	};
	const refreshCloudEvents = async (): Promise<void> => {
		if (!cloud || !activeProject?.cloudProjectId) return;
		const generation = projectGeneration.current.capture();
		const controller = new AbortController();
		eventReplayController.current = controller;
		setCloudBusy(true);
		try {
			assertCloudIdentity(activeProject.cloudUserId, (await cloud.me()).id);
			const events = await readFiniteProjectEventReplay(cloud, activeProject.cloudProjectId, {
				signal: controller.signal,
			});
			if (!projectGeneration.current.isCurrent(generation)) return;
			setCloudEvents(events);
			setMessage('事件历史回放完成；此结果不是实时订阅。');
		} catch (error) {
			const detail = error instanceof Error ? error.message : '';
			setMessage(
				detail === 'EVENT_REPLAY_TIMEOUT'
					? '事件回放超时（15 秒）；可检查网络后重试。'
					: detail === 'EVENT_REPLAY_CANCELLED'
						? '事件回放已取消。'
						: `事件回放失败：${detail || '未知错误'}`,
			);
		} finally {
			if (eventReplayController.current === controller) eventReplayController.current = undefined;
			if (projectGeneration.current.isCurrent(generation)) setCloudBusy(false);
		}
	};
	const sendInterjection = (): void => {
		setAgent((state) => interjectAgent(state, interjection));
		setInterjection('');
	};
	const selectFlow = async (path: string): Promise<void> => {
		if (path === flowPath || !flowChoices.some((flow) => flow.path === path)) return;
		try {
			await persistPendingLocalDraft();
			const latest = activeProject
				? ((await catalog.list(cloudUserId || undefined)).find(
						(project) => project.id === activeProject.id,
					) ?? activeProject)
				: undefined;
			const loaded = await loadBrowserSources(adapter);
			const selected = loaded.flows.find((flow) => flow.path === path);
			if (!selected || !FlowDocSchema.safeParse(selected.data).success)
				throw new Error('所选 Flow 无效。');
			setFlowPath(path);
			setSelectedNodeId(null);
			setDraft(latest?.draftsByPath?.[path] ?? selected.text);
			setDraftPending(false);
			setDiagnostics([]);
			setMessage(`已切换到 Flow：${path}`);
		} catch (error) {
			setMessage(error instanceof Error ? error.message : '切换 Flow 失败');
		}
	};
	const canvasFlow = readFlowForCanvas(draft);

	return (
		<main className="shell">
			<header className="masthead">
				<div>
					<h1>把想法编排成可验证的 Flow</h1>
					<p className="subhead">离线优先的流程工作台：先看清，再写入。</p>
				</div>
				<div className={`connection ${apiBase ? 'configured' : ''}`}>
					<span />
					{apiBase ? '服务端已配置，等待登录' : '离线本地模式 / 未连接'}
				</div>
			</header>
			<nav className="toolbar" aria-label="工作台操作">
				<button onClick={() => setShowCreate((value) => !value)}>新建项目</button>
				<label className="lgdf-import">
					导入 LGDF{projectImportBusy ? '…' : ''}
					<input
						type="file"
						accept=".lgdf,application/zip"
						disabled={projectImportBusy}
						onChange={(event) => {
							void importProjectFile(event.currentTarget.files?.[0]);
							event.currentTarget.value = '';
						}}
					/>
				</label>
				{localProjects.length > 0 && (
					<label className="project-picker">
						当前本地项目
						<select
							aria-label="打开本地项目"
							value={activeProject?.id ?? ''}
							onChange={(event) => {
								const selected = localProjects.find((project) => project.id === event.target.value);
								if (selected) void reopenProject(selected);
							}}
						>
							{localProjects.map((project) => (
								<option key={project.id} value={project.id}>
									{project.name}
								</option>
							))}
						</select>
					</label>
				)}
				<span className="toolbar-note">
					{persistence === 'indexeddb' ? '本地目录已持久化' : '易失性回退：关闭页面将丢失目录'} ·
					未归属账户的旧本地项目仍在此设备共享
				</span>
				<button className="quiet" onClick={() => setAgent(startMockAgent())}>
					启动本地 agent
				</button>
				<span className="toolbar-note">
					默认 deterministic mock runner · 不调用网络 · 不执行代码
				</span>
			</nav>
			{showCreate && (
				<section className="panel create-panel" aria-label="项目创建">
					<div className="panel-title">
						<span>创建一个项目</span>
						<span className="tag">离线草稿</span>
					</div>
					<div className="mode-switch" role="group" aria-label="创建方式">
						<button
							aria-pressed={creationMode === 'quick'}
							className={creationMode === 'quick' ? 'selected' : 'quiet'}
							onClick={() => setCreationMode('quick')}
						>
							快速创建
						</button>
						<button
							aria-pressed={creationMode === 'questionnaire'}
							className={creationMode === 'questionnaire' ? 'selected' : 'quiet'}
							onClick={() => setCreationMode('questionnaire')}
						>
							AI 问卷创建
						</button>
					</div>
					{creationMode === 'quick' ? (
						<p className="muted">立即创建本地 LGDF 工程与可编辑起始 Flow，不触网。</p>
					) : (
						<div className="question-list">
							{questionnaire.map(([key, label, placeholder]) => (
								<label key={key}>
									{label}
									{key === 'language' ? (
										<select
											aria-label={label}
											value={answers[key] ?? ''}
											onChange={(event) =>
												setAnswers((current) => ({ ...current, [key]: event.target.value }))
											}
										>
											<option value="">TypeScript（默认）</option>
											{['Python', 'Go'].map((language) => (
												<option key={language} value={language}>
													{language}
												</option>
											))}
										</select>
									) : (
										<input
											value={answers[key] ?? ''}
											placeholder={placeholder}
											onChange={(event) =>
												setAnswers((current) => ({ ...current, [key]: event.target.value }))
											}
										/>
									)}
								</label>
							))}
							<p className="muted">
								当前只生成离线起始草稿，问卷回答不会发送到 AI provider；接入并配置 provider
								后再启用真实生成。
							</p>
						</div>
					)}
					<button onClick={() => void createProject()}>创建离线工程</button>
				</section>
			)}
			<section className="workbench-grid">
				<div className="panel editor-panel">
					<div className="panel-title">
						<span>Flow 文档</span>
						<div className="editor-mode-switch" role="group" aria-label="Flow 编辑方式">
							<button
								aria-pressed={editorMode === 'visual'}
								className={editorMode === 'visual' ? 'selected' : 'quiet'}
								onClick={() => setEditorMode('visual')}
							>
								画布
							</button>
							<button
								aria-pressed={editorMode === 'json'}
								className={editorMode === 'json' ? 'selected' : 'quiet'}
								onClick={() => setEditorMode('json')}
							>
								JSON
							</button>
						</div>
					</div>
					<FlowSelector
						choices={flowChoices}
						selectedPath={flowPath}
						onSelect={(path) => void selectFlow(path)}
					/>
					{canvasFlow ? (
						<div className="web-flow-canvas-wrap">
							<div className="web-flow-tools">
								<label>
									<span>添加步骤</span>
									<select
										aria-label="新增步骤类型"
										value={newStepKind}
										onChange={(event) => setNewStepKind(event.target.value as NodeKind)}
									>
										<option value="note">说明</option>
										<option value="return">返回文本</option>
										<option value="let">定义变量</option>
										<option value="assign">赋值</option>
										<option value="if">条件分支</option>
										<option value="while">循环</option>
										<option value="foreach">遍历</option>
									</select>
								</label>
								<button
									type="button"
									onClick={() => {
										const updated = addFlowRootStep(draft, newStepKind);
										if (updated === undefined) return;
										const nextFlow = readFlowForCanvas(updated);
										setDraft(updated);
										setDraftPending(true);
										setSelectedNodeId(nextFlow?.body.at(-1)?.id ?? null);
									}}
								>
									添加步骤
								</button>
							</div>
							<div className="web-flow-canvas">
								<FlowCanvas
									flow={canvasFlow}
									selectedId={selectedNodeId}
									onSelect={setSelectedNodeId}
									emptyMessage="当前 Flow 没有步骤。请从上方选择步骤类型并添加。"
									onReorder={(ids) => {
										const reordered = reorderFlowRoot(draft, ids);
										if (reordered !== undefined) {
											setDraft(reordered);
											setDraftPending(true);
										}
									}}
								/>
							</div>
						</div>
					) : (
						<div className="flow-structure-empty" role="status">
							<p>当前草稿不是有效 Flow，画布暂不可用。</p>
							<p>请在 JSON 模式修复后再继续编辑。</p>
						</div>
					)}
					{editorMode === 'visual' && canvasFlow && (
						<div className="web-flow-inspector">
							<div className="panel-title">步骤检查器</div>
							<FlowStructureEditor
								source={draft}
								selectedStepId={selectedNodeId}
								onDeleteStep={(id) => {
									const updated = removeFlowRootStep(draft, id);
									if (updated !== undefined) {
										setDraft(updated);
										setDraftPending(true);
										setSelectedNodeId(null);
									}
								}}
								onChange={(source) => {
									setDraft(source);
									setDraftPending(true);
								}}
							/>
						</div>
					)}
					{editorMode === 'json' && (
						<textarea
							aria-label="Flow JSON"
							value={draft}
							onChange={(event) => {
								setDraft(event.target.value);
								setDraftPending(true);
							}}
							spellCheck={false}
						/>
					)}
					<div className="actions">
						<button onClick={() => void saveDraft()}>校验并保存</button>
						<button onClick={() => void run()}>运行解释器</button>
						<button onClick={() => void preview()}>代码预览</button>
						<button className="quiet" onClick={() => void exportProject()}>
							导出 LGDF
						</button>
					</div>
					{diagnostics.length > 0 && <div className="notice error">{diagnostics.join('；')}</div>}
				</div>
				<div className="side">
					<div className="panel agent-panel">
						<div className="panel-title">
							<span>Agent 工作面板</span>
							<span className={`status ${agent.status}`}>
								{agent.status === 'running'
									? '运行中'
									: agent.status === 'stopped'
										? '已停止'
										: agent.status === 'complete'
											? '已完成'
											: '待命'}
							</span>
						</div>
						<div className="agent-stage">
							<strong>{agent.stage}</strong>
							<span>{agent.progress}%</span>
						</div>
						<div className="progress">
							<span style={{ width: `${agent.progress}%` }} />
						</div>
						<div className="timeline">
							{agent.events.slice(-4).map((event) => (
								<div className="timeline-row" key={event.id}>
									<span className="timeline-dot" />
									<div>
										<strong>{event.stage}</strong>
										<p>{event.detail}</p>
									</div>
								</div>
							))}
						</div>
						<div className="metric-row">
							<span>
								输入 token <b>{agent.metrics.inputTokens}</b>
							</span>
							<span>
								输出 token <b>{agent.metrics.outputTokens}</b>
							</span>
							<span>
								cache hit <b>{(agent.metrics.cacheHitRate * 100).toFixed(0)}%</b>
							</span>
						</div>
						<p className="muted">离线 mock 估算值，仅用于 UI 验证；不是 provider 实测用量。</p>
						<div className="interject">
							<input
								aria-label="插话"
								disabled={agent.status !== 'running'}
								placeholder="告诉 agent 下一步…"
								value={interjection}
								onChange={(event) => setInterjection(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === 'Enter') sendInterjection();
								}}
							/>
							<button
								className="quiet"
								disabled={agent.status !== 'running' || !interjection.trim()}
								onClick={sendInterjection}
							>
								插话
							</button>
						</div>
						<button
							className="stop"
							disabled={agent.status !== 'running'}
							onClick={() => {
								if (
									agent.status === 'running' &&
									window.confirm('停止本地 agent？当前草稿不会丢失。')
								)
									setAgent((state) => stopAgent(state));
							}}
						>
							停止 agent
						</button>
					</div>
					<div className="panel reverse-panel">
						<div className="panel-title">
							<span>代码 → Flow 候选</span>
							<span className="tag">手动确认</span>
						</div>
						<p className="muted">
							当前只识别空参数函数直接返回单行字符串字面量。其他语法不会猜测；不会自动修改工程。
						</p>
						<label>
							代码语言
							<select
								value={codeLanguage}
								onChange={(event) => setCodeLanguage(event.target.value)}
							>
								<option value="typescript">TypeScript</option>
								<option value="javascript">JavaScript</option>
								<option value="python">Python</option>
							</select>
						</label>
						<textarea
							className="code-input"
							aria-label="输入代码"
							value={code}
							onChange={(event) => setCode(event.target.value)}
							placeholder='function greeting() { return "hello"; }'
						/>{' '}
						<button onClick={() => setCandidate(generateFlowCandidate(code, codeLanguage))}>
							生成候选
						</button>
						{candidate && (
							<div className="candidate">
								<pre>{candidate.flow ? JSON.stringify(candidate.flow, null, 2) : '未生成候选'}</pre>
								{candidate.diagnostics.length > 0 && (
									<div className={candidate.status === 'unsupported' ? 'notice error' : 'notice'}>
										{candidate.diagnostics.join('；')}
									</div>
								)}
								{candidate.status === 'candidate' && (
									<button
										className="quiet"
										onClick={() => {
											setDraft(commitCandidateToDraft(candidate));
											setMessage('候选已写入草稿；仍需校验并保存。');
										}}
									>
										写入草稿
									</button>
								)}
							</div>
						)}
					</div>
					<div className="panel run-panel">
						<div className="panel-title">
							<span>解释器预览</span>
							<span className="tag">安全沙箱边界</span>
						</div>
						<label>
							task 输入
							<input value={input} onChange={(event) => setInput(event.target.value)} />
						</label>
						{result && (
							<pre>
								{JSON.stringify(
									{ outputs: result.outputs, steps: result.steps, error: result.error },
									null,
									2,
								)}
							</pre>
						)}
						{!result && <p className="muted">运行受限 IR，不会 eval 生成的 JavaScript。</p>}
					</div>
					<div className="panel cloud-panel">
						<div className="panel-title">
							<span>云端连接</span>
							<span className="tag">可选</span>
						</div>
						{cloud ? (
							<>
								<label>
									邮箱
									<input
										value={email}
										onChange={(event) => setEmail(event.target.value)}
										autoComplete="username"
									/>
								</label>
								<label>
									密码
									<input
										type="password"
										value={password}
										onChange={(event) => setPassword(event.target.value)}
										autoComplete="current-password"
									/>
								</label>
								<button onClick={() => void login()}>登录并读取项目</button>
								{token && (
									<>
										<label>
											云端项目
											<select
												value={selectedCloudProjectId}
												onChange={(event) => setSelectedCloudProjectId(event.target.value)}
											>
												<option value="">选择一个云端项目</option>
												{cloudProjects.map((item) => (
													<option key={item.id} value={item.id}>
														{item.name} · r{item.revision}
													</option>
												))}
											</select>
										</label>
										<div className="actions">
											<button
												className="quiet"
												disabled={!selectedCloudProjectId}
												onClick={() => void linkCloudProject()}
											>
												关联到当前本地项目
											</button>
											<button
												className="quiet"
												disabled={cloudBusy}
												onClick={async () => {
													if (!cloud) return;
													try {
														const project = await cloud.createProject(
															activeProject?.name ?? '新云端项目',
														);
														setCloudProjects(await cloud.projects());
														setSelectedCloudProjectId(project.id);
														setMessage(`已创建云端项目“${project.name}”；仍需显式关联并同步。`);
													} catch (error) {
														setMessage(
															error instanceof Error
																? `创建云端项目失败：${error.message}`
																: '创建云端项目失败',
														);
													}
												}}
											>
												创建云端项目
											</button>
										</div>
										<p className="muted">
											当前工程：{activeProject?.name ?? '未选择'}；关联云端：
											{activeProject?.cloudProjectId
												? (cloudProjects.find((item) => item.id === activeProject.cloudProjectId)
														?.name ?? activeProject.cloudProjectId)
												: '未关联'}
											。关联不会自动上传。
										</p>
										<div className="actions">
											<label>
												接受邀请码
												<input
													value={acceptInviteToken}
													onChange={(event) => setAcceptInviteToken(event.target.value)}
												/>
											</label>
											<button
												className="quiet"
												disabled={cloudBusy || !acceptInviteToken.trim()}
												onClick={() => void acceptCloudInvite()}
											>
												接受邀请
											</button>
										</div>
										{activeProject?.cloudProjectId && (
											<>
												<div className="actions">
													<button disabled={cloudBusy} onClick={() => void syncProject('pull')}>
														{cloudBusy ? '同步中…' : '拉取云端文本'}
													</button>
													<button
														disabled={cloudBusy}
														className="quiet"
														onClick={() => void syncProject('push')}
													>
														推送本地文本
													</button>
												</div>
												<p className="muted">
													{draftPending
														? '本地草稿正在自动保存…'
														: '草稿会自动保存到本地项目目录。'}{' '}
													{persistence === 'volatile'
														? '当前目录为易失性回退，关闭页面会丢失。'
														: ''}{' '}
													{hasCloudUnsyncedDraft
														? '当前 Flow 有云端未同步改动；恢复网络时会先拉取并按修订号检查冲突。'
														: ''}{' '}
													浏览器关闭提示受浏览器支持和策略限制。
												</p>
												<p className="muted">
													云端仅保存 Flow/UI/Page JSON 文本，不是完整 LGDF
													工程；registry、metadata、spec、二进制、模型资源及其他路径均保留在本地。
												</p>
												{activeProject.sync &&
													Object.keys(activeProject.sync.conflicts).length > 0 && (
														<div className="conflict-list" aria-label="待处理同步冲突">
															<strong>需要选择保留版本</strong>
															{Object.entries(activeProject.sync.conflicts).map(
																([path, remote]) => (
																	<div className="conflict-row" key={path}>
																		<code>{path}</code>
																		<div className="actions">
																			<button
																				className="quiet"
																				onClick={() => void resolveCloudConflict(path, 'local')}
																			>
																				保留本地并推送
																			</button>
																			<button
																				className="quiet"
																				disabled={remote.deleted}
																				onClick={() => void resolveCloudConflict(path, 'remote')}
																			>
																				接受云端版本
																			</button>
																		</div>
																		<label>
																			手动合并后的完整 JSON
																			<textarea
																				className="merge-input"
																				value={mergedConflictDrafts[path] ?? ''}
																				placeholder="粘贴完整合并结果；提交时检查 JSON 并按云端修订号写入"
																				onChange={(event) =>
																					setMergedConflictDrafts((drafts) => ({
																						...drafts,
																						[path]: event.target.value,
																					}))
																				}
																			/>
																			<button
																				className="quiet"
																				disabled={
																					cloudBusy ||
																					!mergedConflictDrafts[path]?.trim() ||
																					remote.deleted
																				}
																				onClick={() => void resolveCloudConflict(path, 'merge')}
																			>
																				提交合并版本
																			</button>
																		</label>
																		<small>
																			{remote.deleted
																				? '云端为删除修订；本地暂不支持安全删除，可保留本地并推送恢复。'
																				: `云端修订 r${remote.revision}；冲突期间未覆盖本地文件。`}
																		</small>
																	</div>
																),
															)}
														</div>
													)}
												{!!activeProject.sync?.skipped.length && (
													<p className="muted">
														未同步的本地资源：{activeProject.sync.skipped.join('、')}
													</p>
												)}
												<section className="cloud-tools" aria-label="云端协作工具">
													<div className="panel-title">
														<span>成员与邀请</span>
														<button
															className="quiet"
															disabled={cloudBusy}
															onClick={() => void loadCloudProjectTools()}
														>
															刷新成员/快照
														</button>
													</div>
													<div className="member-list">
														{cloudMembers.map((member) => (
															<div className="member-row" key={member.userId}>
																<span>
																	<code>{member.userId}</code> · {member.role}
																</span>
																<button
																	className="quiet"
																	disabled={cloudBusy || member.userId === cloudUserId}
																	onClick={() => void removeCloudMember(member.userId)}
																>
																	移除
																</button>
															</div>
														))}
													</div>
													<div className="actions">
														<label>
															邀请角色
															<select
																value={inviteRole}
																onChange={(event) =>
																	setInviteRole(event.target.value as 'editor' | 'viewer')
																}
															>
																<option value="editor">编辑者</option>
																<option value="viewer">只读</option>
															</select>
														</label>
														<button disabled={cloudBusy} onClick={() => void createCloudInvite()}>
															创建邀请
														</button>
													</div>
													{inviteToken && (
														<label>
															邀请码（交给受邀成员）
															<input
																readOnly
																value={inviteToken}
																onFocus={(event) => event.currentTarget.select()}
															/>
														</label>
													)}
													<div className="cloud-tools">
														<div className="panel-title">
															<span>快照与事件</span>
															<button
																className="quiet"
																disabled={cloudBusy && !eventReplayController.current}
																onClick={() =>
																	eventReplayController.current
																		? eventReplayController.current.abort()
																		: void refreshCloudEvents()
																}
															>
																{eventReplayController.current ? '取消回放' : '回放事件历史'}
															</button>
														</div>
														<p className="muted">事件接口返回有限历史回放并结束，不是实时订阅。</p>
														<div className="actions">
															<label>
																快照名称
																<input
																	value={snapshotName}
																	onChange={(event) => setSnapshotName(event.target.value)}
																/>
															</label>
															<button
																disabled={cloudBusy || !snapshotName.trim()}
																onClick={() => void createCloudSnapshot()}
															>
																创建快照
															</button>
														</div>
														<div className="snapshot-list">
															{cloudSnapshots.map((snapshot) => (
																<div className="member-row" key={snapshot.id}>
																	<span>
																		{snapshot.name} · r{snapshot.revision}
																	</span>
																	<button
																		className="quiet"
																		disabled={cloudBusy}
																		onClick={() => void restoreCloudSnapshot(snapshot)}
																	>
																		恢复快照
																	</button>
																</div>
															))}
														</div>
														{cloudEvents.length > 0 && (
															<ol className="event-list">
																{cloudEvents.slice(-20).map((event, index) => (
																	<li key={`${event.revision}-${event.path}-${index}`}>
																		r{event.revision} · {event.kind} · <code>{event.path}</code>
																	</li>
																))}
															</ol>
														)}
													</div>
												</section>
											</>
										)}
									</>
								)}
							</>
						) : (
							<p className="muted">
								未配置 VITE_API_BASE_URL，云端 provider 未配置，不会发出云请求。
							</p>
						)}
					</div>
				</div>
			</section>
			<footer>
				<span>{message}</span>
				<span>FlowQuanta Web MVP · 本地数据留在浏览器</span>
			</footer>
		</main>
	);
}
