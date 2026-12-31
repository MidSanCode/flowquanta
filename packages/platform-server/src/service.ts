import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import {
	CloudError,
	contentHash,
	filePath,
	type Change,
	type Event,
	type Member,
	type Project,
	type ProjectFile,
	type Role,
	type Session,
	type Snapshot,
	type SyncRequest,
	type SyncResult,
	type User,
} from '@flowquanta/cloud-api';

/** Identity is provisioned by the host; this core does not authenticate credentials. */
export type Principal = Readonly<{ userId: string }>;

export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type ProjectTask = {
	id: string;
	projectId: string;
	name: string;
	status: TaskStatus;
	createdBy: string;
	createdAt: number;
	updatedAt: number;
	error?: string;
};

export type PlatformServerOptions = {
	/** Injectable for deterministic tests; defaults to crypto.randomUUID(). */
	idGenerator?: () => string;
	/** Injectable for deterministic tests; timestamps are Unix milliseconds. */
	clock?: () => number;
	/** Optional server-owned AI provider. No outbound network call is made by default. */
	aiGateway?: (principal: Principal, request: AiGatewayRequest) => Promise<AiGatewayResponse>;
	/** Maximum UTF-8 bytes in one text file. */
	maxFileBytes?: number;
	/** Maximum file entries (including tombstones) in one project. */
	maxFiles?: number;
	/** Maximum active and unexpired sessions per account. */
	maxSessionsPerUser?: number;
};

export type AiMessage = Readonly<{ role: 'system' | 'user' | 'assistant'; content: string }>;
export type AiGatewayRequest = Readonly<{
	messages: readonly AiMessage[];
	model?: string;
	maxTokens?: number;
}>;
export type AiGatewayResponse = Readonly<{
	provider: string;
	model: string;
	content: string;
	usage?: Readonly<{ inputTokens?: number; outputTokens?: number }>;
}>;

type ProjectData = {
	info: Project;
	members: Map<string, Member>;
	files: Map<string, ProjectFile>;
	snapshots: Map<string, { info: Snapshot; files: Map<string, ProjectFile> }>;
	events: Event[];
	tasks: Map<string, ProjectTask>;
	invites: Map<string, Exclude<Role, 'owner'>>;
};

type Identity = { user: User; email: string; passwordHash?: string };
type StoredSession = {
	userId: string;
	accessHash: string;
	refreshHash: string;
	accessExpiresAt: number;
	refreshExpiresAt: number;
};

const READ: Role = 'viewer';
const WRITE: readonly Role[] = ['owner', 'editor'];
const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
	queued: ['running', 'cancelled'],
	running: ['succeeded', 'failed', 'cancelled'],
	succeeded: [],
	failed: [],
	cancelled: [],
};
const copyFile = (file: ProjectFile): ProjectFile => ({ ...file });
const copyMember = (member: Member): Member => ({ ...member });
const copyTask = (task: ProjectTask): ProjectTask => ({ ...task });
const textBytes = (value: string): number => new TextEncoder().encode(value).byteLength;

function invalid(code = 'INVALID_REQUEST'): never {
	throw new CloudError(400, code);
}

function missing(): never {
	throw new CloudError(404, 'NOT_FOUND');
}

function forbidden(): never {
	throw new CloudError(403, 'FORBIDDEN');
}

function validText(value: unknown, maxLength: number): value is string {
	return (
		typeof value === 'string' &&
		value.trim().length > 0 &&
		value.length <= maxLength &&
		!Array.from(value).some((character) => character.charCodeAt(0) < 32)
	);
}

function normalizeEmail(value: string): string {
	if (typeof value !== 'string' || value.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)) invalid();
	return value.trim().toLowerCase();
}

function validPassword(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length >= 12 &&
		value.length <= 256 &&
		!Array.from(value).some((character) => {
			const code = character.charCodeAt(0);
			return code < 32 || code === 127;
		})
	);
}

function hashPassword(password: string): string {
	const salt = randomBytes(16).toString('base64url');
	const digest = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 }).toString('base64url');
	return `scrypt$16384$8$1$${salt}$${digest}`;
}

function verifyPassword(password: string, encoded: string): boolean {
	const match = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([^$]+)\$([^$]+)$/u.exec(encoded);
	if (!match) return false;
	try {
		const expected = Buffer.from(match[5]!, 'base64url');
		const actual = scryptSync(password, match[4]!, expected.length, {
			N: Number(match[1]),
			r: Number(match[2]),
			p: Number(match[3]),
		});
		return expected.length === actual.length && timingSafeEqual(expected, actual);
	} catch {
		return false;
	}
}

function tokenHash(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('base64url');
}

/**
 * Testable, process-local domain core for the optional platform service.
 * Every operation receives an already-authenticated principal from its caller.
 * It provides no credential validation, token issuance, persistence, or network layer.
 */
export class PlatformServer {
	private readonly users = new Map<string, Identity>();
	private readonly usersByEmail = new Map<string, string>();
	private readonly sessions = new Map<string, StoredSession>();
	private readonly refreshIndex = new Map<string, string>();
	private readonly projectsById = new Map<string, ProjectData>();
	private readonly issuedIds = new Set<string>();
	private readonly makeId: () => string;
	private readonly now: () => number;
	private readonly aiGateway?: PlatformServerOptions['aiGateway'];
	private readonly maxFileBytes: number;
	private readonly maxFiles: number;
	private readonly maxSessionsPerUser: number;
	private readonly dummyPasswordHash: string;

	constructor(options: PlatformServerOptions = {}) {
		this.makeId = options.idGenerator ?? (() => crypto.randomUUID());
		this.now = options.clock ?? Date.now;
		this.aiGateway = options.aiGateway;
		this.maxFileBytes = options.maxFileBytes ?? 1024 * 1024;
		this.maxFiles = options.maxFiles ?? 1000;
		this.maxSessionsPerUser = options.maxSessionsPerUser ?? 10;
		this.dummyPasswordHash = hashPassword('flowquanta-dummy-password-not-a-user');
		if (!Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1) throw new Error('maxFileBytes must be positive');
		if (!Number.isSafeInteger(this.maxFiles) || this.maxFiles < 1) throw new Error('maxFiles must be positive');
		if (!Number.isSafeInteger(this.maxSessionsPerUser) || this.maxSessionsPerUser < 1) throw new Error('maxSessionsPerUser must be positive');
	}

	/** Host-controlled identity provisioning; not a login or authentication API. */
	createIdentity(userId: string, name: string): User {
		if (!validText(userId, 200) || !validText(name, 200)) invalid();
		if (this.users.has(userId)) throw new CloudError(409, 'USER_EXISTS');
		const user = { id: userId, name };
		const email = `${userId}@local.invalid`;
		if (this.usersByEmail.has(email)) throw new CloudError(409, 'USER_EXISTS');
		this.users.set(userId, { user, email });
		this.usersByEmail.set(email, userId);
		return { ...user };
	}

	/** Creates a credential-backed account. Passwords never leave this core. */
	createAccount(email: string, name: string, password: string): User {
		const normalizedEmail = normalizeEmail(email);
		if (!validText(name, 200) || !validPassword(password)) invalid();
		if (this.usersByEmail.has(normalizedEmail)) throw new CloudError(409, 'USER_EXISTS');
		const id = this.nextId();
		const user = { id, name };
		this.users.set(id, { user, email: normalizedEmail, passwordHash: hashPassword(password) });
		this.usersByEmail.set(normalizedEmail, id);
		return { ...user };
	}

	login(email: string, password: string): Session {
		const identity = this.users.get(this.usersByEmail.get(normalizeEmail(email)) ?? '');
		const passwordHash = identity?.passwordHash ?? this.dummyPasswordHash;
		if (!verifyPassword(password, passwordHash) || !identity?.passwordHash)
			throw new CloudError(401, 'UNAUTHENTICATED');
		return this.issueSession(identity.user.id);
	}

	refresh(refreshToken: string): Session {
		this.pruneSessions();
		const hash = tokenHash(refreshToken);
		const key = this.refreshIndex.get(hash);
		const session = key ? this.sessions.get(key) : undefined;
		if (key && session) {
			this.deleteSession(key, session);
			if (session.refreshExpiresAt <= this.now()) throw new CloudError(401, 'UNAUTHENTICATED');
			return this.issueSession(session.userId);
		}
		throw new CloudError(401, 'UNAUTHENTICATED');
	}

	authenticateAccessToken(accessToken: string): Principal {
		const hash = tokenHash(accessToken);
		const session = this.sessions.get(hash);
		if (session && session.accessExpiresAt > this.now()) return { userId: session.userId };
		if (session && session.refreshExpiresAt <= this.now()) this.deleteSession(hash, session);
		throw new CloudError(401, 'UNAUTHENTICATED');
	}

	me(principal: Principal): User {
		return { ...this.identity(principal) };
	}

	projects(principal: Principal): Project[] {
		this.identity(principal);
		return [...this.projectsById.values()]
			.filter((project) => project.members.has(principal.userId))
			.map((project) => ({ ...project.info }));
	}

	createProject(principal: Principal, name: string): Project {
		this.identity(principal);
		if (!validText(name, 200)) invalid();
		const id = this.nextId();
		const info: Project = { id, name, revision: 0 };
		this.projectsById.set(id, {
			info,
			members: new Map([[principal.userId, { userId: principal.userId, role: 'owner' }]]),
			files: new Map(),
			snapshots: new Map(),
			events: [],
			tasks: new Map(),
			invites: new Map(),
		});
		return { ...info };
	}

	getProject(principal: Principal, projectId: string): Project {
		return { ...this.data(principal, projectId, 'read').info };
	}

	/** Asserts that a project member may perform a write-like operation without mutating project data. */
	authorizeProjectWrite(principal: Principal, projectId: string): void {
		this.data(principal, projectId, 'write');
	}

	deleteProject(principal: Principal, projectId: string): void {
		this.data(principal, projectId, 'owner');
		this.projectsById.delete(projectId);
	}

	members(principal: Principal, projectId: string): Member[] {
		return [...this.data(principal, projectId, 'read').members.values()].map(copyMember);
	}

	addMember(principal: Principal, projectId: string, userId: string, role: Exclude<Role, 'owner'>): Member {
		const data = this.data(principal, projectId, 'owner');
		this.identity({ userId });
		if (role !== 'editor' && role !== 'viewer') invalid();
		if (data.members.has(userId)) throw new CloudError(409, 'MEMBER_EXISTS');
		const member = { userId, role };
		data.members.set(userId, member);
		return copyMember(member);
	}

	removeMember(principal: Principal, projectId: string, userId: string): void {
		const data = this.data(principal, projectId, 'owner');
		const member = data.members.get(userId) ?? missing();
		if (member.role === 'owner') forbidden();
		data.members.delete(userId);
	}

	files(principal: Principal, projectId: string): ProjectFile[] {
		return [...this.data(principal, projectId, 'read').files.values()].map(copyFile);
	}

	/** Read one authorized file revision without copying the entire project payload. */
	file(principal: Principal, projectId: string, path: string): ProjectFile {
		const safePath = filePath(path);
		const entry = this.data(principal, projectId, 'read').files.get(safePath) ?? missing();
		if (entry.deleted) missing();
		return copyFile(entry);
	}

	/**
	 * File PUT requires the strong quoted decimal If-Match form used by CLOUD-API.md.
	 * The header and JSON baseRevision must agree; stale current state is a 412.
	 */
	async putFile(
		principal: Principal,
		projectId: string,
		change: Change,
		ifMatch: string | undefined,
	): Promise<ProjectFile> {
		this.data(principal, projectId, 'write');
		this.checkIfMatch(change, ifMatch);
		const result = await this.sync(principal, projectId, { since: 0, changes: [change] });
		if (result.conflicts.length) throw new CloudError(412, 'REVISION_MISMATCH');
		return copyFile(result.files.find((file) => file.path === change.path) ?? missing());
	}

	async sync(principal: Principal, projectId: string, request: SyncRequest): Promise<SyncResult> {
		const initial = this.data(principal, projectId, request.changes?.length ? 'write' : 'read');
		if (
			!Number.isSafeInteger(request.since) ||
			request.since < 0 ||
			!Array.isArray(request.changes)
		)
			invalid();

		const staged = request.changes.map((change) => {
			if (
				!change ||
				!Number.isSafeInteger(change.baseRevision) ||
				change.baseRevision < 0 ||
				typeof change.content !== 'string' ||
				(change.deleted !== undefined && typeof change.deleted !== 'boolean')
			)
				invalid();
			const path = filePath(change.path);
			const deleted = change.deleted === true;
			if (deleted && change.content !== '') invalid();
			if (textBytes(change.content) > this.maxFileBytes) throw new CloudError(413, 'FILE_TOO_LARGE');
			return { path, content: deleted ? '' : change.content, baseRevision: change.baseRevision, deleted };
		});
		if (new Set(staged.map((change) => change.path)).size !== staged.length) invalid();
		if (request.since > initial.info.revision) throw new CloudError(409, 'INVALID_CURSOR');

		const hashes = await Promise.all(staged.map((change) => contentHash(change.content)));

		// Re-read access and revision state after hashing so concurrent calls cannot both win.
		const data = this.data(principal, projectId, staged.length ? 'write' : 'read');
		if (request.since > data.info.revision) throw new CloudError(409, 'INVALID_CURSOR');
		const conflicts = staged
			.filter((change) => (data.files.get(change.path)?.revision ?? 0) !== change.baseRevision)
			.map((change) => change.path);

		if (conflicts.length === 0) {
			const newPaths = staged.filter((change) => !data.files.has(change.path));
			if (data.files.size + newPaths.length > this.maxFiles) throw new CloudError(413, 'FILE_LIMIT_EXCEEDED');
			staged.forEach((change, index) => {
				const revision = ++data.info.revision;
				const file: ProjectFile = {
					path: change.path,
					content: change.content,
					hash: hashes[index]!,
					revision,
					...(change.deleted ? { deleted: true } : {}),
				};
				data.files.set(change.path, file);
				data.events.push({
					projectId,
					path: change.path,
					revision,
					kind: change.deleted ? 'delete' : 'write',
				});
			});
		}

		return {
			revision: data.info.revision,
			conflicts,
			files: [...data.files.values()]
				.filter((file) => file.revision > request.since || conflicts.includes(file.path))
				.map(copyFile),
		};
	}

	snapshots(principal: Principal, projectId: string): Snapshot[] {
		return [...this.data(principal, projectId, 'read').snapshots.values()].map(({ info }) => ({ ...info }));
	}

	snapshot(principal: Principal, projectId: string, name: string): Snapshot {
		const data = this.data(principal, projectId, 'write');
		if (!validText(name, 200)) invalid();
		const info = { id: this.nextId(), name, revision: data.info.revision };
		data.snapshots.set(info.id, {
			info,
			files: new Map([...data.files].map(([path, file]) => [path, copyFile(file)])),
		});
		return { ...info };
	}

	async restore(principal: Principal, projectId: string, snapshotId: string): Promise<Project> {
		const data = this.data(principal, projectId, 'owner');
		const snapshot = data.snapshots.get(snapshotId) ?? missing();
		const emptyHash = await contentHash('');
		const current = this.data(principal, projectId, 'owner');
		const paths = new Set([...snapshot.files.keys(), ...current.files.keys()]);
		for (const path of paths) {
			const saved = snapshot.files.get(path);
			const deleted = saved ? saved.deleted === true : true;
			const content = deleted ? '' : saved!.content;
			const revision = ++current.info.revision;
			const file: ProjectFile = {
				path,
				content,
				hash: saved?.hash ?? emptyHash,
				revision,
				...(deleted ? { deleted: true } : {}),
			};
			current.files.set(path, file);
			current.events.push({ projectId, path, revision, kind: deleted ? 'delete' : 'write' });
		}
		return { ...current.info };
	}

	/** Returns a finite replay-only SSE stream; it does not subscribe to future writes. */
	events(principal: Principal, projectId: string, afterRevision = 0, signal?: AbortSignal): ReadableStream<Uint8Array> {
		const data = this.data(principal, projectId, 'read');
		if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) invalid();
		if (afterRevision > data.info.revision) throw new CloudError(409, 'INVALID_CURSOR');
		const encoder = new TextEncoder();
		const replay = data.events.filter((event) => event.revision > afterRevision);
		return new ReadableStream<Uint8Array>({
			start(controller) {
				for (const event of replay) {
					if (signal?.aborted) break;
					controller.enqueue(encoder.encode(`id: ${event.revision}\ndata: ${JSON.stringify(event)}\n\n`));
				}
				controller.close();
			},
		});
	}

	tasks(principal: Principal, projectId: string): ProjectTask[] {
		return [...this.data(principal, projectId, 'read').tasks.values()].map(copyTask);
	}

	createTask(principal: Principal, projectId: string, name: string): ProjectTask {
		const data = this.data(principal, projectId, 'write');
		if (!validText(name, 200)) invalid();
		const now = this.now();
		const task: ProjectTask = {
			id: this.nextId(),
			projectId,
			name,
			status: 'queued',
			createdBy: principal.userId,
			createdAt: now,
			updatedAt: now,
		};
		data.tasks.set(task.id, task);
		return copyTask(task);
	}

	transitionTask(
		principal: Principal,
		projectId: string,
		taskId: string,
		nextStatus: TaskStatus,
		error?: string,
	): ProjectTask {
		const data = this.data(principal, projectId, 'owner');
		const task = data.tasks.get(taskId) ?? missing();
		if (!Object.hasOwn(TASK_TRANSITIONS, nextStatus)) invalid();
		if (!TASK_TRANSITIONS[task.status].includes(nextStatus))
			throw new CloudError(409, 'INVALID_TASK_TRANSITION');
		let failureMessage: string | undefined;
		if (nextStatus === 'failed') {
			if (!validText(error, 2000)) invalid();
			failureMessage = error;
		}
		const updated: ProjectTask = {
			...task,
			status: nextStatus,
			updatedAt: this.now(),
			...(failureMessage !== undefined ? { error: failureMessage } : {}),
		};
		data.tasks.set(taskId, updated);
		return copyTask(updated);
	}

	invite(principal: Principal, projectId: string, role: Exclude<Role, 'owner'>): { token: string; role: Exclude<Role, 'owner'> } {
		const data = this.data(principal, projectId, 'owner');
		if (role !== 'editor' && role !== 'viewer') invalid();
		const token = randomBytes(32).toString('base64url');
		data.invites.set(tokenHash(token), role);
		return { token, role };
	}

	acceptInvite(principal: Principal, token: string): Member {
		this.identity(principal);
		const hash = tokenHash(token);
		for (const data of this.projectsById.values()) {
			const role = data.invites.get(hash);
			if (!role) continue;
			if (data.members.has(principal.userId)) throw new CloudError(409, 'ALREADY_MEMBER');
			data.invites.delete(hash);
			const member = { userId: principal.userId, role };
			data.members.set(principal.userId, member);
			return copyMember(member);
		}
		missing();
	}

	async aiChat(principal: Principal, request: AiGatewayRequest): Promise<AiGatewayResponse> {
		this.identity(principal);
		if (!Array.isArray(request.messages) || request.messages.length === 0 || request.messages.length > 100)
			invalid();
		for (const message of request.messages) {
			if (
				!message ||
				!['system', 'user', 'assistant'].includes(message.role) ||
				typeof message.content !== 'string' ||
				textBytes(message.content) > 64 * 1024
			)
				invalid();
		}
		if (request.model !== undefined && !validText(request.model, 200)) invalid();
		if (
			request.maxTokens !== undefined &&
			(!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1 || request.maxTokens > 32768)
		)
			invalid();
		if (!this.aiGateway) throw new CloudError(501, 'AI_GATEWAY_NOT_CONFIGURED');
		return this.aiGateway(principal, request);
	}

	private checkIfMatch(change: Change, ifMatch: string | undefined): void {
		if (ifMatch === undefined) invalid('IF_MATCH_REQUIRED');
		const match = /^"(0|[1-9]\d*)"$/u.exec(ifMatch);
		if (!match) invalid('INVALID_IF_MATCH');
		const revision = Number(match[1]);
		if (!Number.isSafeInteger(revision) || revision !== change.baseRevision)
			invalid('IF_MATCH_MISMATCH');
	}

	private nextId(): string {
		const id = this.makeId();
		if (!validText(id, 200) || this.issuedIds.has(id))
			throw new CloudError(500, 'ID_GENERATION_FAILED');
		this.issuedIds.add(id);
		return id;
	}

	private identity(principal: Principal): User {
		if (!principal || !validText(principal.userId, 200))
			throw new CloudError(401, 'UNAUTHENTICATED');
		const user = this.users.get(principal.userId);
		return user?.user ?? missingIdentity();
	}

	private issueSession(userId: string): Session {
		this.pruneSessions();
		const active = [...this.sessions.entries()].filter(([, session]) => session.userId === userId);
		while (active.length >= this.maxSessionsPerUser) {
			const oldest = active.shift();
			if (oldest) this.deleteSession(oldest[0], oldest[1]);
		}
		const accessToken = randomBytes(32).toString('base64url');
		const refreshToken = randomBytes(32).toString('base64url');
		const accessHash = tokenHash(accessToken);
		const refreshHash = tokenHash(refreshToken);
		this.sessions.set(accessHash, {
			userId,
			accessHash,
			refreshHash,
			accessExpiresAt: this.now() + 15 * 60 * 1000,
			refreshExpiresAt: this.now() + 30 * 24 * 60 * 60 * 1000,
		});
		this.refreshIndex.set(refreshHash, accessHash);
		const user = this.users.get(userId)?.user ?? missingIdentity();
		return { accessToken, refreshToken, user: { ...user } };
	}

	private pruneSessions(): void {
		const now = this.now();
		for (const [key, session] of this.sessions)
			if (session.refreshExpiresAt <= now) this.deleteSession(key, session);
	}

	private deleteSession(key: string, session: StoredSession): void {
		this.sessions.delete(key);
		this.refreshIndex.delete(session.refreshHash);
	}

	private data(principal: Principal, projectId: string, need: 'read' | 'write' | 'owner'): ProjectData {
		this.identity(principal);
		const data = this.projectsById.get(projectId) ?? missing();
		const role = data.members.get(principal.userId)?.role;
		if (
			!role ||
			(need === 'owner' && role !== 'owner') ||
			(need === 'write' && !WRITE.includes(role)) ||
			(need === 'read' && ![...WRITE, READ].includes(role))
		)
			forbidden();
		return data;
	}
}

function missingIdentity(): never {
	throw new CloudError(401, 'UNAUTHENTICATED');
}
