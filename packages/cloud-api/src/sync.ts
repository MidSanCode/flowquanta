import { filePath, type Change, type ProjectFile, type SyncResult } from './contract.js';
import type { MockCloudClient } from './mock.js';
/** The project adapter owns real path confinement and LGDF validation/registration. */
export interface LocalFiles {
	read(path: string): Promise<string | undefined>;
	apply(files: readonly ProjectFile[]): Promise<void>;
}
export interface SyncEngine {
	pull(): Promise<SyncResult>;
	push(paths: readonly string[]): Promise<SyncResult>;
	resolveConflict(path: string, choice: 'local' | 'remote'): Promise<void>;
}
const empty = (): SyncResult => ({ revision: 0, files: [], conflicts: [] });
export class LocalOnlySync implements SyncEngine {
	async pull() {
		return empty();
	}
	async push(_paths: readonly string[]) {
		return empty();
	}
	async resolveConflict(_path: string, _choice: 'local' | 'remote') {}
}
/** Serial, in-memory text bridge. Conflicts survive cursor advancement until explicitly resolved. */
export class MockCloudSync implements SyncEngine {
	private cursor = 0;
	private base = new Map<string, ProjectFile>();
	private pending = new Map<string, ProjectFile>();
	private busy = false;
	constructor(
		private client: MockCloudClient,
		private id: string,
		private local: LocalFiles,
	) {}
	private async lock<T>(fn: () => Promise<T>) {
		if (this.busy) throw Error('SYNC_BUSY');
		this.busy = true;
		try {
			return await fn();
		} finally {
			this.busy = false;
		}
	}
	pull() {
		return this.push([]);
	}
	push(paths: readonly string[]) {
		return this.lock(async () => {
			const changes: Change[] = [];
			for (const p of paths) {
				const path = filePath(p);
				if (this.pending.has(path)) throw Error('UNRESOLVED_CONFLICT');
				const value = await this.local.read(path);
				const prev = this.base.get(path);
				if (value === (prev?.deleted ? undefined : prev?.content)) continue;
				changes.push({
					path,
					content: value ?? '',
					baseRevision: prev?.revision ?? 0,
					...(value === undefined ? { deleted: true } : {}),
				});
			}
			const result = await this.client.sync(this.id, { since: this.cursor, changes });
			const next = new Map(this.pending),
				apply: ProjectFile[] = [],
				accepted: ProjectFile[] = [];
			for (const f of result.files) {
				const path = filePath(f.path);
				const value = await this.local.read(path),
					prev = this.base.get(path);
				const remote = f.deleted ? undefined : f.content;
				if (
					next.has(path) ||
					result.conflicts.includes(path) ||
					(value !== remote && value !== (prev?.deleted ? undefined : prev?.content))
				) {
					next.set(path, { ...f });
					continue;
				}
				if (value !== remote) apply.push({ ...f });
				accepted.push({ ...f });
			}
			if (apply.length) await this.local.apply(apply);
			for (const f of accepted) this.base.set(f.path, f);
			this.cursor = result.revision;
			this.pending = next;
			return { ...result, conflicts: [...next.keys()] };
		});
	}
	resolveConflict(path: string, choice: 'local' | 'remote') {
		return this.lock(async () => {
			const f = this.pending.get(filePath(path));
			if (!f) throw Error('NO_CONFLICT');
			if (choice === 'remote') await this.local.apply([{ ...f }]);
			this.base.set(path, f);
			this.pending.delete(path);
		});
	}
}
