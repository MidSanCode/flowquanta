import type { ProjectFileAdapter } from '@flowquanta/lgdf/browser';

function safePath(path: string): string {
	if (path === '') return path;
	if (
		path.startsWith('/') ||
		/[\\:]/u.test(path) ||
		path.split('/').some((part) => !part || part === '.' || part === '..')
	)
		throw new Error('工程路径必须是安全的相对路径');
	return path;
}

export class MemoryProjectAdapter implements ProjectFileAdapter {
	private readonly files = new Map<string, Uint8Array>();
	async readBytes(path: string): Promise<Uint8Array> {
		const value = this.files.get(safePath(path));
		if (!value) throw new Error(`文件不存在：${path}`);
		return value.slice();
	}
	async readText(path: string): Promise<string> {
		return new TextDecoder('utf-8', { fatal: true }).decode(await this.readBytes(path));
	}
	async writeBytes(path: string, content: Uint8Array): Promise<void> {
		this.files.set(safePath(path), content.slice());
	}
	async writeText(path: string, content: string): Promise<void> {
		await this.writeBytes(path, new TextEncoder().encode(content));
	}
	async mkdir(path: string): Promise<void> {
		safePath(path);
	}
	async dispose(): Promise<void> {
		this.files.clear();
	}
	async remove(path: string): Promise<void> {
		const key = safePath(path);
		for (const file of this.files.keys())
			if (file === key || file.startsWith(`${key}/`)) this.files.delete(file);
	}
	async move(from: string, to: string): Promise<void> {
		const source = safePath(from);
		const destination = safePath(to);
		const bytes = await this.readBytes(source);
		await this.writeBytes(destination, bytes);
		this.files.delete(source);
	}
	async list(path: string): Promise<{ name: string; isDirectory: boolean }[]> {
		const prefix = safePath(path) ? `${safePath(path)}/` : '';
		const entries = new Map<string, boolean>();
		for (const key of this.files.keys()) {
			if (!key.startsWith(prefix)) continue;
			const rest = key.slice(prefix.length);
			const [name, ...tail] = rest.split('/');
			if (name) entries.set(name, tail.length > 0);
		}
		return [...entries]
			.map(([name, isDirectory]) => ({ name, isDirectory }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}
}

/** IndexedDB-backed adapter with an in-memory fallback for non-browser tests. */
export class IndexedDbProjectAdapter implements ProjectFileAdapter {
	private readonly fallback = new MemoryProjectAdapter();
	private dbPromise: Promise<IDBDatabase> | undefined;
	constructor(private readonly databaseName = 'flowquanta-web') {}
	private db(): Promise<IDBDatabase> {
		if (!('indexedDB' in globalThis)) return Promise.reject(new Error('IndexedDB unavailable'));
		return (this.dbPromise ??= new Promise((resolve, reject) => {
			const request = indexedDB.open(this.databaseName, 1);
			request.onupgradeneeded = () => request.result.createObjectStore('files');
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
		}));
	}
	private async withFallback<T>(
		action: (db: IDBDatabase) => Promise<T>,
		fallback: () => Promise<T>,
	): Promise<T> {
		try {
			return await action(await this.db());
		} catch (error) {
			if (error instanceof Error && error.message === 'IndexedDB unavailable') return fallback();
			throw error;
		}
	}
	async readBytes(path: string): Promise<Uint8Array> {
		safePath(path);
		return this.withFallback(
			(db) =>
				new Promise((resolve, reject) => {
					const request = db.transaction('files', 'readonly').objectStore('files').get(path);
					request.onsuccess = () =>
						request.result
							? resolve(new Uint8Array(request.result as ArrayBuffer))
							: reject(new Error(`文件不存在：${path}`));
					request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'));
				}),
			() => this.fallback.readBytes(path),
		);
	}
	async readText(path: string): Promise<string> {
		return new TextDecoder('utf-8', { fatal: true }).decode(await this.readBytes(path));
	}
	async writeBytes(path: string, content: Uint8Array): Promise<void> {
		safePath(path);
		await this.withFallback(
			(db) =>
				new Promise<void>((resolve, reject) => {
					const request = db
						.transaction('files', 'readwrite')
						.objectStore('files')
						.put(content.slice().buffer, path);
					request.onsuccess = () => resolve();
					request.onerror = () => reject(request.error ?? new Error('IndexedDB write failed'));
				}),
			() => this.fallback.writeBytes(path, content),
		);
	}
	async writeText(path: string, content: string): Promise<void> {
		await this.writeBytes(path, new TextEncoder().encode(content));
	}
	async mkdir(path: string): Promise<void> {
		safePath(path);
	}
	async dispose(): Promise<void> {
		const db = await this.dbPromise?.catch(() => undefined);
		db?.close();
		this.dbPromise = undefined;
		if (!('indexedDB' in globalThis)) {
			await this.fallback.dispose();
			return;
		}
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.deleteDatabase(this.databaseName);
			request.onsuccess = () => resolve();
			request.onerror = () =>
				reject(request.error ?? new Error('IndexedDB project cleanup failed'));
			request.onblocked = () => reject(new Error('IndexedDB project cleanup blocked'));
		});
	}
	async remove(path: string): Promise<void> {
		const key = safePath(path);
		await this.withFallback(
			(db) =>
				new Promise<void>((resolve, reject) => {
					const tx = db.transaction('files', 'readwrite');
					const store = tx.objectStore('files');
					const request = store.getAllKeys();
					request.onsuccess = () => {
						for (const item of request.result as string[])
							if (item === key || item.startsWith(`${key}/`)) store.delete(item);
					};
					tx.oncomplete = () => resolve();
					tx.onerror = () => reject(tx.error ?? new Error('IndexedDB remove failed'));
					request.onerror = () =>
						reject(request.error ?? new Error('IndexedDB remove list failed'));
				}),
			() => this.fallback.remove(key),
		);
	}
	async move(from: string, to: string): Promise<void> {
		const source = safePath(from);
		const destination = safePath(to);
		await this.withFallback(
			(db) =>
				new Promise<void>((resolve, reject) => {
					const tx = db.transaction('files', 'readwrite');
					const store = tx.objectStore('files');
					const get = store.get(source);
					get.onsuccess = () => {
						if (!get.result) {
							tx.abort();
							reject(new Error(`文件不存在：${source}`));
							return;
						}
						store.put(get.result, destination);
						store.delete(source);
					};
					get.onerror = () => reject(get.error ?? new Error('IndexedDB move read failed'));
					tx.oncomplete = () => resolve();
					tx.onerror = () => reject(tx.error ?? new Error('IndexedDB move failed'));
				}),
			async () => this.fallback.move(source, destination),
		);
	}
	async list(path: string): Promise<{ name: string; isDirectory: boolean }[]> {
		safePath(path);
		return this.withFallback(
			(db) =>
				new Promise((resolve, reject) => {
					const request = db.transaction('files', 'readonly').objectStore('files').getAllKeys();
					request.onsuccess = () => {
						const prefix = path ? `${path}/` : '';
						const entries = new Map<string, boolean>();
						for (const key of request.result as string[]) {
							if (!key.startsWith(prefix)) continue;
							const [name, ...tail] = key.slice(prefix.length).split('/');
							if (name) entries.set(name, tail.length > 0);
						}
						resolve(
							[...entries]
								.map(([name, isDirectory]) => ({ name, isDirectory }))
								.sort((a, b) => a.name.localeCompare(b.name)),
						);
					};
					request.onerror = () => reject(request.error ?? new Error('IndexedDB list failed'));
				}),
			() => this.fallback.list(path),
		);
	}
}

export function createWorkspaceAdapter(name = 'flowquanta-web'): IndexedDbProjectAdapter {
	return new IndexedDbProjectAdapter(name);
}
