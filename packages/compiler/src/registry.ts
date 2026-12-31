import { builtins, type Diagnostic } from '@flowquanta/ir';
import {
	allExpressionKinds,
	allStatementKinds,
	allTypeCapabilities,
	type LanguageProfile,
	type ProfileCapabilities,
	type ProfileId,
} from '@flowquanta/shared';

/** Validate declarations only. Commands are descriptions, NEVER executable hooks. */
export function validateProfile(profile: LanguageProfile): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const fail = (message: string) =>
		diagnostics.push({ severity: 'error', code: 'INVALID_PROFILE', message });
	if (!profile || typeof profile !== 'object') {
		fail('Profile 必须为对象。');
		return diagnostics;
	}
	const m = profile.metadata,
		c = profile.capabilities;
	if (!m || !c) {
		fail('Profile 必须声明 metadata 与 capabilities。');
		return diagnostics;
	}
	const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
	const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
	if (!text(m.id) || !/^[a-z][a-z0-9-]*$/.test(m.id))
		fail('metadata.id 必须为小写字母开头的稳定标识符。');
	if (!text(m.displayName) || !text(m.version) || !text(m.languageLevel))
		fail('缺少名称、版本或语言级别。');
	if (
		!strings(m.fileExtensions) ||
		!m.fileExtensions.length ||
		m.fileExtensions.some((e) => !/^\.[a-zA-Z0-9]+$/.test(e))
	)
		fail('fileExtensions 必须为非空扩展名列表。');
	if (
		!m.toolchainVersions ||
		typeof m.toolchainVersions !== 'object' ||
		Array.isArray(m.toolchainVersions) ||
		!Object.entries(m.toolchainVersions).every(([k, v]) => text(k) && text(v))
	)
		fail('toolchainVersions 必须声明工具与版本。');
	if (m.experimental !== undefined && typeof m.experimental !== 'boolean')
		fail('experimental 必须为布尔值。');
	if (m.webFramework !== undefined && !text(m.webFramework))
		fail('webFramework 必须为非空字符串。');
	const known = (name: string, values: unknown, allowed: readonly string[]) => {
		if (
			!strings(values) ||
			new Set(values).size !== values.length ||
			values.some((v) => !allowed.includes(v))
		)
			fail(`${name} 含未知或重复能力。`);
	};
	known('types', c.types, allTypeCapabilities);
	known('expressions', c.expressions, allExpressionKinds);
	known('statements', c.statements, allStatementKinds);
	known('entryModes', c.entryModes, ['script', 'cli', 'http']);
	known(
		'builtins',
		c.builtins,
		builtins.map((b) => b.name),
	);
	if (!Array.isArray(c.entryModes) || !c.entryModes.length) fail('至少声明一种入口模式。');
	if (!['identity', 'snake', 'pascal'].includes(c.fieldNameStyle)) fail('未知字段命名策略。');
	if (c.semanticNotes !== undefined && !strings(c.semanticNotes))
		fail('semanticNotes 必须是非空说明文本列表。');
	if (
		!c.dependencyManagement ||
		!text(c.dependencyManagement.manager) ||
		!text(c.dependencyManagement.manifest) ||
		!strings(c.dependencyManagement.installCommand)
	)
		fail('缺少依赖管理声明。');
	for (const commands of [c.testCommands, c.formatCommands, c.lintCommands, profile.check ?? []])
		if (!strings(commands)) fail('命令必须是字符串列表（仅用于展示）。');
	if (
		profile.usage !== undefined &&
		(!profile.usage ||
			typeof profile.usage !== 'object' ||
			!Object.entries(profile.usage).every(
				([mode, instructions]) => ['script', 'cli', 'http'].includes(mode) && text(instructions),
			))
	)
		fail('usage 必须为入口模式到说明文本的映射。');
	if (
		!c.sandbox ||
		!text(c.sandbox.image) ||
		!strings(c.sandbox.architectures) ||
		!c.sandbox.architectures.length
	)
		fail('缺少沙箱镜像或架构声明。');
	if (typeof profile.typeName !== 'function' || typeof profile.emit !== 'function')
		fail('缺少 typeName 或 emit。');
	if (!profile.builtins || typeof profile.builtins !== 'object' || Array.isArray(profile.builtins))
		fail('builtins 必须为映射。');
	else if (Array.isArray(c.builtins)) {
		for (const name of c.builtins)
			if (!Object.hasOwn(profile.builtins, name) || !text(profile.builtins[name]))
				fail(`内置函数 ${name} 缺少生成实现。`);
		for (const name of Object.keys(profile.builtins))
			if (!c.builtins.includes(name)) fail(`内置函数 ${name} 未声明能力。`);
	}
	return diagnostics;
}

function freeze<T>(value: T): T {
	if (value && typeof value === 'object') {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

/** Host-owned, explicit registration only. Never load code from LGDF or a URL. */
export class ProfileRegistry {
	private readonly items = new Map<ProfileId, LanguageProfile>();
	register(profile: LanguageProfile): void {
		const diagnostics = validateProfile(profile);
		if (diagnostics.length)
			throw Error(diagnostics.map((d) => `${d.code}: ${d.message}`).join('\n'));
		const id = profile.metadata.id;
		if (this.items.has(id)) throw Error(`PROFILE_DUPLICATE: ${id}`);
		// Freeze copies, not caller-owned declarations. The emitter is trusted host code.
		const data = structuredClone({
			metadata: profile.metadata,
			capabilities: profile.capabilities,
			builtins: profile.builtins,
			...(profile.usage ? { usage: profile.usage } : {}),
		});
		this.items.set(
			id,
			freeze({
				...data,
				typeName: profile.typeName.bind(profile),
				emit: profile.emit.bind(profile),
				...(profile.check ? { check: [...profile.check] } : {}),
			}),
		);
	}
	get(id: ProfileId): LanguageProfile | undefined {
		return this.items.get(id);
	}
	list(): readonly LanguageProfile[] {
		return Object.freeze([...this.items.values()]);
	}
	capabilities(id: ProfileId): ProfileCapabilities | undefined {
		return this.get(id)?.capabilities;
	}
}
