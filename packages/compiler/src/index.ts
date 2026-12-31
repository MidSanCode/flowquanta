import {
	builtins,
	CommentPolicySchema,
	FlowDocSchema,
	TypeRefSchema,
	validateFlow,
	type Diagnostic,
	type FlowDoc,
} from '@flowquanta/ir';
import { typescriptProfile } from '@flowquanta/profiles-typescript';
import { pythonProfile } from '@flowquanta/profiles-python';
import { goProfile } from '@flowquanta/profiles-go';
import { javaProfile } from '@flowquanta/profiles-java';
import { csharpProfile } from '@flowquanta/profiles-csharp';
import { rustProfile } from '@flowquanta/profiles-rust';
import { phpProfile } from '@flowquanta/profiles-php';
import { dartProfile } from '@flowquanta/profiles-dart';
import { flutterProfile } from '@flowquanta/profiles-flutter';
import { rubyProfile } from '@flowquanta/profiles-ruby';
import { kotlinProfile } from '@flowquanta/profiles-kotlin';
import { swiftProfile } from '@flowquanta/profiles-swift';
import {
	identifier,
	type GeneratedFile,
	type GeneratedProject,
	type NodeRange,
	type Profile,
	type Project,
	type Target,
	type ProfileId,
	type LanguageProfile,
	type BuiltinProfileId,
} from '@flowquanta/shared';
import { ProfileRegistry } from './registry.js';
import { checkCapabilities } from './capabilities.js';
import { profileConformanceCases } from './conformance.js';
export { ProfileRegistry, validateProfile } from './registry.js';
export { parseCommunityProfileManifest, validateCommunityProfileManifest } from './community.js';
export type { CommunityProfileManifest } from './community.js';
export type {
	ProfileId,
	BuiltinProfileId,
	LanguageProfile,
	ProfileMetadata,
	ProfileCapabilities,
	TypeCapability,
	EntryMode,
	GeneratedFile,
	GeneratedProject,
	Model,
	NodeRange,
	Profile,
	Project,
	Target,
} from '@flowquanta/shared';

/** Compatibility view of the bundled profiles. Use getProfile/listProfiles for extensions. */
export const profiles: Readonly<Record<BuiltinProfileId, Profile>> = Object.freeze({
	typescript: typescriptProfile,
	python: pythonProfile,
	go: goProfile,
	java: javaProfile,
	csharp: csharpProfile,
	rust: rustProfile,
	php: phpProfile,
	dart: dartProfile,
	flutter: flutterProfile,
	ruby: rubyProfile,
	kotlin: kotlinProfile,
	swift: swiftProfile,
});
export const profileRegistry = new ProfileRegistry();
for (const profile of Object.values(profiles)) profileRegistry.register(profile);
export function registerProfile(profile: LanguageProfile, registry = profileRegistry): void {
	registry.register(profile);
}
export function listProfiles(registry = profileRegistry): readonly LanguageProfile[] {
	return registry.list();
}
export function getProfile(id: ProfileId, registry = profileRegistry): LanguageProfile | undefined {
	return registry.get(id);
}
export function getProfileCapabilities(id: ProfileId, registry = profileRegistry) {
	return registry.capabilities(id);
}
export type ProfileCheck = {
	name: string;
	status: 'passed' | 'failed' | 'skipped';
	passed: boolean;
	diagnostics: Diagnostic[];
};
export type ProfileCheckResult = {
	profileId: ProfileId;
	passed: boolean;
	verification: 'emission-only';
	capabilitySemanticsVerified: false;
	toolchainVerified: false;
	checks: readonly ProfileCheck[];
};

/** Compile from the IR only. No IO, code execution, AI requests or mutations. */
export function compileProject(
	project: Project,
	target: Target,
	registry = profileRegistry,
): GeneratedProject {
	const diagnostics: Diagnostic[] = [];
	const error = (code: string, message: string, nodeId?: string) =>
		diagnostics.push({ severity: 'error', code, message, ...(nodeId ? { nodeId } : {}) });
	const profile = registry.get(target);
	const entryFlow = project.entryFlow ?? project.flows[0]?.id;
	const entryMode = project.entryMode ?? 'script';
	const commentPolicy = project.commentPolicy ?? 'user-first';
	const models = project.models ?? [];
	const flows: FlowDoc[] = [];
	if (!profile) error('UNKNOWN_PROFILE', `目标 Profile 不存在：${target}`);
	if (!['script', 'cli', 'http'].includes(entryMode)) error('ENTRY_MODE', '未知的入口模式。');
	if (!CommentPolicySchema.safeParse(commentPolicy).success)
		error('COMMENT_POLICY', '未知的注释策略。');
	for (const input of project.flows) {
		const result = FlowDocSchema.safeParse(input);
		if (!result.success) diagnostics.push(...validateFlow(input));
		else if (flows.some((flow) => flow.id === result.data.id))
			error('DUPLICATE_FLOW_ID', `重复的 Flow ID：${result.data.id}`);
		else flows.push(result.data);
	}
	if (!entryFlow || !flows.some((flow) => flow.id === entryFlow))
		error('ENTRY_NOT_FOUND', '请指定有效的入口 Flow。');
	if (!profile || !entryFlow || diagnostics.length) return { files: [], diagnostics };
	const modelNames = new Set<string>();
	for (const model of models) {
		if (
			!model ||
			typeof model.id !== 'string' ||
			!model.id ||
			!model.fields ||
			typeof model.fields !== 'object' ||
			Array.isArray(model.fields) ||
			Object.values(model.fields).some((type) => !TypeRefSchema.safeParse(type).success)
		) {
			error('MODEL_SCHEMA', '模型需要有效的 id 和 fields 类型定义。');
			continue;
		}
	}
	if (diagnostics.length) return { files: [], diagnostics };
	diagnostics.push(...checkCapabilities({ ...project, flows, models }, profile));
	if (diagnostics.some((d) => d.severity === 'error')) return { files: [], diagnostics };
	try {
		for (const model of models) {
			const name = profile.typeName({ kind: 'record', modelId: model.id });
			if (modelNames.has(name)) error('MODEL_COLLISION', `模型名冲突：${name}`);
			modelNames.add(name);
			const style = profile.capabilities.fieldNameStyle;
			if (style !== 'identity') {
				const fields = Object.keys(model.fields).map((k) =>
					style === 'pascal' ? identifier('field_' + k, 'pascal') : identifier(k, 'snake'),
				);
				if (new Set(fields).size !== fields.length)
					error('FIELD_COLLISION', `模型 ${model.id} 的字段名转换后冲突。`);
			}
		}
	} catch (cause) {
		error('PROFILE_TYPE_ERROR', cause instanceof Error ? cause.message : String(cause));
	}
	if (diagnostics.length) return { files: [], diagnostics };
	function inspect(value: unknown, parentId?: string): void {
		if (!value || typeof value !== 'object') return;
		const node = value as Record<string, unknown>;
		const id = typeof node.id === 'string' ? node.id : parentId;
		if (node.kind === 'lit') {
			if (
				node.value === undefined ||
				(typeof node.value === 'number' && !Number.isFinite(node.value))
			)
				error('INVALID_LITERAL', '字面量必须具有有效的 JSON 值。', id);
			return;
		}
		if (node.kind === 'call' && typeof node.fn === 'string' && Array.isArray(node.args)) {
			const def = builtins.find((b) => b.name === node.fn);
			if (!def) error('PROFILE_UNSUPPORTED_BUILTIN', `当前 Profile 无法生成函数 ${node.fn}。`, id);
			else if (def.args.length !== node.args.length)
				error('BUILTIN_ARITY', `${def.name} 需要 ${def.args.length} 个参数。`, id);
		}
		if (
			node.kind === 'assign' &&
			!['var', 'field', 'index'].includes((node.target as { kind: string }).kind)
		)
			error('ASSIGN_TARGET', '无效的赋值目标。', id);
		if (node.kind === 'record' && !models.some((m) => m.id === node.modelId))
			error('UNKNOWN_MODEL', `未定义的模型：${String(node.modelId)}`, id);
		if (node.kind === 'custom' && node.language !== target)
			error('CUSTOM_LANGUAGE', `自定义代码与 ${target} 不匹配。`, id);
		const helper = node.generated as { language?: unknown; status?: unknown } | undefined;
		if (
			['file', 'http', 'db', 'ai'].includes(String(node.kind)) ||
			(node.kind === 'nl' && !(helper?.language === target && helper.status === 'verified'))
		)
			diagnostics.push({
				severity: 'warning',
				code: 'HOST_REQUIRED',
				message: `${String(node.kind)} 节点需要配置 host 适配器。`,
				...(id ? { nodeId: id } : {}),
			});
		for (const [key, child] of Object.entries(node))
			if (!['generated', 'schema', 'examples'].includes(key)) inspect(child, id);
	}
	for (const flow of flows) {
		diagnostics.push(...validateFlow(flow, { flows, target }));
		inspect(flow);
	}
	inspect(models);
	if (diagnostics.some((d) => d.severity === 'error')) return { files: [], diagnostics };
	try {
		const files = [
			...profile.emit(structuredClone({ flows, models, entryFlow, entryMode, commentPolicy })),
		];
		if (!files.length) throw Error('Profile 未生成文件。');
		const http = entryMode === 'http';
		const command = profile.usage?.[entryMode] ?? '请参考本 Profile 的工具链和模板说明。';
		const runNote = Object.hasOwn(profiles, target)
			? http
				? '内置模板向 http://127.0.0.1:8000/run POST 一个 JSON 对象。仅供本机开发。'
				: "内置模板在标准输入传入 JSON 对象并结束输入，例如将最后一条命令接在 echo '{}' | 后。" +
					(entryMode === 'cli' ? ' 也可以直接传入 JSON 作为首个参数。' : '')
			: '扩展 Profile 的运行入口由其工程模板与说明定义；本检查不会执行它们。';
		if (!files.some((f) => f.path === 'README.md'))
			files.push({
				path: 'README.md',
				content: `# FlowQuanta · ${profile.metadata.displayName} / ${entryMode}\n\n只运行已经审阅的代码。工具链：${Object.entries(
					profile.metadata.toolchainVersions,
				)
					.map(([name, version]) => `${name} ${version}`)
					.join(
						'、',
					)}。\n\n\`\`\`sh\n${command}\n\`\`\`\n\n${runNote}\n需要外部服务的流程须另外实现 host 适配器。\n`,
			});
		const paths = new Set<string>();
		for (const file of files) {
			if (
				!file ||
				typeof file.path !== 'string' ||
				typeof file.content !== 'string' ||
				!file.path ||
				/[\\:]/u.test(file.path) ||
				[...file.path].some((character) => character.charCodeAt(0) < 32) ||
				file.path.startsWith('/') ||
				file.path.split('/').some((p) => !p || p === '.' || p === '..') ||
				paths.has(file.path.toLowerCase())
			)
				throw Error('Profile 返回了不安全或重复的生成路径。');
			paths.add(file.path.toLowerCase());
		}
		return {
			files,
			diagnostics,
		};
	} catch (cause) {
		error('EMIT_ERROR', cause instanceof Error ? cause.message : String(cause));
		return { files: [], diagnostics };
	}
}

/** Pure declaration/emission check. Never spawn tools, install packages or run generated code. */
export function checkProfile(profileId: ProfileId, registry = profileRegistry): ProfileCheckResult {
	const profile = registry.get(profileId);
	const checks: ProfileCheck[] = [];
	if (!profile) {
		checks.push({
			name: 'registration',
			status: 'failed',
			passed: false,
			diagnostics: [
				{ severity: 'error', code: 'UNKNOWN_PROFILE', message: `未知 Profile：${profileId}` },
			],
		});
	} else {
		for (const fixture of profileConformanceCases(profile)) {
			if (fixture.skipped || !fixture.project) {
				checks.push({
					name: fixture.name,
					status: 'skipped',
					passed: false,
					diagnostics: [
						{
							severity: 'warning',
							code: 'PROFILE_FIXTURE_SKIPPED',
							message: fixture.skipped ?? '缺少可构造的 fixture。',
						},
					],
				});
				continue;
			}
			try {
				const first = compileProject(fixture.project, profileId, registry);
				const diagnostics = [...first.diagnostics];
				if (!first.files.length && !diagnostics.some((d) => d.severity === 'error'))
					diagnostics.push({
						severity: 'error',
						code: 'PROFILE_EMPTY_EMIT',
						message: 'Profile 未生成文件。',
					});
				if (fixture.type && !profile.typeName(fixture.type)?.trim())
					diagnostics.push({
						severity: 'error',
						code: 'PROFILE_TYPE_MAPPING',
						message: '类型映射为空。',
					});
				const second = compileProject(fixture.project, profileId, registry);
				if (JSON.stringify(first) !== JSON.stringify(second))
					diagnostics.push({
						severity: 'error',
						code: 'PROFILE_NONDETERMINISTIC',
						message: '相同 IR 的生成结果不确定。',
					});
				checks.push({
					name: fixture.name,
					status: diagnostics.some((d) => d.severity === 'error') ? 'failed' : 'passed',
					passed: !diagnostics.some((d) => d.severity === 'error'),
					diagnostics,
				});
			} catch (cause) {
				checks.push({
					name: fixture.name,
					status: 'failed',
					passed: false,
					diagnostics: [{ severity: 'error', code: 'PROFILE_CHECK_ERROR', message: String(cause) }],
				});
			}
		}
	}
	return {
		profileId,
		passed: checks.some((c) => c.status === 'passed') && checks.every((c) => c.status !== 'failed'),
		verification: 'emission-only',
		capabilitySemanticsVerified: false,
		toolchainVerified: false,
		checks,
	};
}

/** Select the most deeply nested node covering a one-based editor line. */
export function nodeAtLine(file: GeneratedFile, line: number): NodeRange | undefined {
	let best: NodeRange | undefined;
	for (const range of file.nodeMap ?? [])
		if (
			line >= range.startLine &&
			line <= range.endLine &&
			(!best || range.startLine > best.startLine)
		)
			best = range;
	return best;
}
/** Resolve a graph selection back to a source file and inclusive range. */
export function locateNode(
	files: readonly GeneratedFile[],
	flowId: string,
	nodeId: string,
): { file: GeneratedFile; range: NodeRange } | undefined {
	for (const file of files) {
		const range = file.nodeMap?.find((r) => r.flowId === flowId && r.nodeId === nodeId);
		if (range) return { file, range };
	}
}

export * from './app-contract.js';
