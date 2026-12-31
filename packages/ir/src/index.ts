import { z } from 'zod';
export * from './page.js';
export * from './app.js';

export const CommentFieldsSchema = z.object({
	comment: z.string().optional(),
	autoComment: z.string().optional(),
	commentLocked: z.boolean().optional(),
	autoCommentKey: z.string().optional(),
});

export type TypeRef =
	| 'string'
	| 'number'
	| 'integer'
	| 'boolean'
	| 'null'
	| 'any'
	| { kind: 'list'; item: TypeRef }
	| { kind: 'map'; value: TypeRef }
	| { kind: 'record'; modelId: string };
export const TypeRefSchema: z.ZodType<TypeRef> = z.lazy(
	() =>
		z.union([
			z.enum(['string', 'number', 'integer', 'boolean', 'null', 'any']),
			z.object({ kind: z.literal('list'), item: TypeRefSchema }),
			z.object({ kind: z.literal('map'), value: TypeRefSchema }),
			z.object({ kind: z.literal('record'), modelId: z.string().min(1) }),
		]) as z.ZodType<TypeRef>,
);

const ExprBase = z.object({ ...CommentFieldsSchema.shape });
export type Expr =
	| {
			kind: 'lit';
			type: 'string' | 'number' | 'integer' | 'boolean' | 'null';
			value: unknown;
			comment?: string;
	  }
	| { kind: 'var'; name: string; comment?: string }
	| { kind: 'field'; object: Expr; name: string; comment?: string }
	| { kind: 'index'; object: Expr; index: Expr; comment?: string }
	| {
			kind: 'binop';
			op: '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | 'and' | 'or' | '??';
			left: Expr;
			right: Expr;
			comment?: string;
	  }
	| { kind: 'unop'; op: 'not' | '-'; value: Expr; comment?: string }
	| { kind: 'ternary'; cond: Expr; then: Expr; otherwise: Expr; comment?: string }
	| { kind: 'call'; fn: string; args: Expr[]; comment?: string }
	| { kind: 'list'; items: Expr[]; comment?: string }
	| { kind: 'map'; entries: { key: string; value: Expr }[]; comment?: string }
	| { kind: 'lambda'; params: string[]; body: Expr; comment?: string };
export const ExprSchema: z.ZodType<Expr> = z.lazy(
	() =>
		z.union([
			ExprBase.extend({
				kind: z.literal('lit'),
				type: z.enum(['string', 'number', 'integer', 'boolean', 'null']),
				value: z.unknown(),
			}),
			ExprBase.extend({ kind: z.literal('var'), name: z.string().min(1) }),
			ExprBase.extend({ kind: z.literal('field'), object: ExprSchema, name: z.string().min(1) }),
			ExprBase.extend({ kind: z.literal('index'), object: ExprSchema, index: ExprSchema }),
			ExprBase.extend({
				kind: z.literal('binop'),
				op: z.enum(['+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=', 'and', 'or', '??']),
				left: ExprSchema,
				right: ExprSchema,
			}),
			ExprBase.extend({ kind: z.literal('unop'), op: z.enum(['not', '-']), value: ExprSchema }),
			ExprBase.extend({
				kind: z.literal('ternary'),
				cond: ExprSchema,
				then: ExprSchema,
				otherwise: ExprSchema,
			}),
			ExprBase.extend({
				kind: z.literal('call'),
				fn: z.string().min(1),
				args: z.array(ExprSchema),
			}),
			ExprBase.extend({ kind: z.literal('list'), items: z.array(ExprSchema) }),
			ExprBase.extend({
				kind: z.literal('map'),
				entries: z.array(z.object({ key: z.string(), value: ExprSchema })),
			}),
			ExprBase.extend({ kind: z.literal('lambda'), params: z.array(z.string()), body: ExprSchema }),
		]) as z.ZodType<Expr>,
);

const NodeFields = z.object({
	id: z.string().min(1),
	label: z.string().optional(),
	...CommentFieldsSchema.shape,
});
export const GeneratedSchema = z.object({
	symbol: z.string(),
	code: z.string(),
	tests: z.array(z.unknown()),
	assumptions: z.array(z.string()),
	deps: z.array(z.string()),
	language: z.string().min(1).optional(),
	status: z.enum(['verified', 'manual']).optional(),
	cacheKey: z.string().optional(),
	skillsUsed: z
		.array(z.object({ id: z.string(), version: z.string(), sha256: z.string() }))
		.optional(),
});
const expr = ExprSchema;
const typeRef = TypeRefSchema;
export type Statement =
	| ({ kind: 'if'; cond: Expr; then: Statement[]; else: Statement[] } & z.infer<typeof NodeFields>)
	| ({
			kind: 'switch';
			value: Expr;
			cases: { match: Expr; body: Statement[] }[];
			default: Statement[];
	  } & z.infer<typeof NodeFields>)
	| ({
			kind: 'foreach';
			item: string;
			index?: string;
			collection: Expr;
			body: Statement[];
	  } & z.infer<typeof NodeFields>)
	| ({ kind: 'while' | 'doWhile'; cond: Expr; body: Statement[] } & z.infer<typeof NodeFields>)
	| ({
			kind: 'try';
			body: Statement[];
			catch?: { errorVar: string; body: Statement[] };
			finally: Statement[];
	  } & z.infer<typeof NodeFields>)
	| ({ kind: 'let'; name: string; type?: TypeRef; init: Expr } & z.infer<typeof NodeFields>)
	| ({ kind: 'assign'; target: Expr; value: Expr } & z.infer<typeof NodeFields>)
	| ({ kind: 'exprStmt'; expr: Expr } & z.infer<typeof NodeFields>)
	| ({ kind: 'return'; value?: Expr } & z.infer<typeof NodeFields>)
	| ({ kind: 'break' | 'continue' } & z.infer<typeof NodeFields>)
	| ({ kind: 'throw'; value: Expr } & z.infer<typeof NodeFields>)
	| ({
			kind: 'subflowCall';
			flowId: string;
			args: Record<string, Expr>;
			assignTo?: string;
	  } & z.infer<typeof NodeFields>)
	| ({
			kind: 'http';
			method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
			url: Expr;
			headers?: Record<string, Expr>;
			body?: Expr;
			timeoutMs?: number;
			assignTo?: string;
	  } & z.infer<typeof NodeFields>)
	| ({
			kind: 'file';
			op: 'read' | 'write' | 'append' | 'delete' | 'exists';
			path: Expr;
			encoding?: string;
			content?: Expr;
			assignTo?: string;
	  } & z.infer<typeof NodeFields>)
	| ({ kind: 'db'; connection: string; query: Expr; params?: Expr[]; assignTo?: string } & z.infer<
			typeof NodeFields
	  >)
	| ({ kind: 'ai'; prompt: Expr; model?: string; schema?: unknown; assignTo?: string } & z.infer<
			typeof NodeFields
	  >)
	| ({
			kind: 'nl';
			intent: string;
			inputTypes: Record<string, TypeRef>;
			outputType: TypeRef;
			constraints: string[];
			examples: unknown[];
			assignTo?: string;
			generated?: z.infer<typeof GeneratedSchema>;
			locked?: boolean;
			skills?: string[];
	  } & z.infer<typeof NodeFields>)
	| ({
			kind: 'custom';
			language: string;
			code: string;
			inputs: Record<string, TypeRef>;
			outputs: Record<string, TypeRef>;
	  } & z.infer<typeof NodeFields>)
	| ({ kind: 'note'; text: string } & z.infer<typeof NodeFields>);
export const StatementSchema: z.ZodType<Statement> = z.lazy(
	() =>
		z.discriminatedUnion('kind', [
			NodeFields.extend({
				kind: z.literal('if'),
				cond: expr,
				then: z.array(StatementSchema),
				else: z.array(StatementSchema).default([]),
			}),
			NodeFields.extend({
				kind: z.literal('switch'),
				value: expr,
				cases: z.array(z.object({ match: expr, body: z.array(StatementSchema) })),
				default: z.array(StatementSchema).default([]),
			}),
			NodeFields.extend({
				kind: z.literal('foreach'),
				item: z.string().min(1),
				index: z.string().optional(),
				collection: expr,
				body: z.array(StatementSchema),
			}),
			NodeFields.extend({ kind: z.literal('while'), cond: expr, body: z.array(StatementSchema) }),
			NodeFields.extend({ kind: z.literal('doWhile'), cond: expr, body: z.array(StatementSchema) }),
			NodeFields.extend({
				kind: z.literal('try'),
				body: z.array(StatementSchema),
				catch: z.object({ errorVar: z.string().min(1), body: z.array(StatementSchema) }).optional(),
				finally: z.array(StatementSchema).default([]),
			}),
			NodeFields.extend({
				kind: z.literal('let'),
				name: z.string().min(1),
				type: typeRef.optional(),
				init: expr,
			}),
			NodeFields.extend({ kind: z.literal('assign'), target: expr, value: expr }),
			NodeFields.extend({ kind: z.literal('exprStmt'), expr }),
			NodeFields.extend({ kind: z.literal('return'), value: expr.optional() }),
			NodeFields.extend({ kind: z.literal('break') }),
			NodeFields.extend({ kind: z.literal('continue') }),
			NodeFields.extend({ kind: z.literal('throw'), value: expr }),
			NodeFields.extend({
				kind: z.literal('subflowCall'),
				flowId: z.string().min(1),
				args: z.record(expr),
				assignTo: z.string().optional(),
			}),
			NodeFields.extend({
				kind: z.literal('http'),
				method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
				url: expr,
				headers: z.record(expr).optional(),
				body: expr.optional(),
				timeoutMs: z.number().int().positive().optional(),
				assignTo: z.string().optional(),
			}),
			NodeFields.extend({
				kind: z.literal('file'),
				op: z.enum(['read', 'write', 'append', 'delete', 'exists']),
				path: expr,
				encoding: z.string().optional(),
				content: expr.optional(),
				assignTo: z.string().optional(),
			}),
			NodeFields.extend({
				kind: z.literal('db'),
				connection: z.string(),
				query: expr,
				params: z.array(expr).optional(),
				assignTo: z.string().optional(),
			}),
			NodeFields.extend({
				kind: z.literal('ai'),
				prompt: expr,
				model: z.string().optional(),
				schema: z.unknown().optional(),
				assignTo: z.string().optional(),
			}),
			NodeFields.extend({
				kind: z.literal('nl'),
				intent: z.string().min(1),
				inputTypes: z.record(typeRef),
				outputType: typeRef,
				constraints: z.array(z.string()).default([]),
				examples: z.array(z.unknown()).default([]),
				assignTo: z.string().min(1).optional(),
				generated: GeneratedSchema.optional(),
				locked: z.boolean().optional(),
				skills: z.array(z.string()).optional(),
			}),
			NodeFields.extend({
				kind: z.literal('custom'),
				language: z.string().min(1),
				code: z.string(),
				inputs: z.record(typeRef),
				outputs: z.record(typeRef),
			}),
			NodeFields.extend({ kind: z.literal('note'), text: z.string() }),
		]) as z.ZodType<Statement>,
);

export const VarDeclSchema = z.object({
	name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
	type: typeRef,
	optional: z.boolean().optional(),
	default: expr.optional(),
});
export const FlowDocSchema = z.object({
	irVersion: z.literal(1),
	id: z.string().min(1),
	name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
	description: z.string().optional(),
	inputs: z.array(VarDeclSchema),
	outputs: z.array(VarDeclSchema),
	body: z.array(StatementSchema),
	...CommentFieldsSchema.shape,
});
export type FlowDoc = z.infer<typeof FlowDocSchema>;
export const CommentPolicySchema = z.enum(['user-first', 'off', 'user-only']);
export type CommentPolicy = z.infer<typeof CommentPolicySchema>;

export type Diagnostic = {
	severity: 'error' | 'warning' | 'info';
	nodeId?: string;
	code: string;
	message: string;
};
export type ValidateOptions = {
	flows?: readonly FlowDoc[];
	target?: string;
	supportedBuiltins?: readonly string[];
};

export function stableStringify(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
	if (Array.isArray(value))
		return `[${value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',')}]`;
	const object = value as Record<string, unknown>;
	return `{${Object.keys(object)
		.filter((key) => object[key] !== undefined)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
		.join(',')}}`;
}

export function migrateFlow(input: unknown): FlowDoc {
	return FlowDocSchema.parse(input);
}

export type BuiltinDefinition = {
	name: string;
	args: readonly TypeRef[];
	returns: TypeRef;
	description: string;
};
const anyType = 'any' as TypeRef;
export const builtins: readonly BuiltinDefinition[] = [
	{
		name: 'str.contains',
		args: ['string', 'string'],
		returns: 'boolean',
		description: 'Check whether text includes a substring.',
	},
	{
		name: 'str.length',
		args: ['string'],
		returns: 'integer',
		description: 'Return the number of Unicode code points.',
	},
	{
		name: 'list.length',
		args: [{ kind: 'list', item: anyType }],
		returns: 'integer',
		description: 'Return the list element count.',
	},
	{
		name: 'math.round',
		args: ['number'],
		returns: 'integer',
		description: 'Round a number to the nearest integer.',
	},
	{
		name: 'math.abs',
		args: ['number'],
		returns: 'number',
		description: 'Return the absolute value.',
	},
	{
		name: 'json.parse',
		args: ['string'],
		returns: anyType,
		description: 'Parse a JSON string into a value.',
	},
	{
		name: 'safeGet',
		args: [anyType, 'string'],
		returns: anyType,
		description: 'Read a field safely, returning null when absent.',
	},
	{
		name: 'idiv',
		args: ['integer', 'integer'],
		returns: 'integer',
		description: 'Perform integer division; zero divisor is a runtime error.',
	},
];

type VarInfo = { type?: unknown };
function expressionVars(value: unknown, out: string[] = []): string[] {
	if (!value || typeof value !== 'object') return out;
	const node = value as Record<string, unknown>;
	if (node.kind === 'lambda' && Array.isArray(node.params)) {
		const params = new Set(node.params);
		out.push(...expressionVars(node.body).filter((name) => !params.has(name)));
		return out;
	}
	if (node.kind === 'var' && typeof node.name === 'string') out.push(node.name);
	for (const child of Object.values(node)) {
		if (Array.isArray(child)) child.forEach((item) => expressionVars(item, out));
		else if (child && typeof child === 'object') expressionVars(child, out);
	}
	return out;
}

function inferType(value: unknown, scope: Map<string, VarInfo>): TypeRef | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const expr = value as Record<string, unknown>;
	if (expr.kind === 'lit' && typeof expr.type === 'string') return expr.type as TypeRef;
	if (expr.kind === 'var' && typeof expr.name === 'string')
		return scope.get(expr.name)?.type as TypeRef | undefined;
	if (expr.kind === 'list') {
		const items = expr.items as unknown[];
		const first = items?.length ? inferType(items[0], scope) : undefined;
		return first ? { kind: 'list', item: first } : { kind: 'list', item: 'any' };
	}
	if (expr.kind === 'binop') {
		if (['==', '!=', '<', '<=', '>', '>=', 'and', 'or'].includes(String(expr.op))) return 'boolean';
		if (expr.op === '??') return inferType(expr.left, scope) ?? inferType(expr.right, scope);
		if (expr.op === '+') {
			const left = inferType(expr.left, scope);
			const right = inferType(expr.right, scope);
			if (left === 'string' || right === 'string') return 'string';
			if (!left || !right) return undefined;
		}
		return 'number';
	}
	if (expr.kind === 'unop') return expr.op === 'not' ? 'boolean' : inferType(expr.value, scope);
	if (expr.kind === 'ternary') {
		const left = inferType(expr.then, scope);
		const right = inferType(expr.otherwise, scope);
		return left && right && stableStringify(left) === stableStringify(right) ? left : undefined;
	}
	if (expr.kind === 'call' && typeof expr.fn === 'string') {
		const builtin = builtins.find((item) => item.name === expr.fn);
		if (builtin) return builtin.returns;
	}
	if (expr.kind === 'map') return { kind: 'map', value: 'any' };
	return undefined;
}

function matchesType(actual: TypeRef | undefined, expected: TypeRef | undefined): boolean {
	return (
		!actual ||
		!expected ||
		expected === 'any' ||
		actual === 'any' ||
		stableStringify(actual) === stableStringify(expected)
	);
}

function hasNonFiniteNumericLiteral(value: unknown, visited = new WeakSet<object>()): boolean {
	if (typeof value !== 'object' || value === null) return false;
	if (visited.has(value)) return false;
	visited.add(value);
	if (
		!Array.isArray(value) &&
		(value as Record<string, unknown>).kind === 'lit' &&
		(['number', 'integer'] as unknown[]).includes((value as Record<string, unknown>).type) &&
		typeof (value as Record<string, unknown>).value === 'number' &&
		!Number.isFinite((value as Record<string, unknown>).value)
	)
		return true;
	return Array.isArray(value)
		? value.some((item) => hasNonFiniteNumericLiteral(item, visited))
		: Object.values(value).some((item) => hasNonFiniteNumericLiteral(item, visited));
}

export function validateFlow(input: unknown, _options: ValidateOptions = {}): Diagnostic[] {
	const parsed = FlowDocSchema.safeParse(input);
	if (!parsed.success)
		return parsed.error.issues.map((issue) => ({
			severity: 'error',
			code:
				issue.path.includes('inputTypes') || issue.path.includes('outputType')
					? 'NL_TYPES_REQUIRED'
					: 'IR_SCHEMA',
			message: `${issue.path.join('.')}: ${issue.message}`,
		}));
	const flow = parsed.data;
	const diagnostics: Diagnostic[] = [];
	if (hasNonFiniteNumericLiteral(flow))
		diagnostics.push({
			severity: 'error',
			code: 'NON_FINITE_LITERAL',
			message: '数字字面量必须是有限数值。',
		});
	const ids = new Set<string>();
	const flows = new Set((_options.flows ?? []).map((item) => item.id));
	const supportedBuiltins = _options.supportedBuiltins
		? new Set(_options.supportedBuiltins)
		: undefined;
	const declaredNames = new Set<string>();
	for (const variable of [...flow.inputs, ...flow.outputs]) {
		if (declaredNames.has(variable.name))
			diagnostics.push({
				severity: 'error',
				code: 'DUPLICATE_VARIABLE',
				message: `重复变量声明：${variable.name}`,
			});
		declaredNames.add(variable.name);
	}
	const visit = (
		nodes: Statement[],
		scope: Map<string, VarInfo>,
		loopDepth: number,
		path: string,
	): boolean => {
		let terminated = false;
		// Reserve side-effect output symbols in this lexical statement list. The interpreter
		// still assigns them only when the corresponding node executes.
		for (const candidate of nodes as unknown as (Record<string, unknown> & {
			id: string;
			kind: string;
		})[]) {
			if (
				'assignTo' in candidate &&
				typeof candidate.assignTo === 'string' &&
				candidate.assignTo.length > 0
			) {
				scope.set(candidate.assignTo, { type: 'any' });
			}
		}
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i] as unknown as Record<string, unknown> & { id: string; kind: string };
			if (ids.has(node.id))
				diagnostics.push({
					severity: 'error',
					code: 'DUPLICATE_NODE_ID',
					nodeId: node.id,
					message: `重复节点 ID：${node.id}`,
				});
			ids.add(node.id);
			if (terminated)
				diagnostics.push({
					severity: 'warning',
					code: 'UNREACHABLE',
					nodeId: node.id,
					message: '此语句位于无条件终止语句之后。',
				});
			for (const exprValue of Object.values(node)) {
				if (exprValue && typeof exprValue === 'object' && 'kind' in exprValue) {
					for (const name of expressionVars(exprValue))
						if (!scope.has(name))
							diagnostics.push({
								severity: 'error',
								code: 'UNDECLARED_VARIABLE',
								nodeId: node.id,
								message: `变量未声明：${name}`,
							});
					if (supportedBuiltins) {
						const inspectCalls = (candidate: unknown): void => {
							if (!candidate || typeof candidate !== 'object') return;
							const item = candidate as Record<string, unknown>;
							if (
								item.kind === 'call' &&
								typeof item.fn === 'string' &&
								builtins.some((builtin) => builtin.name === item.fn) &&
								!supportedBuiltins.has(item.fn)
							)
								diagnostics.push({
									severity: 'error',
									code: 'UNSUPPORTED_BUILTIN',
									nodeId: node.id,
									message: `目标 Profile 不支持内置函数：${item.fn}`,
								});
							for (const child of Object.values(item))
								if (Array.isArray(child)) child.forEach(inspectCalls);
								else inspectCalls(child);
						};
						inspectCalls(exprValue);
					}
				}
			}
			if (node.kind === 'let') {
				const inferred = inferType(node.init, scope);
				if (!matchesType(inferred, node.type as TypeRef | undefined))
					diagnostics.push({
						severity: 'error',
						code: 'TYPE_MISMATCH',
						nodeId: node.id,
						message: `变量 ${String(node.name)} 的初始值与声明类型不匹配。`,
					});
				if (scope.has(String(node.name)))
					diagnostics.push({
						severity: 'error',
						code: 'VARIABLE_SHADOWING',
						nodeId: node.id,
						message: `变量遮蔽不允许：${String(node.name)}`,
					});
				scope.set(String(node.name), { type: node.type ?? inferred });
			}
			if (node.kind === 'assign' && (node.target as Record<string, unknown>).kind === 'var') {
				const targetName = String((node.target as Record<string, unknown>).name);
				const targetType = scope.get(targetName)?.type as TypeRef | undefined;
				if (!matchesType(inferType(node.value, scope), targetType))
					diagnostics.push({
						severity: 'error',
						code: 'TYPE_MISMATCH',
						nodeId: node.id,
						message: `赋值给 ${targetName} 的值与变量类型不匹配。`,
					});
			}
			if ((node.kind === 'break' || node.kind === 'continue') && loopDepth === 0)
				diagnostics.push({
					severity: 'error',
					code: node.kind === 'break' ? 'BREAK_OUTSIDE_LOOP' : 'CONTINUE_OUTSIDE_LOOP',
					nodeId: node.id,
					message: `${node.kind} 只能出现在循环内。`,
				});
			if (node.kind === 'nl' && (!node.inputTypes || !node.outputType))
				diagnostics.push({
					severity: 'error',
					code: 'NL_TYPES_REQUIRED',
					nodeId: node.id,
					message: '自然语言节点必须声明输入类型和输出类型。',
				});
			if (node.kind === 'subflowCall' && flows.size && !flows.has(String(node.flowId)))
				diagnostics.push({
					severity: 'error',
					code: 'UNKNOWN_SUBFLOW',
					nodeId: node.id,
					message: `找不到子流程：${String(node.flowId)}`,
				});
			if (node.kind === 'if') {
				if (inferType(node.cond, scope) !== undefined && inferType(node.cond, scope) !== 'boolean')
					diagnostics.push({
						severity: 'error',
						code: 'TYPE_MISMATCH',
						nodeId: node.id,
						message: 'if 条件必须是 boolean。',
					});
				const thenReturns = visit(
					node.then as Statement[],
					new Map(scope),
					loopDepth,
					`${path}/then`,
				);
				const elseReturns = visit(
					node.else as Statement[],
					new Map(scope),
					loopDepth,
					`${path}/else`,
				);
				if (thenReturns && elseReturns) terminated = true;
			} else if (node.kind === 'foreach' || node.kind === 'while' || node.kind === 'doWhile') {
				if (
					node.kind !== 'foreach' &&
					inferType(node.cond, scope) !== undefined &&
					inferType(node.cond, scope) !== 'boolean'
				)
					diagnostics.push({
						severity: 'error',
						code: 'TYPE_MISMATCH',
						nodeId: node.id,
						message: `${node.kind} 条件必须是 boolean。`,
					});
				const nested = new Map(scope);
				if (node.kind === 'foreach') {
					nested.set(String(node.item), {});
					if (node.index) nested.set(String(node.index), {});
				}
				visit(node.body as Statement[], nested, loopDepth + 1, `${path}/${node.id}`);
			} else if (node.kind === 'switch') {
				const returns = (node.cases as { body: Statement[] }[]).map((item) =>
					visit(item.body, new Map(scope), loopDepth, path),
				);
				const defaultReturns = visit(node.default as Statement[], new Map(scope), loopDepth, path);
				if (returns.length > 0 && returns.every(Boolean) && defaultReturns) terminated = true;
			} else if (node.kind === 'try') {
				const bodyReturns = visit(node.body as Statement[], new Map(scope), loopDepth, path);
				const catchScope = new Map(scope);
				if (node.catch)
					catchScope.set(String((node.catch as { errorVar: string }).errorVar), { type: 'string' });
				const catchReturns = node.catch
					? visit((node.catch as { body: Statement[] }).body, catchScope, loopDepth, path)
					: false;
				visit(node.finally as Statement[], new Map(scope), loopDepth, path);
				if (bodyReturns && catchReturns) terminated = true;
			} else if (node.kind === 'return') {
				const expected = flow.outputs.length === 1 ? flow.outputs[0]?.type : undefined;
				const actual = inferType(node.value, scope);
				if (flow.outputs.length && !node.value)
					diagnostics.push({
						severity: 'error',
						code: 'RETURN_VALUE_REQUIRED',
						nodeId: node.id,
						message: 'Flow 声明了输出，return 必须提供返回值。',
					});
				else if (node.value && expected && !matchesType(actual, expected))
					diagnostics.push({
						severity: 'error',
						code: 'TYPE_MISMATCH',
						nodeId: node.id,
						message: 'return 值与 Flow 输出类型不匹配。',
					});
				terminated = true;
			} else if (node.kind === 'throw') terminated = true;
		}
		return terminated;
	};
	const returns = visit(
		flow.body as Statement[],
		new Map(flow.inputs.map((input) => [input.name, { type: input.type }])),
		0,
		flow.id,
	);
	if (flow.outputs.length > 0 && !returns)
		diagnostics.push({
			severity: 'error',
			code: 'MISSING_RETURN',
			message: 'Flow 存在输出声明，但并非所有路径都保证返回。',
		});
	if (_options.flows?.length) {
		const docs = new Map<string, FlowDoc>([
			[flow.id, flow],
			..._options.flows.map((item) => [item.id, item] as [string, FlowDoc]),
		]);
		const collectCalls = (value: unknown, calls: string[] = []): string[] => {
			if (Array.isArray(value)) {
				value.forEach((item) => collectCalls(item, calls));
				return calls;
			}
			if (!value || typeof value !== 'object') return calls;
			const node = value as Record<string, unknown>;
			if (node.kind === 'subflowCall' && typeof node.flowId === 'string') calls.push(node.flowId);
			for (const [key, child] of Object.entries(node)) {
				if (key === 'comment' || key === 'autoComment' || key === 'commentLocked') continue;
				collectCalls(child, calls);
			}
			return calls;
		};
		const active = new Set<string>();
		const visited = new Set<string>();
		let cycle = false;
		const visitFlow = (id: string): void => {
			if (active.has(id)) {
				cycle = true;
				return;
			}
			if (visited.has(id)) return;
			const candidate = docs.get(id);
			if (!candidate) return;
			active.add(id);
			for (const callee of collectCalls(candidate.body)) visitFlow(callee);
			active.delete(id);
			visited.add(id);
		};
		for (const id of docs.keys()) visitFlow(id);
		if (cycle)
			diagnostics.push({
				severity: 'error',
				code: 'SUBFLOW_CYCLE',
				message: '子流程调用存在循环依赖。',
			});
	}
	return diagnostics;
}

export const IR_PACKAGE_STATUS = 'implemented' as const;
