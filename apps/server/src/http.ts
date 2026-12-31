import { randomUUID } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { CloudError, type Change } from '@flowquanta/cloud-api';
import { parseLgdfJson } from '@flowquanta/lgdf/format';
import { runFlow, type NodeRuntimeLimits } from '@flowquanta/node-runtime';
import {
	PlatformServer,
	type AiGatewayRequest,
	type Principal,
	type TaskStatus,
} from '@flowquanta/platform-server';

const DEMO_TOKENS = new Map<string, Principal>([
	['token-owner', { userId: 'demo-owner' }],
	['token-editor', { userId: 'demo-editor' }],
	['token-viewer', { userId: 'demo-viewer' }],
]);
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const CORS_ALLOWED_HEADERS = 'authorization, content-type, if-match, last-event-id';
const CORS_ALLOWED_METHODS = 'GET, POST, PUT, DELETE, OPTIONS';

export type PlatformHttpOptions = Readonly<{
	/** Optional provisioned platform core. If omitted, an in-memory core is created. */
	platform?: PlatformServer;
	/** Test/host environment override; defaults to process.env. */
	environment?: NodeJS.ProcessEnv;
	/** Demo auth is rejected unless NODE_ENV is exactly development. */
	demoAuth?: boolean;
	/** Public account registration is disabled unless explicitly enabled. */
	allowRegistration?: boolean;
	/** Exact allowed origins. Otherwise FLOWQUANTA_CORS_ORIGINS, then same-origin only. */
	corsOrigins?: readonly string[];
	/** Maximum JSON request body, in bytes. Defaults to 1 MiB. */
	maxBodyBytes?: number;
	/** Readiness hook; health remains available when this returns false. */
	isReady?: () => boolean;
	/** Injectable for deterministic request-id assertions. */
	requestId?: () => string;
	/** Injects a project-scoped agent runner; omitted means the route returns 501. */
	agentSessionFactory?: AgentSessionFactory;
	/** Injects a read-only manual reverse-flow preview; omitted means fail closed. */
	reverseFlowPreview?: ReverseFlowPreviewFactory;
	/** Compatibility alias for reverseFlowPreview. */
	reverseFlowParser?: ReverseFlowPreviewFactory;
}>;

type JsonObject = Record<string, unknown>;
/** Supported creation-mode labels passed to a host-provided agent factory. */
export type AgentSessionMode = 'quick' | 'questionnaire';
/** Allows a session host to expose live getters or snapshot values. */
export type AgentSessionValue<T> = T | (() => T | Promise<T>);
/** Optional operations exposed by a host-provided, project-scoped agent session. */
export type AgentSessionHandle = Readonly<{
	snapshot?: AgentSessionValue<unknown>;
	metrics?: AgentSessionValue<unknown>;
	events?: AgentSessionValue<readonly unknown[]>;
	getSnapshot?: () => unknown | Promise<unknown>;
	getMetrics?: () => unknown | Promise<unknown>;
	getEvents?: () => readonly unknown[] | Promise<readonly unknown[]>;
	stop?: () => void | Promise<void>;
	interject?: (text: string) => void | Promise<void>;
	interrupt?: (text: string) => void | Promise<void>;
}>;
/** Trusted server context for constructing a project-scoped agent session. */
export type AgentSessionFactoryInput = Readonly<{
	principal: Principal;
	projectId: string;
	sessionId: string;
	mode: AgentSessionMode;
	prompt?: string;
}>;
/** Host injection seam; the HTTP layer does not call a model or execute tools itself. */
export type AgentSessionFactory = (
	input: AgentSessionFactoryInput,
) => AgentSessionHandle | Promise<AgentSessionHandle>;
/** Lowercase language identifier for a trusted manual reverse-flow parser. */
export type ReverseFlowLanguage = string;
/** Authorized project and bounded source sent to a host-owned parser. */
export type ReverseFlowPreviewInput = Readonly<{
	principal: Principal;
	projectId: string;
	language: ReverseFlowLanguage;
	code: string;
}>;
/** Read-only candidate and diagnostics; this route never persists the candidate. */
export type ReverseFlowPreviewResult = Readonly<{
	candidate?: unknown;
	diagnostics: readonly unknown[];
}>;
/** Trusted parser injection seam for manual reverse-flow preview. */
export type ReverseFlowPreviewFactory = (
	input: ReverseFlowPreviewInput,
) => ReverseFlowPreviewResult | Promise<ReverseFlowPreviewResult>;

type RouteContext = {
	request: IncomingMessage;
	response: ServerResponse;
	requestId: string;
	maxBodyBytes: number;
	allowRegistration: boolean;
	principal?: Principal;
	agentSessionFactory?: AgentSessionFactory;
	reverseFlowPreview?: ReverseFlowPreviewFactory;
};

class HttpProblem extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
	) {
		super(code);
	}
}

function problem(status: number, code: string): never {
	throw new HttpProblem(status, code);
}

function parseCorsOrigins(value: string | undefined): string[] {
	if (!value?.trim()) return [];
	return value.split(',').map((entry) => {
		const origin = entry.trim();
		let parsed: URL;
		try {
			parsed = new URL(origin);
		} catch {
			throw new Error('FLOWQUANTA_CORS_ORIGINS must contain exact HTTP(S) origins');
		}
		if (
			!['http:', 'https:'].includes(parsed.protocol) ||
			parsed.origin !== origin ||
			parsed.username ||
			parsed.password
		)
			throw new Error('FLOWQUANTA_CORS_ORIGINS must contain exact HTTP(S) origins');
		return parsed.origin;
	});
}

function createPrincipalResolver(
	platform: PlatformServer,
	enabled: boolean,
): (request: IncomingMessage) => Principal {
	return (request) => {
		const header = request.headers.authorization;
		if (typeof header !== 'string') return problem(401, 'UNAUTHENTICATED');
		const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/u.exec(header);
		if (!match) return problem(401, 'UNAUTHENTICATED');
		if (enabled) {
			const principal = DEMO_TOKENS.get(match[1]!);
			if (!principal) return problem(401, 'UNAUTHENTICATED');
			return principal;
		}
		try {
			return platform.authenticateAccessToken(match[1]!);
		} catch {
			return problem(401, 'UNAUTHENTICATED');
		}
	};
}

function setVaryOrigin(response: ServerResponse): void {
	const current = response.getHeader('Vary');
	const values = typeof current === 'string' ? current.split(',').map((value) => value.trim()) : [];
	if (!values.some((value) => value.toLowerCase() === 'origin')) values.push('Origin');
	response.setHeader('Vary', values.filter(Boolean).join(', '));
}

function originAllowed(
	origin: string,
	request: IncomingMessage,
	allowlist: readonly string[],
): boolean {
	if (allowlist.includes(origin)) return true;
	if (allowlist.length > 0) return false;
	const host = request.headers.host;
	if (!host) return false;
	try {
		const parsed = new URL(origin);
		const expectedProtocol = (request.socket as IncomingMessage['socket'] & { encrypted?: boolean })
			.encrypted
			? 'https:'
			: 'http:';
		return (
			parsed.origin === origin &&
			parsed.protocol === expectedProtocol &&
			parsed.host.toLowerCase() === host.toLowerCase()
		);
	} catch {
		return false;
	}
}

function applyCors(
	request: IncomingMessage,
	response: ServerResponse,
	allowlist: readonly string[],
): void {
	const origin = request.headers.origin;
	if (origin === undefined) return;
	setVaryOrigin(response);
	if (typeof origin !== 'string' || !originAllowed(origin, request, allowlist)) {
		problem(403, 'CORS_ORIGIN_DENIED');
	}
	response.setHeader('Access-Control-Allow-Origin', origin);
	response.setHeader('Access-Control-Allow-Methods', CORS_ALLOWED_METHODS);
	response.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS);
	response.setHeader('Access-Control-Max-Age', '600');
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
	if (response.headersSent || response.destroyed) return;
	const body = JSON.stringify(value);
	response.statusCode = status;
	response.setHeader('Content-Type', 'application/json; charset=utf-8');
	response.setHeader('Cache-Control', 'no-store');
	response.end(body);
}

function sendError(response: ServerResponse, requestId: string, error: unknown): void {
	if (response.headersSent || response.destroyed) {
		if (!response.destroyed) response.destroy();
		return;
	}
	let status = 500;
	let code = 'INTERNAL_ERROR';
	if (error instanceof CloudError || error instanceof HttpProblem) {
		status = error.status;
		code = error.code;
	} else if (error instanceof Error && error.message === 'BODY_TOO_LARGE') {
		status = 413;
		code = 'BODY_TOO_LARGE';
	}
	sendJson(response, status, { error: { code, message: code }, requestId });
}

async function readJson(request: IncomingMessage, maxBodyBytes: number): Promise<JsonObject> {
	const contentEncoding = request.headers['content-encoding'];
	if (contentEncoding && contentEncoding.toLowerCase() !== 'identity')
		problem(415, 'UNSUPPORTED_CONTENT_ENCODING');
	const contentType = request.headers['content-type'];
	if (
		typeof contentType !== 'string' ||
		!/^application\/json(?:\s*;\s*charset=utf-8)?\s*$/iu.test(contentType)
	) {
		problem(415, 'UNSUPPORTED_MEDIA_TYPE');
	}
	const contentLength = request.headers['content-length'];
	if (contentLength !== undefined) {
		if (!/^(0|[1-9]\d*)$/u.test(contentLength)) problem(400, 'INVALID_CONTENT_LENGTH');
		if (Number(contentLength) > maxBodyBytes) problem(413, 'BODY_TOO_LARGE');
	}
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		for await (const chunk of request) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
			size += bytes.byteLength;
			if (size > maxBodyBytes) {
				request.resume();
				problem(413, 'BODY_TOO_LARGE');
			}
			chunks.push(bytes);
		}
	} catch (error) {
		if (error instanceof HttpProblem) throw error;
		problem(400, 'INVALID_JSON');
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(
			new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)),
		);
	} catch {
		problem(400, 'INVALID_JSON');
	}
	if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object')
		problem(400, 'INVALID_JSON');
	return parsed as JsonObject;
}

function bodyKeys(
	body: JsonObject,
	allowed: readonly string[],
	required: readonly string[] = [],
): void {
	const keys = Object.keys(body);
	if (
		keys.some((key) => !allowed.includes(key)) ||
		required.some((key) => !Object.hasOwn(body, key))
	) {
		problem(400, 'INVALID_REQUEST');
	}
}

function requireString(value: unknown): string {
	if (typeof value !== 'string') problem(400, 'INVALID_REQUEST');
	return value;
}

function requireText(value: unknown): string {
	if (typeof value !== 'string') problem(400, 'INVALID_REQUEST');
	return value;
}

function requireRevision(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
		problem(400, 'INVALID_REQUEST');
	return value;
}

function requireRuntimeLimits(value: unknown): NodeRuntimeLimits {
	if (!value || typeof value !== 'object' || Array.isArray(value)) problem(400, 'INVALID_REQUEST');
	const body = value as JsonObject;
	const allowed = [
		'maxSteps',
		'timeoutMs',
		'maxRecursionDepth',
		'maxInputBytes',
		'maxFlows',
		'maxNodes',
	];
	if (Object.keys(body).some((key) => !allowed.includes(key))) problem(400, 'INVALID_REQUEST');
	for (const [key, limit] of Object.entries(body)) {
		if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
			problem(400, 'INVALID_REQUEST');
		// Match node-runtime absolute ceilings at the transport boundary.
		const ceiling: Record<string, number> = {
			maxSteps: 100_000,
			timeoutMs: 30_000,
			maxRecursionDepth: 64,
			maxInputBytes: 2_000_000,
			maxFlows: 100,
			maxNodes: 20_000,
		};
		if (limit > ceiling[key]!) problem(400, 'RUNTIME_LIMIT_TOO_HIGH');
	}
	return body as NodeRuntimeLimits;
}

function requireBoolean(value: unknown): boolean {
	if (typeof value !== 'boolean') problem(400, 'INVALID_REQUEST');
	return value;
}

function method(request: IncomingMessage, allowed: readonly string[]): void {
	if (!allowed.includes(request.method ?? '')) {
		throw new HttpProblem(405, 'METHOD_NOT_ALLOWED');
	}
}

function decodeSegments(pathname: string): string[] {
	try {
		return pathname.split('/').map((segment) => decodeURIComponent(segment));
	} catch {
		problem(400, 'INVALID_PATH');
	}
}

function projectPrincipal(
	context: RouteContext,
	resolvePrincipal: (request: IncomingMessage) => Principal,
): Principal {
	return context.principal ?? resolvePrincipal(context.request);
}

type StoredAgentSession = {
	projectId: string;
	mode: AgentSessionMode;
	handle?: AgentSessionHandle;
	createdAt: number;
	terminalAt?: number;
};

const MAX_AGENT_TEXT_BYTES = 64 * 1024;
const MAX_REVERSE_FLOW_CODE_BYTES = 256 * 1024;
const MAX_AGENT_SESSIONS_TOTAL = 256;
const MAX_AGENT_SESSIONS_PER_PROJECT = 16;
const MAX_AGENT_SESSION_VIEW_BYTES = 512 * 1024;
const MAX_AGENT_SESSION_EVENTS = 200;
const AGENT_SESSION_RETENTION_MS = 60 * 60 * 1000;
const MAX_AGENT_SESSION_LIFETIME_MS = 15 * 60 * 1000;

function isTerminalAgentSnapshot(snapshot: unknown): boolean {
	if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
	const status = (snapshot as JsonObject).status;
	return status === 'stopped' || status === 'completed' || status === 'failed';
}

async function bestEffortStopAgent(handle: AgentSessionHandle | undefined): Promise<void> {
	if (!handle?.stop) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.resolve()
				.then(() => handle.stop!())
				.then(
					() => undefined,
					() => undefined,
				),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, 1000);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

async function reserveAgentSessionSlot(
	agentSessions: Map<string, StoredAgentSession>,
	projectId: string,
	key: string,
	mode: AgentSessionMode,
	now = Date.now(),
): Promise<StoredAgentSession | undefined> {
	const expired: StoredAgentSession[] = [];
	for (const [key, stored] of agentSessions) {
		if (now - stored.createdAt > MAX_AGENT_SESSION_LIFETIME_MS) {
			expired.push(stored);
			agentSessions.delete(key);
			continue;
		}
		if (stored.terminalAt !== undefined && now - stored.terminalAt > AGENT_SESSION_RETENTION_MS)
			agentSessions.delete(key);
	}
	void Promise.all(expired.map((session) => bestEffortStopAgent(session.handle)));
	const candidates = [...agentSessions.entries()]
		.filter(([, stored]) => stored.terminalAt !== undefined)
		.sort((a, b) => (a[1].terminalAt ?? 0) - (b[1].terminalAt ?? 0));
	const projectCount = () =>
		[...agentSessions.values()].filter((stored) => stored.projectId === projectId).length;
	while (
		(agentSessions.size >= MAX_AGENT_SESSIONS_TOTAL ||
			projectCount() >= MAX_AGENT_SESSIONS_PER_PROJECT) &&
		candidates.length > 0
	) {
		const [key] = candidates.shift()!;
		agentSessions.delete(key);
	}
	if (
		agentSessions.size >= MAX_AGENT_SESSIONS_TOTAL ||
		projectCount() >= MAX_AGENT_SESSIONS_PER_PROJECT
	)
		return undefined;
	const reservation: StoredAgentSession = { projectId, mode, createdAt: now };
	agentSessions.set(key, reservation);
	return reservation;
}

function requireBoundedText(value: unknown, maxBytes: number, allowEmpty = false): string {
	const text = requireText(value);
	if ((!allowEmpty && text.trim().length === 0) || Buffer.byteLength(text, 'utf8') > maxBytes)
		problem(400, 'INVALID_REQUEST');
	if (
		Array.from(text).some(
			(character) =>
				character.charCodeAt(0) < 32 &&
				character !== '\n' &&
				character !== '\r' &&
				character !== '\t',
		)
	)
		problem(400, 'INVALID_REQUEST');
	return text;
}

async function readAgentValue<T>(value: AgentSessionValue<T> | undefined, fallback: T): Promise<T> {
	if (value === undefined) return fallback;
	if (typeof value === 'function') return await (value as () => T | Promise<T>)();
	return value;
}

function sanitizeAgentPayload(
	value: unknown,
	depth = 0,
	seen = new WeakSet<object>(),
	budget = { remainingBytes: MAX_AGENT_SESSION_VIEW_BYTES, remainingNodes: 10_000 },
): unknown {
	if (--budget.remainingNodes < 0) return '[truncated]';
	if (typeof value === 'string') {
		const text = value.slice(
			0,
			Math.max(0, Math.min(MAX_AGENT_TEXT_BYTES, Math.floor(budget.remainingBytes / 4))),
		);
		budget.remainingBytes -= Buffer.byteLength(text, 'utf8');
		return text;
	}
	if (
		value === null ||
		typeof value === 'number' ||
		typeof value === 'boolean' ||
		value === undefined
	)
		return value;
	if (typeof value !== 'object') return sanitizeAgentPayload(String(value), depth, seen, budget);
	if (depth >= 8 || seen.has(value)) return '[truncated]';
	seen.add(value);
	if (Array.isArray(value))
		return value
			.slice(-MAX_AGENT_SESSION_EVENTS)
			.map((item) => sanitizeAgentPayload(item, depth + 1, seen, budget))
			.filter((item) => item !== undefined);
	const object = value as Record<string, unknown>;
	if (object.role === 'system') return undefined;
	const safe: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(object).slice(0, 100)) {
		if (budget.remainingBytes <= 0) break;
		if (Buffer.byteLength(key, 'utf8') > 512) continue;
		if (/system.?rules|system.?prompt/iu.test(key)) continue;
		budget.remainingBytes -= Buffer.byteLength(key, 'utf8');
		const cleaned = sanitizeAgentPayload(item, depth + 1, seen, budget);
		if (cleaned !== undefined) safe[key] = cleaned;
	}
	return safe;
}

async function agentSessionView(handle: AgentSessionHandle): Promise<{
	snapshot: unknown;
	metrics: unknown;
	events: readonly unknown[];
}> {
	const snapshot = handle.getSnapshot
		? await handle.getSnapshot()
		: await readAgentValue(handle.snapshot, {});
	const snapshotObject =
		snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
			? (snapshot as JsonObject)
			: undefined;
	const metrics = handle.getMetrics
		? await handle.getMetrics()
		: await readAgentValue(handle.metrics, snapshotObject?.metrics ?? {});
	const eventsValue = handle.getEvents
		? await handle.getEvents()
		: await readAgentValue(handle.events, snapshotObject?.events);
	const budget = { remainingBytes: MAX_AGENT_SESSION_VIEW_BYTES, remainingNodes: 10_000 };
	const events = Array.isArray(eventsValue)
		? (sanitizeAgentPayload(
				eventsValue.slice(-MAX_AGENT_SESSION_EVENTS),
				0,
				new WeakSet(),
				budget,
			) as readonly unknown[])
		: [];
	const safeSnapshot = sanitizeAgentPayload(snapshot, 0, new WeakSet(), budget);
	const safeMetrics = sanitizeAgentPayload(metrics, 0, new WeakSet(), budget);
	try {
		const view = { snapshot: safeSnapshot, metrics: safeMetrics, events };
		if (Buffer.byteLength(JSON.stringify(view), 'utf8') > MAX_AGENT_SESSION_VIEW_BYTES)
			problem(502, 'AI_AGENT_RESPONSE_TOO_LARGE');
		return view;
	} catch (error) {
		if (error instanceof HttpProblem) throw error;
		problem(502, 'AI_AGENT_INVALID_RESPONSE');
	}
}

function parseAfterRevision(request: IncomingMessage, url: URL): number {
	const query = url.searchParams.getAll('afterRevision');
	if (query.length > 1) problem(400, 'INVALID_REQUEST');
	const header = request.headers['last-event-id'];
	const value = typeof header === 'string' && header.length > 0 ? header : (query[0] ?? '0');
	if (!/^(0|[1-9]\d*)$/u.test(value)) problem(400, 'INVALID_REQUEST');
	const revision = Number(value);
	if (!Number.isSafeInteger(revision)) problem(400, 'INVALID_REQUEST');
	return revision;
}

async function route(
	context: RouteContext,
	platform: PlatformServer,
	resolvePrincipal: (request: IncomingMessage) => Principal,
	ready: () => boolean,
	agentSessions: Map<string, StoredAgentSession>,
): Promise<void> {
	const { request, response } = context;
	let url: URL;
	try {
		url = new URL(request.url ?? '/', 'http://localhost');
	} catch {
		problem(400, 'INVALID_REQUEST');
	}
	const segments = decodeSegments(url.pathname);
	if (request.method === 'OPTIONS') {
		if (!request.headers.origin) problem(403, 'CORS_ORIGIN_DENIED');
		response.statusCode = 204;
		response.end();
		return;
	}
	if (
		(segments.length === 2 && segments[1] === 'healthz') ||
		(segments.length === 3 && segments[1] === 'v1' && segments[2] === 'healthz')
	) {
		method(request, ['GET']);
		sendJson(response, 200, { status: 'ok' });
		return;
	}
	if (
		(segments.length === 2 && segments[1] === 'readyz') ||
		(segments.length === 3 && segments[1] === 'v1' && segments[2] === 'readyz')
	) {
		method(request, ['GET']);
		const isReady = ready();
		sendJson(response, isReady ? 200 : 503, { status: isReady ? 'ready' : 'not_ready' });
		return;
	}
	if (segments[1] !== 'v1') problem(404, 'NOT_FOUND');
	if (segments.length === 4 && segments[2] === 'auth' && segments[3] === 'login') {
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['email', 'password'], ['email', 'password']);
		sendJson(
			response,
			200,
			platform.login(requireString(body.email), requireString(body.password)),
		);
		return;
	}
	if (segments.length === 4 && segments[2] === 'auth' && segments[3] === 'refresh') {
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['refreshToken'], ['refreshToken']);
		sendJson(response, 200, platform.refresh(requireString(body.refreshToken)));
		return;
	}
	if (segments.length === 4 && segments[2] === 'auth' && segments[3] === 'register') {
		method(request, ['POST']);
		if (!context.allowRegistration) problem(404, 'NOT_FOUND');
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['email', 'name', 'password'], ['email', 'name', 'password']);
		sendJson(
			response,
			201,
			platform.createAccount(
				requireString(body.email),
				requireString(body.name),
				requireString(body.password),
			),
		);
		return;
	}
	if (segments.length === 5 && segments[2] === 'invites' && segments[4] === 'accept') {
		method(request, ['POST']);
		const invitePrincipal = projectPrincipal(context, resolvePrincipal);
		sendJson(response, 200, platform.acceptInvite(invitePrincipal, segments[3]!));
		return;
	}
	const principal = projectPrincipal(context, resolvePrincipal);
	if (segments.length === 3 && segments[2] === 'me') {
		method(request, ['GET']);
		sendJson(response, 200, platform.me(principal));
		return;
	}
	if (segments.length === 4 && segments[2] === 'ai' && segments[3] === 'chat') {
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['messages', 'model', 'maxTokens'], ['messages']);
		if (!Array.isArray(body.messages)) problem(400, 'INVALID_REQUEST');
		sendJson(response, 200, await platform.aiChat(principal, body as unknown as AiGatewayRequest));
		return;
	}
	if (segments.length === 3 && segments[2] === 'projects') {
		if (request.method === 'GET') {
			sendJson(response, 200, platform.projects(principal));
			return;
		}
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes!);
		bodyKeys(body, ['name'], ['name']);
		const project = platform.createProject(principal, requireString(body.name));
		sendJson(response, 201, project);
		return;
	}
	if (segments[2] !== 'projects') problem(404, 'NOT_FOUND');
	const projectId = segments[3];
	if (!projectId) problem(404, 'NOT_FOUND');
	if (segments.length === 5 && segments[4] === 'agent-sessions') {
		method(request, ['POST']);
		const principalForSession = principal;
		platform.getProject(principalForSession, projectId);
		platform.authorizeProjectWrite(principalForSession, projectId);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['mode', 'prompt'], ['mode']);
		if (body.mode !== 'quick' && body.mode !== 'questionnaire') problem(400, 'INVALID_REQUEST');
		const prompt =
			body.prompt === undefined ? undefined : requireBoundedText(body.prompt, MAX_AGENT_TEXT_BYTES);
		if (!context.agentSessionFactory) problem(501, 'AI_AGENT_NOT_CONFIGURED');
		const sessionId = randomUUID();
		const key = `${projectId}\u0000${sessionId}`;
		const reservation = await reserveAgentSessionSlot(agentSessions, projectId, key, body.mode);
		if (!reservation) problem(429, 'AI_AGENT_SESSION_LIMIT');
		let handle: AgentSessionHandle;
		try {
			handle = await context.agentSessionFactory({
				principal: principalForSession,
				projectId,
				sessionId,
				mode: body.mode,
				...(prompt === undefined ? {} : { prompt }),
			});
			if (!handle || typeof handle !== 'object' || Array.isArray(handle))
				problem(501, 'AI_AGENT_NOT_CONFIGURED');
		} catch (error) {
			agentSessions.delete(key);
			throw error;
		}
		const stored: StoredAgentSession = { ...reservation, handle };
		agentSessions.set(key, stored);
		try {
			const view = await agentSessionView(handle);
			sendJson(response, 201, { id: sessionId, projectId, mode: body.mode, ...view });
		} catch (error) {
			agentSessions.delete(key);
			await bestEffortStopAgent(handle);
			throw error;
		}
		return;
	}
	if (segments.length === 6 && segments[4] === 'reverse-flow' && segments[5] === 'preview') {
		method(request, ['POST']);
		const principalForPreview = principal;
		platform.getProject(principalForPreview, projectId);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['language', 'code'], ['language', 'code']);
		const language = requireString(body.language);
		if (!/^[a-z][a-z0-9-]{0,31}$/u.test(language)) problem(400, 'INVALID_REQUEST');
		const code = requireBoundedText(body.code, MAX_REVERSE_FLOW_CODE_BYTES, true);
		if (!context.reverseFlowPreview) problem(501, 'REVERSE_FLOW_NOT_CONFIGURED');
		const result = await context.reverseFlowPreview({
			principal: principalForPreview,
			projectId,
			language,
			code,
		});
		if (
			!result ||
			typeof result !== 'object' ||
			Array.isArray(result) ||
			!Array.isArray(result.diagnostics)
		)
			problem(500, 'REVERSE_FLOW_INVALID_RESULT');
		const safeResult = sanitizeAgentPayload(result);
		if (
			!safeResult ||
			typeof safeResult !== 'object' ||
			Array.isArray(safeResult) ||
			!Array.isArray((safeResult as Record<string, unknown>).diagnostics)
		)
			problem(502, 'REVERSE_FLOW_INVALID_RESULT');
		if (Buffer.byteLength(JSON.stringify(safeResult), 'utf8') > MAX_AGENT_SESSION_VIEW_BYTES)
			problem(502, 'REVERSE_FLOW_RESPONSE_TOO_LARGE');
		sendJson(response, 200, safeResult);
		return;
	}
	if (segments.length === 4) {
		if (request.method === 'GET') {
			sendJson(response, 200, platform.getProject(principal, projectId));
			return;
		}
		method(request, ['DELETE']);
		platform.deleteProject(principal, projectId);
		const projectSessions = [...agentSessions.entries()].filter(
			([, session]) => session.projectId === projectId,
		);
		for (const [key] of projectSessions) agentSessions.delete(key);
		await Promise.all(projectSessions.map(([, session]) => bestEffortStopAgent(session.handle)));
		response.statusCode = 204;
		response.end();
		return;
	}
	const resource = segments[4];
	if (resource === 'agent-sessions' && segments.length >= 6) {
		const sessionId = segments[5];
		if (!sessionId) problem(404, 'NOT_FOUND');
		const key = `${projectId}\u0000${sessionId}`;
		const stored = agentSessions.get(key);
		platform.getProject(principal, projectId);
		if (!stored) problem(404, 'NOT_FOUND');
		if (Date.now() - stored.createdAt > MAX_AGENT_SESSION_LIFETIME_MS) {
			agentSessions.delete(key);
			await bestEffortStopAgent(stored.handle);
			problem(410, 'AI_AGENT_SESSION_EXPIRED');
		}
		if (segments.length === 6) {
			method(request, ['GET']);
			if (!stored.handle) {
				sendJson(response, 202, {
					id: sessionId,
					projectId,
					mode: stored.mode,
					snapshot: { status: 'queued' },
				});
				return;
			}
			const view = await agentSessionView(stored.handle);
			if (isTerminalAgentSnapshot(view.snapshot)) stored.terminalAt ??= Date.now();
			sendJson(response, 200, { id: sessionId, projectId, mode: stored.mode, ...view });
			return;
		}
		if (segments.length === 7 && segments[6] === 'stop') {
			method(request, ['POST']);
			platform.authorizeProjectWrite(principal, projectId);
			if (!stored.handle) problem(409, 'AI_AGENT_SESSION_STARTING');
			if (!stored.handle.stop) problem(501, 'AI_AGENT_NOT_CONFIGURED');
			await stored.handle.stop();
			const view = await agentSessionView(stored.handle);
			stored.terminalAt = Date.now();
			sendJson(response, 200, { id: sessionId, projectId, mode: stored.mode, ...view });
			return;
		}
		if (segments.length === 7 && segments[6] === 'interject') {
			method(request, ['POST']);
			platform.authorizeProjectWrite(principal, projectId);
			if (!stored.handle) problem(409, 'AI_AGENT_SESSION_STARTING');
			const interject = stored.handle.interject ?? stored.handle.interrupt;
			if (!interject) problem(501, 'AI_AGENT_NOT_CONFIGURED');
			const body = await readJson(request, context.maxBodyBytes);
			bodyKeys(body, ['text'], ['text']);
			await interject(requireBoundedText(body.text, MAX_AGENT_TEXT_BYTES));
			const view = await agentSessionView(stored.handle);
			sendJson(response, 200, { id: sessionId, projectId, mode: stored.mode, ...view });
			return;
		}
		problem(404, 'NOT_FOUND');
	}
	if (resource === 'members' && segments.length === 5) {
		if (request.method === 'GET') {
			sendJson(response, 200, platform.members(principal, projectId));
			return;
		}
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['userId', 'role'], ['userId', 'role']);
		const userId = requireString(body.userId);
		if (body.role !== 'editor' && body.role !== 'viewer') problem(400, 'INVALID_REQUEST');
		sendJson(response, 201, platform.addMember(principal, projectId, userId, body.role));
		return;
	}
	if (resource === 'members' && segments.length === 6) {
		method(request, ['DELETE']);
		const userId = segments[5];
		if (!userId) problem(404, 'NOT_FOUND');
		platform.removeMember(principal, projectId, userId);
		response.statusCode = 204;
		response.end();
		return;
	}
	if (resource === 'invites' && segments.length === 5) {
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['role'], ['role']);
		if (body.role !== 'editor' && body.role !== 'viewer') problem(400, 'INVALID_REQUEST');
		sendJson(response, 201, platform.invite(principal, projectId, body.role));
		return;
	}
	if (resource === 'runtime' && segments.length === 6 && segments[5] === 'run') {
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes);
		bodyKeys(body, ['flowId', 'input', 'limits'], ['flowId']);
		const flowId = requireString(body.flowId);
		if (!/^[A-Za-z0-9_-]{1,128}$/u.test(flowId)) problem(400, 'INVALID_REQUEST');
		const limits = body.limits === undefined ? undefined : requireRuntimeLimits(body.limits);
		const flowsById = new Map<string, unknown>();
		const pending = [flowId];
		let totalFlowBytes = 0;
		while (pending.length > 0) {
			const id = pending.pop()!;
			if (flowsById.has(id)) continue;
			if (flowsById.size >= 32) problem(413, 'RUNTIME_FLOW_LIMIT');
			const file = platform.file(principal, projectId, `assets/flow/${id}.flow.json`);
			totalFlowBytes += Buffer.byteLength(file.content, 'utf8');
			if (totalFlowBytes > 1024 * 1024) problem(413, 'RUNTIME_INPUT_TOO_LARGE');
			let flow: unknown;
			try {
				flow = parseLgdfJson<unknown>(file.content);
			} catch {
				problem(422, 'INVALID_PROJECT_FLOW');
			}
			if (
				!flow ||
				typeof flow !== 'object' ||
				Array.isArray(flow) ||
				(flow as JsonObject).id !== id
			)
				problem(422, 'INVALID_PROJECT_FLOW');
			flowsById.set(id, flow);
			const scanCalls = (statements: unknown): void => {
				if (!Array.isArray(statements)) return;
				for (const item of statements) {
					if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
					const row = item as JsonObject;
					if (row.kind === 'subflowCall' && typeof row.flowId === 'string') {
						if (!/^[A-Za-z0-9_-]{1,128}$/u.test(row.flowId)) problem(422, 'INVALID_PROJECT_FLOW');
						pending.push(row.flowId);
					}
					for (const key of ['body', 'then', 'else', 'default']) scanCalls(row[key]);
					if (row.catch && typeof row.catch === 'object' && !Array.isArray(row.catch))
						scanCalls((row.catch as JsonObject).body);
					if (Array.isArray(row.cases))
						for (const entry of row.cases)
							if (entry && typeof entry === 'object' && !Array.isArray(entry))
								scanCalls((entry as JsonObject).body);
				}
			};
			scanCalls((flow as JsonObject).body);
		}
		const selected = flowsById.get(flowId);
		if (!selected) problem(404, 'FLOW_NOT_FOUND');
		const result = await runFlow({
			flow: selected,
			flows: [...flowsById.entries()].filter(([id]) => id !== flowId).map(([, flow]) => flow),
			input: body.input === undefined ? {} : body.input,
			...(limits ? { limits } : {}),
		});
		const busy = result.diagnostics.some((item) => item.code === 'CONCURRENCY_LIMIT');
		if (busy) response.setHeader('Retry-After', '1');
		sendJson(response, busy ? 429 : result.diagnostics.length ? 422 : 200, result);
		return;
	}
	if (resource === 'files' && segments.length === 5) {
		method(request, ['GET']);
		sendJson(response, 200, platform.files(principal, projectId));
		return;
	}
	if (resource === 'files' && segments.length > 5) {
		method(request, ['PUT']);
		const path = segments.slice(5).join('/');
		const body = await readJson(request, context.maxBodyBytes!);
		bodyKeys(
			body,
			['path', 'content', 'baseRevision', 'deleted'],
			['path', 'content', 'baseRevision'],
		);
		if (requireString(body.path) !== path) problem(400, 'PATH_MISMATCH');
		const change: Change = {
			path,
			content: requireText(body.content),
			baseRevision: requireRevision(body.baseRevision),
			...(Object.hasOwn(body, 'deleted') ? { deleted: requireBoolean(body.deleted) } : {}),
		};
		const file = await platform.putFile(principal, projectId, change, request.headers['if-match']);
		sendJson(response, 200, file);
		return;
	}
	if (resource === 'sync' && segments.length === 5) {
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes!);
		bodyKeys(body, ['since', 'changes'], ['since', 'changes']);
		if (!Array.isArray(body.changes)) problem(400, 'INVALID_REQUEST');
		const changes = body.changes.map((entry): Change => {
			if (entry === null || typeof entry !== 'object' || Array.isArray(entry))
				problem(400, 'INVALID_REQUEST');
			const change = entry as JsonObject;
			bodyKeys(
				change,
				['path', 'content', 'baseRevision', 'deleted'],
				['path', 'content', 'baseRevision'],
			);
			return {
				path: requireString(change.path),
				content: requireText(change.content),
				baseRevision: requireRevision(change.baseRevision),
				...(Object.hasOwn(change, 'deleted') ? { deleted: requireBoolean(change.deleted) } : {}),
			};
		});
		const result = await platform.sync(principal, projectId, {
			since: requireRevision(body.since),
			changes,
		});
		sendJson(response, 200, result);
		return;
	}
	if (resource === 'snapshots' && segments.length === 5) {
		if (request.method === 'GET') {
			sendJson(response, 200, platform.snapshots(principal, projectId));
			return;
		}
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes!);
		bodyKeys(body, ['name'], ['name']);
		sendJson(response, 201, platform.snapshot(principal, projectId, requireString(body.name)));
		return;
	}
	if (resource === 'snapshots' && segments.length === 7 && segments[6] === 'restore') {
		method(request, ['POST']);
		const snapshotId = segments[5];
		if (!snapshotId) problem(404, 'NOT_FOUND');
		sendJson(response, 200, await platform.restore(principal, projectId, snapshotId));
		return;
	}
	if (resource === 'events' && segments.length === 5) {
		method(request, ['GET']);
		const stream = platform.events(principal, projectId, parseAfterRevision(request, url));
		response.statusCode = 200;
		response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
		response.setHeader('Cache-Control', 'no-cache, no-transform');
		response.setHeader('X-Accel-Buffering', 'no');
		for await (const chunk of stream) {
			if (response.destroyed) return;
			response.write(Buffer.from(chunk));
		}
		response.end();
		return;
	}
	if (resource === 'tasks' && segments.length === 5) {
		if (request.method === 'GET') {
			sendJson(response, 200, platform.tasks(principal, projectId));
			return;
		}
		method(request, ['POST']);
		const body = await readJson(request, context.maxBodyBytes!);
		bodyKeys(body, ['name'], ['name']);
		sendJson(response, 201, platform.createTask(principal, projectId, requireString(body.name)));
		return;
	}
	if (resource === 'tasks' && segments.length === 7 && segments[6] === 'transition') {
		method(request, ['POST']);
		const taskId = segments[5];
		if (!taskId) problem(404, 'NOT_FOUND');
		const body = await readJson(request, context.maxBodyBytes!);
		bodyKeys(body, ['status', 'error'], ['status']);
		const status = requireString(body.status);
		if (!['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(status))
			problem(400, 'INVALID_REQUEST');
		const failure = Object.hasOwn(body, 'error') ? requireString(body.error) : undefined;
		const task = platform.transitionTask(
			principal,
			projectId,
			taskId,
			status as TaskStatus,
			failure,
		);
		sendJson(response, 200, task);
		return;
	}
	problem(404, 'NOT_FOUND');
}

/**
 * Compose a Node 22 native HTTP request handler around the platform domain core.
 * Routes only validate transport data and delegate domain rules to PlatformServer.
 */
export function createPlatformHttpHandler(options: PlatformHttpOptions = {}): RequestListener {
	const environment = options.environment ?? process.env;
	const demoAuthEnabled = options.demoAuth ?? environment.FLOWQUANTA_DEMO_AUTH === 'true';
	if (demoAuthEnabled && environment.NODE_ENV !== 'development') {
		throw new Error('Demo bearer authentication requires NODE_ENV=development');
	}
	const platform = options.platform ?? new PlatformServer();
	if (demoAuthEnabled && !options.platform) {
		platform.createIdentity('demo-owner', 'Demo Owner');
		platform.createIdentity('demo-editor', 'Demo Editor');
		platform.createIdentity('demo-viewer', 'Demo Viewer');
	}
	const resolvePrincipal = createPrincipalResolver(platform, demoAuthEnabled);
	const configuredOrigins =
		options.corsOrigins ?? parseCorsOrigins(environment.FLOWQUANTA_CORS_ORIGINS);
	if (new Set(configuredOrigins).size !== configuredOrigins.length) {
		throw new Error('corsOrigins must not contain duplicate origins');
	}
	for (const origin of configuredOrigins) {
		if (parseCorsOrigins(origin).length !== 1)
			throw new Error('corsOrigins must contain exact HTTP(S) origins');
	}
	const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
	if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 16 * 1024 * 1024) {
		throw new Error('maxBodyBytes must be an integer between 1 and 16777216');
	}
	const ready = options.isReady ?? (() => true);
	const allowRegistration =
		options.allowRegistration ?? environment.FLOWQUANTA_ALLOW_SIGNUP === 'true';
	const agentSessions = new Map<string, StoredAgentSession>();
	const reverseFlowPreview = options.reverseFlowPreview ?? options.reverseFlowParser;
	return (request, response) => {
		const requestId = options.requestId?.() ?? randomUUID();
		response.setHeader('X-Request-Id', requestId);
		response.setHeader('X-Content-Type-Options', 'nosniff');
		void (async () => {
			try {
				applyCors(request, response, configuredOrigins);
				await route(
					{
						request,
						response,
						requestId,
						maxBodyBytes,
						allowRegistration,
						...(options.agentSessionFactory
							? { agentSessionFactory: options.agentSessionFactory }
							: {}),
						...(reverseFlowPreview ? { reverseFlowPreview } : {}),
					},
					platform,
					resolvePrincipal,
					ready,
					agentSessions,
				);
			} catch (error) {
				sendError(response, requestId, error);
			}
		})();
	};
}
