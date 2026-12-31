import { importBrowserProject, type ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { FlowDocSchema } from '@flowquanta/ir';
import { loadBrowserSources } from '@flowquanta/lgdf/browser';
import { ProjectCatalog, type LocalProjectRecord } from '../storage/project-catalog';
import { MemoryProjectAdapter } from '../storage/idb-adapter';
import { projectSlug } from './flow-workbench';

export type ProjectCatalogPort = Pick<ProjectCatalog, 'list' | 'save'>;
export type LocalAdapterFactory = (
	projectId: string,
) => ProjectFileAdapter & { dispose?: () => Promise<void> };
export type ImportedLocalProject = {
	record: LocalProjectRecord;
	adapter: ProjectFileAdapter;
	flowPath: string;
	flows: { path: string; name: string }[];
	draft: string;
	infoName: string;
	defaultTarget?: string;
};

/** Validate an archive in memory before creating an isolated adapter or catalog row. */
export async function importLocalLgdfProject(
	bytes: Uint8Array,
	catalog: ProjectCatalogPort,
	createAdapter: LocalAdapterFactory,
	idSuffix: () => string = () =>
		globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2),
	localOwnerUserId?: string,
): Promise<ImportedLocalProject> {
	const staged = new MemoryProjectAdapter();
	const info = await importBrowserProject(bytes, staged);
	const stagedSources = await loadBrowserSources(staged);
	if (
		stagedSources.flows.length === 0 ||
		stagedSources.flows.some((flow) => !FlowDocSchema.safeParse(flow.data).success)
	)
		throw new Error('LGDF_ARCHIVE_HAS_NO_VALID_FLOW');

	const id = `flowquanta-import-${projectSlug(info.name)}-${idSuffix()}`;
	if ((await catalog.list()).some((project) => project.id === id))
		throw new Error('PROJECT_ID_ALREADY_EXISTS');
	const adapter = createAdapter(id);
	if (adapter.list && (await adapter.list('')).length > 0)
		throw new Error('PROJECT_STORAGE_ALREADY_EXISTS');
	try {
		const importedInfo = await importBrowserProject(bytes, adapter);
		const sources = await loadBrowserSources(adapter);
		const flow = sources.flows[0];
		const parsed = FlowDocSchema.safeParse(flow?.data);
		if (!flow || !parsed.success) throw new Error('LGDF_IMPORT_REOPEN_VALIDATION_FAILED');
		const flows = sources.flows.map(({ path, data }) => ({
			path,
			name:
				typeof data === 'object' && data !== null && 'name' in data && typeof data.name === 'string'
					? data.name
					: (path.split('/').at(-1) ?? path),
		}));
		const record: LocalProjectRecord = {
			id,
			name: importedInfo.name,
			updatedAt: Date.now(),
			...(localOwnerUserId ? { localOwnerUserId } : {}),
		};
		await catalog.save(record);
		return {
			record,
			adapter,
			flowPath: flow.path,
			flows,
			draft: flow.text,
			infoName: importedInfo.name,
			...(sources.config.defaultTarget ? { defaultTarget: sources.config.defaultTarget } : {}),
		};
	} catch (error) {
		await adapter.dispose?.().catch(() => undefined);
		throw error;
	}
}
