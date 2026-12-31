import { builtins as builtinDefinitions, type Expr, type Statement, type TypeRef } from '@flowquanta/ir';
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

// JSON-quoted text is not quite a Swift literal (notably for control characters).
function swiftString(value: string): string {
	let out = '"';
	for (const char of value) {
		switch (char) {
			case '"': out += '\\"'; break;
			case '\\': out += '\\\\'; break;
			case '\n': out += '\\n'; break;
			case '\r': out += '\\r'; break;
			case '\t': out += '\\t'; break;
			case '\0': out += '\\0'; break;
			default: {
				const cp = char.codePointAt(0)!;
				out += cp < 0x20 || cp === 0x7f ? `\\u{${cp.toString(16)}}` : char;
			}
		}
	}
	return `${out}"`;
}
const jsonText = (value: unknown): string => JSON.stringify(value) ?? 'null';
const literal = (value: unknown): string => `jsonValue(${swiftString(jsonText(value))})`;
const swiftKeywords = new Set('associatedtype class deinit enum extension fileprivate func import init inout internal let operator private protocol public static struct subscript typealias var break case continue default defer do else fallthrough for guard if repeat return switch where while as Any catch false is nil rethrows super self Self throw throws true try'.split(' '));
function swiftName(raw: string, style: 'camel' | 'pascal'): string {
	const value = identifier(raw, style);
	return swiftKeywords.has(value) ? `fq_${value}` : value;
}
function typeName(type: TypeRef): string {
	if (typeof type === 'string') return ({ string: 'String', number: 'Double', integer: 'Int', boolean: 'Bool', null: 'Any', any: 'Any' } as const)[type];
	if (type.kind === 'list') return `[${typeName(type.item)}]`;
	if (type.kind === 'map') return `[String: ${typeName(type.value)}]`;
	return swiftName(`Model_${type.modelId}`, 'pascal');
}

const builtinMap: Record<string, string> = {
	'str.contains': 'stringContains', 'str.length': 'stringLength', 'list.length': 'listLength',
	'math.round': 'roundNumber', 'math.abs': 'absNumber', 'json.parse': 'parseJSON', safeGet: 'safeGet', idiv: 'integerDivide',
};
function expr(node: Expr, scope = 'vars'): string {
	switch (node.kind) {
		case 'lit': return literal(node.value);
		case 'var': return `${scope}[${swiftString(node.name)}] ?? NSNull()`;
		case 'field': return `try get(${expr(node.object, scope)}, ${swiftString(node.name)})`;
		case 'index': return `try get(${expr(node.object, scope)}, ${expr(node.index, scope)})`;
		case 'list': return node.items.length ? `[${node.items.map((item) => expr(item, scope)).join(', ')}]` : '[Any]()';
		case 'map': return node.entries.length ? `[${node.entries.map(({ key, value }) => `${swiftString(key)}: ${expr(value, scope)}`).join(', ')}]` : '[String: Any]()';
		case 'unop': return node.op === 'not' ? `(!((try truth(${expr(node.value, scope)}))))` : `(-(try number(${expr(node.value, scope)})))`;
		case 'ternary': return `((try truth(${expr(node.cond, scope)})) ? ${expr(node.then, scope)} : ${expr(node.otherwise, scope)})`;
		case 'lambda': return literal({ $flow_lambda: { params: node.params, body: node.body } });
		case 'call': {
			const fn = builtinMap[node.fn];
			if (!fn) throw Error(`Unsupported Swift builtin: ${node.fn}`);
			return `try ${fn}(${node.args.map((item) => expr(item, scope)).join(', ')})`;
		}
		case 'binop': {
			const a = expr(node.left, scope), b = expr(node.right, scope);
			switch (node.op) {
				case '+': return `try add(${a}, ${b})`;
				case '-': return `((try number(${a})) - (try number(${b})))`;
				case '*': return `((try number(${a})) * (try number(${b})))`;
				case '/': return `((try number(${a})) / (try number(${b})))`;
				case '%': return `((try number(${a})).truncatingRemainder(dividingBy: try number(${b})))`;
				case 'and': return `((try truth(${a})) && (try truth(${b})))`;
				case 'or': return `((try truth(${a})) || (try truth(${b})))`;
				case '??': return `(isNull(${a}) ? ${b} : ${a})`;
				case '==': return `equal(${a}, ${b})`;
				case '!=': return `(!equal(${a}, ${b}))`;
				default: return `(try compare(${a}, ${b})) ${node.op} 0`;
			}
		}
	}
}
function emit(project: EmitProject) {
	const w = new Writer('//', project.commentPolicy, '\t');
	const names = flowNames(project.flows, 'camel');
	let tempIndex = 0;
	w.line('import Foundation');
	w.line('import CoreFoundation');
	w.line();
	for (const model of project.models) {
		w.line(`struct ${swiftName(`Model_${model.id}`, 'pascal')} {`);
		w.block(() => Object.entries(model.fields).forEach(([key, type]) => w.line(`var ${swiftName(key, 'camel')}: ${typeName(type)}`)));
		w.line('}'); w.line();
	}
	w.line(String.raw`typealias Values = [String: Any]
func jsonValue(_ source: String) -> Any { (try? JSONSerialization.jsonObject(with: Data(source.utf8), options: [.fragmentsAllowed])) ?? NSNull() }
func isNull(_ value: Any) -> Bool { value is NSNull }
func number(_ value: Any) throws -> Double {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { throw FlowError(message: "Expected number") }
    return n.doubleValue
}
func truth(_ value: Any) throws -> Bool {
    guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { throw FlowError(message: "Expected boolean") }
    return n.boolValue
}
func equal(_ a: Any, _ b: Any) -> Bool { (a as? NSObject)?.isEqual(b) ?? false }
func compare(_ a: Any, _ b: Any) throws -> Int {
    if let x = a as? String, let y = b as? String { return x < y ? -1 : (x == y ? 0 : 1) }
    let x = try number(a), y = try number(b); return x < y ? -1 : (x == y ? 0 : 1)
}
func add(_ a: Any, _ b: Any) throws -> Any { if let x = a as? String, let y = b as? String { return x + y }; return try number(a) + number(b) }
func get(_ value: Any, _ key: Any) throws -> Any { if let map = value as? Values, let name = key as? String { return map[name] ?? NSNull() }; if let list = value as? [Any] { let i = Int(try number(key)); return i >= 0 && i < list.count ? list[i] : NSNull() }; return NSNull() }
func stringContains(_ a: Any, _ b: Any) -> Bool { (a as? String ?? "").contains(b as? String ?? "") }
func stringLength(_ a: Any) -> Int { (a as? String ?? "").count }
func listLength(_ a: Any) -> Int { (a as? [Any] ?? []).count }
func roundNumber(_ a: Any) throws -> Double { floor(try number(a) + 0.5) }
func absNumber(_ a: Any) throws -> Double { abs(try number(a)) }
func parseJSON(_ a: Any) throws -> Any { guard let text = a as? String, let value = try? JSONSerialization.jsonObject(with: Data(text.utf8), options: [.fragmentsAllowed]) else { throw FlowError(message: "Invalid JSON") }; return value }
func safeGet(_ a: Any, _ b: Any) -> Any { (try? get(a, b)) ?? NSNull() }
func integerDivide(_ a: Any, _ b: Any) throws -> Int { Int(try number(a) / number(b)) }
typealias Host = (String, Values) throws -> Any
func missingHost(_ kind: String, _ request: Values) throws -> Any { throw FlowError(message: "Missing host adapter: \(kind)") }
struct FlowError: Error { let message: String; var localizedDescription: String { message } }
func setPath(_ vars: inout Values, _ root: String, _ path: [Any], _ value: Any) {
    func update(_ target: inout Any, _ path: ArraySlice<Any>, _ value: Any) {
        guard let key = path.first else { target = value; return }
        if var map = target as? Values, let name = key as? String {
            var child: Any = map[name] ?? NSNull(); update(&child, path.dropFirst(), value); map[name] = child; target = map
        } else if var list = target as? [Any], let index = key as? Int, index >= 0, index < list.count {
            var child: Any = list[index]; update(&child, path.dropFirst(), value); list[index] = child; target = list
        }
    }
    var target: Any = vars[root] ?? NSNull(); update(&target, path[...], value); vars[root] = target
}
func entries(_ value: Any) -> [(Any, Any)] { if let items = value as? [Any] { return items.enumerated().map { ($0.offset, $0.element) } }; if let items = value as? Values { return items.keys.sorted().map { ($0, items[$0]!) } }; if let text = value as? String { return text.enumerated().map { ($0.offset, String($0.element)) } }; return [] }
func stringify(_ value: Any) -> String { guard JSONSerialization.isValidJSONObject(value), let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .sortedKeys]), let text = String(data: data, encoding: .utf8) else { return "null" }; return text }`);
	w.line();
	for (const flow of project.flows) {
		const name = names.get(flow.id)!;
		w.description(flow);
		w.line(`func ${name}(_ inputs: Values, _ host: Host = { kind, _ in throw FlowError(message: "Missing host adapter: \\(kind)") }) throws -> Values {`);
		w.block(() => {
			w.line('var vars: Values = [:]');
			w.line(`let allowed: Set<String> = [${flow.inputs.map((x) => swiftString(x.name)).join(', ')}]`);
			w.line('for key in inputs.keys where !allowed.contains(key) { throw FlowError(message: "Unknown input: " + key) }');
			for (const input of flow.inputs) {
				if (!input.optional && !input.default) w.line(`if inputs[${swiftString(input.name)}] == nil { throw FlowError(message: "Required input is missing: ${input.name}") }`);
				w.line(`vars[${swiftString(input.name)}] = inputs[${swiftString(input.name)}] ?? ${input.default ? expr(input.default) : 'NSNull()'}`);
			}
			const body = (items: Statement[]) => items.forEach((node) => w.node(flow.id, node, () => statement(node)));
			const statement = (node: Statement): void => {
				switch (node.kind) {
					case 'let': w.line(`vars[${swiftString(node.name)}] = ${expr(node.init)}`); break;
					case 'assign': {
						const pathFor = (target: Expr): { root: string; path: string[] } => {
							if (target.kind === 'var') return { root: target.name, path: [] };
							if (target.kind === 'field' || target.kind === 'index') {
								const base = pathFor(target.object);
								base.path.push(target.kind === 'field' ? swiftString(target.name) : expr(target.index));
								return base;
							}
							throw Error('Invalid Swift assignment target');
						};
						const path = pathFor(node.target);
						if (!path.path.length) w.line(`vars[${swiftString(path.root)}] = ${expr(node.value)}`);
						else {
							const id = tempIndex++;
							w.line(`let __fq_assign_value_${id} = ${expr(node.value)}`);
							w.line(`setPath(&vars, ${swiftString(path.root)}, [${path.path.join(', ')}], __fq_assign_value_${id})`);
						}
						break;
					}
					case 'exprStmt': w.line(`_ = ${expr(node.expr)}`); break;
					case 'return': {
						if (!flow.outputs.length || !node.value) w.line('return [:]');
						else {
							const id = tempIndex++;
							w.line(`let __fq_return_value_${id} = ${expr(node.value)}`);
							if (flow.outputs.length === 1) w.line(`return [${swiftString(flow.outputs[0]!.name)}: __fq_return_value_${id}]`);
							else w.line(`guard let __fq_return_map_${id} = __fq_return_value_${id} as? Values else { throw FlowError(message: "Multiple outputs require an object") }; return __fq_return_map_${id}`);
						}
						break;
					}
					case 'throw': w.line(`throw FlowError(message: String(describing: ${expr(node.value)}))`); break;
					case 'note': w.comment(node.text); break;
					case 'break': case 'continue': w.line(node.kind); break;
					case 'if': w.line(`if try truth(${expr(node.cond)}) {`); w.block(() => body(node.then)); if (node.else.length) { w.line('} else {'); w.block(() => body(node.else)); } w.line('}'); break;
					case 'switch': {
						const id = tempIndex++;
						w.line(`let __fq_match_${id} = ${expr(node.value)}`);
						if (!node.cases.length && !node.default.length) w.line(`_ = __fq_match_${id}`);
						else if (!node.cases.length) body(node.default);
						else node.cases.forEach((item, index) => {
							w.line(`${index ? '} else if ' : 'if '}equal(__fq_match_${id}, ${expr(item.match)}) {`);
							w.block(() => body(item.body));
						});
						if (node.cases.length && node.default.length) { w.line('} else {'); w.block(() => body(node.default)); w.line('}'); }
						else if (node.cases.length) w.line('}');
						break;
					}
					case 'foreach': w.line(`for (key, item) in entries(${expr(node.collection)}) {`); w.block(() => { w.line(`vars[${swiftString(node.item)}] = item`); if (node.index) w.line(`vars[${swiftString(node.index)}] = key`); body(node.body); }); w.line('}'); break;
					case 'while': w.line(`while try truth(${expr(node.cond)}) {`); w.block(() => body(node.body)); w.line('}'); break;
					case 'doWhile': w.line('repeat {'); w.block(() => body(node.body)); w.line(`} while try truth(${expr(node.cond)})`); break;
					case 'try': {
						w.line('do {');
						w.block(() => {
							if (node.finally.length) {
								w.line('defer {');
								w.block(() => {
									w.line('_ = try? { () throws -> Values in');
									w.block(() => { body(node.finally); w.line('return [:]'); });
									w.line('}()');
								});
								w.line('}');
							}
							body(node.body);
						});
						if (node.catch) {
							w.line('} catch {');
							w.block(() => { w.line(`vars[${swiftString(node.catch!.errorVar)}] = (error as? FlowError)?.message ?? String(describing: error)`); body(node.catch!.body); });
						}
						w.line('}');
						break;
					}
					case 'subflowCall': { const call = `try ${names.get(node.flowId) ?? 'missingSubflow'}([${Object.entries(node.args).map(([k, v]) => `${swiftString(k)}: ${expr(v)}`).join(', ')}], host)`; w.line(node.assignTo ? `vars[${swiftString(node.assignTo)}] = ${call}` : `_ = ${call}`); break; }
					case 'http': case 'file': case 'db': case 'ai': case 'nl': { const req = requestExpr(node); if (req.kind !== 'map') throw Error('Invalid effect request'); const fields = req.entries.map((e) => `${swiftString(e.key)}: ${expr(e.value)}`).join(', '); const call = `try host(${swiftString(node.kind)}, [${fields}])`; w.line(node.assignTo ? `vars[${swiftString(node.assignTo)}] = ${call}` : `_ = ${call}`); break; }
					case 'custom': w.line(node.code); break;
				}
			};
			body(flow.body);
			if (!flow.outputs.length) w.line('return [:]');
		});
		w.line('}'); w.line();
	}
	w.line(`let run: (Values) throws -> Values = { try ${names.get(project.entryFlow)!}($0) }`);
	const manifest = `// swift-tools-version: 5.9\nimport PackageDescription\nlet package = Package(name: "FlowQuantaGenerated", products: [.executable(name: "flowquanta-generated", targets: ["FlowQuantaGenerated"])], targets: [.executableTarget(name: "FlowQuantaGenerated")])\n`;
	const main = project.entryMode === 'cli'
		? 'let source = CommandLine.arguments.dropFirst().first ?? ((try? String(contentsOf: URL(fileURLWithPath: "/dev/stdin"), encoding: .utf8)) ?? "{}")\nlet input = (jsonValue(source) as? Values) ?? [:]\ndo { print(stringify(try run(input))) } catch { FileHandle.standardError.write(Data(String(describing: error).utf8)) }\n'
		: 'let source = (try? String(contentsOf: URL(fileURLWithPath: "/dev/stdin"), encoding: .utf8)) ?? "{}"\nlet input = (jsonValue(source) as? Values) ?? [:]\ndo { print(stringify(try run(input))) } catch { FileHandle.standardError.write(Data(String(describing: error).utf8)) }\n';
	const source = w.file('Sources/FlowQuantaGenerated/main.swift');
	return [{ ...source, content: source.content + '\n' + main }, { path: 'Package.swift', content: manifest }, { path: 'README.md', content: `# FlowQuanta · Swift 5.9+\n\nThis generated package uses the Swift standard library and Foundation only. The default script entry point reads a JSON object from stdin; CLI mode additionally accepts JSON as its first argument. No HTTP framework or HTTP entry mode is claimed. External operations require a host adapter.\n\nBuild/run: \`swift run --package-path .\`\n` }];
}

export const swiftProfile: Profile = {
	target: 'swift',
	metadata: { id: 'swift', displayName: 'Swift 5.9+', version: '0.1.0', fileExtensions: ['.swift'], languageLevel: 'Swift 5.9+', toolchainVersions: { swift: '>=5.9' } },
	capabilities: {
		types: allTypeCapabilities, expressions: allExpressionKinds.filter((kind) => kind !== 'lambda'), statements: allStatementKinds,
		builtins: [...builtinDefinitions.map((item) => item.name)], entryModes: ['script', 'cli'],
		dependencyManagement: { manager: 'Swift Package Manager (standard-library/Foundation only)', manifest: 'Package.swift', installCommand: ['swift', 'build'] },
		testCommands: ['swift test'], formatCommands: ['swift-format lint --strict Sources'], lintCommands: [],
		sandbox: { image: 'swift:5.9', architectures: ['amd64', 'arm64'] }, fieldNameStyle: 'identity',
		semanticNotes: ['The MVP emits Swift 5.9+ script/CLI packages using Swift standard library and Foundation JSONSerialization; it does not provide or claim an HTTP framework.', 'Dynamic Flow values use Any and JSON-compatible Foundation values; lambda expressions are excluded because generated closures are not executable.'],
	},
	builtins: builtinMap,
	typeName,
	emit,
	check: ['swift build --package-path .'],
	usage: { script: 'swift run --package-path .', cli: 'swift run --package-path . -- \'{"key":"value"}\'' },
};
