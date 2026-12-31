import type { Expr, Statement, TypeRef } from '@flowquanta/ir';
import {
	Writer,
	flowNames,
	identifier,
	requestExpr,
	allExpressionKinds,
	allStatementKinds,
	allTypeCapabilities,
	type EmitProject,
	type Profile,
} from '@flowquanta/shared';

const q = (value: unknown) => (JSON.stringify(value) ?? 'null').replaceAll('$', '\\$');
const variable = (name: string) => `vars[${q(name)}]`;

const builtins: Readonly<Record<string, string>> = {
	'str.contains': 'asString($0).contains(asString($1))',
	'str.length': 'asString($0).runes.length',
	'list.length': 'asList($0).length',
	'math.round': '(asNumber($0) + 0.5).floor()',
	'math.abs': 'asNumber($0).abs()',
	'json.parse': 'jsonDecode(asString($0))',
	safeGet: 'safeGet($0, $1)',
	idiv: 'divide($0, $1, "idiv")',
};

function typeName(type: TypeRef): string {
	if (typeof type === 'string')
		return {
			string: 'String',
			integer: 'int',
			number: 'num',
			boolean: 'bool',
			null: 'Null',
			any: 'Object?',
		}[type];
	if (type.kind === 'list') return `List<${typeName(type.item)}>`;
	if (type.kind === 'map') return `Map<String, ${typeName(type.value)}>`;
	return identifier('model_' + type.modelId, 'pascal');
}

function expr(expression: Expr): string {
	switch (expression.kind) {
		case 'lit':
			return expression.value !== null && typeof expression.value === 'object'
				? `jsonDecode(${q(JSON.stringify(expression.value))})`
				: q(expression.value);
		case 'var':
			return variable(expression.name);
		case 'field':
			return `getValue(${expr(expression.object)}, ${q(expression.name)})`;
		case 'index':
			return `getValue(${expr(expression.object)}, ${expr(expression.index)})`;
		case 'list':
			return `<Object?>[${expression.items.map(expr).join(', ')}]`;
		case 'map':
			return `<String, Object?>{${expression.entries.map(({ key, value }) => `${q(key)}: ${expr(value)}`).join(', ')}}`;
		case 'unop':
			return expression.op === 'not'
				? `(!asBool(${expr(expression.value)}))`
				: `(-asNumber(${expr(expression.value)}))`;
		case 'ternary':
			return `(asBool(${expr(expression.cond)}) ? ${expr(expression.then)} : ${expr(expression.otherwise)})`;
		case 'call':
			return builtins[expression.fn]!.replace(/\$(\d+)/g, (_, index: string) =>
				expr(expression.args[Number(index)]!),
			);
		case 'binop': {
			const left = expr(expression.left);
			const right = expr(expression.right);
			switch (expression.op) {
				case 'and':
					return `(asBool(${left}) && asBool(${right}))`;
				case 'or':
					return `(asBool(${left}) || asBool(${right}))`;
				case '??':
					return `(${left} ?? ${right})`;
				case '+':
					return `addValues(${left}, ${right})`;
				case '-':
				case '*':
					return `(asNumber(${left}) ${expression.op} asNumber(${right}))`;
				case '/':
				case '%':
					return `divide(${left}, ${right}, ${q(expression.op)})`;
				case '==':
					return `equalValues(${left}, ${right})`;
				case '!=':
					return `!equalValues(${left}, ${right})`;
				default:
					return `(compareValues(${left}, ${right}) ${expression.op} 0)`;
			}
		}
	}
	throw new Error(
		`Unsupported Dart expression: ${String((expression as { kind?: unknown }).kind)}`,
	);
}

const helpers = `
typedef Host = Object? Function(String kind, Map<String, Object?> request);

Object? missingHost(String kind, Map<String, Object?> request) =>
    throw StateError('Missing host adapter: $kind');

Never requiredInput(String name) =>
    throw ArgumentError('Required input is missing: $name');

bool asBool(Object? value) {
  if (value is! bool) throw ArgumentError('Expected boolean.');
  return value;
}

num asNumber(Object? value) {
  if (value is! num || !value.isFinite) throw ArgumentError('Expected finite number.');
  return value;
}

String asString(Object? value) {
  if (value is! String) throw ArgumentError('Expected string.');
  return value;
}

List<Object?> asList(Object? value) {
  if (value is! List) throw ArgumentError('Expected list.');
  return value.cast<Object?>();
}

Map<String, Object?> asMap(Object? value) {
  if (value is! Map) throw ArgumentError('Expected object/map.');
  final result = <String, Object?>{};
  for (final entry in value.entries) {
    if (entry.key is! String) throw ArgumentError('Expected string map keys.');
    result[entry.key as String] = entry.value;
  }
  return result;
}

int checkedIndex(Object? value, int length) {
  final number = asNumber(value);
  if (number != number.truncateToDouble() || number < 0 || number >= length) {
    throw RangeError('Index out of bounds.');
  }
  return number.toInt();
}

Object? getValue(Object? value, Object? key) {
  if (value == null) throw ArgumentError('Cannot access null.');
  if (value is Map) return value[key];
  if (value is List) {
    if (key == 'length') return value.length;
    return value[checkedIndex(key, value.length)];
  }
  if (value is String) {
    if (key == 'length') return value.runes.length;
    final runes = value.runes.toList(growable: false);
    return String.fromCharCode(runes[checkedIndex(key, runes.length)]);
  }
  throw ArgumentError('Expected a map, list, or string.');
}

void setValue(Object? value, Object? key, Object? item) {
  if (value is Map) {
    value[key] = item;
    return;
  }
  if (value is List) {
    value[checkedIndex(key, value.length)] = item;
    return;
  }
  throw ArgumentError('Assignment target is not a map or list.');
}

Object? safeGet(Object? value, Object? key) {
  try {
    return getValue(value, key);
  } catch (_) {
    return null;
  }
}

Object? addValues(Object? left, Object? right) {
  if (left is String && right is String) return left + right;
  return asNumber(left) + asNumber(right);
}

num divide(Object? left, Object? right, String op) {
  final a = asNumber(left);
  final b = asNumber(right);
  if (op == 'idiv' && (a != a.truncateToDouble() || b != b.truncateToDouble())) {
    throw ArgumentError('Expected integer operands.');
  }
  if (b == 0) throw ArgumentError('Division by zero.');
  if (op == '%') return a.remainder(b);
  if (op == 'idiv') return (a / b).truncate();
  return a / b;
}

int compareValues(Object? left, Object? right) {
  if (left is num && right is num) return left.compareTo(right);
  if (left is String && right is String) return left.compareTo(right);
  throw ArgumentError('Values cannot be ordered.');
}

bool equalValues(Object? left, Object? right) {
  if (left is List && right is List) {
    if (left.length != right.length) return false;
    for (var index = 0; index < left.length; index++) {
      if (!equalValues(left[index], right[index])) return false;
    }
    return true;
  }
  if (left is Map && right is Map) {
    if (left.length != right.length) return false;
    for (final key in left.keys) {
      if (!right.containsKey(key) || !equalValues(left[key], right[key])) return false;
    }
    return true;
  }
  return left == right;
}

List<MapEntry<Object?, Object?>> entriesOf(Object? value) {
  if (value is Map) {
    return value.entries.map((entry) => MapEntry<Object?, Object?>(entry.key, entry.value)).toList();
  }
  if (value is List) {
    return [for (var index = 0; index < value.length; index++) MapEntry<Object?, Object?>(index, value[index])];
  }
  if (value is String) {
    final runes = value.runes.toList(growable: false);
    return [for (var index = 0; index < runes.length; index++) MapEntry<Object?, Object?>(index, String.fromCharCode(runes[index]))];
  }
  throw ArgumentError('Foreach expects a map, list, or string.');
}

Map<String, Object?> outputs(List<String> keys, Object? value) {
  if (keys.isEmpty) return <String, Object?>{};
  if (keys.length == 1) return <String, Object?>{keys.single: value};
  final values = asMap(value);
  return <String, Object?>{for (final key in keys) key: values[key]};
}

Object? unwrap(Map<String, Object?> value) => value.length == 1 ? value.values.first : value;

void assignOutput(Map<String, Object?> values, Object? value) {
  values.addAll(asMap(value));
}

Map<String, Object?> decodeInput(String text) {
  if (text.trim().isEmpty) return <String, Object?>{};
  return asMap(jsonDecode(text));
}
`;

function emit(project: EmitProject) {
	const writer = new Writer('//', project.commentPolicy, '  ');
	const names = flowNames(project.flows, 'camel');
	let serial = 0;
	writer.line("import 'dart:convert';");
	writer.line("import 'dart:io';");
	for (const model of project.models) {
		writer.line(
			`typedef ${typeName({ kind: 'record', modelId: model.id })} = Map<String, Object?>;`,
		);
	}

	for (const flow of project.flows) {
		const keys = q(flow.outputs.map(({ name }) => name));
		const body = (nodes: Statement[]) => {
			for (const node of nodes) writer.node(flow.id, node, () => statement(node));
		};
		const inner = (nodes: Statement[]) => writer.block(() => body(nodes));
		function statement(node: Statement): void {
			switch (node.kind) {
				case 'let':
					writer.line(`${variable(node.name)} = ${expr(node.init)};`);
					break;
				case 'assign': {
					const target = node.target;
					if (target.kind === 'var') writer.line(`${variable(target.name)} = ${expr(node.value)};`);
					else if (target.kind === 'field' || target.kind === 'index') {
						writer.line(
							`setValue(${expr(target.object)}, ${target.kind === 'field' ? q(target.name) : expr(target.index)}, ${expr(node.value)});`,
						);
					} else throw new Error('Unsupported Dart assignment target.');
					break;
				}
				case 'exprStmt':
					writer.line(`discard(${expr(node.expr)});`);
					break;
				case 'return':
					writer.line(`return outputs(${keys}, ${node.value ? expr(node.value) : 'null'});`);
					break;
				case 'throw':
					writer.line(`throw StateError(asString(${expr(node.value)}));`);
					break;
				case 'note':
					writer.comment(node.text);
					break;
				case 'break':
				case 'continue':
					writer.line(`${node.kind};`);
					break;
				case 'if':
					writer.line(`if (asBool(${expr(node.cond)})) {`);
					inner(node.then);
					if (node.else.length) {
						writer.line('} else {');
						inner(node.else);
					}
					writer.line('}');
					break;
				case 'switch': {
					const match = `match${++serial}`;
					writer.line(`final ${match} = ${expr(node.value)};`);
					node.cases.forEach((item, index) => {
						writer.line(
							`${index ? '} else ' : ''}if (equalValues(${match}, ${expr(item.match)})) {`,
						);
						inner(item.body);
					});
					if (node.cases.length) writer.line('} else {');
					inner(node.default);
					if (node.cases.length) writer.line('}');
					break;
				}
				case 'foreach':
					writer.line(`for (final pair in entriesOf(${expr(node.collection)})) {`);
					writer.block(() => {
						writer.line(`${variable(node.item)} = pair.value;`);
						if (node.index) writer.line(`${variable(node.index)} = pair.key;`);
						body(node.body);
					});
					writer.line('}');
					break;
				case 'while':
					writer.line(`while (asBool(${expr(node.cond)})) {`);
					inner(node.body);
					writer.line('}');
					break;
				case 'doWhile':
					writer.line('do {');
					inner(node.body);
					writer.line(`} while (asBool(${expr(node.cond)}));`);
					break;
				case 'try':
					writer.line('try {');
					inner(node.body);
					if (node.catch) {
						writer.line('} catch (error) {');
						writer.block(() => {
							writer.line(`${variable(node.catch!.errorVar)} = error.toString();`);
							body(node.catch!.body);
						});
					}
					writer.line('} finally {');
					inner(node.finally);
					writer.line('}');
					break;
				case 'subflowCall': {
					const args = `{${Object.entries(node.args)
						.map(([key, value]) => `${q(key)}: ${expr(value)}`)
						.join(', ')}}`;
					writer.line(
						`${node.assignTo ? `${variable(node.assignTo)} = ` : ''}unwrap(${names.get(node.flowId)}(${args}, host));`,
					);
					break;
				}
				case 'http':
				case 'file':
				case 'db':
				case 'ai':
				case 'nl': {
					const call =
						writer.helperCall(node, 'dart', variable) ??
						`host(${q(node.kind)}, asMap(${expr(requestExpr(node))}))`;
					writer.line(
						node.kind === 'nl' && !node.assignTo
							? `assignOutput(vars, ${call});`
							: `${node.assignTo ? `${variable(node.assignTo)} = ` : ''}${call};`,
					);
					break;
				}
				case 'custom':
					throw new Error('Custom language blocks are not supported by the Dart Profile.');
			}
		}

		writer.description(flow);
		writer.line(
			`Map<String, Object?> ${names.get(flow.id)}(Map<String, Object?> inputs, [Host host = missingHost]) {`,
		);
		writer.block(() => {
			writer.line('final vars = <String, Object?>{};');
			writer.line(
				`for (final key in inputs.keys) { if (!const <String>${q(flow.inputs.map(({ name }) => name))}.contains(key)) throw ArgumentError('Unknown input: $key'); }`,
			);
			for (const input of flow.inputs) {
				writer.line(
					`${variable(input.name)} = inputs.containsKey(${q(input.name)}) ? inputs[${q(input.name)}] : ${input.default ? expr(input.default) : input.optional ? 'null' : `requiredInput(${q(input.name)})`};`,
				);
			}
			body(flow.body);
			writer.line(
				flow.outputs.length
					? `throw StateError('Missing return from ${flow.name}.');`
					: 'return <String, Object?>{};',
			);
		});
		writer.line('}');
	}

	writer.line(`final run = ${names.get(project.entryFlow)};`);
	writer.line(helpers);
	writer.line('void discard(Object? value) {}');
	const entry = project.entryMode === 'http' ? httpMain : scriptMain(project.entryMode === 'cli');
	writer.line(entry);
	const files = [
		writer.file('main.dart'),
		{
			path: 'pubspec.yaml',
			content: `name: generated_flow\ndescription: Generated FlowQuanta Dart program.\nversion: 0.1.0\nenvironment:\n  sdk: '>=3.0.0 <4.0.0'\n`,
		},
		{
			path: 'README.md',
			content: `# FlowQuanta · Dart / ${project.entryMode}\n\nRequires the Dart SDK 3.0 or newer. This generated project uses only the Dart SDK and has no package dependencies.\n\n\`\`\`sh\ndart run main.dart\n\`\`\`\n\n${project.entryMode === 'http' ? 'The HTTP entry listens on 127.0.0.1:8000 and accepts POST /run with a JSON object.' : project.entryMode === 'cli' ? 'Pass a JSON object as the first argument, or send it on standard input.' : 'Send a JSON object on standard input.'}\nHost operations require an explicit host adapter.\n`,
		},
	];
	return files;
}

const scriptMain = (cli: boolean) => `
Future<void> main(List<String> args) async {
  final inputText = ${cli ? 'args.isNotEmpty ? args.first : ' : ''}await stdin.transform(utf8.decoder).join();
  final result = run(decodeInput(inputText));
  stdout.writeln(jsonEncode(result));
}
`;

const httpMain = `
Future<void> main(List<String> args) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 8000);
  await for (final request in server) {
    if (request.method != 'POST' || request.uri.path != '/run') {
      request.response.statusCode = HttpStatus.notFound;
      await request.response.close();
      continue;
    }
    try {
      final inputText = await utf8.decoder.bind(request).join();
      final result = run(decodeInput(inputText));
      request.response.headers.contentType = ContentType.json;
      request.response.write(jsonEncode(result));
    } catch (_) {
      request.response.statusCode = HttpStatus.badRequest;
      request.response.headers.contentType = ContentType.json;
      request.response.write(jsonEncode(<String, String>{'error': 'Invalid input or flow failure.'}));
    }
    await request.response.close();
  }
}
`;

export const dartProfile: Profile = {
	target: 'dart',
	metadata: {
		id: 'dart',
		displayName: 'Dart',
		version: '0.1.0',
		fileExtensions: ['.dart'],
		languageLevel: 'Dart >=3.0',
		webFramework: 'dart:io HttpServer (HTTP entry mode)',
		toolchainVersions: { dart: '>=3.0.0 <4.0.0' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds.filter((kind) => kind !== 'lambda'),
		statements: allStatementKinds.filter((kind) => kind !== 'custom'),
		builtins: Object.keys(builtins),
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'dart pub',
			manifest: 'pubspec.yaml',
			installCommand: ['dart', 'pub', 'get'],
		},
		testCommands: [],
		formatCommands: ['dart format --output=none --set-exit-if-changed main.dart'],
		lintCommands: ['dart analyze'],
		sandbox: { image: 'dart:stable', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'identity',
		semanticNotes: [
			'Lambda expressions are not supported and are excluded from the capability list.',
			'Custom-language statement blocks are not supported by the Dart Profile.',
		],
	},
	builtins,
	typeName,
	emit,
	check: ['dart analyze', 'dart format --output=none --set-exit-if-changed main.dart'],
	usage: {
		script: 'dart run main.dart',
		cli: 'dart run main.dart [JSON argument]',
		http: 'dart run main.dart  # listens on 127.0.0.1:8000, POST /run',
	},
};
