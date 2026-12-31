import {
	builtins as builtinDefinitions,
	type Expr,
	type Statement,
	type TypeRef,
} from '@flowquanta/ir';
import {
	Writer,
	flowNames,
	requestExpr,
	allExpressionKinds,
	allStatementKinds,
	allTypeCapabilities,
	type Profile,
	type EmitProject,
} from '@flowquanta/shared';

const q = (value: unknown): string => JSON.stringify(value) ?? 'null';
const variable = (name: string, scope = 'vars'): string => `${scope}[${q(name)}]`;
const builtinMap: Record<(typeof builtinDefinitions)[number]['name'], string> = {
	'str.contains': 'fq_contains($0, $1)',
	'str.length': 'fq_string_length($0)',
	'list.length': 'fq_list_length($0)',
	'math.round': 'fq_round($0)',
	'math.abs': 'fq_number($0).abs',
	'json.parse': 'JSON.parse(fq_text($0))',
	safeGet: 'fq_safe_get($0, $1)',
	idiv: 'fq_divide($0, $1, "idiv")',
};

function typeName(type: TypeRef): string {
	if (typeof type === 'string')
		return { string: 'String', number: 'Float', integer: 'Integer', boolean: 'TrueClass', null: 'nil', any: 'Object' }[type];
	if (type.kind === 'list') return `Array<${typeName(type.item)}>`;
	if (type.kind === 'map' || type.kind === 'record') return 'Hash';
	return 'Object';
}

function definitelyTerminates(statements: Statement[]): boolean {
	const last = statements.at(-1);
	if (!last) return false;
	switch (last.kind) {
		case 'return':
		case 'throw':
			return true;
		case 'if':
			return definitelyTerminates(last.then) && definitelyTerminates(last.else);
		case 'switch':
			return last.cases.length > 0 && last.cases.every((item) => definitelyTerminates(item.body)) && definitelyTerminates(last.default);
		case 'try':
			return definitelyTerminates(last.finally) || (definitelyTerminates(last.body) && (!last.catch || definitelyTerminates(last.catch.body)));
		default:
			return false;
	}
}

function expr(node: Expr, scope = 'vars'): string {
	switch (node.kind) {
		case 'lit':
			return `JSON.parse(${q(JSON.stringify(node.value) ?? 'null')})`;
		case 'var':
			return variable(node.name, scope);
		case 'field':
			return `fq_get(${expr(node.object, scope)}, ${q(node.name)})`;
		case 'index':
			return `fq_get(${expr(node.object, scope)}, ${expr(node.index, scope)})`;
		case 'list':
			return `[${node.items.map((item) => expr(item, scope)).join(', ')}]`;
		case 'map':
			return `{ ${node.entries.map(({ key, value }) => `${q(key)} => ${expr(value, scope)}`).join(', ')} }`;
		case 'unop':
			return node.op === 'not' ? `(!fq_truth(${expr(node.value, scope)}))` : `(-fq_number(${expr(node.value, scope)}))`;
		case 'ternary':
			return `(fq_truth(${expr(node.cond, scope)}) ? ${expr(node.then, scope)} : ${expr(node.otherwise, scope)})`;
		case 'lambda': {
			const bindings = node.params.map((name, index) => `local[${q(name)}] = args[${index}]`).join('; ');
			return `->(*args) { local = ${scope}.dup; ${bindings}; ${expr(node.body, 'local')} }`;
		}
		case 'call': {
			const template = builtinMap[node.fn];
			if (!template) throw Error(`Unsupported Ruby builtin: ${node.fn}`);
			return template.replace(/\$(\d+)/g, (_, index: string) => {
				const argument = node.args[Number(index)];
				if (!argument) throw Error(`Missing argument ${index} for Ruby builtin: ${node.fn}`);
				return expr(argument, scope);
			});
		}
		case 'binop': {
			const left = expr(node.left, scope);
			const right = expr(node.right, scope);
			switch (node.op) {
				case '+': return `fq_add(${left}, ${right})`;
				case '-':
				case '*': return `(fq_number(${left}) ${node.op} fq_number(${right}))`;
				case '/':
				case '%': return `fq_divide(${left}, ${right}, ${q(node.op)})`;
				case 'and': return `(fq_truth(${left}) && fq_truth(${right}))`;
				case 'or': return `(fq_truth(${left}) || fq_truth(${right}))`;
				case '??': return `((${left}).nil? ? ${right} : ${left})`;
				case '==': return `fq_equal(${left}, ${right})`;
				case '!=': return `(!fq_equal(${left}, ${right}))`;
				default: return `(fq_compare(${left}, ${right}) ${node.op} 0)`;
			}
		}
	}
}

function assignmentPath(node: Expr): { root: string; keys: string[] } | undefined {
	switch (node.kind) {
		case 'var': return { root: node.name, keys: [] };
		case 'field': {
			const parent = assignmentPath(node.object);
			return parent ? { root: parent.root, keys: [...parent.keys, q(node.name)] } : undefined;
		}
		case 'index': {
			const parent = assignmentPath(node.object);
			return parent ? { root: parent.root, keys: [...parent.keys, expr(node.index)] } : undefined;
		}
		default: return undefined;
	}
}

function emit(project: EmitProject) {
	const writer = new Writer('#', project.commentPolicy, '  ');
	const names = flowNames(project.flows, 'snake');
	writer.line('# frozen_string_literal: true');
	writer.line('require "json"');
	if (project.entryMode === 'http') writer.line('require "webrick"');
	writer.line();
	for (const flow of project.flows) {
		const method = `fq_${names.get(flow.id)!}`;
		writer.description(flow);
		writer.line(`def ${method}(inputs, host = nil)`);
		writer.block(() => {
			writer.line('vars = {}');
			writer.line('host ||= fq_missing_host');
			writer.line(`allowed = [${flow.inputs.map((item) => q(item.name)).join(', ')}]`);
			writer.line('inputs.each_key { |key| raise ArgumentError, "Unknown input: #{key}" unless allowed.include?(key) }');
			for (const input of flow.inputs) {
				const key = q(input.name);
				if (!input.optional && !input.default) writer.line(`raise ArgumentError, 'Required input is missing: ' + ${key}.to_s unless inputs.key?(${key})`);
				const fallback = input.default ? expr(input.default) : 'nil';
				writer.line(`vars[${key}] = inputs.key?(${key}) ? inputs[${key}] : ${fallback}`);
			}
			const body = (statements: Statement[]) => { for (const statement of statements) writer.node(flow.id, statement, () => emitStatement(statement)); };
			const inner = (statements: Statement[]) => writer.block(() => body(statements));
			let serial = 0;
			function emitStatement(statement: Statement): void {
				switch (statement.kind) {
					case 'let': writer.line(`vars[${q(statement.name)}] = ${expr(statement.init)}`); break;
					case 'assign': {
						if (statement.target.kind === 'var') writer.line(`vars[${q(statement.target.name)}] = ${expr(statement.value)}`);
						else if (statement.target.kind === 'field' || statement.target.kind === 'index') {
							const target = assignmentPath(statement.target);
							if (!target) throw Error('Invalid Ruby assignment target');
							writer.line(`fq_set_path(vars, ${q(target.root)}, [${target.keys.join(', ')}], ${expr(statement.value)})`);
						} else throw Error('Invalid Ruby assignment target');
						break;
					}
					case 'exprStmt': writer.line(expr(statement.expr)); break;
					case 'return': writer.line(`return fq_outputs([${flow.outputs.map((item) => q(item.name)).join(', ')}], ${statement.value ? expr(statement.value) : 'nil'})`); break;
					case 'throw': writer.line(`raise RuntimeError, fq_stringify(${expr(statement.value)})`); break;
					case 'note': writer.comment(statement.text); break;
					case 'break':
					case 'continue': writer.line(statement.kind); break;
					case 'if':
						writer.line(`if fq_truth(${expr(statement.cond)})`); inner(statement.then);
						if (statement.else.length) { writer.line('else'); inner(statement.else); }
						writer.line('end'); break;
					case 'switch': {
						const match = `match${++serial}`;
						writer.line(`${match} = ${expr(statement.value)}`);
						statement.cases.forEach((item, index) => { writer.line(`${index ? 'elsif' : 'if'} fq_equal(${match}, ${expr(item.match)})`); inner(item.body); });
						if (statement.cases.length) { writer.line('else'); inner(statement.default); writer.line('end'); }
						else inner(statement.default);
						break;
					}
					case 'foreach':
						writer.line(`fq_entries(${expr(statement.collection)}).each do |key, item|`);
						writer.block(() => { writer.line(`vars[${q(statement.item)}] = item`); if (statement.index) writer.line(`vars[${q(statement.index)}] = key`); body(statement.body); });
						writer.line('end'); break;
					case 'while': writer.line(`while fq_truth(${expr(statement.cond)})`); inner(statement.body); writer.line('end'); break;
					case 'doWhile': writer.line('loop do'); inner(statement.body); writer.line(`break unless fq_truth(${expr(statement.cond)})`); writer.line('end'); break;
					case 'try':
						writer.line('begin'); inner(statement.body);
						if (statement.catch) { writer.line('rescue StandardError => error'); writer.block(() => { writer.line(`vars[${q(statement.catch!.errorVar)}] = error.message`); body(statement.catch!.body); }); }
						if (statement.finally.length) { writer.line('ensure'); inner(statement.finally); }
						writer.line('end'); break;
					case 'subflowCall': {
						const target = names.get(statement.flowId); if (!target) throw Error(`Unknown Ruby subflow: ${statement.flowId}`);
						const args = Object.entries(statement.args).map(([key, value]) => `${q(key)} => ${expr(value)}`).join(', ');
						const call = `fq_unwrap(fq_${target}({${args}}, host))`;
						writer.line(statement.assignTo ? `vars[${q(statement.assignTo)}] = ${call}` : call); break;
					}
					case 'http':
					case 'file':
					case 'db':
					case 'ai':
					case 'nl': {
						const request = requestExpr(statement); if (request.kind !== 'map') throw Error('Invalid Ruby effect request');
						const helper = writer.helperCall(statement, 'ruby', (name) => variable(name));
						const generatedArgs = Object.keys(statement.kind === 'nl' ? statement.inputTypes : {}).map((name) => `${q(name)} => ${variable(name)}`).join(', ');
						const helperSymbol = statement.kind === 'nl' ? statement.generated?.symbol : undefined;
						const call = helper && helperSymbol ? `${helperSymbol}({${generatedArgs}})` : `fq_host_call(host, ${q(statement.kind)}, ${expr(request)})`;
						if (statement.kind === 'nl' && !statement.assignTo) writer.line(`vars.merge!(fq_as_map(${call}))`);
						else if (statement.assignTo) writer.line(`vars[${q(statement.assignTo)}] = ${call}`);
						else writer.line(call);
						break;
					}
					case 'custom': writer.line(statement.code); break;
				}
			}
			body(flow.body);
			if (!flow.outputs.length) writer.line('return {}');
			else if (!definitelyTerminates(flow.body)) writer.line('raise LogicError, "Missing return from Flow."');
		});
		writer.line('end');
		writer.line();
	}
	writer.line(`def fq_run(inputs, host = nil); fq_${names.get(project.entryFlow)!}(inputs, host); end`);
	writer.line();
	writer.line(helpers);
	writer.emitHelpers();
	writer.line();
	const entry = project.entryMode === 'http'
		? `server = WEBrick::HTTPServer.new(Port: 8000, BindAddress: "127.0.0.1", MaxRequestBody: 1_048_576, Logger: WEBrick::Log.new($stderr, WEBrick::Log::WARN), AccessLog: [])
server.mount_proc "/run" do |request, response|
  if request.request_method != "POST"
    response.status = 405
    response['Allow'] = 'POST'
    response.body = JSON.generate({ error: 'Method Not Allowed' })
  else
    begin
      response['Content-Type'] = 'application/json; charset=utf-8'
      body = request.body || '{}'
      if body.bytesize > 1_048_576
        response.status = 413
        response.body = JSON.generate({ error: 'Request body too large' })
      else
        response.body = JSON.generate(fq_run(JSON.parse(body)))
      end
    rescue StandardError => error
      response.status = 400
      response['Content-Type'] = 'application/json; charset=utf-8'
      response.body = JSON.generate({ error: error.message })
    end
  end
end
trap('INT') { server.shutdown }
server.start`
		: `input_text = ${project.entryMode === 'cli' ? 'ARGV[0] || STDIN.read' : 'STDIN.read'}
inputs = JSON.parse(input_text.empty? ? '{}' : input_text)
puts JSON.generate(fq_run(inputs))`;
	writer.line(entry);
	const files = [writer.file('main.rb')];
	if (project.entryMode === 'http')
		files.push({ path: 'Gemfile', content: "source 'https://rubygems.org'\ngem 'webrick', '~> 1.8'\n" });
	return files;
}

const helpers = String.raw`def fq_text(value)
  raise ArgumentError, 'Expected string.' unless value.is_a?(String)
  value
end

def fq_number(value)
  raise ArgumentError, 'Expected finite number.' unless value.is_a?(Numeric) && value.finite?
  value.to_f
end

def fq_truth(value)
  raise ArgumentError, 'Expected boolean.' unless value == true || value == false
  value
end

def fq_add(left, right)
  return left + right if left.is_a?(String) && right.is_a?(String)
  fq_number(left) + fq_number(right)
end

def fq_divide(left, right, operation)
  a, b = fq_number(left), fq_number(right)
  raise ArgumentError, 'Expected integer operands.' if operation == 'idiv' && (a != a.to_i || b != b.to_i)
  raise ZeroDivisionError, (operation == 'idiv' ? 'Integer division by zero.' : operation == '%' ? 'Modulo by zero.' : 'Division by zero.') if b == 0
  return (a / b).truncate if operation == 'idiv'
  operation == '%' ? a % b : a / b
end

def fq_round(value)
  (fq_number(value) + 0.5).floor
end

def fq_contains(value, part)
  fq_text(value).include?(fq_text(part))
end

def fq_string_length(value)
  fq_text(value).each_char.count
end

def fq_list_length(value)
  raise ArgumentError, 'Expected list.' unless value.is_a?(Array)
  value.length
end

def fq_safe_get(value, key)
  fq_get(value, key)
rescue StandardError
  nil
end

def fq_index(key, length)
  raise ArgumentError, 'Index must be an integer.' unless key.is_a?(Integer) || (key.is_a?(Float) && key == key.to_i)
  index = key.to_i
  raise IndexError, 'Index out of range.' unless index >= 0 && index < length
  index
end

def fq_get(value, key)
  raise ArgumentError, 'Cannot read from nil.' if value.nil?
  if value.is_a?(Array)
    return value[fq_index(key, value.length)]
  elsif value.is_a?(String)
    return value.each_char.to_a[fq_index(key, value.each_char.count)] if key != 'length'
    return fq_string_length(value)
  elsif value.is_a?(Hash)
    return value[key.to_s]
  end
  raise ArgumentError, 'Value is not indexable.'
end

def fq_set_path(vars, root, path, item)
  return vars[root] = item if path.empty?
  raise ArgumentError, 'Cannot assign through a missing value.' unless vars.key?(root)
  value = vars[root]
  path[0...-1].each do |key|
    value = fq_get(value, key)
  end
  key = path[-1]
  if value.is_a?(Array)
    value[fq_index(key, value.length)] = item
  elsif value.is_a?(Hash)
    value[key.to_s] = item
  else
    raise ArgumentError, 'Cannot assign through a non-container value.'
  end
end

def fq_entries(value)
  return value.each_with_index.map { |item, key| [key, item] } if value.is_a?(Array)
  return value.each_char.with_index.map { |item, key| [key, item] } if value.is_a?(String)
  return value.to_a if value.is_a?(Hash)
  raise ArgumentError, 'foreach expects list, map or string.'
end

def fq_equal(left, right)
  return left == right if left == true || left == false || right == true || right == false
  return left.length == right.length && left.zip(right).all? { |a, b| fq_equal(a, b) } if left.is_a?(Array) && right.is_a?(Array)
  return left.keys.sort == right.keys.sort && left.all? { |key, value| right.key?(key) && fq_equal(value, right[key]) } if left.is_a?(Hash) && right.is_a?(Hash)
  left == right
end

def fq_compare(left, right)
  return fq_number(left) <=> fq_number(right) if left.is_a?(Numeric) && right.is_a?(Numeric)
  return left <=> right if left.is_a?(String) && right.is_a?(String)
  raise ArgumentError, 'Values are not comparable.'
end

def fq_outputs(keys, value)
  return {} if keys.empty?
  return { keys[0] => value } if keys.length == 1
  raise ArgumentError, 'Multiple outputs require a map.' unless value.is_a?(Hash)
  keys.to_h { |key| [key, value.fetch(key) ] }
end

def fq_unwrap(result)
  result.length == 1 ? result.values.first : result
end

def fq_as_map(value)
  raise ArgumentError, 'Expected a JSON object.' unless value.is_a?(Hash)
  value
end

def fq_stringify(value)
  value.is_a?(String) ? value : JSON.generate(value)
end

def fq_host_call(host, kind, request)
  raise RuntimeError, "Missing host adapter: #{kind}" unless host.respond_to?(:call)
  host.call(kind, request)
end

def fq_missing_host
  ->(kind, request) { raise RuntimeError, "Missing host adapter: #{kind}" }
end`;

export const rubyProfile: Profile = {
	target: 'ruby',
	metadata: {
		id: 'ruby',
		displayName: 'Ruby 3.x',
		version: '0.1.0',
		fileExtensions: ['.rb'],
		languageLevel: '3.x',
		webFramework: 'WEBrick (bundled gem, loopback HTTP entry mode)',
		toolchainVersions: { ruby: '3.x' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds,
		statements: allStatementKinds,
		builtins: Object.keys(builtinMap),
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: { manager: 'Bundler', manifest: 'Gemfile (HTTP mode only)', installCommand: ['bundle', 'install'] },
		testCommands: ['ruby -c main.rb'],
		formatCommands: [],
		lintCommands: [],
		sandbox: { image: 'ruby:3.3-slim', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'identity',
		semanticNotes: ['Script and CLI output use Ruby stdlib only; HTTP mode requires the WEBrick gem and starts a loopback-only server with a 1 MiB request-body cap.', 'Host effects remain explicit through the host adapter and are diagnosed when absent.'],
	},
	builtins: builtinMap,
	typeName,
	emit,
		check: ['ruby -c main.rb'],
	usage: {
		script: 'ruby main.rb < input.json',
		cli: 'ruby main.rb \'{"input":"value"}\'\n# Or omit the argument to read JSON from stdin.',
		http: 'bundle install && bundle exec ruby main.rb\n# POST a JSON object to http://127.0.0.1:8000/run (WEBrick gem; loopback only).',
	},
};
