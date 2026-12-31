import { builtins, type Diagnostic, type Expr, type Statement, type TypeRef } from '@flowquanta/ir';
import type { LanguageProfile, Project } from '@flowquanta/shared';

/** Typed traversal: user JSON literals, schemas and examples are data, never IR nodes. */
export function checkCapabilities(project: Project, profile: LanguageProfile): Diagnostic[] {
	const diagnostics: Diagnostic[] = [],
		c = profile.capabilities;
	const fail = (code: string, feature: string, nodeId?: string) =>
		diagnostics.push({
			severity: 'error',
			code: `PROFILE_UNSUPPORTED_${code}`,
			message: `${profile.metadata.id} 不支持 ${feature}。`,
			...(nodeId ? { nodeId } : {}),
		});
	const type = (t: TypeRef, id?: string): void => {
		const kind = typeof t === 'string' ? t : t.kind;
		if (!c.types.includes(kind)) fail('TYPE', kind, id);
		if (typeof t !== 'string') {
			if (t.kind === 'list') type(t.item, id);
			if (t.kind === 'map') type(t.value, id);
		}
	};
	const expr = (e: Expr, id?: string): void => {
		if (!c.expressions.includes(e.kind)) fail('EXPRESSION', e.kind, id);
		switch (e.kind) {
			case 'lit':
				type(e.type, id);
				return;
			case 'var':
				return;
			case 'field':
				expr(e.object, id);
				return;
			case 'index':
				expr(e.object, id);
				expr(e.index, id);
				return;
			case 'binop':
				expr(e.left, id);
				expr(e.right, id);
				return;
			case 'unop':
				expr(e.value, id);
				return;
			case 'ternary':
				expr(e.cond, id);
				expr(e.then, id);
				expr(e.otherwise, id);
				return;
			case 'lambda':
				expr(e.body, id);
				return;
			case 'list':
				if (!c.types.includes('list')) fail('TYPE', 'list', id);
				e.items.forEach((e) => expr(e, id));
				return;
			case 'map':
				if (!c.types.includes('map')) fail('TYPE', 'map', id);
				e.entries.forEach((e) => expr(e.value, id));
				return;
			case 'call':
				if (builtins.some((b) => b.name === e.fn) && !c.builtins.includes(e.fn))
					fail('BUILTIN', e.fn, id);
				e.args.forEach((e) => expr(e, id));
				return;
		}
	};
	const expressions = (values: Record<string, Expr>, id: string) =>
		Object.values(values).forEach((e) => expr(e, id));
	const types = (values: Record<string, TypeRef>, id?: string) =>
		Object.values(values).forEach((t) => type(t, id));
	const statements = (nodes: readonly Statement[]): void => {
		for (const n of nodes) {
			if (!c.statements.includes(n.kind)) fail('STATEMENT', n.kind, n.id);
			switch (n.kind) {
				case 'let':
					if (n.type) type(n.type, n.id);
					expr(n.init, n.id);
					break;
				case 'assign':
					expr(n.target, n.id);
					expr(n.value, n.id);
					break;
				case 'exprStmt':
					expr(n.expr, n.id);
					break;
				case 'return':
					if (n.value) expr(n.value, n.id);
					break;
				case 'throw':
					expr(n.value, n.id);
					break;
				case 'if':
					expr(n.cond, n.id);
					statements(n.then);
					statements(n.else);
					break;
				case 'switch':
					expr(n.value, n.id);
					for (const item of n.cases) {
						expr(item.match, n.id);
						statements(item.body);
					}
					statements(n.default);
					break;
				case 'foreach':
					expr(n.collection, n.id);
					statements(n.body);
					break;
				case 'while':
				case 'doWhile':
					expr(n.cond, n.id);
					statements(n.body);
					break;
				case 'try':
					statements(n.body);
					if (n.catch) statements(n.catch.body);
					statements(n.finally);
					break;
				case 'subflowCall':
					expressions(n.args, n.id);
					break;
				case 'http':
					expr(n.url, n.id);
					if (n.body) expr(n.body, n.id);
					if (n.headers) expressions(n.headers, n.id);
					break;
				case 'file':
					expr(n.path, n.id);
					if (n.content) expr(n.content, n.id);
					break;
				case 'db':
					expr(n.query, n.id);
					n.params?.forEach((e) => expr(e, n.id));
					break;
				case 'ai':
					expr(n.prompt, n.id);
					break;
				case 'nl':
					types(n.inputTypes, n.id);
					type(n.outputType, n.id);
					break;
				case 'custom':
					types(n.inputs, n.id);
					types(n.outputs, n.id);
					break;
				case 'break':
				case 'continue':
				case 'note':
					break;
			}
		}
	};
	if (!c.entryModes.includes(project.entryMode ?? 'script'))
		fail('ENTRY_MODE', project.entryMode ?? 'script');
	for (const flow of project.flows) {
		for (const v of [...flow.inputs, ...flow.outputs]) {
			type(v.type);
			if (v.default) expr(v.default);
		}
		statements(flow.body);
	}
	for (const model of project.models ?? []) {
		type({ kind: 'record', modelId: model.id });
		types(model.fields);
	}
	return diagnostics;
}
