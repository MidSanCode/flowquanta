import type { LocalProjectRecord, ProjectSyncState } from '../storage/project-catalog';
import { serializeLgdfJsonText } from '@flowquanta/lgdf/format';

type LoadedFlow = { path: string; text: string };
const MAX_RECOVERABLE_FLOW_DRAFTS = 32;

/** Restore the last selected valid Flow and only use legacy draftText when its
 * original (unkeyed) first-Flow ownership is still unambiguous. */
export function restoreFlowDraft(
	project: LocalProjectRecord,
	flows: LoadedFlow[],
): { path: string; text: string } | undefined {
	const flow = flows.find((item) => item.path === project.activeFlowPath) ?? flows[0];
	if (!flow) return undefined;
	const { path, text } = flow;
	const keyed = project.draftsByPath?.[path];
	const legacy = !project.activeFlowPath && path === flows[0]?.path ? project.draftText : undefined;
	return { path, text: keyed ?? legacy ?? text };
}

/** Compare JSON drafts without coercing numeric tokens through JavaScript Number. */
export function flowDraftMatchesBase(draft: string, base: string): boolean {
	try {
		return serializeLgdfJsonText(draft) === serializeLgdfJsonText(base);
	} catch {
		return false;
	}
}

export function saveFlowDraft(
	project: LocalProjectRecord,
	path: string,
	text: string,
): LocalProjectRecord {
	const drafts = { ...(project.draftsByPath ?? {}) };
	// Re-insert the active key so the cap retains the most recently edited paths.
	delete drafts[path];
	drafts[path] = text;
	for (const stalePath of Object.keys(drafts).slice(0, -MAX_RECOVERABLE_FLOW_DRAFTS))
		delete drafts[stalePath];
	return {
		...project,
		activeFlowPath: path,
		draftsByPath: drafts,
		// Retain for older app versions; new code treats this as a legacy first-Flow value.
		draftText: text,
	};
}

/** When sync accepts remote file revisions, discard only buffers whose backing
 * resource changed. Conflict/local buffers remain recoverable. */
export function invalidateSyncedFlowDrafts(
	project: LocalProjectRecord,
	previousBase: ProjectSyncState['base'],
	nextBase: ProjectSyncState['base'],
): LocalProjectRecord {
	const drafts = { ...(project.draftsByPath ?? {}) };
	for (const [path, next] of Object.entries(nextBase)) {
		if (!path.startsWith('assets/flow/')) continue;
		const previous = previousBase[path];
		if (!previous || previous.content !== next.content || previous.deleted !== next.deleted)
			delete drafts[path];
	}
	return { ...project, draftsByPath: drafts };
}
