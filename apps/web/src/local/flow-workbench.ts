import { parseLgdfJson, serializeLgdfJson } from '@flowquanta/lgdf/format';
import {
	createBrowserProject,
	registerBrowserAsset,
	type ProjectFileAdapter,
} from '@flowquanta/lgdf/browser';
import { FlowDocSchema } from '@flowquanta/ir';

/** Distinguishes a minimal quick draft from a user-answered local questionnaire. */
export type CreationMode = 'quick' | 'questionnaire';

/** User inputs and explicit provider state used to create an offline-first project. */
export type ProjectCreation = {
	mode: CreationMode;
	name: string;
	goal: string;
	answers: Record<string, string>;
	provider: 'offline-draft';
	seeded: boolean;
};

/** Creates local draft metadata; it does not invoke an AI provider. */
export function createProjectDraft(
	mode: CreationMode,
	answers: Record<string, string> = {},
): ProjectCreation {
	const name = answers.name?.trim() || '新 Flow 工程';
	const goal = answers.goal?.trim() || '从一个可验证的待办流程开始';
	return { mode, name, goal, answers, provider: 'offline-draft', seeded: true };
}

/** Normalizes a display name to the safe LGDF project-name alphabet. */
export function projectSlug(name: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/gu, '-')
			.replace(/^-+|-+$/gu, '')
			.slice(0, 48) || `flow-${Date.now()}`
	);
}

/** Copies only the visible bytes of a possibly offset Uint8Array view. */
export function copyBytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const buffer = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(buffer).set(bytes);
	return buffer;
}

/** Creates a real local LGDF project; questionnaire answers remain on-device. */
export async function createOfflineProject(
	adapter: ProjectFileAdapter,
	created: ProjectCreation,
): Promise<string> {
	const projectName = projectSlug(created.name);
	const flowName = projectName.replaceAll('-', '_');
	const flow = FlowDocSchema.parse({
		irVersion: 1,
		id: 'flow_main',
		name: flowName,
		description: created.goal.slice(0, 500),
		inputs: [],
		outputs: [],
		body: [{ id: 'welcome-note', kind: 'note', text: created.goal.slice(0, 500) }],
	});
	await createBrowserProject(adapter, projectName, created.name.slice(0, 80));
	const preferredTarget = created.answers.language?.trim().toLowerCase();
	const allowedTargets = new Set(['typescript', 'python', 'go']);
	if (preferredTarget && allowedTargets.has(preferredTarget)) {
		const config = parseLgdfJson<Record<string, unknown>>(
			await adapter.readText('spec/config.json'),
		);
		config.defaultTarget = preferredTarget;
		config.targets = [
			...new Set([
				...(Array.isArray(config.targets)
					? config.targets.filter((value): value is string => typeof value === 'string')
					: []),
				preferredTarget,
			]),
		];
		await adapter.writeText('spec/config.json', serializeLgdfJson(config));
	}
	await registerBrowserAsset(adapter, 'assets/flow/main.flow.json', JSON.stringify(flow), {
		type: 'text',
		mime: 'application/json',
	});
	return JSON.stringify(flow, null, 2);
}

/** Lifecycle state of the deterministic offline UI mock. */
export type AgentStatus = 'idle' | 'running' | 'stopped' | 'complete';
/** One visible row in the local mock timeline. */
export type AgentEvent = { id: string; stage: string; detail: string; at: number };
/** Local mock state and synthetic metrics; never provider telemetry. */
export type AgentState = {
	status: AgentStatus;
	stage: string;
	progress: number;
	events: AgentEvent[];
	interjections: string[];
	metrics: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		cacheHitRate: number;
	};
};

/** Empty timeline and zero metrics before a local mock is started. */
export const initialAgentState: AgentState = {
	status: 'idle',
	stage: '待命',
	progress: 0,
	events: [],
	interjections: [],
	metrics: {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheHitRate: 0,
	},
};

/** Starts the deterministic, network-free mock agent with explicitly synthetic usage. */
export function startMockAgent(seed = Date.now()): AgentState {
	return {
		...initialAgentState,
		status: 'running',
		stage: '理解目标',
		progress: 18,
		events: [
			{
				id: `evt-${seed}`,
				stage: '理解目标',
				detail: '离线 mock runner 已接管，不会调用网络或执行代码。',
				at: seed,
			},
		],
		metrics: {
			inputTokens: 128,
			outputTokens: 42,
			cacheReadTokens: 96,
			cacheWriteTokens: 32,
			cacheHitRate: 0.75,
		},
	};
}

/** Stops the local mock only; it does not cancel a provider request. */
export function stopAgent(state: AgentState): AgentState {
	if (state.status !== 'running') return state;
	return {
		...state,
		status: 'stopped',
		stage: '已停止',
		events: [
			...state.events,
			{
				id: `stop-${Date.now()}`,
				stage: '已停止',
				detail: '按下停止按钮，草稿保持不变。',
				at: Date.now(),
			},
		],
	};
}

const mockStages = [
	{ progress: 42, stage: '校验目标', detail: '目标与本地草稿结构已检查。' },
	{ progress: 68, stage: '整理步骤', detail: '生成可编辑的本地工作计划。' },
	{ progress: 100, stage: '完成', detail: '离线 mock 已完成；未调用 provider。' },
] as const;

/** Advances one deterministic offline progress stage. */
export function advanceMockAgent(state: AgentState, at = Date.now()): AgentState {
	if (state.status !== 'running') return state;
	const next = mockStages.find((stage) => stage.progress > state.progress);
	if (!next) return { ...state, status: 'complete', stage: '完成', progress: 100 };
	return {
		...state,
		status: next.progress === 100 ? 'complete' : 'running',
		stage: next.stage,
		progress: next.progress,
		events: [
			...state.events,
			{ id: `evt-${at}-${next.progress}`, stage: next.stage, detail: next.detail, at },
		],
	};
}

/** Records an explicit local interjection in the mock timeline. */
export function interjectAgent(state: AgentState, message: string): AgentState {
	const text = message.trim();
	if (!text) return state;
	return {
		...state,
		interjections: [...state.interjections, text],
		events: [
			...state.events,
			{ id: `note-${Date.now()}`, stage: '插话', detail: text, at: Date.now() },
		],
	};
}

/** Manual reverse-flow result; unsupported source never carries a candidate Flow. */
export type ReverseCandidate = {
	/** Supported source-language label for diagnostics and provenance. */
	language: string;
	flow?: Record<string, unknown>;
	diagnostics: string[];
	status: 'candidate' | 'unsupported';
};

/**
 * Manual-only reverse scaffold. This is intentionally not a source-code parser:
 * it produces a Flow draft only for a tiny, explicitly recognized function shape.
 */
export function generateFlowCandidate(code: string, language: string): ReverseCandidate {
	const source = code.trim();
	const diagnostics: string[] = [];
	if (!source) diagnostics.push('请输入代码后再生成候选。');
	if (!language) diagnostics.push('请选择代码语言。');
	if (diagnostics.length) return { language, diagnostics, status: 'unsupported' };
	const returnLiteral =
		language === 'typescript' || language === 'javascript'
			? /^function\s+([A-Za-z_$][\w$]*)\s*\(\s*\)\s*\{\s*return\s+(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)'|`([^`$\\\r\n]*)`)\s*;?\s*\}$/u.exec(
					source,
				)
			: language === 'python'
				? /^def\s+([A-Za-z_]\w*)\s*\(\s*\)\s*:\s*\n\s+return\s+(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')\s*$/u.exec(
						source,
					)
				: undefined;
	if (!returnLiteral) {
		return {
			language,
			status: 'unsupported',
			diagnostics: [
				'当前仅支持无参数函数直接返回单行字符串字面量的受限语法；不会调用模型或自动写入。',
			],
		};
	}
	const value = returnLiteral[2] ?? returnLiteral[3] ?? returnLiteral[4];
	if (value === undefined)
		return {
			language,
			status: 'unsupported',
			diagnostics: ['字符串包含未支持的转义或模板插值，候选未生成。'],
		};
	const functionName =
		returnLiteral[1]!.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64) || 'candidate_flow';
	return {
		language,
		status: 'candidate',
		diagnostics: ['仅识别了 return literal 形状；此结果是可编辑候选，需人工校验。'],
		flow: {
			irVersion: 1,
			id: 'candidate_flow',
			name: functionName,
			inputs: [],
			outputs: [{ name: 'result', type: 'string' }],
			body: [
				{ id: 'candidate-return', kind: 'return', value: { kind: 'lit', type: 'string', value } },
			],
		},
	};
}

/** Serializes a supported candidate only after the caller explicitly requests a draft write. */
export function commitCandidateToDraft(candidate: ReverseCandidate): string {
	if (candidate.status !== 'candidate' || !candidate.flow)
		throw new Error('REVERSE_CANDIDATE_UNSUPPORTED');
	return JSON.stringify(candidate.flow, null, 2);
}
