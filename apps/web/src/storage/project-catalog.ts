import type { ProjectFile } from '@flowquanta/cloud-api';

export type ProjectSyncState = {
	cursor: number;
	base: Record<string, ProjectFile>;
	conflicts: Record<string, ProjectFile>;
	skipped: string[];
};
export type LocalProjectRecord = {
	id: string;
	name: string;
	updatedAt: number;
	cloudProjectId?: string;
	cloudUserId?: string;
	/** Account owner for local-only records created while logged in. */
	localOwnerUserId?: string;
	sync?: ProjectSyncState;
	/** Last editor buffer, including invalid/incomplete JSON, autosaved outside LGDF files. */
	draftText?: string;
	/** Per-Flow recoverable editor buffers, including invalid/incomplete JSON. */
	draftsByPath?: Record<string, string>;
	/** Last selected Flow resource path. */
	activeFlowPath?: string;
	/** Incomplete conflict merges, keyed by LGDF resource path and scoped to this project. */
	pendingMergeDrafts?: Record<string, string>;
};
export type PersistenceMode = 'indexeddb' | 'volatile';

const volatileCatalogs = new Map<string, Map<string, LocalProjectRecord>>();

/** Catalog metadata is durable when IndexedDB works; fallback is explicitly volatile. */
export class ProjectCatalog {
	private dbPromise?: Promise<IDBDatabase>;
	private mode: PersistenceMode = 'volatile';
	private failed = false;
	private readonly fallback: Map<string, LocalProjectRecord>;

	constructor(private readonly databaseName = 'flowquanta-web-catalog') {
		let records = volatileCatalogs.get(databaseName);
		if (!records) {
			records = new Map();
			volatileCatalogs.set(databaseName, records);
		}
		this.fallback = records;
	}

	get persistence(): PersistenceMode {
		return this.mode;
	}

	private db(): Promise<IDBDatabase> {
		if (!('indexedDB' in globalThis)) return Promise.reject(new Error('IndexedDB unavailable'));
		return (this.dbPromise ??= new Promise((resolve, reject) => {
			const request = indexedDB.open(this.databaseName, 1);
			request.onupgradeneeded = () =>
				request.result.createObjectStore('projects', { keyPath: 'id' });
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error ?? new Error('IndexedDB catalog open failed'));
			request.onblocked = () => reject(new Error('IndexedDB catalog blocked'));
		}));
	}

	private async withDb<T>(
		operation: (store: IDBObjectStore) => Promise<T>,
		fallback: () => T,
	): Promise<T> {
		if (this.failed) return fallback();
		try {
			const db = await this.db();
			const value = await operation(
				db.transaction('projects', 'readwrite').objectStore('projects'),
			);
			this.mode = 'indexeddb';
			return value;
		} catch {
			this.failed = true;
			this.mode = 'volatile';
			return fallback();
		}
	}

	async list(cloudUserId?: string): Promise<LocalProjectRecord[]> {
		const records = await this.withDb(
			(store) =>
				new Promise((resolve, reject) => {
					const request = store.getAll();
					request.onsuccess = () => resolve(request.result as LocalProjectRecord[]);
					request.onerror = () =>
						reject(request.error ?? new Error('IndexedDB catalog read failed'));
				}),
			() => [...this.fallback.values()],
		);
		return records
			.filter(
				(record) =>
					(!record.cloudUserId || record.cloudUserId === cloudUserId) &&
					(!record.localOwnerUserId || record.localOwnerUserId === cloudUserId),
			)
			.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	async save(project: LocalProjectRecord): Promise<void> {
		await this.withDb(
			(store) =>
				new Promise<void>((resolve, reject) => {
					const request = store.put(project);
					request.onsuccess = () => resolve();
					request.onerror = () =>
						reject(request.error ?? new Error('IndexedDB catalog write failed'));
				}),
			() => {
				this.fallback.set(project.id, { ...project });
			},
		);
	}
}
