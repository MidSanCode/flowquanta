import { CloudError, filePath, type CloudClient } from '@flowquanta/cloud-api';
import type { ProjectSyncState } from '../storage/project-catalog';
import type { ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { FlowDocSchema, PageDocSchema, UiDocSchema } from '@flowquanta/ir';
import { parseLgdfJson } from '@flowquanta/lgdf/format';

const emptyState = (): ProjectSyncState => ({ cursor: 0, base: {}, conflicts: {}, skipped: [] });

/** v1 sync is text-only. Keep binary/unknown resources local and report their paths. */
export function cloudTextPath(path: string): boolean {
	if (!/^assets\/(?:flow|ui|pages)\/.+\.json$/u.test(path)) return false;
	try {
		filePath(path);
		return true;
	} catch {
		return false;
	}
}

/** Sync cursors and bases belong to exactly one cloud project and account. */
export function syncStateForCloudLink(
	previous: ProjectSyncState | undefined,
	previousCloudProjectId: string | undefined,
	previousCloudUserId: string | undefined,
	nextCloudProjectId: string,
	nextCloudUserId: string,
): ProjectSyncState {
	if (
		previous &&
		previousCloudProjectId === nextCloudProjectId &&
		previousCloudUserId === nextCloudUserId
	)
		return previous;
	return emptyState();
}

export function assertCloudIdentity(
	expectedUserId: string | undefined,
	actualUserId: string,
): void {
	if (!expectedUserId || expectedUserId !== actualUserId)
		throw new CloudError(403, 'CLOUD_IDENTITY_MISMATCH');
}

async function localPaths(adapter: ProjectFileAdapter, dir = ''): Promise<string[]> {
	if (!adapter.list) return [];
	const paths: string[] = [];
	for (const entry of await adapter.list(dir)) {
		const path = dir ? `${dir}/${entry.name}` : entry.name;
		if (entry.isDirectory) paths.push(...(await localPaths(adapter, path)));
		else paths.push(path);
	}
	return paths;
}

async function readUtf8(
	adapter: ProjectFileAdapter,
	path: string,
): Promise<{ text?: string; unsupported?: true }> {
	let bytes: Uint8Array;
	try {
		bytes = await adapter.readBytes(path);
	} catch (error) {
		if (error instanceof Error && error.message.startsWith('文件不存在')) return {};
		throw error;
	}
	try {
		return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
	} catch (error) {
		if (error instanceof TypeError) return { unsupported: true }; // Invalid UTF-8 is unsupported by the text-only cloud path.
		throw error;
	}
}

/** Pull remote text without replacing edits made since the last accepted base. */
export async function pullProjectText(
	client: CloudClient,
	cloudProjectId: string,
	adapter: ProjectFileAdapter,
	previous: ProjectSyncState = emptyState(),
): Promise<ProjectSyncState> {
	const paths = await localPaths(adapter);
	const skipped = paths.filter((path) => !cloudTextPath(path));
	for (const path of paths.filter(cloudTextPath))
		if ((await readUtf8(adapter, path)).unsupported) skipped.push(path);
	const result = await client.sync(cloudProjectId, { since: previous.cursor, changes: [] });
	const next: ProjectSyncState = {
		cursor: result.revision,
		base: { ...previous.base },
		conflicts: { ...previous.conflicts },
		skipped,
	};
	for (const remote of result.files) {
		if (!cloudTextPath(remote.path)) {
			next.skipped.push(remote.path);
			continue;
		}
		const localResult = await readUtf8(adapter, remote.path);
		if (localResult.unsupported) {
			next.skipped.push(remote.path);
			continue;
		}
		const local = localResult.text;
		const base = previous.base[remote.path];
		const remoteText = remote.deleted ? undefined : remote.content;
		const hasLocalEdit =
			local !== undefined && local !== (base?.deleted ? undefined : base?.content);
		if (hasLocalEdit && local !== remoteText) {
			next.conflicts[remote.path] = { ...remote };
			continue;
		}
		if (remoteText !== undefined && local !== remoteText)
			await adapter.writeText(remote.path, remoteText);
		if (remoteText === undefined && local !== undefined && !hasLocalEdit) {
			// v1 adapter has no delete primitive; retain the bytes and require an explicit resolution.
			next.conflicts[remote.path] = { ...remote };
			continue;
		}
		next.base[remote.path] = { ...remote };
		delete next.conflicts[remote.path];
	}
	next.skipped = [...new Set(next.skipped)].sort();
	return next;
}

/** Push only whitelisted UTF-8 files changed from the accepted base. */
export async function pushProjectText(
	client: CloudClient,
	cloudProjectId: string,
	adapter: ProjectFileAdapter,
	previous: ProjectSyncState = emptyState(),
): Promise<ProjectSyncState> {
	const paths = await localPaths(adapter);
	const skipped = paths.filter((path) => !cloudTextPath(path));
	const changes = [];
	for (const path of paths.filter(cloudTextPath)) {
		if (previous.conflicts[path]) continue;
		const local = await readUtf8(adapter, path);
		if (local.unsupported) {
			skipped.push(path);
			continue;
		}
		const content = local.text;
		if (content === undefined || content === previous.base[path]?.content) continue;
		changes.push({ path, content, baseRevision: previous.base[path]?.revision ?? 0 });
	}
	if (!changes.length) return { ...previous, skipped: [...new Set(skipped)].sort() };
	const result = await client.sync(cloudProjectId, { since: previous.cursor, changes });
	const sent = new Set(changes.map((change) => change.path));
	const next: ProjectSyncState = {
		cursor: result.revision,
		base: { ...previous.base },
		conflicts: { ...previous.conflicts },
		skipped: [...new Set(skipped)].sort(),
	};
	for (const remote of result.files) {
		if (!cloudTextPath(remote.path)) {
			next.skipped.push(remote.path);
			continue;
		}
		if (sent.has(remote.path)) {
			if (result.conflicts.includes(remote.path)) next.conflicts[remote.path] = { ...remote };
			else if (result.conflicts.length === 0) next.base[remote.path] = { ...remote };
			// The server rejects the entire batch on any conflict. Keep every other local edit dirty.
			continue;
		}
		const localResult = await readUtf8(adapter, remote.path);
		if (localResult.unsupported) {
			next.skipped.push(remote.path);
			continue;
		}
		const local = localResult.text;
		const base = previous.base[remote.path];
		const remoteText = remote.deleted ? undefined : remote.content;
		if (remote.deleted && local !== undefined) {
			next.conflicts[remote.path] = { ...remote };
		} else if (
			local !== undefined &&
			local !== (base?.deleted ? undefined : base?.content) &&
			local !== remoteText
		) {
			next.conflicts[remote.path] = { ...remote };
		} else {
			if (remoteText !== undefined && local !== remoteText)
				await adapter.writeText(remote.path, remoteText);
			next.base[remote.path] = { ...remote };
			delete next.conflicts[remote.path];
		}
	}
	for (const path of result.conflicts) {
		if (!sent.has(path)) continue;
		if (!next.conflicts[path]) {
			const remote = result.files.find((file) => file.path === path);
			if (remote) next.conflicts[path] = { ...remote };
		}
	}
	next.skipped = [...new Set(next.skipped)].sort();
	return next;
}

/** User-selected resolution; local choice is an explicit revision-checked write. */
export async function resolveProjectTextConflict(
	client: CloudClient,
	cloudProjectId: string,
	adapter: ProjectFileAdapter,
	previous: ProjectSyncState,
	path: string,
	choice: 'local' | 'remote' | 'merge',
	mergedContent?: string,
): Promise<ProjectSyncState> {
	if (!cloudTextPath(path)) throw new CloudError(400, 'UNSUPPORTED_SYNC_PATH');
	const remote = previous.conflicts[path];
	if (!remote) throw new CloudError(409, 'NO_CONFLICT');
	const next: ProjectSyncState = {
		...previous,
		base: { ...previous.base },
		conflicts: { ...previous.conflicts },
	};
	if (choice === 'remote') {
		if (remote.deleted) throw new CloudError(409, 'LOCAL_DELETE_NOT_SUPPORTED');
		await adapter.writeText(path, remote.content);
		next.base[path] = { ...remote };
		delete next.conflicts[path];
		return next;
	}
	let local: string;
	if (choice === 'merge') {
		if (typeof mergedContent !== 'string') throw new CloudError(400, 'MERGED_CONTENT_REQUIRED');
		try {
			JSON.parse(mergedContent) as unknown;
		} catch {
			throw new CloudError(400, 'MERGED_CONTENT_INVALID_JSON');
		}
		const apiValue = parseLgdfJson<unknown>(mergedContent);
		const valid = path.startsWith('assets/flow/')
			? FlowDocSchema.safeParse(apiValue).success
			: path.startsWith('assets/ui/')
				? UiDocSchema.safeParse(apiValue).success
				: path.startsWith('assets/pages/') && PageDocSchema.safeParse(apiValue).success;
		if (!valid) throw new CloudError(400, 'MERGED_CONTENT_INVALID_RESOURCE');
		local = mergedContent;
	} else {
		const localResult = await readUtf8(adapter, path);
		if (localResult.text === undefined)
			throw new CloudError(
				409,
				localResult.unsupported ? 'UNSUPPORTED_LOCAL_ENCODING' : 'LOCAL_FILE_MISSING',
			);
		local = localResult.text;
	}
	const result = await client.sync(cloudProjectId, {
		since: previous.cursor,
		changes: [{ path, content: local, baseRevision: remote.revision }],
	});
	next.cursor = result.revision;
	const accepted = result.files.find((file) => file.path === path);
	if (result.conflicts.includes(path) || !accepted) {
		if (accepted) next.conflicts[path] = { ...accepted };
		throw new CloudError(409, 'REVISION_MISMATCH');
	}
	next.base[path] = { ...accepted };
	delete next.conflicts[path];
	if (choice === 'merge') await adapter.writeText(path, local);
	return next;
}

export { emptyState as emptyProjectSyncState };
