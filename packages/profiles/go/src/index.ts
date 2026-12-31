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

const q = (s: string) => JSON.stringify(s);
const variable = (s: string) => `vars[${q(s)}]`;
const builtins: Record<string, string> = {
	'str.contains': 'strings.Contains(text($0), text($1))',
	'str.length': 'float64(len([]rune(text($0))))',
	'list.length': 'float64(len(any($0).([]any)))',
	'math.round': 'math.Floor(number($0)+0.5)',
	'math.abs': 'math.Abs(number($0))',
	'json.parse': 'parse($0)',
	safeGet: 'safeGet($0,$1)',
	idiv: 'divide($0,$1,"idiv")',
};
function typeName(t: TypeRef): string {
	if (typeof t === 'string')
		return {
			string: 'string',
			integer: 'int64',
			number: 'float64',
			boolean: 'bool',
			null: 'any',
			any: 'any',
		}[t];
	if (t.kind === 'list') return `[]${typeName(t.item)}`;
	if (t.kind === 'map') return `map[string]${typeName(t.value)}`;
	return identifier('model_' + t.modelId, 'pascal');
}
function expr(e: Expr): string {
	switch (e.kind) {
		case 'lit':
			return typeof e.value === 'number'
				? `float64(${e.value})`
				: e.value === null
					? 'nil'
					: typeof e.value === 'object'
						? `parse(${q(JSON.stringify(e.value))})`
						: JSON.stringify(e.value);
		case 'var':
			return variable(e.name);
		case 'field':
			return `get(${expr(e.object)}, ${q(e.name)})`;
		case 'index':
			return `get(${expr(e.object)}, ${expr(e.index)})`;
		case 'list':
			return `[]any{${e.items.map(expr).join(', ')}}`;
		case 'map':
			return `object(${e.entries.map(({ key, value }) => `pair{${q(key)},${expr(value)}}`).join(', ')})`;
		case 'unop':
			return e.op === 'not' ? `(!truth(${expr(e.value)}))` : `(-number(${expr(e.value)}))`;
		case 'ternary':
			return `selectValue(truth(${expr(e.cond)}), func() any { return ${expr(e.then)} }, func() any { return ${expr(e.otherwise)} })`;
		case 'call':
			return builtins[e.fn]!.replace(/\$(\d+)/g, (_, i: string) => expr(e.args[Number(i)]!));
		case 'lambda':
			return `func(args ...any) any { local:=Values{}; for k,v:=range vars { local[k]=v }; vars:=local; _=vars; ${e.params.map((p, i) => `${variable(p)}=args[${i}];`).join(' ')} return ${expr(e.body)} }`;
		case 'binop': {
			const a = expr(e.left),
				b = expr(e.right);
			switch (e.op) {
				case 'and':
				case 'or':
					return `(truth(${a}) ${e.op === 'and' ? '&&' : '||'} truth(${b}))`;
				case '??':
					return `coalesce(${a}, ${b})`;
				case '+':
					return `add(${a}, ${b})`;
				case '-':
				case '*':
					return `(number(${a}) ${e.op} number(${b}))`;
				case '/':
				case '%':
					return `divide(${a}, ${b}, ${q(e.op)})`;
				case '==':
				case '!=':
					return `${e.op === '!=' ? '!' : ''}equal(${a}, ${b})`;
				default:
					return `(compare(${a}, ${b}) ${e.op} 0)`;
			}
		}
	}
}
function emit(project: EmitProject) {
	const w = new Writer('//', project.commentPolicy, '\t');
	const names = flowNames(project.flows, 'pascal');
	const http = project.entryMode === 'http';
	const imports = [
		'encoding/json',
		'fmt',
		'io',
		'math',
		'reflect',
		'strconv',
		'strings',
		...(http ? ['net/http'] : ['os']),
	].sort();
	w.line('package main\n\nimport (');
	w.block(() => imports.forEach((p) => w.line(q(p))));
	w.line(')\n');
	for (const model of project.models) {
		w.line(`type ${typeName({ kind: 'record', modelId: model.id })} struct {`);
		w.block(() =>
			Object.entries(model.fields).forEach(([k, v]) =>
				w.line(`${identifier('field_' + k, 'pascal')} ${typeName(v)} ${q('json:' + q(k))}`),
			),
		);
		w.line('}\n');
	}
	for (const flow of project.flows) {
		const body = (nodes: Statement[]) => {
			for (const n of nodes) w.node(flow.id, n, () => statement(n));
		};
		const inner = (nodes: Statement[]) => w.block(() => body(nodes));
		const loop = (nodes: Statement[]) => {
			w.line('if stop(func() {');
			inner(nodes);
			w.line('}) { break }');
		};
		function statement(n: Statement): void {
			switch (n.kind) {
				case 'let':
					w.line(`${variable(n.name)} = ${expr(n.init)}`);
					break;
				case 'assign': {
					const t = n.target;
					if (t.kind === 'var') w.line(`${variable(t.name)} = ${expr(n.value)}`);
					else if (t.kind === 'field' || t.kind === 'index')
						w.line(
							`set(${expr(t.object)}, ${t.kind === 'field' ? q(t.name) : expr(t.index)}, ${expr(n.value)})`,
						);
					else throw Error('Invalid assignment');
					break;
				}
				case 'exprStmt':
					w.line(`_ = any(${expr(n.expr)})`);
					break;
				case 'return':
					w.line(`panic(signal{"return", ${n.value ? expr(n.value) : 'nil'}})`);
					break;
				case 'throw':
					w.line(`panic(fmt.Sprint(${expr(n.value)}))`);
					break;
				case 'note':
					w.comment(n.text);
					break;
				case 'break':
				case 'continue':
					w.line(`panic(signal{${q(n.kind)},nil})`);
					break;
				case 'if':
					w.line(`if truth(${expr(n.cond)}) {`);
					inner(n.then);
					if (n.else.length) {
						w.line('} else {');
						inner(n.else);
					}
					w.line('}');
					break;
				case 'switch':
					w.line(`switch value := any(${expr(n.value)}); {`);
					for (const c of n.cases) {
						w.line(`case equal(value, ${expr(c.match)}):`);
						inner(c.body);
					}
					w.line('default:');
					w.block(() => {
						w.line('_ = value');
						body(n.default);
					});
					w.line('}');
					break;
				case 'foreach':
					w.line(`for _, entry := range entries(${expr(n.collection)}) {`);
					w.block(() => {
						w.line(`${variable(n.item)} = entry.value`);
						if (n.index) w.line(`${variable(n.index)} = entry.key`);
						loop(n.body);
					});
					w.line('}');
					break;
				case 'while':
				case 'doWhile':
					w.line(
						`for ${n.kind === 'doWhile' ? 'first := true; first || ' : ''}truth(${expr(n.cond)})${n.kind === 'doWhile' ? '; first = false' : ''} {`,
					);
					w.block(() => loop(n.body));
					w.line('}');
					break;
				case 'try':
					w.line('attempt(func() {');
					inner(n.body);
					if (n.catch) {
						const c = n.catch;
						w.line('}, func(err any) {');
						w.block(() => {
							w.line(`${variable(c.errorVar)} = fmt.Sprint(err)`);
							body(c.body);
						});
					}
					w.line(n.catch ? '}, func() {' : '}, nil, func() {');
					inner(n.finally);
					w.line('})');
					break;
				case 'subflowCall': {
					const args = Object.entries(n.args)
						.map(([k, v]) => `${q(k)}:${expr(v)}`)
						.join(', ');
					w.line(
						`${n.assignTo ? variable(n.assignTo) : '_'} = unwrap(${names.get(n.flowId)}(Values{${args}}, host))`,
					);
					break;
				}
				case 'http':
				case 'file':
				case 'db':
				case 'ai':
				case 'nl': {
					const call =
						w.helperCall(n, 'go', variable) ??
						`host(${q(n.kind)}, fields(${expr(requestExpr(n))}))`;
					w.line(
						n.kind === 'nl' && !n.assignTo
							? `if result := ${call}; result != nil { for k,v := range fields(result) { vars[k]=v } }`
							: `${n.assignTo ? variable(n.assignTo) : '_'} = ${call}`,
					);
					break;
				}
				case 'custom':
					w.line(n.code);
					break;
			}
		}
		w.description(flow);
		w.line(`func ${names.get(flow.id)}(inputs Values, host Host) Values {`);
		w.block(() => {
			w.line('vars := Values{}');
			w.line('_ = vars');
			w.line(
				`allowed := map[string]bool{${flow.inputs.map((v) => q(v.name) + ':true').join(', ')}}`,
			);
			w.line('for k := range inputs { if !allowed[k] { panic("Unknown input: "+k) } }');
			for (const input of flow.inputs) {
				const key = q(input.name);
				const otherwise =
					input.default || input.optional
						? `${variable(input.name)} = ${input.default ? expr(input.default) : 'nil'}`
						: `panic("Required input is missing: "+${key})`;
				w.line(
					`if v,ok := inputs[${key}]; ok { ${variable(input.name)} = v } else { ${otherwise} }`,
				);
			}
			w.line(`return runFlow([]string{${flow.outputs.map((v) => q(v.name)).join(', ')}}, func() {`);
			inner(flow.body);
			w.line('})');
		});
		w.line('}\n');
	}
	w.emitHelpers();
	const run = names.get(project.entryFlow);
	w.line(`func execute(in io.Reader, out io.Writer) {
    inputs := fields(readJSON(json.NewDecoder(in)))
    if err := json.NewEncoder(out).Encode(${run}(inputs,missingHost)); err!=nil { panic(err) }
}`);
	w.line(
		http
			? `func main() {
    http.HandleFunc("POST /run",func(w http.ResponseWriter, r *http.Request) {
        defer func(){ if recover()!=nil { http.Error(w,"Invalid request",400) } }()
        w.Header().Set("Content-Type","application/json")
        execute(r.Body,w)
    })
    panic(http.ListenAndServe("127.0.0.1:8000",nil))
}`
			: `func main() {
    var input io.Reader = os.Stdin${project.entryMode === 'cli' ? '\n    if len(os.Args)>1 { input = strings.NewReader(os.Args[1]) }' : ''}
    execute(input,os.Stdout)
}`,
	);
	w.line();
	w.line(helpers);
	return [w.file('main.go'), { path: 'go.mod', content: 'module generated/flow\n\ngo 1.22\n' }];
}
export const goProfile: Profile = {
	target: 'go',
	metadata: {
		id: 'go',
		displayName: 'Go',
		version: '0.1.0',
		fileExtensions: ['.go'],
		languageLevel: '1.22',
		webFramework: 'net/http (standard library)',
		toolchainVersions: { go: '>=1.22' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds,
		statements: allStatementKinds,
		builtins: Object.keys(builtins),
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'Go modules',
			manifest: 'go.mod',
			installCommand: ['go', 'mod', 'download'],
		},
		testCommands: ['go test ./...'],
		formatCommands: ['gofmt -d .'],
		lintCommands: ['go vet ./...'],
		sandbox: { image: 'golang:1.23', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'pascal',
	},
	builtins,
	typeName,
	emit,
	check: ['go build ./...', 'go test ./...'],
	usage: { script: 'go run .', cli: 'go run .', http: 'go run .' },
};
