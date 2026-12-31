import {
	builtins as builtinDefinitions,
	type Expr,
	type Statement,
	type TypeRef,
} from '@flowquanta/ir';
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

const q = (value: unknown): string => JSON.stringify(value) ?? 'null';
const variable = (name: string, scope = 'vars') => `${scope}.get(${q(name)})`;
const builtinNames = [
	'str.contains',
	'str.length',
	'list.length',
	'math.round',
	'math.abs',
	'json.parse',
	'safeGet',
	'idiv',
] as const;
const builtinMap: Record<(typeof builtinNames)[number], string> = {
	'str.contains': 'contains',
	'str.length': 'stringLength',
	'list.length': 'listLength',
	'math.round': 'roundNumber',
	'math.abs': 'absolute',
	'json.parse': 'parseJson',
	safeGet: 'safeGet',
	idiv: 'integerDivide',
};

function typeName(type: TypeRef): string {
	if (typeof type === 'string') {
		return {
			string: 'String',
			number: 'Double',
			integer: 'Long',
			boolean: 'Boolean',
			null: 'Object',
			any: 'Object',
		}[type];
	}
	if (type.kind === 'list') return `List<${boxed(typeName(type.item))}>`;
	if (type.kind === 'map') return 'Map<String, Object>';
	return identifier('model_' + type.modelId, 'pascal');
}
function boxed(name: string): string {
	return name === 'void' ? 'Object' : name;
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

function expr(node: Expr, scope = 'vars'): string {
	switch (node.kind) {
		case 'lit':
			if (node.value === null) return 'null';
			if (typeof node.value === 'string') return q(node.value);
			if (typeof node.value === 'boolean') return String(node.value);
			if (typeof node.value === 'number')
				return node.type === 'integer' ? `${Math.trunc(node.value)}L` : `${node.value}`;
			return `Json.parse(${q(JSON.stringify(node.value))})`;
		case 'var':
			return variable(node.name, scope);
		case 'field':
			return `get(${expr(node.object, scope)}, ${q(node.name)})`;
		case 'index':
			return `get(${expr(node.object, scope)}, ${expr(node.index, scope)})`;
		case 'list':
			return `new ArrayList<>(Arrays.asList(new Object[]{${node.items.map((item) => expr(item, scope)).join(', ')}}))`;
		case 'map':
			return `mapOf(new Object[]{${node.entries.map(({ key, value }) => `${q(key)}, ${expr(value, scope)}`).join(', ')}})`;
		case 'unop':
			return node.op === 'not'
				? `(!truth(${expr(node.value, scope)}))`
				: `(-number(${expr(node.value, scope)}))`;
		case 'ternary':
			return `(truth(${expr(node.cond, scope)}) ? ${expr(node.then, scope)} : ${expr(node.otherwise, scope)})`;
		case 'lambda': {
			const args = node.params.map((_, index) => `args.get(${index})`);
			return `((FlowLambda) (args -> { Map<String,Object> scope = new LinkedHashMap<>(${scope}); ${node.params.map((name, index) => `scope.put(${q(name)}, ${args[index]});`).join(' ')} return ${expr(node.body, 'scope')}; }))`;
		}
		case 'call': {
			const args = node.args.map((item) => expr(item, scope));
			const fn = builtinMap[node.fn as keyof typeof builtinMap];
			if (!fn) throw Error(`Unsupported Java builtin: ${node.fn}`);
			return `${fn}(${args.join(', ')})`;
		}
		case 'binop': {
			const left = expr(node.left, scope),
				right = expr(node.right, scope);
			switch (node.op) {
				case '+':
					return `add(${left}, ${right})`;
				case '-':
				case '*':
					return `(number(${left}) ${node.op} number(${right}))`;
				case '/':
					return `divide(${left}, ${right})`;
				case '%':
					return `modulo(${left}, ${right})`;
				case 'and':
					return `(truth(${left}) && truth(${right}))`;
				case 'or':
					return `(truth(${left}) || truth(${right}))`;
				case '??':
					return `coalesce(${left}, ${right})`;
				case '==':
					return `equal(${left}, ${right})`;
				case '!=':
					return `(!equal(${left}, ${right}))`;
				default:
					return `(compare(${left}, ${right}) ${node.op} 0)`;
			}
		}
	}
}

const helpers = String.raw`static Object add(Object a, Object b) {
    if (a instanceof String && b instanceof String) return ((String)a) + ((String)b);
    return number(a) + number(b);
}
static double number(Object value) {
    if (!(value instanceof Number)) throw new IllegalArgumentException("Expected number");
    double n = ((Number)value).doubleValue();
    if (!Double.isFinite(n)) throw new IllegalArgumentException("Expected finite number");
    return n;
}
static boolean truth(Object value) {
    if (!(value instanceof Boolean)) throw new IllegalArgumentException("Expected boolean");
    return (Boolean)value;
}
static Object divide(Object a, Object b) {
    double y = number(b);
    if (y == 0d) throw new ArithmeticException("Division by zero.");
    return number(a) / y;
}
static Object modulo(Object a, Object b) {
    double y = number(b);
    if (y == 0d) throw new ArithmeticException("Modulo by zero.");
    return number(a) % y;
}
static long integerDivide(Object a, Object b) {
    double x = number(a), y = number(b);
    if (x != Math.rint(x) || y != Math.rint(y)) throw new IllegalArgumentException("Expected integer");
    if (y == 0d) throw new ArithmeticException("Integer division by zero.");
    return (long)(x / y);
}
static Object roundNumber(Object value) { return (long)Math.floor(number(value) + 0.5d); }
static Object absolute(Object value) { return Math.abs(number(value)); }
static boolean contains(Object value, Object part) { return text(value).contains(text(part)); }
static String text(Object value) {
    if (!(value instanceof String)) throw new IllegalArgumentException("Expected string");
    return (String)value;
}
static long stringLength(Object value) { return text(value).codePointCount(0, text(value).length()); }
static long listLength(Object value) {
    if (!(value instanceof List<?>)) throw new IllegalArgumentException("Expected list");
    return ((List<?>)value).size();
}
static Object parseJson(Object value) { return Json.parse(text(value)); }
static Object safeGet(Object value, Object key) {
    try { return get(value, key); } catch (RuntimeException ignored) { return null; }
}
static Object coalesce(Object a, Object b) { return a == null ? b : a; }
static boolean equal(Object a, Object b) {
    if (a instanceof Number && b instanceof Number) return Double.compare(((Number)a).doubleValue(), ((Number)b).doubleValue()) == 0;
    return Objects.equals(a, b);
}
@SuppressWarnings({"unchecked", "rawtypes"})
static int compare(Object a, Object b) {
    if (a instanceof Number && b instanceof Number) return Double.compare(((Number)a).doubleValue(), ((Number)b).doubleValue());
    if (a instanceof String && b instanceof String) return ((String)a).compareTo((String)b);
    if (a instanceof Comparable && a.getClass().isInstance(b)) return ((Comparable)a).compareTo(b);
    throw new IllegalArgumentException("Values are not comparable");
}
static Object get(Object value, Object key) {
    if (value == null) throw new IllegalArgumentException("Cannot read from null");
    if (value instanceof Map<?,?>) return ((Map<?,?>)value).get(String.valueOf(key));
    if (value instanceof List<?>) return ((List<?>)value).get(index(key, ((List<?>)value).size()));
    if (value instanceof String) {
        String s = (String)value;
        if ("length".equals(key)) return (long)s.codePointCount(0, s.length());
        int i = index(key, s.codePointCount(0, s.length()));
        int start = s.offsetByCodePoints(0, i);
        return new String(Character.toChars(s.codePointAt(start)));
    }
    throw new IllegalArgumentException("Value is not indexable");
}
static int index(Object key, int length) {
    if (!(key instanceof Number)) throw new IllegalArgumentException("Index must be an integer");
    double d = ((Number)key).doubleValue();
    int i = (int)d;
    if (d != i || i < 0 || i >= length) throw new IndexOutOfBoundsException("Index out of range");
    return i;
}
@SuppressWarnings("unchecked")
static void put(Object value, Object key, Object item) {
    if (value instanceof Map<?,?>) { ((Map<String,Object>)value).put(String.valueOf(key), item); return; }
    if (value instanceof List<?>) { ((List<Object>)value).set(index(key, ((List<?>)value).size()), item); return; }
    throw new IllegalArgumentException("Value is not mutable");
}
static Map<String,Object> mapOf(Object[] pairs) {
    if (pairs.length % 2 != 0) throw new IllegalArgumentException("Invalid map literal");
    Map<String,Object> out = new LinkedHashMap<>();
    for (int i = 0; i < pairs.length; i += 2) out.put(String.valueOf(pairs[i]), pairs[i + 1]);
    return out;
}
static List<Object[]> entries(Object value) {
    List<Object[]> out = new ArrayList<>();
    if (value instanceof Map<?,?>) { for (Map.Entry<?,?> e : ((Map<?,?>)value).entrySet()) out.add(new Object[]{e.getKey(), e.getValue()}); return out; }
    if (value instanceof List<?>) { List<?> list = (List<?>)value; for (int i = 0; i < list.size(); i++) out.add(new Object[]{(long)i, list.get(i)}); return out; }
    if (value instanceof String) { String s = (String)value; int i = 0; for (int cp : s.codePoints().toArray()) out.add(new Object[]{(long)i++, new String(Character.toChars(cp))}); return out; }
    throw new IllegalArgumentException("foreach expects list, map or string");
}
static Map<String,Object> outputs(List<String> keys, Object value) {
    Map<String,Object> out = new LinkedHashMap<>();
    if (keys.isEmpty()) return out;
    if (keys.size() == 1) { out.put(keys.get(0), value); return out; }
    if (!(value instanceof Map<?,?>)) throw new IllegalArgumentException("Multiple outputs require a map");
    Map<?,?> values = (Map<?,?>)value;
    for (String key : keys) { if (!values.containsKey(key)) throw new IllegalArgumentException("Missing output: " + key); out.put(key, values.get(key)); }
    return out;
}
static Object unwrap(Map<String,Object> result) { return result.size() == 1 ? result.values().iterator().next() : result; }
static Map<String,Object> asMap(Object value) {
    if (!(value instanceof Map<?,?>)) throw new IllegalArgumentException("Expected a JSON object");
    Map<String,Object> result = new LinkedHashMap<>();
    for (Map.Entry<?,?> e : ((Map<?,?>)value).entrySet()) result.put(String.valueOf(e.getKey()), e.getValue());
    return result;
}
static Host missingHost = (kind, request) -> { throw new IllegalStateException("Missing host: " + kind); };

static final class Json {
    static Object parse(String source) { Parser p = new Parser(source); Object v = p.value(); p.ws(); if (p.i != source.length()) throw new IllegalArgumentException("Trailing JSON"); return v; }
    static String stringify(Object value) {
        if (value == null) return "null";
        if (value instanceof String) return quote((String)value);
        if (value instanceof Boolean) return value.toString();
        if (value instanceof Number) { double n = ((Number)value).doubleValue(); if (!Double.isFinite(n)) throw new IllegalArgumentException("Non-finite JSON number"); return value.toString(); }
        if (value instanceof Map<?,?>) { StringJoiner j = new StringJoiner(",", "{", "}"); for (Map.Entry<?,?> e : ((Map<?,?>)value).entrySet()) j.add(quote(String.valueOf(e.getKey())) + ":" + stringify(e.getValue())); return j.toString(); }
        if (value instanceof Iterable<?>) { StringJoiner j = new StringJoiner(",", "[", "]"); for (Object item : (Iterable<?>)value) j.add(stringify(item)); return j.toString(); }
        if (value.getClass().isArray()) { StringJoiner j = new StringJoiner(",", "[", "]"); for (int i = 0; i < java.lang.reflect.Array.getLength(value); i++) j.add(stringify(java.lang.reflect.Array.get(value, i))); return j.toString(); }
        throw new IllegalArgumentException("Unsupported JSON value: " + value.getClass().getName());
    }
    static String quote(String s) { StringBuilder b = new StringBuilder("\""); for (int i = 0; i < s.length(); i++) { char c = s.charAt(i); switch (c) { case '"': b.append("\\\""); break; case '\\': b.append("\\\\"); break; case '\b': b.append("\\b"); break; case '\f': b.append("\\f"); break; case '\n': b.append("\\n"); break; case '\r': b.append("\\r"); break; case '\t': b.append("\\t"); break; default: if (c < 0x20) b.append(String.format("\\u%04x", (int)c)); else b.append(c); } } return b.append('"').toString(); }
    static final class Parser {
        final String s; int i; Parser(String s) { this.s = s; }
        void ws() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
        Object value() { ws(); if (i >= s.length()) throw new IllegalArgumentException("Unexpected end of JSON"); char c = s.charAt(i); if (c == '"') return string(); if (c == '{') return object(); if (c == '[') return array(); if (c == 't' && word("true")) return true; if (c == 'f' && word("false")) return false; if (c == 'n' && word("null")) return null; return number(); }
        boolean word(String word) { if (!s.startsWith(word, i)) return false; i += word.length(); return true; }
        String string() { i++; StringBuilder b = new StringBuilder(); while (i < s.length()) { char c = s.charAt(i++); if (c == '"') return b.toString(); if (c == '\\') { if (i >= s.length()) break; char e = s.charAt(i++); switch (e) { case '"': b.append('"'); break; case '\\': b.append('\\'); break; case '/': b.append('/'); break; case 'b': b.append('\b'); break; case 'f': b.append('\f'); break; case 'n': b.append('\n'); break; case 'r': b.append('\r'); break; case 't': b.append('\t'); break; case 'u': if (i + 4 > s.length()) throw new IllegalArgumentException("Invalid unicode escape"); b.append((char)Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; break; default: throw new IllegalArgumentException("Invalid escape"); } } else { if (c < 0x20) throw new IllegalArgumentException("Control in JSON string"); b.append(c); } } throw new IllegalArgumentException("Unterminated JSON string"); }
        Object number() { int start = i; if (s.charAt(i) == '-') i++; while (i < s.length() && Character.isDigit(s.charAt(i))) i++; if (i < s.length() && s.charAt(i) == '.') { i++; while (i < s.length() && Character.isDigit(s.charAt(i))) i++; } if (i < s.length() && (s.charAt(i) == 'e' || s.charAt(i) == 'E')) { i++; if (i < s.length() && (s.charAt(i) == '+' || s.charAt(i) == '-')) i++; while (i < s.length() && Character.isDigit(s.charAt(i))) i++; } try { return Double.valueOf(s.substring(start, i)); } catch (RuntimeException ex) { throw new IllegalArgumentException("Invalid JSON number", ex); } }
        Map<String,Object> object() { i++; Map<String,Object> out = new LinkedHashMap<>(); ws(); if (i < s.length() && s.charAt(i) == '}') { i++; return out; } while (true) { ws(); if (i >= s.length() || s.charAt(i) != '"') throw new IllegalArgumentException("Expected object key"); String key = string(); ws(); if (i >= s.length() || s.charAt(i++) != ':') throw new IllegalArgumentException("Expected colon"); out.put(key, value()); ws(); if (i >= s.length()) throw new IllegalArgumentException("Unterminated object"); char c = s.charAt(i++); if (c == '}') return out; if (c != ',') throw new IllegalArgumentException("Expected comma"); } }
        List<Object> array() { i++; List<Object> out = new ArrayList<>(); ws(); if (i < s.length() && s.charAt(i) == ']') { i++; return out; } while (true) { out.add(value()); ws(); if (i >= s.length()) throw new IllegalArgumentException("Unterminated array"); char c = s.charAt(i++); if (c == ']') return out; if (c != ',') throw new IllegalArgumentException("Expected comma"); } }
    }
}`;

function emit(project: EmitProject) {
	const writer = new Writer('//', project.commentPolicy, '\t');
	const names = flowNames(project.flows, 'camel');
	writer.line('import com.sun.net.httpserver.HttpServer;');
	writer.line('import java.io.*;');
	writer.line('import java.net.InetSocketAddress;');
	writer.line('import java.nio.charset.StandardCharsets;');
	writer.line('import java.util.*;');
	writer.line();
	writer.line('public final class Main {');
	writer.block(() => {
		writer.line(
			'@FunctionalInterface interface Host { Object call(String kind, Map<String,Object> request); }',
		);
		writer.line('@FunctionalInterface interface FlowLambda { Object apply(List<Object> args); }');
		writer.line();
		for (const model of project.models) {
			writer.line(
				`static final class ${typeName({ kind: 'record', modelId: model.id })} extends LinkedHashMap<String,Object> {}`,
			);
		}
		if (project.models.length) writer.line();
		for (const flow of project.flows) {
			const method = names.get(flow.id)!;
			writer.description(flow);
			writer.line(`static Map<String,Object> ${method}(Map<String,Object> inputs, Host host) {`);
			writer.block(() => {
				writer.line('Map<String,Object> vars = new LinkedHashMap<>();');
				writer.line(
					`Set<String> allowed = new HashSet<>(Arrays.asList(${flow.inputs.map((item) => q(item.name)).join(', ')}));`,
				);
				writer.line(
					'for (String key : inputs.keySet()) if (!allowed.contains(key)) throw new IllegalArgumentException("Unknown input: " + key);',
				);
				for (const item of flow.inputs) {
					const defaultValue = item.default
						? expr(item.default)
						: item.optional
							? 'null'
							: `required(${q(item.name)})`;
					writer.line(
						`vars.put(${q(item.name)}, inputs.containsKey(${q(item.name)}) ? inputs.get(${q(item.name)}) : ${defaultValue});`,
					);
				}
				const body = (statements: Statement[]) => {
					for (const statement of statements)
						writer.node(flow.id, statement, () => emitStatement(statement));
				};
				const inner = (statements: Statement[]) => writer.block(() => body(statements));
				function emitStatement(statement: Statement): void {
					switch (statement.kind) {
						case 'let':
							writer.line(`vars.put(${q(statement.name)}, ${expr(statement.init)});`);
							break;
						case 'assign': {
							const target = statement.target;
							if (target.kind === 'var')
								writer.line(`vars.put(${q(target.name)}, ${expr(statement.value)});`);
							else if (target.kind === 'field' || target.kind === 'index')
								writer.line(
									`put(${expr(target.object)}, ${target.kind === 'field' ? q(target.name) : expr(target.index)}, ${expr(statement.value)});`,
								);
							else throw Error('Invalid assignment target');
							break;
						}
						case 'exprStmt':
							writer.line(`${expr(statement.expr)};`);
							break;
						case 'return':
							writer.line(
								`return outputs(Arrays.asList(${flow.outputs.map((item) => q(item.name)).join(', ')}), ${statement.value ? expr(statement.value) : 'null'});`,
							);
							break;
						case 'throw':
							writer.line(`throw new RuntimeException(String.valueOf(${expr(statement.value)}));`);
							break;
						case 'note':
							writer.comment(statement.text);
							break;
						case 'break':
						case 'continue':
							writer.line(`${statement.kind};`);
							break;
						case 'if':
							writer.line(`if (truth(${expr(statement.cond)})) {`);
							inner(statement.then);
							if (statement.else.length) {
								writer.line('} else {');
								inner(statement.else);
							}
							writer.line('}');
							break;
						case 'switch':
							writer.line('{');
							writer.block(() => {
								writer.line(`Object match = ${expr(statement.value)};`);
								statement.cases.forEach((item, index) => {
									writer.line(`${index ? '} else ' : ''}if (equal(match, ${expr(item.match)})) {`);
									inner(item.body);
								});
								if (statement.cases.length) writer.line('} else {');
								inner(statement.default);
								if (statement.cases.length) writer.line('}');
							});
							writer.line('}');
							break;
						case 'foreach':
							writer.line(`for (Object[] pair : entries(${expr(statement.collection)})) {`);
							writer.block(() => {
								writer.line(`vars.put(${q(statement.item)}, pair[1]);`);
								if (statement.index) writer.line(`vars.put(${q(statement.index)}, pair[0]);`);
								body(statement.body);
							});
							writer.line('}');
							break;
						case 'while':
							writer.line(`while (truth(${expr(statement.cond)})) {`);
							inner(statement.body);
							writer.line('}');
							break;
						case 'doWhile':
							writer.line('do {');
							inner(statement.body);
							writer.line(`} while (truth(${expr(statement.cond)}));`);
							break;
						case 'try':
							writer.line('try {');
							inner(statement.body);
							if (statement.catch) {
								writer.line('} catch (RuntimeException ex) {');
								writer.block(() => {
									writer.line(
										`vars.put(${q(statement.catch!.errorVar)}, ex.getMessage() == null ? ex.toString() : ex.getMessage());`,
									);
									body(statement.catch!.body);
								});
							}
							writer.line('} finally {');
							inner(statement.finally);
							writer.line('}');
							break;
						case 'subflowCall': {
							const args = Object.entries(statement.args)
								.map(([key, value]) => `${q(key)}, ${expr(value)}`)
								.join(', ');
							writer.line(
								`${statement.assignTo ? `vars.put(${q(statement.assignTo)}, ` : ''}unwrap(${names.get(statement.flowId)}(mapOf(new Object[]{${args}}), host))${statement.assignTo ? ')' : ''};`,
							);
							break;
						}
						case 'http':
						case 'file':
						case 'db':
						case 'ai':
						case 'nl': {
							const request = requestExpr(statement);
							if (request.kind !== 'map') throw Error('Invalid effect request');
							const hostCall = writer.helperCall(statement, 'java', (name) => variable(name));
							const call = hostCall ?? `host.call(${q(statement.kind)}, ${expr(request)})`;
							if (statement.kind === 'nl' && !statement.assignTo)
								writer.line(`vars.putAll(asMap(${call}));`);
							else if (statement.assignTo)
								writer.line(`vars.put(${q(statement.assignTo)}, ${call});`);
							else writer.line(`${call};`);
							break;
						}
						case 'custom':
							writer.line(statement.code);
							break;
					}
				}
				body(flow.body);
				if (!flow.outputs.length) writer.line('return outputs(Collections.emptyList(), null);');
				else if (!definitelyTerminates(flow.body))
					writer.line('throw new IllegalStateException("Missing return");');
			});
			writer.line('}');
			writer.line();
		}
		writer.line(
			`public static Map<String,Object> run(Map<String,Object> inputs) { return ${names.get(project.entryFlow)}(inputs, missingHost); }`,
		);
		writer.line();
		writer.line(helpers);
		writer.emitHelpers();
		writer.line();
		const main =
			project.entryMode === 'http'
				? `public static void main(String[] args) throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 8000), 0);
    server.createContext("/run", exchange -> {
        if (!"POST".equals(exchange.getRequestMethod())) { exchange.sendResponseHeaders(404, -1); exchange.close(); return; }
        try {
            Map<String,Object> inputs = asMap(Json.parse(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)));
            byte[] body = Json.stringify(run(inputs)).getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
            exchange.sendResponseHeaders(200, body.length); exchange.getResponseBody().write(body);
        } catch (RuntimeException ex) {
            byte[] body = "{\\"error\\":\\"Invalid request\\"}".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(400, body.length); exchange.getResponseBody().write(body);
        } finally { exchange.close(); }
    });
    server.start();
}`
				: `public static void main(String[] args) throws Exception {
    byte[] stdin = System.in.readAllBytes();
    String data = ${project.entryMode === 'cli' ? 'args.length > 0 ? args[0] : ' : ''}new String(stdin, StandardCharsets.UTF_8);
    Map<String,Object> inputs = data.isBlank() ? new LinkedHashMap<>() : asMap(Json.parse(data));
    System.out.println(Json.stringify(run(inputs)));
}`;
		writer.line(main);
	});
	writer.line('}');
	const readme = `# FlowQuanta · Java 21 / ${project.entryMode}\n\n只运行已经审阅的代码。需要 JDK 21（元数据中 Maven 3.9 仅为可选工具链提示；本工程无需 Maven）。\n\n\`\`\`sh\njavac --release 21 Main.java\njava Main\n\`\`\`\n\n${project.entryMode === 'http' ? '服务仅绑定 127.0.0.1:8000，POST JSON 到 /run。' : project.entryMode === 'cli' ? 'CLI 可将 JSON 对象作为首个参数；无参数时读取标准输入。' : '从标准输入读取 JSON 对象。'}\n需要外部服务的流程须另外提供 host 适配器。`;
	return [writer.file('Main.java'), { path: 'README.md', content: readme }];
}

export const javaProfile: Profile = {
	target: 'java',
	metadata: {
		id: 'java',
		displayName: 'Java 21',
		version: '0.1.0',
		fileExtensions: ['.java'],
		languageLevel: '21',
		webFramework: 'JDK HttpServer (HTTP entry mode)',
		toolchainVersions: { java: '21', maven: '3.9' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds,
		statements: allStatementKinds,
		builtins: [...builtinNames],
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'JDK (single-file)',
			manifest: 'none',
			installCommand: [],
		},
		testCommands: ['javac --release 21 Main.java'],
		formatCommands: [],
		lintCommands: [],
		sandbox: { image: 'eclipse-temurin:21-jdk', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'identity',
	},
	builtins: Object.fromEntries(
		builtinDefinitions.map((item) => [
			item.name,
			builtinMap[item.name as keyof typeof builtinMap] ?? item.name,
		]),
	),
	typeName,
	emit,
	check: ['javac --release 21 Main.java'],
	usage: {
		script: 'javac --release 21 Main.java\njava Main',
		cli: 'javac --release 21 Main.java\njava Main',
		http: 'javac --release 21 Main.java\njava Main',
	},
};
