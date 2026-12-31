import type { CommentPolicy, Diagnostic, Expr, FlowDoc, Statement, TypeRef } from '@flowquanta/ir';

/** Stable identifier for a registered language/compiler profile. */
export type ProfileId = string;
/** Bundled language profiles with local execution adapters; AI adapters remain narrower. */
export type BuiltinProfileId =
	'typescript' | 'python' | 'go' | 'java' | 'csharp' | 'rust' | 'php' | 'dart' | 'flutter' | 'ruby' | 'kotlin' | 'swift';
/** @deprecated Use ProfileId. Kept as a source-compatible alias for existing callers. */
export type Target = ProfileId;
export type EntryMode = 'script' | 'cli' | 'http';
export type TypeCapability =
	'string' | 'number' | 'integer' | 'boolean' | 'null' | 'any' | 'list' | 'map' | 'record';
export type ExpressionKind = Expr['kind'];
export type StatementKind = Statement['kind'];
export type ProfileMetadata = {
	id: ProfileId;
	displayName: string;
	version: string;
	fileExtensions: readonly string[];
	languageLevel: string;
	webFramework?: string;
	toolchainVersions: Readonly<Record<string, string>>;
	experimental?: boolean;
};
export type ProfileCapabilities = {
	types: readonly TypeCapability[];
	expressions: readonly ExpressionKind[];
	statements: readonly StatementKind[];
	builtins: readonly string[];
	entryModes: readonly EntryMode[];
	dependencyManagement: {
		manager: string;
		manifest: string;
		installCommand: readonly string[];
	};
	testCommands: readonly string[];
	formatCommands: readonly string[];
	lintCommands: readonly string[];
	sandbox: { image: string; architectures: readonly string[] };
	fieldNameStyle: 'identity' | 'snake' | 'pascal';
	/** Human-readable semantic caveats, surfaced by profile discovery and diagnostics. */
	semanticNotes?: readonly string[];
};
export const allTypeCapabilities: readonly TypeCapability[] = Object.freeze([
	'string',
	'number',
	'integer',
	'boolean',
	'null',
	'any',
	'list',
	'map',
	'record',
]);
export const allExpressionKinds: readonly ExpressionKind[] = Object.freeze([
	'lit',
	'var',
	'field',
	'index',
	'binop',
	'unop',
	'ternary',
	'call',
	'list',
	'map',
	'lambda',
]);
export const allStatementKinds: readonly StatementKind[] = Object.freeze([
	'if',
	'switch',
	'foreach',
	'while',
	'doWhile',
	'try',
	'let',
	'assign',
	'exprStmt',
	'return',
	'break',
	'continue',
	'throw',
	'subflowCall',
	'http',
	'file',
	'db',
	'ai',
	'nl',
	'custom',
	'note',
]);
export type Model = { id: string; fields: Record<string, TypeRef> };
export type Project = {
	flows: readonly FlowDoc[];
	models?: readonly Model[];
	entryFlow?: string;
	entryMode?: EntryMode;
	commentPolicy?: CommentPolicy;
};
export type EmitProject = Required<Project>;
/** Inclusive, one-based line range. Node ids are scoped to their Flow. */
export type NodeRange = { flowId: string; nodeId: string; startLine: number; endLine: number };
export type GeneratedFile = { path: string; content: string; nodeMap?: NodeRange[] };
export type GeneratedProject = { files: GeneratedFile[]; diagnostics: Diagnostic[] };
export interface LanguageProfile {
	metadata: ProfileMetadata;
	capabilities: ProfileCapabilities;
	builtins: Readonly<Record<string, string>>;
	typeName(type: TypeRef): string;
	emit(project: EmitProject): GeneratedFile[];
	check?: readonly string[];
	/** Human-reviewed setup/run instructions. Displayed only, never executed. */
	usage?: Partial<Readonly<Record<EntryMode, string>>>;
}
/** Legacy built-in Profile shape; new profiles only need LanguageProfile. */
export interface Profile extends LanguageProfile {
	/** @deprecated Use metadata.id. */
	target: Target;
	check: readonly string[];
}

const reserved = new Set(
	'as async await break case catch class const continue debugger default def del do else enum except export extends false False finally for from func function global go goto if implements import in instanceof interface is lambda let map new nil None nonlocal not null of or package pass private protected public raise range return select static struct super switch this throw true True try type typeof undefined var void while with yield and defer chan fallthrough assert match'.split(
		' ',
	),
);
export function identifier(raw: string, style: 'snake' | 'camel' | 'pascal'): string {
	const words = raw
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.match(/[a-z0-9]+/g) ?? ['value'];
	const value = words
		.map((word, index) =>
			style === 'snake' || (style === 'camel' && !index)
				? word
				: word[0]!.toUpperCase() + word.slice(1),
		)
		.join(style === 'snake' ? '_' : '');
	return /^\d/.test(value) || reserved.has(value) ? `fq_${value}` : value;
}

/** Deterministic, collision-free function names even after case conversion. */
export function flowNames(
	flows: readonly FlowDoc[],
	style: 'snake' | 'camel' | 'pascal',
): Map<string, string> {
	const names = new Map<string, string>();
	const used = new Set<string>();
	for (const flow of flows) {
		const base = identifier('flow_' + flow.name, style);
		let name = base;
		for (let i = 2; used.has(name); i++) name = `${base}_${i}`;
		used.add(name);
		names.set(flow.id, name);
	}
	return names;
}

/** Track source positions during emission, never by parsing user-controlled text. */
export class Writer {
	private helpers = new Map<string, string>();
	helperCall(
		node: Statement,
		language: ProfileId,
		variable: (name: string) => string,
	): string | undefined {
		if (
			node.kind !== 'nl' ||
			node.generated?.language !== language ||
			node.generated.status !== 'verified'
		)
			return;
		const { symbol, code } = node.generated;
		if (!/^fq_[a-f0-9]{12}$/.test(symbol)) throw Error('Invalid helper symbol');
		if (this.helpers.has(symbol) && this.helpers.get(symbol) !== code)
			throw Error(`Conflicting helper ${symbol}`);
		this.helpers.set(symbol, code);
		const args = Object.keys(node.inputTypes)
			.map((k) => `${JSON.stringify(k)}: ${variable(k)}`)
			.join(', ');
		return `${symbol}(${language === 'go' ? 'map[string]any' : ''}{${args}})`;
	}
	emitHelpers(): void {
		for (const code of this.helpers.values()) this.line(`\n${code}\n`);
	}
	private lines: string[] = [];
	private ranges: NodeRange[] = [];
	private depth = 0;
	constructor(
		private marker: '#' | '//',
		private policy: CommentPolicy,
		private indent = '    ',
	) {}
	line(text = ''): void {
		for (const line of text.split(/\r\n?|\n/))
			this.lines.push(line ? this.indent.repeat(this.depth) + line : '');
	}
	block(emit: () => void): void {
		this.depth++;
		emit();
		this.depth--;
	}
	comment(text: string): void {
		for (const part of text.replaceAll('\0', '\\0').split(/[\r\n\u2028\u2029]/u))
			this.line(`${this.marker} ${part}`);
	}
	description(node: { comment?: string | undefined; autoComment?: string | undefined }): void {
		if (this.policy === 'off') return;
		const text = node.comment?.trim() || (this.policy === 'user-first' && node.autoComment?.trim());
		if (text) this.comment(text);
	}
	node(flowId: string, node: Statement, emit: () => void): void {
		const range = { flowId, nodeId: node.id, startLine: this.lines.length + 1, endLine: 0 };
		this.ranges.push(range);
		this.comment(`@node ${node.id.replace(/[\r\n\u2028\u2029]/gu, ' ')}`);
		this.description(node);
		emit();
		range.endLine = this.lines.length;
	}
	file(path: string): GeneratedFile {
		return { path, content: this.lines.join('\n') + '\n', nodeMap: this.ranges };
	}
}

/** Lower external operations to the same request shapes as the reference host. */
export type Effect = Extract<Statement, { kind: 'http' | 'file' | 'db' | 'ai' | 'nl' }>;
export function requestExpr(node: Effect): Expr {
	const literal = (value: unknown): Expr => ({
		kind: 'lit',
		type: typeof value === 'number' ? 'number' : 'string',
		value,
	});
	const map = (fields: Record<string, Expr | undefined>): Expr => ({
		kind: 'map',
		entries: Object.entries(fields).flatMap(([key, value]) => (value ? [{ key, value }] : [])),
	});
	switch (node.kind) {
		case 'http':
			return map({
				method: literal(node.method),
				url: node.url,
				headers: node.headers && map(node.headers),
				body: node.body,
				timeoutMs: node.timeoutMs ? literal(node.timeoutMs) : undefined,
			});
		case 'file':
			return map({
				op: literal(node.op),
				path: node.path,
				content: node.content,
				encoding: node.encoding ? literal(node.encoding) : undefined,
			});
		case 'db':
			return map({
				connection: literal(node.connection),
				query: node.query,
				params: node.params && { kind: 'list', items: node.params },
			});
		case 'ai':
			return map({
				prompt: node.prompt,
				model: node.model ? literal(node.model) : undefined,
				schema: node.schema === undefined ? undefined : literal(node.schema),
			});
		case 'nl':
			return map({
				intent: literal(node.intent),
				inputs: map(
					Object.fromEntries(
						Object.keys(node.inputTypes).map((name) => [name, { kind: 'var', name }]),
					),
				),
				generated: node.generated && literal(node.generated),
			});
	}
}
