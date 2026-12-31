export type Role = 'owner' | 'editor' | 'viewer';
export type User = { id: string; name: string };
export type Session = { accessToken: string; refreshToken: string; user: User };
export type Project = { id: string; name: string; revision: number };
export type Member = { userId: string; role: Role };
export type Invite = { token: string; role: Exclude<Role, 'owner'> };
export type ProjectFile = {
	path: string;
	content: string;
	hash: string;
	revision: number;
	deleted?: boolean;
};
export type Change = Pick<ProjectFile, 'path' | 'content' | 'deleted'> & { baseRevision: number };
export type Snapshot = { id: string; name: string; revision: number };
export type Event = { projectId: string; path: string; revision: number; kind: 'write' | 'delete' };
export type SyncRequest = { since: number; changes: Change[] };
export type SyncResult = { revision: number; files: ProjectFile[]; conflicts: string[] };
export class CloudError extends Error {
	constructor(
		public readonly status: number,
		public readonly code: string,
	) {
		super(`${status}: ${code}`);
	}
}
/** v1 text file bridge. No work products, symlinks or relative traversal. */
export function filePath(path: string) {
	if (
		!/^(?:info\.json|registry\.json|(?:assets|metadata|spec)\/.+)$/.test(path) ||
		/[\\:]/u.test(path) ||
		Array.from(path).some((c) => c.charCodeAt(0) < 32) ||
		path.split('/').some((p) => !p || /[. ]$/.test(p))
	)
		throw new CloudError(400, 'INVALID_PATH');
	return path;
}
export async function contentHash(content: string) {
	return Array.from(
		new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))),
		(b) => b.toString(16).padStart(2, '0'),
	).join('');
}
/** REST v1 client only. Login/refresh return tokens to the caller, not a project. */
export interface CloudClient {
	login(email: string, password: string): Promise<Session>;
	refresh(refreshToken: string): Promise<Session>;
	me(): Promise<User>;
	projects(): Promise<Project[]>;
	createProject(name: string): Promise<Project>;
	getProject(id: string): Promise<Project>;
	deleteProject(id: string): Promise<void>;
	putFile(id: string, file: Change): Promise<ProjectFile>;
	files(id: string): Promise<ProjectFile[]>;
	sync(id: string, request: SyncRequest): Promise<SyncResult>;
	members(id: string): Promise<Member[]>;
	addMember(id: string, userId: string, role: Invite['role']): Promise<Member>;
	removeMember(id: string, userId: string): Promise<void>;
	invite(id: string, role: Invite['role']): Promise<Invite>;
	accept(token: string): Promise<Member>;
	events(id: string, signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
	snapshots(id: string): Promise<Snapshot[]>;
	snapshot(id: string, name: string): Promise<Snapshot>;
	restore(id: string, sid: string): Promise<Project>;
}
