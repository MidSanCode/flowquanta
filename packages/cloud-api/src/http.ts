import {
	CloudError,
	filePath,
	type Change,
	type CloudClient,
	type Invite,
	type Member,
	type Project,
	type ProjectFile,
	type Session,
	type Snapshot,
	type SyncRequest,
	type SyncResult,
	type User,
} from './contract.js';
function segment(value: string) {
	if (!value || value === '.' || value === '..') throw new CloudError(400, 'INVALID_ID');
	return encodeURIComponent(value);
}
const project = (id: string) => `/projects/${segment(id)}`;
/** `baseUrl` includes the API version prefix. No requests before a method is called. */
export class HttpCloudClient implements CloudClient {
	private base: string;
	constructor(
		baseUrl: string,
		private token: () => string | undefined = () => undefined,
		private transport: typeof fetch = fetch,
	) {
		const url = new URL(baseUrl);
		if (
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			!(
				url.protocol === 'https:' ||
				(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
			)
		)
			throw new CloudError(400, 'INVALID_ENDPOINT');
		this.base = url.href.replace(/\/$/, '');
	}
	private async send(
		path: string,
		method: string,
		body?: unknown,
		revision?: number,
		signal?: AbortSignal,
	) {
		const headers = new Headers({ Accept: signal ? 'text/event-stream' : 'application/json' });
		if (!path.startsWith('/auth/')) {
			const token = this.token();
			if (!token) throw new CloudError(401, 'UNAUTHENTICATED');
			headers.set('Authorization', `Bearer ${token}`);
		}
		if (revision !== undefined) headers.set('If-Match', `"${revision}"`);
		if (body !== undefined) headers.set('Content-Type', 'application/json');
		const res = await this.transport(this.base + path, {
			method,
			headers,
			credentials: 'omit',
			redirect: 'error',
			cache: 'no-store',
			signal: signal ?? AbortSignal.timeout(30000),
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});
		if (!res.ok)
			throw new CloudError(
				res.status,
				(
					{
						400: 'INVALID_REQUEST',
						401: 'UNAUTHENTICATED',
						403: 'FORBIDDEN',
						404: 'NOT_FOUND',
						409: 'CONFLICT',
						412: 'REVISION_MISMATCH',
						429: 'RATE_LIMITED',
					} as Record<number, string>
				)[res.status] ?? 'HTTP_ERROR',
			);
		return res;
	}
	private async json<T>(
		path: string,
		method = 'GET',
		body?: unknown,
		revision?: number,
	): Promise<T> {
		const res = await this.send(path, method, body, revision);
		return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
	}
	login(email: string, password: string) {
		return this.json<Session>('/auth/login', 'POST', { email, password });
	}
	refresh(refreshToken: string) {
		return this.json<Session>('/auth/refresh', 'POST', { refreshToken });
	}
	me() {
		return this.json<User>('/me');
	}
	projects() {
		return this.json<Project[]>('/projects');
	}
	createProject(name: string) {
		return this.json<Project>('/projects', 'POST', { name });
	}
	getProject(id: string) {
		return this.json<Project>(project(id));
	}
	deleteProject(id: string) {
		return this.json<void>(project(id), 'DELETE');
	}
	putFile(id: string, file: Change) {
		return this.json<ProjectFile>(
			`${project(id)}/files/${filePath(file.path).split('/').map(segment).join('/')}`,
			'PUT',
			file,
			file.baseRevision,
		);
	}
	files(id: string) {
		return this.json<ProjectFile[]>(project(id) + '/files');
	}
	sync(id: string, request: SyncRequest) {
		for (const f of request.changes) filePath(f.path);
		return this.json<SyncResult>(project(id) + '/sync', 'POST', request);
	}
	members(id: string) {
		return this.json<Member[]>(project(id) + '/members');
	}
	addMember(id: string, userId: string, role: Invite['role']) {
		return this.json<Member>(project(id) + '/members', 'POST', { userId, role });
	}
	removeMember(id: string, userId: string) {
		return this.json<void>(`${project(id)}/members/${segment(userId)}`, 'DELETE');
	}
	invite(id: string, role: Invite['role']) {
		return this.json<Invite>(project(id) + '/invites', 'POST', { role });
	}
	accept(token: string) {
		return this.json<Member>(`/invites/${segment(token)}/accept`, 'POST');
	}
	async events(id: string, signal = new AbortController().signal) {
		const res = await this.send(project(id) + '/events', 'GET', undefined, undefined, signal);
		if (!res.body) throw new CloudError(502, 'EMPTY_STREAM');
		return res.body;
	}
	snapshots(id: string) {
		return this.json<Snapshot[]>(project(id) + '/snapshots');
	}
	snapshot(id: string, name: string) {
		return this.json<Snapshot>(project(id) + '/snapshots', 'POST', { name });
	}
	restore(id: string, sid: string) {
		return this.json<Project>(`${project(id)}/snapshots/${segment(sid)}/restore`, 'POST');
	}
}
