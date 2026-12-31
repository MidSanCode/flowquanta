/** Lifecycle states for a provider-neutral task session. */
export type AgentStatus = 'queued' | 'running' | 'stopping' | 'stopped' | 'completed' | 'failed';

/** Aggregated usage counters. Cache hit rate is cacheReadTokens/inputTokens, or zero with no input. */
export type AgentMetrics = Readonly<{
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	cacheHitRate: number;
}>;

/** User-visible conversation entry; system rules are held separately by the session. */
export type AgentMessage = Readonly<{
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string;
	at: number;
}>;

type EventBase = Readonly<{ at: number }>;
/** Bounded progress and terminal events emitted by an AgentSession. */
export type AgentEvent =
	| (EventBase & { type: 'status'; status: AgentStatus })
	| (EventBase & { type: 'progress'; message: string; metrics?: Partial<AgentMetrics> })
	| (EventBase & { type: 'assistant'; message: string; metrics?: Partial<AgentMetrics> })
	| (EventBase & {
			type: 'tool';
			name: string;
			input?: string;
			output?: string;
			metrics?: Partial<AgentMetrics>;
	  })
	| (EventBase & { type: 'interjection'; message: string })
	| (EventBase & { type: 'stopped'; reason?: string })
	| (EventBase & { type: 'completed'; result?: unknown })
	| (EventBase & { type: 'failed'; error: string });

type AgentEventInput = {
	[K in AgentEvent['type']]: Omit<Extract<AgentEvent, { type: K }>, 'at'>;
}[AgentEvent['type']];

/** Events a task may publish. Status and terminal events belong to the session core. */
export type AgentEmitEvent =
	| { type: 'progress'; message: string; metrics?: Partial<AgentMetrics> }
	| { type: 'assistant'; message: string; metrics?: Partial<AgentMetrics> }
	| {
			type: 'tool';
			name: string;
			input?: unknown;
			output?: unknown;
			metrics?: Partial<AgentMetrics>;
	  };

/** Callback supplied to an injected task for publishing progress. */
export type AgentEmit = (event: AgentEmitEvent) => void;
/** Host-owned work implementation; this package does not call a model or execute tools. */
export type AgentTask<TContext, TResult> = (
	context: TContext,
	emit: AgentEmit,
	signal: AbortSignal,
) => Promise<TResult>;

/** Dependencies and resource caps for a new AgentSession. */
export type AgentSessionOptions<TContext, TResult> = {
	context: TContext;
	task: AgentTask<TContext, TResult>;
	systemRules?: string;
	metrics?: Partial<AgentMetrics>;
	maxEvents?: number;
	maxMessages?: number;
	maxMessageLength?: number;
	maxRuntimeMs?: number;
};

/** Defensive point-in-time view of session state and bounded event/message logs. */
export type AgentSnapshot<TResult> = Readonly<{
	status: AgentStatus;
	metrics: AgentMetrics;
	messages: readonly AgentMessage[];
	events: readonly AgentEvent[];
	result?: TResult;
	error?: string;
}>;

const DEFAULT_MAX_EVENTS = 1000;
const DEFAULT_MAX_MESSAGES = 200;
const DEFAULT_MAX_MESSAGE_LENGTH = 16_000;
const DEFAULT_MAX_RUNTIME_MS = 10 * 60_000;

function nonNegativeInteger(value: unknown, fallback = 0): number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: fallback;
}

function makeMetrics(patch: Partial<AgentMetrics> = {}, previous?: AgentMetrics): AgentMetrics {
	const inputTokens = nonNegativeInteger(patch.inputTokens, previous?.inputTokens ?? 0);
	const outputTokens = nonNegativeInteger(patch.outputTokens, previous?.outputTokens ?? 0);
	const totalTokens = nonNegativeInteger(patch.totalTokens, inputTokens + outputTokens);
	const cacheReadTokens = Math.min(
		nonNegativeInteger(patch.cacheReadTokens, previous?.cacheReadTokens ?? 0),
		inputTokens,
	);
	const cacheWriteTokens = nonNegativeInteger(
		patch.cacheWriteTokens,
		previous?.cacheWriteTokens ?? 0,
	);
	return {
		inputTokens,
		outputTokens,
		totalTokens,
		cacheReadTokens,
		cacheWriteTokens,
		cacheHitRate: inputTokens === 0 ? 0 : cacheReadTokens / inputTokens,
	};
}

function abortError(reason = 'Agent session stopped'): Error {
	const error = new Error(reason);
	error.name = 'AbortError';
	return error;
}

function isActive(status: AgentStatus): boolean {
	return status === 'queued' || status === 'running' || status === 'stopping';
}

/**
 * Framework-neutral, provider-neutral session state machine. The host supplies the
 * task; this module never calls a model, network, tool, or code executor itself.
 */
export class AgentSession<TContext, TResult> {
	private readonly context: TContext;
	private readonly task: AgentTask<TContext, TResult>;
	private readonly systemRules: string | undefined;
	private readonly maxEvents: number;
	private readonly maxMessages: number;
	private readonly maxMessageLength: number;
	private readonly maxRuntimeMs: number;
	private readonly controller = new AbortController();
	private readonly eventLog: AgentEvent[] = [];
	private readonly messageLog: AgentMessage[] = [];
	private metrics: AgentMetrics;
	private statusValue: AgentStatus = 'queued';
	private resultValue: TResult | undefined;
	private errorValue: string | undefined;
	private terminalError: Error | undefined;
	private runPromise?: Promise<TResult>;
	private stopPromise?: Promise<void>;
	private releaseStopWait?: () => void;
	private readonly stopWait: Promise<void>;
	private timer?: ReturnType<typeof setTimeout>;

	/** Creates a bounded session without starting its injected task. */
	constructor(options: AgentSessionOptions<TContext, TResult>) {
		if (
			!Number.isInteger(options.maxEvents ?? DEFAULT_MAX_EVENTS) ||
			(options.maxEvents ?? DEFAULT_MAX_EVENTS) < 1
		)
			throw new RangeError('maxEvents must be a positive integer');
		if (
			!Number.isInteger(options.maxMessages ?? DEFAULT_MAX_MESSAGES) ||
			(options.maxMessages ?? DEFAULT_MAX_MESSAGES) < 1
		)
			throw new RangeError('maxMessages must be a positive integer');
		if (
			!Number.isInteger(options.maxMessageLength ?? DEFAULT_MAX_MESSAGE_LENGTH) ||
			(options.maxMessageLength ?? DEFAULT_MAX_MESSAGE_LENGTH) < 1
		)
			throw new RangeError('maxMessageLength must be a positive integer');
		if (
			!Number.isInteger(options.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS) ||
			(options.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS) < 1
		)
			throw new RangeError('maxRuntimeMs must be a positive integer');
		this.context = options.context;
		this.task = options.task;
		this.systemRules = options.systemRules;
		this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
		this.maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
		this.maxMessageLength = options.maxMessageLength ?? DEFAULT_MAX_MESSAGE_LENGTH;
		this.maxRuntimeMs = options.maxRuntimeMs ?? DEFAULT_MAX_RUNTIME_MS;
		this.metrics = makeMetrics(options.metrics);
		this.stopWait = new Promise<void>((resolve) => {
			this.releaseStopWait = resolve;
		});
		if (this.systemRules !== undefined) this.addMessage('system', this.systemRules);
		this.record({ type: 'status', status: 'queued' });
	}

	/** Returns the current lifecycle state. */
	get status(): AgentStatus {
		return this.statusValue;
	}

	/** Returns a copy of the bounded event log. */
	get events(): readonly AgentEvent[] {
		return this.eventLog.slice();
	}

	/** Starts once. Repeated calls return the same promise, so callers can safely race start(). */
	start(): Promise<TResult> {
		if (this.runPromise) return this.runPromise;
		if (this.statusValue !== 'queued')
			return Promise.reject(new Error(`Cannot start session in ${this.statusValue} state`));
		this.setStatus('running');
		const taskPromise = Promise.resolve().then(() =>
			this.task(this.context, (event) => this.emit(event), this.controller.signal),
		);
		taskPromise.catch(() => undefined);
		this.runPromise = Promise.race([
			taskPromise.then((result) => {
				if (this.statusValue === 'running') {
					this.resultValue = result;
					this.setStatus('completed');
					this.record({ type: 'completed', result });
				}
				return result;
			}),
			this.stopWait.then(() => Promise.reject<TResult>(this.terminalError ?? abortError())),
		]).catch((error: unknown) => {
			if (this.statusValue === 'running') {
				const normalized = error instanceof Error ? error : new Error(String(error));
				this.errorValue = normalized.message;
				this.setStatus('failed');
				this.record({ type: 'failed', error: normalized.message });
			}
			throw error;
		});
		this.timer = setTimeout(() => this.failRuntime(), this.maxRuntimeMs);
		return this.runPromise;
	}

	/** Requests cancellation. It is idempotent and resolves even if a task ignores its signal. */
	stop(reason = 'stopped'): Promise<void> {
		if (this.stopPromise) return this.stopPromise;
		if (this.statusValue === 'queued') {
			this.setStatus('stopping');
			this.controller.abort(reason);
			this.finishStopped(reason);
			this.stopPromise = Promise.resolve();
			return this.stopPromise;
		}
		if (this.statusValue === 'running') {
			this.setStatus('stopping');
			this.terminalError = new Error(reason);
			this.controller.abort(reason);
			this.finishStopped(reason);
		}
		this.stopPromise = Promise.resolve();
		return this.stopPromise;
	}

	/** Adds an explicit user message; it never changes the immutable system rules. */
	interrupt(text: string): void {
		if (!isActive(this.statusValue))
			throw new Error(`Cannot interrupt session in ${this.statusValue} state`);
		this.addMessage('user', text);
		this.record({ type: 'interjection', message: text });
	}

	/** Returns a detached view of current status, metrics, messages, events, and terminal result/error. */
	snapshot(): AgentSnapshot<TResult> {
		const snapshot: {
			status: AgentStatus;
			metrics: AgentMetrics;
			messages: readonly AgentMessage[];
			events: readonly AgentEvent[];
			result?: TResult;
			error?: string;
		} = {
			status: this.statusValue,
			metrics: { ...this.metrics },
			messages: this.messageLog.filter((message) => message.role !== 'system'),
			events: this.eventLog.slice(),
		};
		if (this.resultValue !== undefined) snapshot.result = this.resultValue;
		if (this.errorValue !== undefined) snapshot.error = this.errorValue;
		return snapshot;
	}

	private emit(event: AgentEmitEvent): void {
		if (!isActive(this.statusValue)) return;
		if (event.metrics) this.metrics = makeMetrics(event.metrics, this.metrics);
		if (event.type === 'progress') {
			this.record({
				type: 'progress',
				message: this.checkedText(event.message),
				...(event.metrics ? { metrics: event.metrics } : {}),
			});
		} else if (event.type === 'assistant') {
			const message = this.checkedText(event.message);
			this.addMessage('assistant', message);
			this.record({
				type: 'assistant',
				message,
				...(event.metrics ? { metrics: event.metrics } : {}),
			});
		} else {
			const name = this.checkedText(event.name);
			if (event.input !== undefined)
				this.addMessage(
					'tool',
					`${name}: ${this.safeValue(event.input)}`.slice(0, this.maxMessageLength),
				);
			this.record({
				type: 'tool',
				name,
				...(event.input === undefined ? {} : { input: this.safeValue(event.input) }),
				...(event.output === undefined ? {} : { output: this.safeValue(event.output) }),
				...(event.metrics ? { metrics: event.metrics } : {}),
			});
		}
	}

	private checkedText(text: string): string {
		if (typeof text !== 'string' || text.length === 0)
			throw new RangeError('message must be a non-empty string');
		if (text.length > this.maxMessageLength)
			throw new RangeError('message exceeds maxMessageLength');
		return text;
	}

	private safeValue(value: unknown): string {
		try {
			const text = typeof value === 'string' ? value : JSON.stringify(value);
			return (text ?? String(value)).slice(0, this.maxMessageLength);
		} catch {
			return '[unserializable]';
		}
	}

	private addMessage(role: AgentMessage['role'], content: string): void {
		const checked = this.checkedText(content);
		if (this.messageLog.length >= this.maxMessages) {
			this.failLimit('message limit exceeded');
			throw new RangeError('message limit exceeded');
		}
		this.messageLog.push({ role, content: checked, at: Date.now() });
	}

	private record(event: AgentEventInput): void {
		if (this.eventLog.length >= this.maxEvents) {
			this.failLimit('event limit exceeded');
			return;
		}
		this.eventLog.push({ ...event, at: Date.now() } as AgentEvent);
	}

	private setStatus(status: AgentStatus): void {
		this.statusValue = status;
		this.record({ type: 'status', status });
	}

	private failLimit(message: string): void {
		if (!isActive(this.statusValue)) return;
		this.errorValue = message;
		this.terminalError = new Error(message);
		this.controller.abort(message);
		this.setStatus('failed');
		this.record({ type: 'failed', error: message });
		this.releaseStopWait?.();
	}

	private failRuntime(): void {
		if (this.statusValue !== 'running') return;
		const error = 'Agent session exceeded maxRuntimeMs';
		this.errorValue = error;
		this.terminalError = new Error(error);
		this.controller.abort(error);
		this.setStatus('failed');
		this.record({ type: 'failed', error });
		this.releaseStopWait?.();
	}

	private finishStopped(reason: string): void {
		if (this.statusValue === 'stopped') return;
		this.statusValue = 'stopped';
		this.record({ type: 'stopped', reason });
		this.releaseStopWait?.();
		if (this.timer) clearTimeout(this.timer);
	}
}

/** Computes a clamped cache-hit fraction; zero input is defined as 0 rather than NaN. */
export function cacheHitRate(inputTokens: number, cacheReadTokens: number): number {
	const input = nonNegativeInteger(inputTokens);
	const cached = Math.min(nonNegativeInteger(cacheReadTokens), input);
	return input === 0 ? 0 : cached / input;
}
