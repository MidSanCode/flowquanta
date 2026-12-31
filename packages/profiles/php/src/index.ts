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

const phpString = (value: string): string =>
	`"${Array.from(value, (character) => {
		if (character === '"') return '\\"';
		if (character === '\\') return '\\\\';
		if (character === '$') return '\\$';
		if (character === '\n') return '\\n';
		if (character === '\r') return '\\r';
		if (character === '\t') return '\\t';
		const code = character.codePointAt(0)!;
		if (code < 0x20 || code === 0x7f)
			return code <= 0xff
				? `\\x${code.toString(16).padStart(2, '0')}`
				: `\\u{${code.toString(16)}}`;
		return character;
	}).join('')}"`;

const variable = (name: string, scope = '$vars'): string => `${scope}[${phpString(name)}] ?? null`;
const builtinMap: Record<(typeof builtinDefinitions)[number]['name'], string> = {
	'str.contains': 'fq_contains($0, $1)',
	'str.length': 'fq_string_length($0)',
	'list.length': 'fq_list_length($0)',
	'math.round': 'fq_round($0)',
	'math.abs': 'abs(fq_number($0))',
	'json.parse': 'fq_parse_json(fq_text($0))',
	safeGet: 'fq_safe_get($0, $1)',
	idiv: 'fq_divide($0, $1, "idiv")',
};

function typeName(type: TypeRef): string {
	if (typeof type === 'string')
		return {
			string: 'string',
			number: 'float',
			integer: 'int',
			boolean: 'bool',
			null: 'mixed',
			any: 'mixed',
		}[type];
	if (type.kind === 'list' || type.kind === 'map' || type.kind === 'record') return 'array';
	return 'mixed';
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
			return (
				last.cases.length > 0 &&
				last.cases.every((item) => definitelyTerminates(item.body)) &&
				definitelyTerminates(last.default)
			);
		case 'try':
			return (
				definitelyTerminates(last.finally) ||
				(definitelyTerminates(last.body) && (!last.catch || definitelyTerminates(last.catch.body)))
			);
		default:
			return false;
	}
}

function expr(node: Expr, scope = '$vars'): string {
	switch (node.kind) {
		case 'lit':
			return `fq_parse_json(${phpString(JSON.stringify(node.value) ?? 'null')})`;
		case 'var':
			return variable(node.name, scope);
		case 'field':
			return `fq_get(${expr(node.object, scope)}, ${phpString(node.name)})`;
		case 'index':
			return `fq_get(${expr(node.object, scope)}, ${expr(node.index, scope)})`;
		case 'list':
			return `[${node.items.map((item) => expr(item, scope)).join(', ')}]`;
		case 'map':
			return `(object)[${node.entries.map(({ key, value }) => `${phpString(key)} => ${expr(value, scope)}`).join(', ')}]`;
		case 'unop':
			return node.op === 'not'
				? `(!fq_truth(${expr(node.value, scope)}))`
				: `(-fq_number(${expr(node.value, scope)}))`;
		case 'ternary':
			return `(fq_truth(${expr(node.cond, scope)}) ? ${expr(node.then, scope)} : ${expr(node.otherwise, scope)})`;
		case 'lambda': {
			const bindings = node.params
				.map((name, index) => `$scope[${phpString(name)}] = $args[${index}] ?? null;`)
				.join(' ');
			return `static function (...$args) use (${scope}) { $scope = ${scope}; ${bindings} return ${expr(node.body, '$scope')}; }`;
		}
		case 'call': {
			const template = builtinMap[node.fn];
			if (!template) throw Error(`Unsupported PHP builtin: ${node.fn}`);
			return template.replace(/\$(\d+)/g, (_, index: string) => {
				const argument = node.args[Number(index)];
				if (!argument) throw Error(`Missing argument ${index} for PHP builtin: ${node.fn}`);
				return expr(argument, scope);
			});
		}
		case 'binop': {
			const left = expr(node.left, scope);
			const right = expr(node.right, scope);
			switch (node.op) {
				case '+':
					return `fq_add(${left}, ${right})`;
				case '-':
				case '*':
					return `(fq_number(${left}) ${node.op} fq_number(${right}))`;
				case '/':
				case '%':
					return `fq_divide(${left}, ${right}, ${phpString(node.op)})`;
				case 'and':
					return `(fq_truth(${left}) && fq_truth(${right}))`;
				case 'or':
					return `(fq_truth(${left}) || fq_truth(${right}))`;
				case '??':
					return `(${left} ?? ${right})`;
				case '==':
					return `fq_equal(${left}, ${right})`;
				case '!=':
					return `(!fq_equal(${left}, ${right}))`;
				default:
					return `(fq_compare(${left}, ${right}) ${node.op} 0)`;
			}
		}
	}
}

function assignmentPath(node: Expr): { root: string; keys: string[] } | undefined {
	switch (node.kind) {
		case 'var':
			return { root: node.name, keys: [] };
		case 'field': {
			const parent = assignmentPath(node.object);
			return parent
				? { root: parent.root, keys: [...parent.keys, phpString(node.name)] }
				: undefined;
		}
		case 'index': {
			const parent = assignmentPath(node.object);
			return parent ? { root: parent.root, keys: [...parent.keys, expr(node.index)] } : undefined;
		}
		default:
			return undefined;
	}
}

function emit(project: EmitProject) {
	const writer = new Writer('//', project.commentPolicy, '\t');
	const names = flowNames(project.flows, 'snake');
	writer.line('<?php');
	writer.line('declare(strict_types=1);');
	writer.line();
	for (const flow of project.flows) {
		const method = `fq_${names.get(flow.id)!}`;
		writer.description(flow);
		writer.line(`function ${method}(array $inputs, mixed $host = null): array`);
		writer.line('{');
		writer.block(() => {
			writer.line('$vars = [];');
			writer.line('$host ??= "fq_missing_host";');
			writer.line(`$allowed = [${flow.inputs.map((item) => phpString(item.name)).join(', ')}];`);
			writer.line('foreach (array_keys($inputs) as $key) {');
			writer.block(() =>
				writer.line(
					'if (!in_array($key, $allowed, true)) { throw new InvalidArgumentException("Unknown input: " . (string) $key); }',
				),
			);
			writer.line('}');
			for (const input of flow.inputs) {
				const key = phpString(input.name);
				if (!input.optional && !input.default)
					writer.line(
						`if (!array_key_exists(${key}, $inputs)) { throw new InvalidArgumentException("Required input is missing: " . ${key}); }`,
					);
				const fallback = input.default ? expr(input.default) : 'null';
				writer.line(
					`$vars[${key}] = array_key_exists(${key}, $inputs) ? $inputs[${key}] : ${fallback};`,
				);
			}
			const body = (statements: Statement[]) => {
				for (const statement of statements)
					writer.node(flow.id, statement, () => emitStatement(statement));
			};
			const inner = (statements: Statement[]) => writer.block(() => body(statements));
			let serial = 0;
			function emitStatement(statement: Statement): void {
				switch (statement.kind) {
					case 'let':
						writer.line(`$vars[${phpString(statement.name)}] = ${expr(statement.init)};`);
						break;
					case 'assign': {
						if (statement.target.kind === 'var')
							writer.line(`$vars[${phpString(statement.target.name)}] = ${expr(statement.value)};`);
						else if (statement.target.kind === 'field' || statement.target.kind === 'index') {
							const target = assignmentPath(statement.target);
							if (!target) throw Error('Invalid PHP assignment target');
							writer.line(
								`fq_set_path($vars, ${phpString(target.root)}, [${target.keys.join(', ')}], ${expr(statement.value)});`,
							);
						} else throw Error('Invalid PHP assignment target');
						break;
					}
					case 'exprStmt':
						writer.line(`${expr(statement.expr)};`);
						break;
					case 'return':
						writer.line(
							`return fq_outputs([${flow.outputs.map((item) => phpString(item.name)).join(', ')}], ${statement.value ? expr(statement.value) : 'null'});`,
						);
						break;
					case 'throw':
						writer.line(`throw new RuntimeException(fq_stringify(${expr(statement.value)}));`);
						break;
					case 'note':
						writer.comment(statement.text);
						break;
					case 'break':
					case 'continue':
						writer.line(`${statement.kind};`);
						break;
					case 'if':
						writer.line(`if (fq_truth(${expr(statement.cond)})) {`);
						inner(statement.then);
						if (statement.else.length) {
							writer.line('} else {');
							inner(statement.else);
						}
						writer.line('}');
						break;
					case 'switch': {
						const match = `$match${++serial}`;
						writer.line('{');
						writer.block(() => {
							writer.line(`${match} = ${expr(statement.value)};`);
							statement.cases.forEach((item, index) => {
								writer.line(
									`${index ? '} elseif' : 'if'} (fq_equal(${match}, ${expr(item.match)})) {`,
								);
								inner(item.body);
							});
							if (statement.cases.length) writer.line('} else {');
							inner(statement.default);
							if (statement.cases.length) writer.line('}');
						});
						writer.line('}');
						break;
					}
					case 'foreach':
						writer.line(`foreach (fq_entries(${expr(statement.collection)}) as [$key, $item]) {`);
						writer.block(() => {
							writer.line(`$vars[${phpString(statement.item)}] = $item;`);
							if (statement.index) writer.line(`$vars[${phpString(statement.index)}] = $key;`);
							body(statement.body);
						});
						writer.line('}');
						break;
					case 'while':
						writer.line(`while (fq_truth(${expr(statement.cond)})) {`);
						inner(statement.body);
						writer.line('}');
						break;
					case 'doWhile':
						writer.line('do {');
						inner(statement.body);
						writer.line(`} while (fq_truth(${expr(statement.cond)}));`);
						break;
					case 'try':
						writer.line('try {');
						inner(statement.body);
						if (statement.catch) {
							writer.line('} catch (Throwable $error) {');
							writer.block(() => {
								writer.line(
									`$vars[${phpString(statement.catch!.errorVar)}] = $error->getMessage();`,
								);
								body(statement.catch!.body);
							});
						}
						writer.line('} finally {');
						inner(statement.finally);
						writer.line('}');
						break;
					case 'subflowCall': {
						const target = names.get(statement.flowId);
						if (!target) throw Error(`Unknown PHP subflow: ${statement.flowId}`);
						const args = Object.entries(statement.args)
							.map(([key, value]) => `${phpString(key)} => ${expr(value)}`)
							.join(', ');
						const call = `fq_unwrap(fq_${target}([${args}], $host))`;
						writer.line(
							statement.assignTo
								? `$vars[${phpString(statement.assignTo)}] = ${call};`
								: `${call};`,
						);
						break;
					}
					case 'http':
					case 'file':
					case 'db':
					case 'ai':
					case 'nl': {
						const request = requestExpr(statement);
						if (request.kind !== 'map') throw Error('Invalid PHP effect request');
						const helper = writer.helperCall(statement, 'php', (name) => variable(name));
						const generatedArgs = Object.keys(statement.kind === 'nl' ? statement.inputTypes : {})
							.map((name) => `${phpString(name)} => ${variable(name)}`)
							.join(', ');
						const helperSymbol = statement.kind === 'nl' ? statement.generated?.symbol : undefined;
						const call =
							helper && helperSymbol
								? `${helperSymbol}([${generatedArgs}])`
								: `fq_host_call($host, ${phpString(statement.kind)}, ${expr(request)})`;
						if (statement.kind === 'nl' && !statement.assignTo)
							writer.line(`$vars = array_merge($vars, fq_as_map(${call}));`);
						else if (statement.assignTo)
							writer.line(`$vars[${phpString(statement.assignTo)}] = ${call};`);
						else writer.line(`${call};`);
						break;
					}
					case 'custom':
						writer.line(statement.code);
						break;
				}
			}
			body(flow.body);
			if (!flow.outputs.length) writer.line('return [];');
			else if (!definitelyTerminates(flow.body))
				writer.line('throw new LogicException("Missing return from Flow.");');
		});
		writer.line('}');
		writer.line();
	}
	writer.line(
		`function fq_run(array $inputs): array { return fq_${names.get(project.entryFlow)!}($inputs); }`,
	);
	writer.line();
	writer.line(helpers);
	writer.emitHelpers();
	writer.line();
	const entry =
		project.entryMode === 'http'
			? `if (PHP_SAPI === 'cli-server') {
    $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
    if ($path !== '/run') { http_response_code(404); echo "Not Found"; return; }
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'POST') { http_response_code(405); header('Allow: POST'); echo "Method Not Allowed"; return; }
    try {
        $input = fq_as_map(fq_parse_json((string) file_get_contents('php://input')));
        header('Content-Type: application/json; charset=utf-8');
        echo fq_json_encode(fq_run($input));
    } catch (Throwable $error) {
        http_response_code(400);
        header('Content-Type: application/json; charset=utf-8');
        echo fq_json_encode(['error' => $error->getMessage()]);
    }
    return;
}`
			: `if (PHP_SAPI === 'cli') {
    $inputText = ${project.entryMode === 'cli' ? '($argv[1] ?? null) ?? stream_get_contents(STDIN)' : 'stream_get_contents(STDIN)'};
    $inputs = fq_as_map(fq_parse_json($inputText === '' ? '{}' : $inputText));
    echo fq_json_encode(fq_run($inputs)) . PHP_EOL;
}`;
	writer.line(entry);
	return [writer.file('main.php')];
}

const helpers = String.raw`function fq_text(mixed $value): string {
    if (!is_string($value)) { throw new InvalidArgumentException('Expected string.'); }
    return $value;
}

function fq_number(mixed $value): float {
    if ((!is_int($value) && !is_float($value)) || !is_finite((float) $value)) { throw new InvalidArgumentException('Expected finite number.'); }
    return (float) $value;
}

function fq_truth(mixed $value): bool {
    if (!is_bool($value)) { throw new InvalidArgumentException('Expected boolean.'); }
    return $value;
}

function fq_add(mixed $left, mixed $right): mixed {
    if (is_string($left) && is_string($right)) { return $left . $right; }
    return fq_number($left) + fq_number($right);
}

function fq_divide(mixed $left, mixed $right, string $operation): mixed {
    $a = fq_number($left);
    $b = fq_number($right);
    if ($operation === 'idiv') {
        if (floor($a) !== $a || floor($b) !== $b) { throw new InvalidArgumentException('Expected integer operands.'); }
        if ($b === 0.0) { throw new DivisionByZeroError('Integer division by zero.'); }
        return intdiv((int) $a, (int) $b);
    }
    if ($b === 0.0) { throw new DivisionByZeroError($operation === '%' ? 'Modulo by zero.' : 'Division by zero.'); }
    return $operation === '%' ? fmod($a, $b) : $a / $b;
}

function fq_round(mixed $value): int {
    return (int) floor(fq_number($value) + 0.5);
}

function fq_contains(mixed $value, mixed $part): bool {
    return str_contains(fq_text($value), fq_text($part));
}

function fq_string_length(mixed $value): int {
    $matched = preg_match_all('/./us', fq_text($value), $characters);
    if ($matched === false) { throw new InvalidArgumentException('Expected valid UTF-8 string.'); }
    return $matched;
}

function fq_list_length(mixed $value): int {
    if (!is_array($value) || !array_is_list($value)) { throw new InvalidArgumentException('Expected list.'); }
    return count($value);
}

function fq_parse_json(string $source): mixed {
    return json_decode($source, false, 512, JSON_THROW_ON_ERROR);
}

function fq_json_encode(mixed $value): string {
    return json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION);
}

function fq_stringify(mixed $value): string {
    return is_string($value) ? $value : fq_json_encode($value);
}

function fq_index(mixed $key, int $length): int {
    if (!is_int($key) && (!is_float($key) || floor($key) !== $key)) { throw new InvalidArgumentException('Index must be an integer.'); }
    $index = (int) $key;
    if ($index < 0 || $index >= $length) { throw new OutOfBoundsException('Index out of range.'); }
    return $index;
}

function fq_is_index(mixed $key): bool {
    return is_int($key) || (is_float($key) && floor($key) === $key);
}

function fq_characters(string $value): array {
    $matched = preg_match_all('/./us', $value, $characters);
    if ($matched === false) { throw new InvalidArgumentException('Expected valid UTF-8 string.'); }
    return $characters[0];
}

function fq_get(mixed $value, mixed $key): mixed {
    if ($value === null) { throw new InvalidArgumentException('Cannot read from null.'); }
    if ($value instanceof stdClass) { return $value->{(string) $key} ?? null; }
    if (is_array($value)) {
        if (array_is_list($value)) {
            if (count($value) === 0 && !fq_is_index($key)) { return null; }
            return $value[fq_index($key, count($value))];
        }
        return $value[(string) $key] ?? null;
    }
    if (is_string($value)) {
        if ($key === 'length') { return fq_string_length($value); }
        $characters = fq_characters($value);
        return $characters[fq_index($key, count($characters))];
    }
    throw new InvalidArgumentException('Value is not indexable.');
}

function fq_set_path(array &$vars, string $root, array $path, mixed $item): void {
    if ($path === []) { $vars[$root] = $item; return; }
    if (!array_key_exists($root, $vars)) { throw new InvalidArgumentException('Cannot assign through a missing value.'); }
    $value =& $vars[$root];
    foreach (array_slice($path, 0, -1) as $key) {
        if ($value instanceof stdClass) {
            $name = (string) $key;
            if (!property_exists($value, $name)) { throw new InvalidArgumentException('Cannot assign through a missing value.'); }
            $value =& $value->{$name};
        } elseif (is_array($value) && array_key_exists($key, $value)) {
            $value =& $value[$key];
        } else { throw new InvalidArgumentException('Cannot assign through a missing value.'); }
    }
    $key = $path[array_key_last($path)];
    if ($value instanceof stdClass) { $value->{(string) $key} = $item; return; }
    if (is_array($value)) {
        if (array_is_list($value)) { $value[fq_index($key, count($value))] = $item; return; }
        $value[(string) $key] = $item;
        return;
    }
    throw new InvalidArgumentException('Cannot assign through a non-container value.');
}

function fq_entries(mixed $value): array {
    if ($value instanceof stdClass) {
        $entries = [];
        foreach (get_object_vars($value) as $key => $item) { $entries[] = [(string) $key, $item]; }
        return $entries;
    }
    if (is_array($value)) {
        $entries = [];
        foreach ($value as $key => $item) { $entries[] = [$key, $item]; }
        return $entries;
    }
    if (is_string($value)) {
        $entries = [];
        foreach (fq_characters($value) as $key => $item) { $entries[] = [$key, $item]; }
        return $entries;
    }
    throw new InvalidArgumentException('foreach expects list, map or string.');
}

function fq_safe_get(mixed $value, mixed $key): mixed {
    try { return fq_get($value, $key); } catch (Throwable) { return null; }
}

function fq_equal(mixed $left, mixed $right): bool {
    if (is_bool($left) || is_bool($right)) { return is_bool($left) && is_bool($right) && $left === $right; }
    if ((is_int($left) || is_float($left)) && (is_int($right) || is_float($right))) { return (float) $left === (float) $right; }
    if ($left instanceof stdClass || $right instanceof stdClass) {
        if (!($left instanceof stdClass && $right instanceof stdClass)) { return false; }
        $a = get_object_vars($left);
        $b = get_object_vars($right);
        if (count($a) !== count($b)) { return false; }
        foreach ($a as $key => $item) {
            if (!array_key_exists($key, $b) || !fq_equal($item, $b[$key])) { return false; }
        }
        return true;
    }
    if (is_array($left) && is_array($right)) {
        if (array_is_list($left) !== array_is_list($right) || count($left) !== count($right)) { return false; }
        foreach ($left as $key => $item) {
            if (!array_key_exists($key, $right) || !fq_equal($item, $right[$key])) { return false; }
        }
        return true;
    }
    return $left === $right;
}

function fq_compare(mixed $left, mixed $right): int {
    if ((is_int($left) || is_float($left)) && (is_int($right) || is_float($right))) { return fq_number($left) <=> fq_number($right); }
    if (is_string($left) && is_string($right)) { return strcmp($left, $right) <=> 0; }
    throw new InvalidArgumentException('Values are not comparable.');
}

function fq_coalesce(mixed $left, mixed $right): mixed { return $left ?? $right; }

function fq_outputs(array $keys, mixed $value): array {
    if ($keys === []) { return []; }
    if (count($keys) === 1) { return [$keys[0] => $value]; }
    if ($value instanceof stdClass) { $value = get_object_vars($value); }
    if (!is_array($value) || array_is_list($value)) { throw new InvalidArgumentException('Multiple outputs require a map.'); }
    $result = [];
    foreach ($keys as $key) {
        if (!array_key_exists($key, $value)) { throw new InvalidArgumentException('Missing output: ' . $key); }
        $result[$key] = $value[$key];
    }
    return $result;
}

function fq_unwrap(array $result): mixed {
    return count($result) === 1 ? reset($result) : $result;
}

function fq_as_map(mixed $value): array {
    if (!($value instanceof stdClass)) { throw new InvalidArgumentException('Expected a JSON object.'); }
    return get_object_vars($value);
}

function fq_host_call(mixed $host, string $kind, mixed $request): mixed {
    if (!is_callable($host)) { throw new LogicException('Missing host adapter: ' . $kind); }
    return $host($kind, $request);
}

function fq_missing_host(string $kind, array $request): never {
    throw new LogicException('Missing host adapter: ' . $kind);
}`;

export const phpProfile: Profile = {
	target: 'php',
	metadata: {
		id: 'php',
		displayName: 'PHP 8.3',
		version: '0.1.0',
		fileExtensions: ['.php'],
		languageLevel: '8.3',
		webFramework: 'PHP built-in web server (HTTP entry mode)',
		toolchainVersions: { php: '8.3' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds,
		statements: allStatementKinds,
		builtins: Object.keys(builtinMap),
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'PHP CLI (single-file)',
			manifest: 'none',
			installCommand: [],
		},
		testCommands: ['php -l main.php'],
		formatCommands: [],
		lintCommands: [],
		sandbox: { image: 'php:8.3-cli', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'identity',
	},
	builtins: builtinMap,
	typeName,
	emit,
	check: ['php -l main.php'],
	usage: {
		script: 'php main.php',
		cli: `php main.php '{"input":"value"}'\n# Or omit the argument to read JSON from stdin.`,
		http: 'php -S 127.0.0.1:8000 main.php\n# POST a JSON object to http://127.0.0.1:8000/run.',
	},
};
