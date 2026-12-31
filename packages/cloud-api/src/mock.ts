import {
	CloudError,
	contentHash,
	filePath,
	type Change,
	type CloudClient,
	type Invite,
	type Member,
	type Project,
	type ProjectFile,
	type Snapshot,
	type SyncRequest,
	type SyncResult,
	type Event,
} from './contract.js';
type Data = {
	info: Project;
	members: Map<string, Member>;
	files: Map<string, ProjectFile>;
	snapshots: Map<string, { info: Snapshot; files: Map<string, ProjectFile> }>;
	invites: Map<string, Invite>;
	events: Event[];
};
function missing(): never {
	throw new CloudError(404, 'NOT_FOUND');
}
function denied(): never {
	throw new CloudError(403, 'FORBIDDEN');
}
function current(data: Data, path: string) {
	return data.files.get(path)?.revision ?? 0;
}
/** In-memory fixture, not an authentication backend. `as` shares the same fixture. */
export class MockCloudClient implements CloudClient {
	constructor(
		private userId = 'owner',
		private store = new Map<string, Data>(),
	) {}
	as(userId: string) {
		return new MockCloudClient(userId, this.store);
	}
	async me() {
		return { id: this.userId, name: this.userId };
	}
	async login(email: string, password: string) {
		if (!email || !password) throw new CloudError(401, 'UNAUTHENTICATED');
		return { accessToken: 'mock-only', refreshToken: 'mock-refresh', user: await this.me() };
	}
	async refresh(refreshToken: string) {
		if (refreshToken !== 'mock-refresh') throw new CloudError(401, 'UNAUTHENTICATED');
		return this.login(this.userId, refreshToken);
	}
	private data(id: string, need: 'read' | 'write' | 'owner' = 'read') {
		const d = this.store.get(id) ?? missing(),
			role = d.members.get(this.userId)?.role;
		if (!role || (need === 'owner' && role !== 'owner') || (need === 'write' && role === 'viewer'))
			denied();
		return d;
	}
	async projects() {
		return Array.from(this.store.values())
			.filter((d) => d.members.has(this.userId))
			.map((d) => ({ ...d.info }));
	}
	async createProject(name: string) {
		const id = crypto.randomUUID(),
			info = { name, id, revision: 0 };
		this.store.set(id, {
			info,
			members: new Map([[this.userId, { userId: this.userId, role: 'owner' }]]),
			files: new Map(),
			snapshots: new Map(),
			invites: new Map(),
			events: [],
		});
		return { ...info };
	}
	async getProject(id: string) {
		return { ...this.data(id).info };
	}
	async deleteProject(id: string) {
		this.data(id, 'owner');
		this.store.delete(id);
	}
	async members(id: string) {
		return [...this.data(id).members.values()].map((m) => ({ ...m }));
	}
	async addMember(id: string, userId: string, role: Invite['role']) {
		const d = this.data(id, 'owner');
		if (d.members.get(userId)?.role === 'owner' || !['editor', 'viewer'].includes(role)) denied();
		const member = { userId, role };
		d.members.set(userId, member);
		return { ...member };
	}
	async removeMember(id: string, userId: string) {
		const d = this.data(id, 'owner');
		if (d.members.get(userId)?.role === 'owner') denied();
		if (!d.members.delete(userId)) missing();
	}
	async invite(id: string, role: Invite['role']) {
		const d = this.data(id, 'owner');
		if (!['viewer', 'editor'].includes(role)) denied();
		const invite = { role, token: crypto.randomUUID() };
		d.invites.set(invite.token, invite);
		return { ...invite };
	}
	async accept(token: string) {
		for (const d of this.store.values()) {
			const i = d.invites.get(token);
			if (!i) continue;
			if (d.members.has(this.userId)) throw new CloudError(409, 'ALREADY_MEMBER');
			const member = { userId: this.userId, role: i.role };
			d.members.set(this.userId, member);
			d.invites.delete(token);
			return { ...member };
		}
		return missing();
	}
	async files(id: string) {
		return [...this.data(id).files.values()].map((f) => ({ ...f }));
	}
	async putFile(id: string, file: Change) {
		const path = file.path;
		const result = await this.sync(id, { since: 0, changes: [file] });
		if (result.conflicts.length) throw new CloudError(412, 'REVISION_MISMATCH');
		return result.files.find((f) => f.path === path) ?? missing();
	}
	async sync(id: string, { since, changes }: SyncRequest): Promise<SyncResult> {
		const staged = changes.map((c) => ({
			...c,
			path: filePath(c.path),
			content: c.deleted ? '' : c.content,
		}));
		this.data(id, staged.length ? 'write' : 'read');
		if (
			new Set(staged.map((c) => c.path)).size !== staged.length ||
			!Number.isSafeInteger(since) ||
			since < 0
		)
			throw new CloudError(400, 'INVALID_REQUEST');
		const hashes = await Promise.all(staged.map((c) => contentHash(c.content)));
		// Recheck permissions and all preconditions after the last asynchronous operation.
		const d = this.data(id, staged.length ? 'write' : 'read');
		if (since > d.info.revision) throw new CloudError(409, 'INVALID_CURSOR');
		const conflicts = staged
			.filter((f) => current(d, f.path) !== f.baseRevision)
			.map((f) => f.path);
		if (!conflicts.length)
			staged.forEach(({ path, content, deleted }, i) => {
				const revision = ++d.info.revision;
				d.files.set(path, {
					path,
					content,
					revision,
					hash: hashes[i]!,
					...(deleted ? { deleted: true } : {}),
				});
				d.events.push({ projectId: id, revision, path, kind: deleted ? 'delete' : 'write' });
			});
		return {
			revision: d.info.revision,
			conflicts,
			files: [...d.files.values()]
				.filter((f) => f.revision > since || conflicts.includes(f.path))
				.map((f) => ({ ...f })),
		};
	}
	async events(id: string, signal?: AbortSignal) {
		const events = this.data(id).events;
		return new ReadableStream<Uint8Array>({
			start(controller) {
				for (const event of events)
					if (!signal?.aborted)
						controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
				controller.close();
			},
		});
	}
	async snapshots(id: string) {
		return [...this.data(id).snapshots.values()].map((s) => ({ ...s.info }));
	}
	async snapshot(id: string, name: string) {
		const d = this.data(id, 'write');
		const info = { name, revision: d.info.revision, id: crypto.randomUUID() };
		d.snapshots.set(info.id, { info, files: structuredClone(d.files) });
		return { ...info };
	}
	async restore(id: string, sid: string) {
		const d = this.data(id, 'owner');
		const snap = d.snapshots.get(sid) ?? missing();
		const empty = await contentHash('');
		this.data(id, 'owner');
		for (const path of new Set([...snap.files.keys(), ...d.files.keys()])) {
			const old = snap.files.get(path) ?? { path, content: '', hash: empty, deleted: true };
			const revision = ++d.info.revision;
			d.files.set(path, { ...old, revision });
			d.events.push({ projectId: id, revision, path, kind: old.deleted ? 'delete' : 'write' });
		}
		return { ...d.info };
	}
}
