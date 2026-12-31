import type { Expr, Statement, TypeRef } from '@flowquanta/ir';
import {
	Writer,
	flowNames,
	identifier,
	requestExpr,
	allExpressionKinds,
	allStatementKinds,
	allTypeCapabilities,
	type Profile,
	type EmitProject,
} from '@flowquanta/shared';
import { helpers } from './helpers.js';

const q = (value: unknown) => JSON.stringify(value) ?? 'null';
const variable = (name: string) => `vars[${q(name)}]`;
const builtins: Record<string, string> = {
	'str.contains': 'text($0).includes(text($1))',
	'str.length': '[...text($0)].length',
	'list.length': 'list($0).length',
	'math.round': 'Math.floor(num($0) + 0.5)',
	'math.abs': 'Math.abs(num($0))',
	'json.parse': 'JSON.parse(text($0))',
	safeGet: 'safeGet($0, $1)',
	idiv: 'div($0, $1, "idiv")',
};
function typeName(t: TypeRef): string {
	if (typeof t === 'string') return t === 'integer' ? 'number' : t === 'any' ? 'unknown' : t;
	if (t.kind === 'list') return `Array<${typeName(t.item)}>`;
	if (t.kind === 'map') return `Record<string, ${typeName(t.value)}>`;
	return identifier('model_' + t.modelId, 'pascal');
}
function expr(e: Expr): string {
	switch (e.kind) {
		case 'lit':
			return typeof e.value === 'object' && e.value !== null
				? `JSON.parse(${q(q(e.value))})`
				: q(e.value);
		case 'var':
			return variable(e.name);
		case 'field':
			return `get(${expr(e.object)}, ${q(e.name)})`;
		case 'index':
			return `get(${expr(e.object)}, ${expr(e.index)})`;
		case 'list':
			return `[${e.items.map(expr).join(', ')}]`;
		case 'map':
			return `new Map<string, unknown>([${e.entries.map(({ key, value }) => `[${q(key)}, ${expr(value)}]`).join(', ')}])`;
		case 'unop':
			return e.op === 'not' ? `(!bool(${expr(e.value)}))` : `(-num(${expr(e.value)}))`;
		case 'ternary':
			return `(bool(${expr(e.cond)}) ? ${expr(e.then)} : ${expr(e.otherwise)})`;
		case 'lambda':
			return `((...args: unknown[]) => { const scope = Object.assign(Object.create(null), vars, Object.fromEntries(${q(e.params)}.map((k: string,i: number) => [k,args[i]]))); return ((vars: Values) => ${expr(e.body)})(scope); })`;
		case 'call':
			return builtins[e.fn]!.replace(/\$(\d+)/g, (_, i: string) => expr(e.args[Number(i)]!));
		case 'binop': {
			const a = expr(e.left),
				b = expr(e.right);
			switch (e.op) {
				case 'and':
				case 'or':
					return `(bool(${a}) ${e.op === 'and' ? '&&' : '||'} bool(${b}))`;
				case '??':
					return `((left: unknown, right: unknown) => left ?? right)(${a}, ${b})`;
				case '+':
					return `add(${a}, ${b})`;
				case '-':
				case '*':
					return `(num(${a}) ${e.op} num(${b}))`;
				case '/':
				case '%':
					return `div(${a}, ${b}, ${q(e.op)})`;
				case '==':
				case '!=':
					return `${e.op === '!=' ? '!' : ''}equal(${a}, ${b})`;
				default:
					return `(compare(${a}, ${b}) ${e.op} 0)`;
			}
		}
	}
}
function object(fields: Record<string, Expr>): string {
	return `{ ${Object.entries(fields)
		.map(([k, v]) => `[${q(k)}]: ${expr(v)}`)
		.join(', ')} }`;
}
function emit(project: EmitProject) {
	const w = new Writer('//', project.commentPolicy, '  ');
	const names = flowNames(project.flows, 'camel');
	for (const model of project.models) {
		w.line(`export interface ${typeName({ kind: 'record', modelId: model.id })} {`);
		w.block(() => {
			for (const [key, type] of Object.entries(model.fields))
				w.line(`${q(key)}: ${typeName(type)};`);
		});
		w.line('}');
	}
	for (const flow of project.flows) {
		const name = names.get(flow.id)!;
		const keys = q(flow.outputs.map((v) => v.name));
		const body = (nodes: Statement[]) => {
			for (const n of nodes) w.node(flow.id, n, () => statement(n));
		};
		const inner = (nodes: Statement[]) => w.block(() => body(nodes));
		function statement(n: Statement): void {
			switch (n.kind) {
				case 'let':
					w.line(`${variable(n.name)} = ${expr(n.init)};`);
					break;
				case 'assign': {
					const t = n.target;
					if (t.kind === 'var') w.line(`${variable(t.name)} = ${expr(n.value)};`);
					else if (t.kind === 'field' || t.kind === 'index')
						w.line(
							`set(${expr(t.object)}, ${t.kind === 'field' ? q(t.name) : expr(t.index)}, ${expr(n.value)});`,
						);
					else throw Error('Invalid assignment');
					break;
				}
				case 'exprStmt':
					w.line(`void (${expr(n.expr)});`);
					break;
				case 'return':
					w.line(`return outputs(${keys}, ${n.value ? expr(n.value) : 'undefined'});`);
					break;
				case 'throw':
					w.line(`throw Error(String(${expr(n.value)}));`);
					break;
				case 'note':
					w.comment(n.text);
					break;
				case 'break':
				case 'continue':
					w.line(n.kind + ';');
					break;
				case 'if':
					w.line(`if (bool(${expr(n.cond)})) {`);
					inner(n.then);
					if (n.else.length) {
						w.line('} else {');
						inner(n.else);
					}
					w.line('}');
					break;
				case 'switch':
					w.line('{');
					w.block(() => {
						w.line(`const match = ${expr(n.value)};`);
						n.cases.forEach((c, i) => {
							w.line(`${i ? '} else ' : ''}if (equal(match, ${expr(c.match)})) {`);
							inner(c.body);
						});
						if (n.cases.length) w.line('} else {');
						inner(n.default);
						if (n.cases.length) w.line('}');
					});
					w.line('}');
					break;
				case 'foreach':
					w.line(`for (const [key, item] of entries(${expr(n.collection)})) {`);
					w.block(() => {
						w.line(`${variable(n.item)} = item;`);
						if (n.index) w.line(`${variable(n.index)} = key;`);
						body(n.body);
					});
					w.line('}');
					break;
				case 'while':
				case 'doWhile': {
					const cond = `while (bool(${expr(n.cond)}))`;
					w.line(`${n.kind === 'while' ? cond : 'do'} {`);
					inner(n.body);
					w.line(n.kind === 'while' ? '}' : `} ${cond};`);
					break;
				}
				case 'try':
					w.line('try {');
					inner(n.body);
					if (n.catch) {
						const c = n.catch;
						w.line('} catch (err) {');
						w.block(() => {
							w.line(`${variable(c.errorVar)} = err instanceof Error ? err.message : String(err);`);
							body(c.body);
						});
					}
					w.line('} finally {');
					inner(n.finally);
					w.line('}');
					break;
				case 'subflowCall':
					w.line(
						`${n.assignTo ? variable(n.assignTo) + ' = ' : ''}unwrap(${names.get(n.flowId)}(${object(n.args)}, host));`,
					);
					break;
				case 'http':
				case 'file':
				case 'db':
				case 'ai':
				case 'nl': {
					const request = requestExpr(n);
					if (request.kind !== 'map') throw Error('Invalid request');
					const call =
						w.helperCall(n, 'typescript', variable) ??
						`host(${q(n.kind)}, ${object(Object.fromEntries(request.entries.map((e) => [e.key, e.value])))})`;
					w.line(
						n.kind === 'nl' && !n.assignTo
							? `Object.assign(vars, ${call});`
							: `${n.assignTo ? variable(n.assignTo) + ' = ' : ''}${call};`,
					);
					break;
				}
				case 'custom':
					w.line(n.code);
					break;
			}
		}
		w.description(flow);
		w.line(`export function ${name}(inputs: Values, host: Host = missingHost): Values {`);
		w.block(() => {
			w.line('const vars: Values = Object.create(null);');
			w.line(
				`for (const k of Object.keys(inputs)) if (!(${q(flow.inputs.map((v) => v.name))} as string[]).includes(k)) throw Error('Unknown input: ' + k);`,
			);
			for (const input of flow.inputs)
				w.line(
					`${variable(input.name)} = Object.hasOwn(inputs, ${q(input.name)}) ? inputs[${q(input.name)}] : ${input.default ? expr(input.default) : input.optional ? 'null' : `required(${q(input.name)})`};`,
				);
			body(flow.body);
			if (!flow.outputs.length) w.line('return {};');
			else w.line("throw Error('Missing return');");
		});
		w.line('}');
		w.line();
	}
	w.line(`export const run = ${names.get(project.entryFlow)};`);
	w.line();
	w.line(helpers);
	w.emitHelpers();
	const mode = project.entryMode;
	const entry =
		mode === 'http'
			? `import { createServer } from 'node:http';
createServer(async (req,res) => {
  res.setHeader('content-type','application/json');
  if (req.method !== 'POST' || req.url !== '/run') { res.writeHead(404).end(); return; }
  try {
    let data = ''; req.setEncoding('utf8');
    for await (const chunk of req) data += chunk;
    res.end(stringify(run(JSON.parse(data))));
  } catch { res.writeHead(400).end('{"error":"Invalid request"}'); }
}).listen(8000,'127.0.0.1');`
			: `import { readFileSync } from 'node:fs';
const data = ${mode === 'cli' ? 'process.argv[2] ?? ' : ''}readFileSync(0, 'utf8');
console.log(stringify(run(JSON.parse(data || '{}'))));`;
	const json = (path: string, data: unknown) => ({
		path,
		content: JSON.stringify(data, null, 2) + '\n',
	});
	return [
		w.file('flows.ts'),
		{ path: 'main.ts', content: `import { run, stringify } from './flows.js';\n${entry}\n` },
		json('package.json', {
			name: 'generated-flow',
			private: true,
			type: 'module',
			scripts: { start: 'tsx main.ts', check: 'tsc --noEmit', build: 'tsc' },
			devDependencies: { '@types/node': '^22.0.0', typescript: '^5.7.2', tsx: '^4.19.0' },
		}),
		json('tsconfig.json', {
			compilerOptions: {
				target: 'ES2022',
				module: 'NodeNext',
				strict: true,
				skipLibCheck: true,
				types: ['node'],
				outDir: 'build',
			},
			include: ['*.ts'],
		}),
	];
}
export const typescriptProfile: Profile = {
	target: 'typescript',
	metadata: {
		id: 'typescript',
		displayName: 'TypeScript',
		version: '0.1.0',
		fileExtensions: ['.ts'],
		languageLevel: 'ES2022',
		toolchainVersions: { node: '>=22', pnpm: '>=9' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds,
		statements: allStatementKinds,
		builtins: Object.keys(builtins),
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'pnpm',
			manifest: 'package.json',
			installCommand: ['pnpm', 'install'],
		},
		testCommands: [],
		formatCommands: [],
		lintCommands: [],
		sandbox: { image: 'flowquanta-ts:5', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'identity',
	},
	builtins,
	typeName,
	emit,
	check: ['tsc --noEmit', 'tsx main.ts'],
	usage: {
		script: 'pnpm install\npnpm build\nnode build/main.js',
		cli: 'pnpm install\npnpm build\nnode build/main.js',
		http: 'pnpm install\npnpm build\nnode build/main.js',
	},
};
