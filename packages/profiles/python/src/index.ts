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

const q = (s: string) => JSON.stringify(s);
const variable = (s: string) => `scope[${q(s)}]`;
const builtins: Record<string, string> = {
	'str.contains': 'contains($0, $1)',
	'str.length': 'len(checked($0, str))',
	'list.length': 'len(checked($0, list))',
	'math.round': 'math.floor(number($0) + 0.5)',
	'math.abs': 'abs(number($0))',
	'json.parse': 'json.loads(checked($0, str))',
	safeGet: 'safe_get($0, $1)',
	idiv: 'divide($0, $1, "idiv")',
};
function typeName(t: TypeRef): string {
	if (typeof t === 'string')
		return {
			string: 'str',
			integer: 'int',
			number: 'float',
			boolean: 'bool',
			null: 'None',
			any: 'Any',
		}[t];
	if (t.kind === 'list') return `list[${typeName(t.item)}]`;
	if (t.kind === 'map') return `dict[str, ${typeName(t.value)}]`;
	return identifier('model_' + t.modelId, 'pascal');
}
function expr(e: Expr): string {
	switch (e.kind) {
		case 'lit':
			return e.value === null
				? 'None'
				: typeof e.value === 'boolean'
					? e.value
						? 'True'
						: 'False'
					: typeof e.value === 'object'
						? `json.loads(${q(JSON.stringify(e.value))})`
						: JSON.stringify(e.value);
		case 'var':
			return variable(e.name);
		case 'field':
			return `get(${expr(e.object)}, ${q(e.name)})`;
		case 'index':
			return `get(${expr(e.object)}, ${expr(e.index)})`;
		case 'list':
			return `[${e.items.map(expr).join(', ')}]`;
		case 'map':
			return `OrderedDict([${e.entries.map(({ key, value }) => `(${q(key)}, ${expr(value)})`).join(', ')}])`;
		case 'unop':
			return e.op === 'not' ? `(not truth(${expr(e.value)}))` : `(-number(${expr(e.value)}))`;
		case 'ternary':
			return `(${expr(e.then)} if truth(${expr(e.cond)}) else ${expr(e.otherwise)})`;
		case 'call':
			return builtins[e.fn]!.replace(/\$(\d+)/g, (_, i: string) => expr(e.args[Number(i)]!));
		case 'lambda':
			return `(lambda *args: (lambda scope: ${expr(e.body)})({**scope, **dict(zip(${JSON.stringify(e.params)}, args))}))`;
		case 'binop': {
			const a = expr(e.left),
				b = expr(e.right);
			switch (e.op) {
				case 'and':
				case 'or':
					return `(truth(${a}) ${e.op} truth(${b}))`;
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
					return `(${e.op === '!=' ? 'not ' : ''}equal(${a}, ${b}))`;
				default:
					return `(${a} ${e.op} ${b})`;
			}
		}
	}
}
const helpers = `def checked(value, cls):
    if not isinstance(value, cls):
        raise TypeError('Expected ' + cls.__name__)
    return value


def truth(value):
    return checked(value, bool)


def number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise TypeError('Expected finite number')
    return float(value)


def contains(value, part):
    return checked(part, str) in checked(value, str)


def add(a, b):
    if isinstance(a, str) and isinstance(b, str):
        return a + b
    return number(a) + number(b)


def divide(a, b, op):
    x, y = number(a), number(b)
    if op == 'idiv' and not (x.is_integer() and y.is_integer()):
        raise TypeError('Expected integer')
    if y == 0:
        raise ZeroDivisionError({'%': 'Modulo by zero.', '/': 'Division by zero.', 'idiv': 'Integer division by zero.'}[op])
    if op == '%':
        return math.fmod(x, y)
    return math.trunc(x / y) if op == 'idiv' else x / y


def coalesce(a, b):
    return b if a is None else a


def equal(a, b):
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        if isinstance(a, OrderedDict) and isinstance(b, OrderedDict) and list(a) != list(b):
            return False
        return a.keys() == b.keys() and all(equal(a[k], b[k]) for k in a)
    return a == b


def entries(value):
    if isinstance(value, dict):
        return list(value.items())
    if isinstance(value, (list, str)):
        return list(enumerate(value))
    raise TypeError('foreach expects a list, map or string.')


def index(value, key):
    i = int(key)
    if i != float(key) or not 0 <= i < len(value):
        raise IndexError('Index out of range')
    return i


def get(value, key):
    if value is None:
        raise TypeError('Cannot read a field or index from null.')
    if isinstance(value, (list, str)):
        return len(value) if key == 'length' else value[index(value, key)]
    return checked(value, dict).get(key)


def safe_get(value, key):
    try:
        return get(value, key)
    except (TypeError, IndexError, ValueError):
        return None


def put(value, key, item):
    value[index(value, key) if isinstance(value, list) else key] = item


def outputs(keys, value):
    if len(keys) == 1:
        return {keys[0]: value}
    return {k: value[k] for k in keys}


def unwrap(result):
    return next(iter(result.values())) if len(result) == 1 else result


def missing_host(kind, request):
    raise RuntimeError('Missing host: ' + kind)
`;
function emit(project: EmitProject) {
	const w = new Writer('#', project.commentPolicy);
	const names = flowNames(project.flows, 'snake');
	const cli = project.entryMode === 'cli',
		http = project.entryMode === 'http';
	w.line(
		'from __future__ import annotations\n\nimport json\nimport math\nfrom collections import OrderedDict',
	);
	if (project.models.length) w.line('from dataclasses import dataclass\nfrom typing import Any');
	if (http) w.line('from fastapi import FastAPI');
	else if (!cli) w.line('import sys');
	w.line();
	for (const model of project.models) {
		w.line(`\n@dataclass\nclass ${typeName({ kind: 'record', modelId: model.id })}:`);
		w.block(() => {
			if (!Object.keys(model.fields).length) w.line('pass');
			for (const [name, type] of Object.entries(model.fields))
				w.line(`${identifier(name, 'snake')}: ${typeName(type)}`);
		});
	}
	for (const flow of project.flows) {
		let serial = 0;
		const body = (nodes: Statement[]) => {
			for (const n of nodes) w.node(flow.id, n, () => statement(n));
			if (nodes.every((n) => n.kind === 'note')) w.line('pass');
		};
		const inner = (nodes: Statement[]) => w.block(() => body(nodes));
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
							`put(${expr(t.object)}, ${t.kind === 'field' ? q(t.name) : expr(t.index)}, ${expr(n.value)})`,
						);
					else throw Error('Invalid assignment');
					break;
				}
				case 'exprStmt':
					w.line(expr(n.expr));
					break;
				case 'return':
					w.line(
						`return outputs(${JSON.stringify(flow.outputs.map((v) => v.name))}, ${n.value ? expr(n.value) : 'None'})`,
					);
					break;
				case 'throw':
					w.line(`raise RuntimeError(${expr(n.value)})`);
					break;
				case 'note':
					w.comment(n.text);
					break;
				case 'break':
				case 'continue':
					w.line(n.kind);
					break;
				case 'if':
					w.line(`if truth(${expr(n.cond)}):`);
					inner(n.then);
					if (n.else.length) {
						w.line('else:');
						inner(n.else);
					}
					break;
				case 'switch': {
					const key = `match_${++serial}`;
					w.line(`${key} = ${expr(n.value)}`);
					n.cases.forEach((c, i) => {
						w.line(`${i ? 'elif' : 'if'} equal(${key}, ${expr(c.match)}):`);
						inner(c.body);
					});
					if (n.cases.length) {
						w.line('else:');
						inner(n.default);
					} else body(n.default);
					break;
				}
				case 'foreach':
					w.line(`for key, item in entries(${expr(n.collection)}):`);
					w.block(() => {
						w.line(`${variable(n.item)} = item`);
						if (n.index) w.line(`${variable(n.index)} = key`);
						body(n.body);
					});
					break;
				case 'while':
					w.line(`while truth(${expr(n.cond)}):`);
					inner(n.body);
					break;
				case 'doWhile': {
					const first = `first_${++serial}`;
					w.line(`${first} = True`);
					w.line(`while ${first} or truth(${expr(n.cond)}):`);
					w.block(() => {
						w.line(`${first} = False`);
						body(n.body);
					});
					break;
				}
				case 'try':
					w.line('try:');
					inner(n.body);
					if (n.catch) {
						const c = n.catch;
						w.line('except Exception as err:');
						w.block(() => {
							w.line(`${variable(c.errorVar)} = str(err)`);
							body(c.body);
						});
					}
					w.line('finally:');
					inner(n.finally);
					break;
				case 'subflowCall': {
					const args = Object.entries(n.args)
						.map(([k, v]) => `${q(k)}: ${expr(v)}`)
						.join(', ');
					w.line(
						`${n.assignTo ? variable(n.assignTo) + ' = ' : ''}unwrap(${names.get(n.flowId)}({${args}}, host))`,
					);
					break;
				}
				case 'http':
				case 'file':
				case 'db':
				case 'ai':
				case 'nl': {
					const call =
						w.helperCall(n, 'python', variable) ?? `host(${q(n.kind)}, ${expr(requestExpr(n))})`;
					w.line(
						n.kind === 'nl' && !n.assignTo
							? `scope.update(${call} or {})`
							: `${n.assignTo ? variable(n.assignTo) + ' = ' : ''}${call}`,
					);
					break;
				}
				case 'custom':
					w.line(n.code);
					break;
			}
		}
		w.line();
		w.description(flow);
		w.line(`def ${names.get(flow.id)}(inputs, host=None):`);
		w.block(() => {
			w.line('if host is None:');
			w.block(() => w.line('host = missing_host'));
			w.line('scope = {}');
			w.line(`if set(inputs).difference(${JSON.stringify(flow.inputs.map((v) => v.name))}):`);
			w.block(() => w.line('raise ValueError("Unknown input")'));
			for (const input of flow.inputs) {
				const k = q(input.name);
				if (!input.optional && !input.default) {
					w.line(`if ${k} not in inputs:`);
					w.block(() => w.line(`raise ValueError("Required input is missing: " + ${k})`));
				}
				w.line(
					`${variable(input.name)} = inputs[${k}] if ${k} in inputs else ${input.default ? expr(input.default) : 'None'}`,
				);
			}
			body(flow.body);
			if (!flow.outputs.length) w.line('return {}');
		});
		w.line();
	}
	w.line(helpers);
	w.emitHelpers();
	w.line(`run = ${names.get(project.entryFlow)}`);
	const entry = `if __name__ == '__main__':
    data = ${cli ? 'sys.argv[1] if len(sys.argv) > 1 else ' : ''}sys.stdin.read()
    print(json.dumps(run(json.loads(data or '{}')), allow_nan=False))`;
	if (http)
		w.line(`app = FastAPI()

@app.post('/run')
def post_run(inputs: dict):
    return run(inputs)`);
	else if (!cli) w.line(entry);
	const files = [
		w.file(cli ? 'flow_app/__init__.py' : 'main.py'),
		{
			path: 'pyproject.toml',
			content: `[project]
name = "generated-flow"
version = "0.1.0"
requires-python = ">=3.10"
dependencies = ${http ? '["fastapi", "uvicorn"]' : '[]'}

[project.optional-dependencies]
test = ["pytest"]
`,
		},
	];
	if (cli)
		files.push({
			path: 'main.py',
			content: `import json\nimport sys\nfrom flow_app import run\n\n${entry}\n`,
		});
	return files;
}
export const pythonProfile: Profile = {
	target: 'python',
	metadata: {
		id: 'python',
		displayName: 'Python',
		version: '0.1.0',
		fileExtensions: ['.py'],
		languageLevel: '>=3.10',
		webFramework: 'FastAPI (HTTP entry mode)',
		toolchainVersions: { python: '>=3.10' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds,
		statements: allStatementKinds,
		builtins: Object.keys(builtins),
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'pip',
			manifest: 'pyproject.toml',
			installCommand: ['python', '-m', 'pip', 'install', '-e', '.'],
		},
		testCommands: ['python -m pytest'],
		formatCommands: [],
		lintCommands: [],
		sandbox: { image: 'python:3.12-slim', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'snake',
	},
	builtins,
	typeName,
	emit,
	check: ['python -m compileall .', 'python -m pytest'],
	usage: {
		script: 'python main.py',
		cli: 'python main.py',
		http: 'python -m pip install fastapi uvicorn\npython -m uvicorn main:app --host 127.0.0.1 --port 8000',
	},
};
