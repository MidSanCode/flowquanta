import { stableStringify, validateFlow, type Expr, type FlowDoc, type Statement } from '@flowquanta/ir';

export type RuntimeValue = unknown;
export type RuntimeStatus = 'completed'|'breakpoint'|'error';
export type TraceEntry = { nodeId: string; kind: Statement['kind']; status: RuntimeStatus; varsSnapshot: Record<string, RuntimeValue>; output?: RuntimeValue; message?: string; iteration?: number };
export type RuntimeError = { code: string; message: string; nodeId?: string };
export type HttpRequest = { method: string; url: string; headers?: Record<string, unknown>; body?: unknown; timeoutMs?: number };
export type FileRequest = { op: 'read'|'write'|'append'|'delete'|'exists'; path: string; encoding?: string; content?: unknown };
export type RuntimeHost = {
	http?: (request: HttpRequest) => RuntimeValue | Promise<RuntimeValue>;
	file?: (request: FileRequest) => RuntimeValue | Promise<RuntimeValue>;
	ai?: (request: { prompt: unknown; model?: string; schema?: unknown }) => RuntimeValue | Promise<RuntimeValue>;
	db?: (request: { connection: string; query: unknown; params?: unknown[] }) => RuntimeValue | Promise<RuntimeValue>;
	nl?: (request: { intent: string; inputs: Record<string, unknown>; generated?: unknown }) => RuntimeValue | Promise<RuntimeValue>;
	log?: (level: 'info'|'warn'|'error', message: string, data?: unknown) => void;
};
export type ExecuteOptions = {
	flows?: readonly FlowDoc[];
	host?: RuntimeHost;
	maxSteps?: number;
	timeoutMs?: number;
	maxRecursionDepth?: number;
	breakpoints?: ReadonlySet<string> | readonly string[];
	pauseAfterSteps?: number;
	/** @internal Depth propagated by subflow calls. */
	internalDepth?: number;
	/** @internal Shared step, timeout and stepping budget for subflows. */
	internalBudget?: { remainingSteps: number; deadline: number; remainingPauseSteps: number };
};
export type ExecuteResult = { outputs: Record<string, RuntimeValue>; trace: TraceEntry[]; error?: RuntimeError; paused?: boolean; resume?: () => Promise<ExecuteResult>; steps: number; varsSnapshot: Record<string, RuntimeValue> };
export type RuntimeTestCase = { flowId?: string; inputs: Record<string, unknown>; expectedOutputs: Record<string, unknown>; name?: string };
export type RuntimeTestResult = { name: string; passed: boolean; actual: ExecuteResult; expected: Record<string, unknown>; message?: string };
export type RuntimeTestCaseDocument = { flowId: string; cases: RuntimeTestCase[] };

type Env = Map<string, RuntimeValue>;
type Signal = { kind: 'return'; value: RuntimeValue } | { kind: 'break' } | { kind: 'continue' } | { kind: 'pause'; resume: () => Promise<Signal | undefined> };
class RuntimeFault extends Error {
	constructor(readonly code: string, message: string, readonly nodeId?: string) { super(message); this.name = 'RuntimeFault'; }
}
class RuntimeSignal extends Error {
	constructor(readonly signal: Signal) { super(signal.kind); }
}

function toRecord(env: Env): Record<string, RuntimeValue> {
	return Object.fromEntries([...env.entries()].map(([key, value]) => [key, cloneValue(value)]));
}
function cloneValue<T>(value: T): T {
	if (value === undefined || value === null || typeof value !== 'object') return value;
	try { return structuredClone(value); } catch { return value; }
}
function equalValues(left: unknown, right: unknown): boolean {
	if (left instanceof Map || right instanceof Map) {
		if (left instanceof Map && right instanceof Map) return left.size === right.size && [...left.entries()].every(([key, value], index) => { const other = [...right.entries()][index]; if (!other) return false; return equalValues(key, other[0]) && equalValues(value, other[1]); });
		const map = left instanceof Map ? left : right as Map<unknown, unknown>;
		const object = left instanceof Map ? right : left;
		return !!object && typeof object === 'object' && !(object instanceof Map) && map.size === Object.keys(object).length && [...map.entries()].every(([key, value]) => typeof key === 'string' && Object.hasOwn(object, key) && equalValues(value, (object as Record<string, unknown>)[key]));
	}
	try { return stableStringify(left) === stableStringify(right); } catch { return Object.is(left, right); }
}
function asNumber(value: unknown, label: string): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) throw new RuntimeFault('TYPE_ERROR', `${label} must be a finite number.`);
	return value;
}
function asInteger(value: unknown, label: string): number {
	const number = asNumber(value, label);
	if (!Number.isInteger(number)) throw new RuntimeFault('TYPE_ERROR', `${label} must be an integer.`);
	return number;
}
function asString(value: unknown, label: string): string {
	if (typeof value !== 'string') throw new RuntimeFault('TYPE_ERROR', `${label} must be a string.`);
	return value;
}
function compareCodePoints(left: string, right: string): number {
	const a = [...left].map((item) => item.codePointAt(0)!);
	const b = [...right].map((item) => item.codePointAt(0)!);
	for (let index = 0; index < Math.min(a.length, b.length); index++) if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
	return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
async function invokeHost<T>(operation: () => T | Promise<T>, timeoutMs: number, nodeId: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			Promise.resolve().then(operation),
			new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new RuntimeFault('TIMEOUT', `Host operation exceeded the ${timeoutMs} ms time limit.`, nodeId)), timeoutMs); }),
		]);
	} finally { if (timer !== undefined) clearTimeout(timer); }
}
function getMember(target: unknown, key: unknown, nodeId?: string): unknown {
	if (target === null || target === undefined) throw new RuntimeFault('NULL_ACCESS', 'Cannot read a field or index from null.', nodeId);
	if (Array.isArray(target) || typeof target === 'string') {
		if (key === 'length') return typeof target === 'string' ? [...target].length : target.length;
		const index = typeof key === 'number' ? key : Number(key);
		if (!Number.isInteger(index) || index < 0 || index >= target.length) throw new RuntimeFault('INDEX_OUT_OF_RANGE', `Index ${String(key)} is outside the collection.`, nodeId);
		return typeof target === 'string' ? [...target][index] : target[index];
	}
	if (target instanceof Map) return target.get(key);
	if (typeof target === 'object' && typeof key === 'string') return (target as Record<string, unknown>)[key];
	throw new RuntimeFault('TYPE_ERROR', `Cannot access member ${String(key)} on this value.`, nodeId);
}
function setMember(target: unknown, key: unknown, value: unknown, nodeId: string): void {
	if (!target || typeof target !== 'object') throw new RuntimeFault('ASSIGN_TARGET', 'Assignment target must be a variable, object field or list index.', nodeId);
	if (Array.isArray(target)) {
		const index = Number(key);
		if (!Number.isInteger(index) || index < 0 || index >= target.length) throw new RuntimeFault('INDEX_OUT_OF_RANGE', `Index ${String(key)} is outside the list.`, nodeId);
		target[index] = value;
		return;
	}
	if (target instanceof Map) { target.set(key, value); return; }
	if (typeof key !== 'string') throw new RuntimeFault('ASSIGN_TARGET', 'Object property names must be strings.', nodeId);
	(target as Record<string, unknown>)[key] = value;
}
function isTruthy(value: unknown): boolean {
	if (typeof value !== 'boolean') throw new RuntimeFault('TYPE_ERROR', 'Conditions must evaluate to a boolean.');
	return value;
}
function evaluateBuiltin(name: string, args: unknown[], nodeId?: string): unknown {
	switch (name) {
		case 'str.contains': return asString(args[0], 'first argument').includes(asString(args[1], 'second argument'));
		case 'str.length': return [...asString(args[0], 'argument')].length;
		case 'list.length': if (!Array.isArray(args[0])) throw new RuntimeFault('TYPE_ERROR', 'list.length expects a list.', nodeId); return args[0].length;
		case 'math.round': return Math.floor(asNumber(args[0], 'argument') + 0.5);
		case 'math.abs': return Math.abs(asNumber(args[0], 'argument'));
		case 'json.parse': try { return JSON.parse(asString(args[0], 'argument')) as unknown; } catch (error) { throw new RuntimeFault('JSON_PARSE_ERROR', error instanceof Error ? error.message : String(error), nodeId); }
		case 'safeGet': try { return getMember(args[0], args[1], nodeId) ?? null; } catch { return null; }
		case 'idiv': { const left = asInteger(args[0], 'first argument'); const right = asInteger(args[1], 'second argument'); if (right === 0) throw new RuntimeFault('DIVISION_BY_ZERO', 'Integer division by zero.', nodeId); return Math.trunc(left / right); }
		default: throw new RuntimeFault('UNKNOWN_BUILTIN', `Unknown built-in function: ${name}`, nodeId);
	}
}

function evaluate(expression: Expr | undefined, env: Env, nodeId?: string): unknown {
	if (!expression) return undefined;
	switch (expression.kind) {
		case 'lit': return cloneValue(expression.value);
		case 'var': if (!env.has(expression.name)) throw new RuntimeFault('UNDECLARED_VARIABLE', `Variable is not defined: ${expression.name}`, nodeId); return env.get(expression.name);
		case 'field': return getMember(evaluate(expression.object, env, nodeId), expression.name, nodeId);
		case 'index': return getMember(evaluate(expression.object, env, nodeId), evaluate(expression.index, env, nodeId), nodeId);
		case 'list': return expression.items.map((item) => evaluate(item, env, nodeId));
		case 'map': return new Map(expression.entries.map((entry) => [entry.key, evaluate(entry.value, env, nodeId)]));
		case 'unop': {
			const value = evaluate(expression.value, env, nodeId);
			if (expression.op === 'not') return !isTruthy(value);
			return -asNumber(value, 'unary operand');
		}
		case 'ternary': return isTruthy(evaluate(expression.cond, env, nodeId)) ? evaluate(expression.then, env, nodeId) : evaluate(expression.otherwise, env, nodeId);
		case 'call': return evaluateBuiltin(expression.fn, expression.args.map((arg) => evaluate(arg, env, nodeId)), nodeId);
		case 'lambda': throw new RuntimeFault('UNSUPPORTED_EXPRESSION', 'Lambda values are reserved for supported higher-order built-ins.', nodeId);
		case 'binop': {
			if (expression.op === 'and') return isTruthy(evaluate(expression.left, env, nodeId)) && isTruthy(evaluate(expression.right, env, nodeId));
			if (expression.op === 'or') return isTruthy(evaluate(expression.left, env, nodeId)) || isTruthy(evaluate(expression.right, env, nodeId));
			const left = evaluate(expression.left, env, nodeId); const right = evaluate(expression.right, env, nodeId);
			switch (expression.op) {
				case '+': if (typeof left === 'string' && typeof right === 'string') return left + right; return asNumber(left, 'left operand') + asNumber(right, 'right operand');
				case '-': return asNumber(left, 'left operand') - asNumber(right, 'right operand');
				case '*': return asNumber(left, 'left operand') * asNumber(right, 'right operand');
				case '/': { const divisor = asNumber(right, 'right operand'); if (divisor === 0) throw new RuntimeFault('DIVISION_BY_ZERO', 'Division by zero.', nodeId); return asNumber(left, 'left operand') / divisor; }
				case '%': { const divisor = asNumber(right, 'right operand'); if (divisor === 0) throw new RuntimeFault('DIVISION_BY_ZERO', 'Modulo by zero.', nodeId); return asNumber(left, 'left operand') % divisor; }
				case '??': return left === null || left === undefined ? right : left;
				case '==': return equalValues(left, right);
				case '!=': return !equalValues(left, right);
				case '<': case '<=': case '>': case '>=': {
					if (typeof left === 'number' && typeof right === 'number') return expression.op === '<' ? left < right : expression.op === '<=' ? left <= right : expression.op === '>' ? left > right : left >= right;
					if (typeof left === 'string' && typeof right === 'string') { const order = compareCodePoints(left, right); return expression.op === '<' ? order < 0 : expression.op === '<=' ? order <= 0 : expression.op === '>' ? order > 0 : order >= 0; }
					throw new RuntimeFault('TYPE_ERROR', `Operator ${expression.op} expects two numbers or two strings.`, nodeId);
				}
			}
		}
	}
}

function mergeScope(parent: Env, child: Env): void {
	for (const [key, value] of child) if (parent.has(key)) parent.set(key, value);
}

export async function executeFlow(flowInput: FlowDoc, inputs: Record<string, unknown> = {}, options: ExecuteOptions = {}): Promise<ExecuteResult> {
	const trace: TraceEntry[] = [];
	const env: Env = new Map();
	const maxSteps = Math.max(1, options.maxSteps ?? 10_000);
	const timeoutMs = Math.max(1, options.timeoutMs ?? 2_000);
	const maxRecursionDepth = Math.max(1, options.maxRecursionDepth ?? 32);
	const executionDepth = options.internalDepth ?? 0;
	const startedAt = Date.now();
	let steps = 0;
	const budget = options.internalBudget ?? { remainingSteps: maxSteps, deadline: startedAt + timeoutMs, remainingPauseSteps: options.pauseAfterSteps ?? Number.POSITIVE_INFINITY };
	const host = options.host ?? {};
	const breakpoints = options.breakpoints instanceof Set ? options.breakpoints : new Set(options.breakpoints ?? []);
	const flows = new Map((options.flows ?? []).map((item) => [item.id, item]));
	const failureResult = (error: unknown): ExecuteResult => {
		const fault = error instanceof RuntimeFault ? error : new RuntimeFault('RUNTIME_ERROR', error instanceof Error ? error.message : String(error));
		if (!trace.length || trace.at(-1)?.status !== 'error') trace.push({ nodeId: fault.nodeId ?? 'flow', kind: 'note', status: 'error', varsSnapshot: toRecord(env), message: fault.message });
		try { host.log?.('error', fault.message, { code: fault.code, nodeId: fault.nodeId }); } catch { /* Logging must not hide the interpreter result. */ }
		return { outputs: {}, trace, error: { code: fault.code, message: fault.message, ...(fault.nodeId ? { nodeId: fault.nodeId } : {}) }, steps, varsSnapshot: toRecord(env) };
	};
	const tick = (nodeId?: string): void => {
		steps += 1;
		budget.remainingSteps -= 1;
		if (budget.remainingSteps < 0) throw new RuntimeFault('STEP_LIMIT', `Execution stopped after exceeding ${maxSteps} steps.`, nodeId);
		if (Date.now() > budget.deadline) throw new RuntimeFault('TIMEOUT', `Execution exceeded the ${timeoutMs} ms time limit.`, nodeId);
		if (Number.isFinite(budget.remainingPauseSteps)) budget.remainingPauseSteps -= 1;
	};
	const remainingTime = (): number => Math.max(1, budget.deadline - Date.now());
	const record = (statement: Statement, status: RuntimeStatus, output?: unknown, message?: string, scope: Env = env): void => {
		trace.push({ nodeId: statement.id, kind: statement.kind, status, varsSnapshot: toRecord(scope), ...(output !== undefined ? { output: cloneValue(output) } : {}), ...(message ? { message } : {}) });
	};
	const pause = (resume: () => Promise<Signal | undefined>): Signal => ({ kind: 'pause', resume });
	const continueAfterPause = (
		signal: Signal | undefined,
		continuation: (settled: Signal | undefined) => Signal | undefined | Promise<Signal | undefined>,
		onResumeError?: (error: unknown) => Signal | undefined | Promise<Signal | undefined>,
	): Signal | undefined | Promise<Signal | undefined> => {
		if (signal?.kind !== 'pause') return continuation(signal);
		return pause(async () => {
			let resumed: Signal | undefined;
			try { resumed = await signal.resume(); }
			catch (error) { if (onResumeError) return onResumeError(error); throw error; }
			return continueAfterPause(resumed, continuation, onResumeError);
		});
	};
	const runBody = async (body: Statement[], scope: Env, depth: number, startIndex = 0, skipBreakpoint?: string): Promise<Signal | undefined> => {
		for (let index = startIndex; index < body.length; index++) {
			const statement = body[index]!;
			if (budget.remainingPauseSteps <= 0) return pause(async () => { if (Number.isFinite(budget.remainingPauseSteps)) budget.remainingPauseSteps += 1; return runBody(body, scope, depth, index, skipBreakpoint); });
			if (breakpoints.has(statement.id) && statement.id !== skipBreakpoint) { record(statement, 'breakpoint', undefined, 'Execution paused at breakpoint.', scope); return pause(() => runBody(body, scope, depth, index, statement.id)); }
			tick(statement.id);
			try {
				const signal = await runStatement(statement, scope, depth);
				if (signal?.kind === 'pause') return pause(async () => {
					const nestedSignal = await signal.resume();
					if (nestedSignal?.kind === 'pause') return pause(async () => (await nestedSignal.resume()) ?? runBody(body, scope, depth, index + 1));
					return nestedSignal ?? runBody(body, scope, depth, index + 1);
				});
				if (signal) return signal;
			} catch (error) {
				if (error instanceof RuntimeSignal) return error.signal;
				const fault = error instanceof RuntimeFault ? error : new RuntimeFault('HOST_ERROR', error instanceof Error ? error.message : String(error), statement.id);
				record(statement, 'error', undefined, fault.message, scope);
				throw fault.nodeId ? fault : new RuntimeFault(fault.code, fault.message, statement.id);
			}
		}
		return undefined;
	};
	const runStatement = async (statement: Statement, scope: Env, depth: number): Promise<Signal | undefined> => {
		if (depth > maxRecursionDepth) throw new RuntimeFault('RECURSION_LIMIT', `Subflow recursion exceeded ${maxRecursionDepth}.`, statement.id);
		const nested = async (body: Statement[], base = scope): Promise<Signal | undefined> => {
			const child = new Map(base);
			const signal = await runBody(body, child, depth);
			mergeScope(base, child);
			return signal;
		};
		let output: unknown;
		switch (statement.kind) {
			case 'let': output = evaluate(statement.init, scope, statement.id); scope.set(statement.name, output); break;
			case 'assign': {
				output = evaluate(statement.value, scope, statement.id);
				if (statement.target.kind === 'var') {
					if (!scope.has(statement.target.name)) throw new RuntimeFault('UNDECLARED_VARIABLE', `Cannot assign to undeclared variable ${statement.target.name}.`, statement.id);
					scope.set(statement.target.name, output);
				} else if (statement.target.kind === 'field') setMember(evaluate(statement.target.object, scope, statement.id), statement.target.name, output, statement.id);
				else if (statement.target.kind === 'index') setMember(evaluate(statement.target.object, scope, statement.id), evaluate(statement.target.index, scope, statement.id), output, statement.id);
				else throw new RuntimeFault('ASSIGN_TARGET', 'Assignment target must be a variable, field or list index.', statement.id);
				break;
			}
			case 'exprStmt': output = evaluate(statement.expr, scope, statement.id); break;
			case 'return': output = evaluate(statement.value, scope, statement.id); record(statement, 'completed', output, undefined, scope); throw new RuntimeSignal({ kind: 'return', value: output });
			case 'break': record(statement, 'completed', undefined, undefined, scope); throw new RuntimeSignal({ kind: 'break' });
			case 'continue': record(statement, 'completed', undefined, undefined, scope); throw new RuntimeSignal({ kind: 'continue' });
			case 'throw': throw new RuntimeFault('USER_THROW', String(evaluate(statement.value, scope, statement.id)), statement.id);
			case 'note': output = statement.text; break;
			case 'if': {
				const branch = isTruthy(evaluate(statement.cond, scope, statement.id)) ? statement.then : statement.else;
				return await continueAfterPause(await nested(branch), (signal) => { record(statement, 'completed', undefined, undefined, scope); return signal; });
			}
			case 'switch': {
				const value = evaluate(statement.value, scope, statement.id);
				const branch = statement.cases.find((item) => equalValues(evaluate(item.match, scope, statement.id), value))?.body ?? statement.default;
				return await continueAfterPause(await nested(branch), (signal) => { record(statement, 'completed', undefined, undefined, scope); return signal; });
			}
			case 'foreach': {
				const collection = evaluate(statement.collection, scope, statement.id);
				const entries: [unknown, unknown][] = Array.isArray(collection) ? collection.map((value, index) => [index, value]) : collection instanceof Map ? [...collection.entries()] : collection && typeof collection === 'object' ? Object.entries(collection) : typeof collection === 'string' ? [...collection].map((value, index) => [index, value]) : (() => { throw new RuntimeFault('TYPE_ERROR', 'foreach expects a list, map or string.', statement.id); })();
				const runEntries = async (start: number): Promise<Signal | undefined> => {
					for (let index = start; index < entries.length; index++) {
						tick(statement.id);
						const [key, value] = entries[index]!;
						const iterationEnv = new Map(scope); iterationEnv.set(statement.item, value); if (statement.index) iterationEnv.set(statement.index, key);
						const signal = await runBody(statement.body, iterationEnv, depth);
						mergeScope(scope, iterationEnv);
						if (signal?.kind === 'pause') {
							const resumeIteration = async (pending: Extract<Signal, { kind: 'pause' }>): Promise<Signal | undefined> => {
								const resumed = await pending.resume();
								mergeScope(scope, iterationEnv);
								if (resumed?.kind === 'pause') return pause(() => resumeIteration(resumed));
								if (resumed?.kind === 'return') return resumed;
								if (resumed?.kind === 'break') return undefined;
								return runEntries(index + 1);
							};
							return pause(() => resumeIteration(signal));
						}
						if (signal?.kind === 'return') { record(statement, 'completed', undefined, undefined, scope); return signal; }
						if (signal?.kind === 'break') break;
					}
					return undefined;
				};
				const signal = await runEntries(0);
				if (signal) { record(statement, 'completed', undefined, undefined, scope); return signal; }
				break;
			}
			case 'while': case 'doWhile': {
				const runLoop = async (first: boolean): Promise<Signal | undefined> => {
					while ((statement.kind === 'doWhile' && first) || isTruthy(evaluate(statement.cond, scope, statement.id))) {
						first = false; tick(statement.id);
						const child = new Map(scope); const signal = await runBody(statement.body, child, depth); mergeScope(scope, child);
						if (signal?.kind === 'pause') return pause(async () => {
							const resumed = await signal.resume();
							if (resumed?.kind === 'return' || resumed?.kind === 'pause') return resumed;
							if (resumed?.kind === 'break') return undefined;
							return runLoop(false);
						});
						if (signal?.kind === 'return') { record(statement, 'completed', undefined, undefined, scope); return signal; }
						if (signal?.kind === 'break') break;
						if (statement.kind === 'doWhile' && !isTruthy(evaluate(statement.cond, scope, statement.id))) break;
					}
					return undefined;
				};
				const signal = await runLoop(true);
				if (signal) { record(statement, 'completed', undefined, undefined, scope); return signal; }
				break;
			}
			case 'try': {
				const runFinally = async (bodySignal?: Signal, bodyError?: unknown): Promise<Signal | undefined> => {
					const finalSignal = await nested(statement.finally);
					return await continueAfterPause(finalSignal, (settledFinally) => {
						record(statement, 'completed', undefined, undefined, scope);
						if (settledFinally) return settledFinally;
						if (bodyError !== undefined) throw bodyError;
						return bodySignal;
					});
				};
				const handleBodyError = async (error: unknown): Promise<Signal | undefined> => {
					if (!statement.catch || !(error instanceof RuntimeFault)) return runFinally(undefined, error);
					const catcher = new Map(scope); catcher.set(statement.catch.errorVar, error.message);
					let catchSignal: Signal | undefined;
					try { catchSignal = await runBody(statement.catch.body, catcher, depth); }
					catch (catchError) { mergeScope(scope, catcher); return runFinally(undefined, catchError); }
					mergeScope(scope, catcher);
					return await continueAfterPause(catchSignal, (settledCatch) => runFinally(settledCatch), (catchError) => runFinally(undefined, catchError));
				};
				let bodySignal: Signal | undefined;
				try { bodySignal = await nested(statement.body); }
				catch (error) { return handleBodyError(error); }
				return await continueAfterPause(bodySignal, (settledBody) => runFinally(settledBody), handleBodyError);
			}
			case 'subflowCall': {
				if (depth + 1 > maxRecursionDepth) throw new RuntimeFault('RECURSION_LIMIT', `Subflow recursion exceeded ${maxRecursionDepth}.`, statement.id);
				const subflow = flows.get(statement.flowId);
				if (!subflow) throw new RuntimeFault('UNKNOWN_SUBFLOW', `Subflow is not available: ${statement.flowId}`, statement.id);
				const subInputs = Object.fromEntries(Object.entries(statement.args).map(([key, value]) => [key, evaluate(value, scope, statement.id)]));
				let forwardedSteps = 0;
				let forwardedTrace = 0;
				const consumeSubflow = (result: ExecuteResult): Signal | undefined => {
					steps += Math.max(0, result.steps - forwardedSteps);
					forwardedSteps = result.steps;
					trace.push(...result.trace.slice(forwardedTrace));
					forwardedTrace = result.trace.length;
					if (result.error) throw new RuntimeFault(result.error.code, result.error.message, statement.id);
					if (result.paused && result.resume) return pause(async () => consumeSubflow(await result.resume!()));
					output = Object.values(result.outputs).length === 1 ? Object.values(result.outputs)[0] : result.outputs;
					if (statement.assignTo) scope.set(statement.assignTo, output);
					return undefined;
				};
				const result = await executeFlow(subflow, subInputs, { ...options, maxSteps, maxRecursionDepth, internalDepth: depth + 1, internalBudget: budget, host, ...(options.flows ? { flows: options.flows } : {}) });
				const signal = consumeSubflow(result);
				if (signal) return signal;
				break;
			}
			case 'http': {
				if (!host.http) throw new RuntimeFault('HOST_NOT_CONFIGURED', 'No HTTP host adapter was supplied.', statement.id);
				const request: HttpRequest = { method: statement.method, url: asString(evaluate(statement.url, scope, statement.id), 'HTTP URL'), ...(statement.headers ? { headers: Object.fromEntries(Object.entries(statement.headers).map(([key, value]) => [key, evaluate(value, scope, statement.id)])) } : {}), ...(statement.body ? { body: evaluate(statement.body, scope, statement.id) } : {}), ...(statement.timeoutMs ? { timeoutMs: statement.timeoutMs } : {}) };
				output = await invokeHost(() => host.http!(request), Math.min(request.timeoutMs ?? remainingTime(), remainingTime()), statement.id); if (statement.assignTo) scope.set(statement.assignTo, output); break;
			}
			case 'file': {
				if (!host.file) throw new RuntimeFault('HOST_NOT_CONFIGURED', 'No file host adapter was supplied.', statement.id);
				output = await invokeHost(() => host.file!({ op: statement.op, path: asString(evaluate(statement.path, scope, statement.id), 'File path'), ...(statement.encoding ? { encoding: statement.encoding } : {}), ...(statement.content ? { content: evaluate(statement.content, scope, statement.id) } : {}) }), remainingTime(), statement.id);
				if (statement.assignTo) scope.set(statement.assignTo, output); break;
			}
			case 'db': {
				if (!host.db) throw new RuntimeFault('HOST_NOT_CONFIGURED', 'No database host adapter was supplied.', statement.id);
				output = await invokeHost(() => host.db!({ connection: statement.connection, query: evaluate(statement.query, scope, statement.id), ...(statement.params ? { params: statement.params.map((value) => evaluate(value, scope, statement.id)) } : {}) }), remainingTime(), statement.id);
				if (statement.assignTo) scope.set(statement.assignTo, output); break;
			}
			case 'ai': {
				if (!host.ai) throw new RuntimeFault('HOST_NOT_CONFIGURED', 'No AI host adapter was supplied.', statement.id);
				output = await invokeHost(() => host.ai!({ prompt: evaluate(statement.prompt, scope, statement.id), ...(statement.model ? { model: statement.model } : {}), ...(statement.schema ? { schema: statement.schema } : {}) }), remainingTime(), statement.id);
				if (statement.assignTo) scope.set(statement.assignTo, output); break;
			}
			case 'nl': {
				if (!host.nl) throw new RuntimeFault('NL_NOT_EXECUTABLE', 'Natural-language node requires generated code or a host NL adapter.', statement.id);
				const args = Object.fromEntries(Object.keys(statement.inputTypes).map((key) => [key, scope.get(key)]));
				output = await invokeHost(() => host.nl!({ intent: statement.intent, inputs: args, ...(statement.generated ? { generated: statement.generated } : {}) }), remainingTime(), statement.id);
				if (statement.assignTo) scope.set(statement.assignTo,output);
				else if (typeof output === 'object' && output !== null) for (const [key, value] of Object.entries(output)) scope.set(key, value);
				break;
			}
			case 'custom': throw new RuntimeFault('CUSTOM_NOT_EXECUTABLE', 'Custom code is not executed by the reference interpreter.', statement.id);
		}
		record(statement, 'completed', output, undefined, scope);
		return undefined;
	};
	try {
		const validation = validateFlow(flowInput, options.flows ? { flows: options.flows } : {});
		const firstError = validation.find((item) => item.severity === 'error');
		if (firstError) throw new RuntimeFault(firstError.code, firstError.message, firstError.nodeId);
		const declared = new Set(flowInput.inputs.map((item) => item.name));
		for (const input of flowInput.inputs) {
			if (Object.prototype.hasOwnProperty.call(inputs, input.name)) env.set(input.name, inputs[input.name]);
			else if (input.default) env.set(input.name, evaluate(input.default, env));
			else if (input.optional) env.set(input.name, null);
			else throw new RuntimeFault('MISSING_INPUT', `Required input is missing: ${input.name}`);
		}
		for (const key of Object.keys(inputs)) if (!declared.has(key)) throw new RuntimeFault('UNKNOWN_INPUT', `Input is not declared by the Flow: ${key}`);
		const finish = (signal: Signal | undefined): ExecuteResult => {
			const paused = signal?.kind === 'pause';
			if (!paused && (signal?.kind === 'break' || signal?.kind === 'continue')) throw new RuntimeFault('INVALID_CONTROL_FLOW', `${signal.kind} escaped its loop.`, trace.at(-1)?.nodeId);
			let outputs: Record<string, unknown> = {};
			if (signal?.kind === 'return') {
				if (flowInput.outputs.length === 1) outputs = { [flowInput.outputs[0]!.name]: signal.value };
				else if (flowInput.outputs.length > 1) {
					const values = signal.value instanceof Map ? Object.fromEntries(signal.value) : signal.value;
					if (!values || typeof values !== 'object' || flowInput.outputs.some((item) => !Object.hasOwn(values, item.name))) throw new RuntimeFault('OUTPUT_SHAPE', 'A multi-output Flow must return an object containing each declared output.');
					outputs = Object.fromEntries(flowInput.outputs.map((item) => [item.name, (values as Record<string, unknown>)[item.name]]));
				}
			}
			if (!paused && flowInput.outputs.length && !signal) throw new RuntimeFault('MISSING_RETURN', 'Flow completed without returning its declared output.');
			return { outputs, trace, ...(paused ? { paused: true, resume: async () => { try { return finish(await signal.resume()); } catch (error) { return failureResult(error); } } } : {}), steps, varsSnapshot: toRecord(env) };
		};
		return finish(await runBody(flowInput.body, env, executionDepth));
	} catch (error) {
		return failureResult(error);
	}
}

function deepEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (left instanceof Map || right instanceof Map) {
		if (left instanceof Map && right instanceof Map) return left.size === right.size && [...left.entries()].every(([key, value], index) => { const other = [...right.entries()][index]; if (!other) return false; return deepEqual(key, other[0]) && deepEqual(value, other[1]); });
		const map = left instanceof Map ? left : right as Map<unknown, unknown>;
		const object = left instanceof Map ? right : left;
		return !!object && typeof object === 'object' && !(object instanceof Map) && map.size === Object.keys(object).length && [...map.entries()].every(([key, value]) => typeof key === 'string' && Object.hasOwn(object, key) && deepEqual(value, (object as Record<string, unknown>)[key]));
	}
	if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
	if (Array.isArray(left) || Array.isArray(right)) return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => deepEqual(value, right[index]));
	const a = Object.keys(left); const b = Object.keys(right);
	return a.length === b.length && a.every((key) => Object.hasOwn(right, key) && deepEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

export async function runTestCases(flow: FlowDoc, cases: readonly RuntimeTestCase[], options: ExecuteOptions = {}): Promise<RuntimeTestResult[]> {
	const results: RuntimeTestResult[] = [];
	for (let index = 0; index < cases.length; index++) {
		const testCase = cases[index]!;
		const actual = await executeFlow(flow, testCase.inputs, options);
		const passed = !actual.error && deepEqual(actual.outputs, testCase.expectedOutputs);
		results.push({ name: testCase.name ?? `case ${index + 1}`, passed, actual, expected: testCase.expectedOutputs, ...(!passed ? { message: actual.error?.message ?? `Expected ${stableStringify(testCase.expectedOutputs)}, received ${stableStringify(actual.outputs)}.` } : {}) });
	}
	return results;
}

/** Parse LGDF test-case JSON (snake_case) into the runtime's camelCase test API. */
export function parseTestCaseDocument(input: unknown): RuntimeTestCaseDocument {
	if (!input || typeof input !== 'object') throw new Error('Test case document must be an object.');
	const document = input as Record<string, unknown>;
	if (typeof document.flow_id !== 'string' || !document.flow_id) throw new Error('Test case document requires flow_id.');
	if (!Array.isArray(document.cases)) throw new Error('Test case document requires a cases array.');
	const cases = document.cases.map((item, index): RuntimeTestCase => {
		if (!item || typeof item !== 'object') throw new Error(`Test case ${index + 1} must be an object.`);
		const row = item as Record<string, unknown>;
		if (!row.inputs || typeof row.inputs !== 'object' || Array.isArray(row.inputs)) throw new Error(`Test case ${index + 1} requires inputs object.`);
		if (!row.expected_outputs || typeof row.expected_outputs !== 'object' || Array.isArray(row.expected_outputs)) throw new Error(`Test case ${index + 1} requires expected_outputs object.`);
		return { flowId: document.flow_id as string, inputs: row.inputs as Record<string, unknown>, expectedOutputs: row.expected_outputs as Record<string, unknown>, ...(typeof row.name === 'string' ? { name: row.name } : {}) };
	});
	return { flowId: document.flow_id, cases };
}

export const RUNTIME_PACKAGE_STATUS = 'implemented' as const;
