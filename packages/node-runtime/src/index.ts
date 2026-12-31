import { FlowDocSchema, validateFlow, type Diagnostic, type FlowDoc } from '@flowquanta/ir';
import { executeFlow, type TraceEntry } from '@flowquanta/runtime';

export type NodeRuntimeLimits = {
	maxSteps?: number;
	timeoutMs?: number;
	maxRecursionDepth?: number;
	maxInputBytes?: number;
	maxFlows?: number;
	maxNodes?: number;
};
export type RunFlowRequest = {
	flow: unknown;
	input?: unknown;
	flows?: readonly unknown[];
	limits?: NodeRuntimeLimits;
};
export type RunFlowResult = {
	outputs: Record<string, unknown>;
	trace: TraceEntry[];
	diagnostics: Diagnostic[];
};

// This wrapper is an admission guard, not a scheduler or a process sandbox.
const MAX_CONCURRENT_RUNS = 4;
let activeRuns = 0;

const ABSOLUTE = { maxSteps: 100_000, timeoutMs: 30_000, maxRecursionDepth: 64, maxInputBytes: 2_000_000, maxFlows: 100, maxNodes: 20_000 } as const;
const DEFAULTS = { maxSteps: 10_000, timeoutMs: 2_000, maxRecursionDepth: 16, maxInputBytes: 1_000_000, maxFlows: 32, maxNodes: 10_000 } as const;
type LimitKey = keyof typeof ABSOLUTE;

function limitsFrom(input: NodeRuntimeLimits | undefined): Record<LimitKey, number> {
	const result = {} as Record<LimitKey, number>;
	for (const key of Object.keys(ABSOLUTE) as LimitKey[]) {
		const requested = input?.[key] ?? DEFAULTS[key];
		if (!Number.isSafeInteger(requested) || requested < 1) throw new Error('Invalid runtime limit.');
		result[key] = Math.min(requested, ABSOLUTE[key]);
	}
	return result;
}

// JSON values only: no class instances, symbols, accessors, cycles, sparse arrays, or non-finite numbers.
function assertJson(value: unknown, seen = new Set<object>()): void {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
	if (typeof value === 'number' && Number.isFinite(value)) return;
	if (!value || typeof value !== 'object') throw new Error('Value is not JSON-serializable.');
	if (seen.has(value)) throw new Error('Cyclic values are not accepted.');
	seen.add(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			if (!Object.hasOwn(value, i)) throw new Error('Sparse arrays are not accepted.');
			const d = Object.getOwnPropertyDescriptor(value, String(i));
			if (!d || !('value' in d)) throw new Error('Accessor properties are not accepted.');
			assertJson(d.value, seen);
		}
	} else {
		if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('Only plain JSON objects are accepted.');
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== 'string') throw new Error('Symbol keys are not accepted.');
			const d = Object.getOwnPropertyDescriptor(value, key);
			if (!d?.enumerable || !('value' in d)) throw new Error('Only enumerable data properties are accepted.');
			assertJson(d.value, seen);
		}
	}
	seen.delete(value);
}

function statementKinds(doc: unknown): { kinds: string[]; nodes: number } {
	const kinds: string[] = [];
	let nodes = 0;
	const walk = (statements: unknown): void => {
		if (!Array.isArray(statements)) return;
		for (const statement of statements) {
			if (!statement || typeof statement !== 'object' || Array.isArray(statement)) continue;
			const row = statement as Record<string, unknown>;
			nodes++;
			if (typeof row.kind === 'string') kinds.push(row.kind);
			for (const key of ['body', 'then', 'else', 'default']) walk(row[key]);
			if (row.catch && typeof row.catch === 'object') walk((row.catch as Record<string, unknown>).body);
			if (Array.isArray(row.cases)) for (const item of row.cases) if (item && typeof item === 'object') walk((item as Record<string, unknown>).body);
		}
	};
	if (doc && typeof doc === 'object') walk((doc as Record<string, unknown>).body);
	return { kinds, nodes };
}

function diagnostic(code: string, message: string): Diagnostic { return { severity: 'error', code, message }; }
function fail(code: string, message: string, diagnostics: Diagnostic[] = []): RunFlowResult {
	return { outputs: {}, trace: [], diagnostics: [...diagnostics, diagnostic(code, message)] };
}

async function runFlowInternal(request: RunFlowRequest): Promise<RunFlowResult> {
	try {
		const limits = limitsFrom(request?.limits);
		const input = request?.input ?? {};
		if (!input || typeof input !== 'object' || Array.isArray(input) ||
			(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null))
			return fail('BAD_INPUT', 'Flow input must be a plain JSON object.');
		const flowsInput = request?.flows ?? [];
		if (!Array.isArray(flowsInput)) return fail('BAD_INPUT', 'Flows must be an array.');
		assertJson(request.flow);
		assertJson(input);
		assertJson(flowsInput);
		const raw = [request.flow, ...flowsInput];
		const serialized = JSON.stringify({ flows: raw, input });
		if (new TextEncoder().encode(serialized).byteLength > limits.maxInputBytes) return fail('INPUT_TOO_LARGE', 'Flow and input JSON exceeds the configured byte limit.');
		if (flowsInput.length + 1 > limits.maxFlows) return fail('FLOW_LIMIT', 'Flow count exceeds the configured limit.');
		const parsed: FlowDoc[] = [];
		for (const item of raw) {
			const result = FlowDocSchema.safeParse(item);
			if (!result.success) return fail('INVALID_FLOW', 'A flow document does not match the FlowDoc schema.');
			parsed.push(result.data);
		}
		const totalNodes = parsed.reduce((count, flow) => count + statementKinds(flow).nodes, 0);
		if (totalNodes > limits.maxNodes) return fail('NODE_LIMIT', 'Total node count exceeds the configured limit.');
		const ids = new Set<string>();
		for (const flow of parsed) {
			if (ids.has(flow.id)) return fail('DUPLICATE_FLOW', 'Flow ids must be unique.');
			ids.add(flow.id);
		}
		const flowMap = new Map(parsed.map((flow) => [flow.id, flow]));
		for (const flow of parsed) {
			const scan = statementKinds(flow);
			if (scan.kinds.some((kind) => ['http', 'file', 'db', 'ai', 'nl', 'custom'].includes(kind))) return fail('EFFECT_NOT_ALLOWED', 'Effectful, natural-language, and custom-code nodes are not allowed.');
			for (const d of validateFlow(flow, { flows: parsed })) if (d.severity === 'error') return fail('INVALID_FLOW', 'Flow validation failed.', [diagnostic(d.code, d.message)]);
			const findCalls = (body: unknown): string[] => {
				if (!Array.isArray(body)) return [];
				const found: string[] = [];
				for (const node of body) if (node && typeof node === 'object') {
					const row = node as Record<string, unknown>;
					if (row.kind === 'subflowCall' && typeof row.flowId === 'string') found.push(row.flowId);
					for (const key of ['body', 'then', 'else', 'default']) found.push(...findCalls(row[key]));
					if (row.catch && typeof row.catch === 'object') found.push(...findCalls((row.catch as Record<string, unknown>).body));
					if (Array.isArray(row.cases)) for (const c of row.cases) if (c && typeof c === 'object') found.push(...findCalls((c as Record<string, unknown>).body));
				}
				return found;
			};
			if (findCalls(flow.body).some((id) => !flowMap.has(id))) return fail('UNKNOWN_SUBFLOW', 'Every called subflow must be explicitly included.');
		}
		const result = await executeFlow(parsed[0]!, input as Record<string, unknown>, {
			flows: parsed.slice(1), maxSteps: limits.maxSteps, timeoutMs: limits.timeoutMs, maxRecursionDepth: limits.maxRecursionDepth,
			// Deliberately no host is forwarded, regardless of any extra caller properties.
		});
		return result.error
			? { outputs: {}, trace: result.trace, diagnostics: [diagnostic(result.error.code, 'Flow execution failed.')] }
			: { outputs: result.outputs, trace: result.trace, diagnostics: [] };
	} catch (error) {
		const message = error instanceof Error ? error.message : '';
		return fail('BAD_INPUT', message === 'Invalid runtime limit.' ? message : 'Request contains invalid or non-JSON input.');
	}
}

export async function runFlow(request: RunFlowRequest): Promise<RunFlowResult> {
	if (activeRuns >= MAX_CONCURRENT_RUNS)
		return fail('CONCURRENCY_LIMIT', 'Node Flow runtime is at its active-run limit.');
	activeRuns++;
	try {
		return await runFlowInternal(request);
	} finally {
		activeRuns--;
	}
}
