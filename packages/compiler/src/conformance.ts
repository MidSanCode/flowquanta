import { builtins, type Expr, type FlowDoc, type Statement, type TypeRef } from '@flowquanta/ir';
import type { LanguageProfile, Project, TypeCapability } from '@flowquanta/shared';

type ProfileCase = { name: string; project?: Project; type?: TypeRef; skipped?: string };

const flow = (body: Statement[]): FlowDoc => ({
	irVersion: 1,
	id: 'main',
	name: 'main',
	inputs: [],
	outputs: [],
	body,
});

const referenceType = (kind: TypeCapability, item?: TypeRef): TypeRef | undefined =>
	kind === 'list'
		? item && { kind, item }
		: kind === 'map'
			? item && { kind, value: item }
			: kind === 'record'
				? { kind, modelId: 'item' }
				: kind;

function literal(type: TypeRef): Expr | undefined {
	if (type === 'string') return { kind: 'lit', type, value: 'sample' };
	if (type === 'number') return { kind: 'lit', type, value: 2 };
	if (type === 'integer') return { kind: 'lit', type, value: 2 };
	if (type === 'boolean') return { kind: 'lit', type, value: true };
	if (type === 'null') return { kind: 'lit', type, value: null };
	return undefined;
}

const input = (name: string, type: TypeRef) => ({ name, type });

/** Feature fixtures never introduce capabilities the profile did not declare. */
export function profileConformanceCases(profile: LanguageProfile): ProfileCase[] {
	const cases: ProfileCase[] = [];
	const c = profile.capabilities;
	const scalarKinds: TypeCapability[] = ['string', 'number', 'integer', 'boolean', 'null', 'any'];
	const baseKind = scalarKinds.find((kind) => c.types.includes(kind));
	const baseType = baseKind && referenceType(baseKind);
	const variable: Expr = { kind: 'var', name: 'value' };
	const value = baseType && literal(baseType);
	const valueExpr = value ?? variable;
	const boolValue = c.types.includes('boolean') ? literal('boolean') : undefined;
	const stringValue = c.types.includes('string') ? literal('string') : undefined;
	const numberValue = c.types.includes('number')
		? literal('number')
		: c.types.includes('integer')
			? literal('integer')
			: undefined;
	const add = (name: string, body: Statement[], extras: Partial<Project> = {}) =>
		cases.push({ name, project: { flows: [flow(body)], ...extras } });
	const skip = (name: string, reason: string) => cases.push({ name, skipped: reason });
	const expression = (
		name: string,
		expr: Expr | undefined,
		prerequisite: string,
		inputs: ReturnType<typeof input>[] = baseType ? [input('value', baseType)] : [],
		models?: Project['models'],
	) => {
		if (!expr) return skip(name, prerequisite);
		const f = flow([{ id: 'feature', kind: 'return', value: expr }]);
		f.inputs = inputs;
		cases.push({ name, project: { flows: [f], ...(models ? { models } : {}) } });
	};

	for (const mode of c.entryModes) add(`entry:${mode}`, [], { entryMode: mode });
	for (const kind of c.types) {
		const type = referenceType(kind, baseType);
		if (!type) {
			skip(`type:${kind}`, `${kind} 需要一种已声明的标量元素类型。`);
			continue;
		}
		const f = flow([]);
		f.inputs = [input('value', type)];
		cases.push({
			name: `type:${kind}`,
			type,
			project: {
				flows: [f],
				...(kind === 'record'
					? { models: [{ id: 'item', fields: baseType ? { title: baseType } : {} }] }
					: {}),
			},
		});
	}

	const recordInput: Expr | undefined =
		baseType && c.types.includes('record')
			? { kind: 'field', object: { kind: 'var', name: 'item' }, name: 'title' }
			: undefined;
	const recordProject = (): Project | undefined => {
		if (!baseType || !c.types.includes('record')) return undefined;
		const f = flow([]);
		f.inputs = [input('item', { kind: 'record', modelId: 'item' })];
		return { flows: [f], models: [{ id: 'item', fields: { title: baseType } }] };
	};
	const listInput =
		baseType && c.types.includes('list') && c.types.includes('integer')
			? ({ kind: 'index', object: variable, index: literal('integer')! } as Expr)
			: undefined;
	const mapKey = c.types.includes('string')
		? literal('string')
		: c.types.includes('any')
			? ({ kind: 'var', name: 'key' } as Expr)
			: undefined;
	const mapInput =
		baseType && c.types.includes('map') && mapKey
			? ({ kind: 'index', object: variable, index: mapKey } as Expr)
			: undefined;
	const binopValue: Expr | undefined = numberValue
		? { kind: 'binop', op: '+', left: numberValue, right: numberValue }
		: boolValue
			? { kind: 'binop', op: 'and', left: boolValue, right: boolValue }
			: undefined;
	const unopValue: Expr | undefined = numberValue
		? { kind: 'unop', op: '-', value: numberValue }
		: boolValue
			? { kind: 'unop', op: 'not', value: boolValue }
			: undefined;
	const ternaryValue: Expr | undefined =
		boolValue && value
			? { kind: 'ternary', cond: boolValue, then: value, otherwise: value }
			: undefined;
	const expressions: Record<Expr['kind'], Expr | undefined> = {
		lit: value,
		var: baseType ? variable : undefined,
		field: recordInput,
		index: listInput ?? mapInput,
		binop: binopValue,
		unop: unopValue,
		ternary: ternaryValue,
		call: undefined,
		list:
			baseType && c.types.includes('list')
				? { kind: 'list', items: literal(baseType) ? [literal(baseType)!] : [] }
				: undefined,
		map:
			baseType && c.types.includes('map')
				? {
						kind: 'map',
						entries: literal(baseType) ? [{ key: 'sample', value: literal(baseType)! }] : [],
					}
				: undefined,
		lambda: baseType
			? { kind: 'lambda', params: ['x'], body: { kind: 'var', name: 'x' } }
			: undefined,
	};
	const prereq: Partial<Record<Expr['kind'], string>> = {
		lit: '需要已声明且可构造的标量类型。',
		var: '需要一种已声明且可构造的标量类型。',
		field: '需要 record 类型和一种已声明的字段类型。',
		index: '需要 list/map 类型及其元素类型；map 还需要字符串或 any 索引类型。',
		binop: '需要 number/integer 或 boolean 类型作为操作数。',
		unop: '需要 number/integer 或 boolean 类型作为操作数。',
		ternary: '需要 boolean 条件和一种已声明的分支类型。',
		list: '需要 list 类型和一种已声明的元素类型。',
		map: '需要 map 类型和一种已声明的值类型。',
		lambda: '需要一种已声明且可构造的返回类型。',
	};
	for (const kind of c.expressions) {
		if (kind === 'call') continue;
		if (kind === 'field') {
			const project = recordProject();
			if (project && recordInput) {
				const f = flow([{ id: 'feature', kind: 'return', value: recordInput }]);
				f.inputs = project.flows[0]!.inputs;
				cases.push({ name: `expression:${kind}`, project: { ...project, flows: [f] } });
			} else skip(`expression:${kind}`, prereq[kind]!);
		} else if (kind === 'index' && listInput && baseType) {
			expression(`expression:${kind}`, listInput, prereq[kind]!, [
				input('value', { kind: 'list', item: baseType }),
			]);
		} else if (kind === 'index' && mapInput && baseType) {
			expression(`expression:${kind}`, mapInput, prereq[kind]!, [
				input('value', { kind: 'map', value: baseType }),
				...(mapKey?.kind === 'var' ? [input('key', 'any')] : []),
			]);
		} else {
			expression(
				`expression:${kind}`,
				expressions[kind],
				prereq[kind] ?? '缺少有效 fixture 前置类型。',
			);
		}
	}
	if (c.expressions.includes('call') && !c.builtins.length)
		skip('expression:call', '需要至少一个已声明的内置函数。');

	if (c.expressions.includes('binop') && numberValue)
		for (const op of ['+', '-', '*', '/', '%'] as const)
			expression(
				`binop:${op}`,
				{ kind: 'binop', op, left: numberValue, right: numberValue },
				'需要 number/integer。',
			);
	if (c.expressions.includes('binop') && boolValue)
		for (const op of ['and', 'or'] as const)
			expression(
				`binop:${op}`,
				{ kind: 'binop', op, left: boolValue, right: boolValue },
				'需要 boolean。',
			);
	if (c.expressions.includes('unop') && numberValue)
		expression('unop:-', { kind: 'unop', op: '-', value: numberValue }, '需要 number/integer。');
	if (c.expressions.includes('unop') && boolValue)
		expression('unop:not', { kind: 'unop', op: 'not', value: boolValue }, '需要 boolean。');

	for (const name of c.builtins) {
		const def = builtins.find((b) => b.name === name)!;
		let reason: string | undefined;
		const inputs: ReturnType<typeof input>[] = [];
		const args = def.args.map((type, index): Expr => {
			if (typeof type === 'string') {
				if (!c.types.includes(type)) reason = `内置函数参数需要未声明类型 ${type}。`;
				if (type === 'any') {
					inputs.push(input(`arg${index}`, 'any'));
					return { kind: 'var', name: `arg${index}` };
				}
				return literal(type)!;
			}
			if (!c.types.includes(type.kind) || !c.types.includes('any'))
				reason = '内置函数的列表参数需要 list 与 any 能力。';
			return { kind: 'list', items: [] };
		});
		if (reason) skip(`builtin:${name}`, reason);
		else if (!c.expressions.includes('call')) skip(`builtin:${name}`, '需要 call 表达式能力。');
		else
			expression(
				`builtin:${name}`,
				{ kind: 'call', fn: name, args },
				'需要可构造的内置函数参数。',
				inputs,
			);
	}

	const boolCondition = boolValue;
	const projectFor = (nodes: Statement[], inputs: ReturnType<typeof input>[] = []): Project => {
		const f = flow(nodes);
		f.inputs = inputs;
		return { flows: [f] };
	};
	const statements: Record<Statement['kind'], { project?: Project; needs?: string }> = {
		if: boolCondition
			? {
					project: projectFor([
						{ kind: 'if', id: 'feature', cond: boolCondition, then: [], else: [] },
					]),
				}
			: { needs: '需要 boolean 类型。' },
		switch: baseType
			? {
					project: projectFor(
						[
							{
								kind: 'switch',
								id: 'feature',
								value: valueExpr,
								cases: [{ match: valueExpr, body: [] }],
								default: [],
							},
						],
						value ? [] : [input('value', baseType)],
					),
				}
			: { needs: '需要一种可构造的标量类型。' },
		foreach:
			baseType && c.types.includes('list')
				? {
						project: projectFor(
							[{ kind: 'foreach', id: 'feature', item: 'x', collection: variable, body: [] }],
							[input('value', { kind: 'list', item: baseType })],
						),
					}
				: { needs: '需要 list 类型及一种已声明的元素类型。' },
		while: boolCondition
			? { project: projectFor([{ kind: 'while', id: 'feature', cond: boolCondition, body: [] }]) }
			: { needs: '需要 boolean 类型。' },
		doWhile: boolCondition
			? { project: projectFor([{ kind: 'doWhile', id: 'feature', cond: boolCondition, body: [] }]) }
			: { needs: '需要 boolean 类型。' },
		try: {
			project: projectFor([
				{ kind: 'try', id: 'feature', body: [], catch: { errorVar: 'err', body: [] }, finally: [] },
			]),
		},
		let: baseType
			? {
					project: projectFor(
						[
							{
								kind: 'let',
								id: 'feature',
								name: 'local',
								type: baseType,
								init: valueExpr,
							},
						],
						value ? [] : [input('value', baseType)],
					),
				}
			: { needs: '需要一种可构造的标量类型。' },
		assign: baseType
			? {
					project: projectFor(
						[{ kind: 'assign', id: 'feature', target: variable, value: valueExpr }],
						[input('value', baseType)],
					),
				}
			: { needs: '需要一种可构造的标量类型。' },
		exprStmt: baseType
			? {
					project: projectFor(
						[{ kind: 'exprStmt', id: 'feature', expr: valueExpr }],
						value ? [] : [input('value', baseType)],
					),
				}
			: { needs: '需要标量类型。' },
		return: { project: projectFor([{ kind: 'return', id: 'feature' }]) },
		break: boolCondition
			? {
					project: projectFor([
						{
							kind: 'while',
							id: 'loop',
							cond: boolCondition,
							body: [{ kind: 'break', id: 'feature' }],
						},
					]),
				}
			: { needs: '需要 boolean 类型来构造循环条件。' },
		continue: boolCondition
			? {
					project: projectFor([
						{
							kind: 'while',
							id: 'loop',
							cond: boolCondition,
							body: [{ kind: 'continue', id: 'feature' }],
						},
					]),
				}
			: { needs: '需要 boolean 类型来构造循环条件。' },
		throw: stringValue
			? { project: projectFor([{ kind: 'throw', id: 'feature', value: stringValue }]) }
			: { needs: '需要 string 类型。' },
		subflowCall: {
			project: {
				flows: [
					flow([{ kind: 'subflowCall', id: 'feature', flowId: 'child', args: {} }]),
					{ ...flow([]), id: 'child', name: 'child' },
				],
			},
		},
		http: stringValue
			? { project: projectFor([{ kind: 'http', id: 'feature', method: 'GET', url: stringValue }]) }
			: { needs: '需要 string 类型来构造 URL。' },
		file: stringValue
			? { project: projectFor([{ kind: 'file', id: 'feature', op: 'read', path: stringValue }]) }
			: { needs: '需要 string 类型来构造路径。' },
		db: stringValue
			? {
					project: projectFor([
						{ kind: 'db', id: 'feature', connection: 'test', query: stringValue },
					]),
				}
			: { needs: '需要 string 类型来构造查询。' },
		ai: stringValue
			? { project: projectFor([{ kind: 'ai', id: 'feature', prompt: stringValue }]) }
			: { needs: '需要 string 类型来构造提示词。' },
		nl: baseType
			? {
					project: projectFor([
						{
							kind: 'nl',
							id: 'feature',
							intent: 'sample',
							inputTypes: {},
							outputType: baseType,
							constraints: [],
							examples: [],
						},
					]),
				}
			: { needs: '需要一种已声明的输出类型。' },
		custom: baseType
			? {
					project: projectFor([
						{
							kind: 'custom',
							id: 'feature',
							language: profile.metadata.id,
							code: '',
							inputs: {},
							outputs: {},
						},
					]),
				}
			: { needs: '需要一种已声明的输入/输出类型。' },
		note: { project: projectFor([{ kind: 'note', id: 'feature', text: 'sample' }]) },
	};
	for (const kind of c.statements) {
		const spec = statements[kind];
		if (!spec.project) {
			skip(`statement:${kind}`, spec.needs ?? '缺少有效 fixture 前置条件。');
			continue;
		}
		cases.push({ name: `statement:${kind}`, project: spec.project });
	}

	return cases.map((item) => ({
		...item,
		...(item.project
			? {
					project: {
						...item.project,
						entryMode: item.project.entryMode ?? c.entryModes[0]!,
					},
				}
			: {}),
	}));
}
