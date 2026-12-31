import type { Expr, Statement, TypeRef } from '@flowquanta/ir';
import {
	Writer,
	flowNames,
	identifier,
	allExpressionKinds,
	allStatementKinds,
	allTypeCapabilities,
	type Profile,
	type EmitProject,
} from '@flowquanta/shared';

const q = (value: unknown) => JSON.stringify(value) ?? 'null';
const variable = (name: string, scope = 'vars') => `${scope}[${q(name)}]`;
const builtins: Record<string, string> = {
	'str.contains': 'Text($0).Contains(Text($1), StringComparison.Ordinal)',
	'str.length': 'Text($0).EnumerateRunes().Count()',
	'list.length': 'ListValue($0).Count',
	'math.round': 'Math.Floor(Number($0) + 0.5d)',
	'math.abs': 'Math.Abs(Number($0))',
	'json.parse': 'ParseValue(Text($0))',
	safeGet: 'SafeGet($0, Text($1))',
	idiv: 'Divide($0, $1, "idiv")',
};

function modelName(modelId: string): string {
	return `Model_${identifier('model_' + modelId, 'pascal')}`;
}

function typeName(type: TypeRef): string {
	if (typeof type === 'string')
		return {
			string: 'string',
			integer: 'long',
			number: 'double',
			boolean: 'bool',
			null: 'object?',
			any: 'object?',
		}[type];
	if (type.kind === 'list') return `List<${typeName(type.item)}>`;
	if (type.kind === 'map') return `Dictionary<string, ${typeName(type.value)}>`;
	return modelName(type.modelId);
}

function expr(value: Expr, scope = 'vars'): string {
	switch (value.kind) {
		case 'lit':
			return `ParseValue(${q(JSON.stringify(value.value))})`;
		case 'var':
			return variable(value.name, scope);
		case 'field':
			return `Get(${expr(value.object, scope)}, ${q(value.name)})`;
		case 'index':
			return `Get(${expr(value.object, scope)}, ${expr(value.index, scope)})`;
		case 'list':
			return `new List<object?> { ${value.items.map((item) => expr(item, scope)).join(', ')} }`;
		case 'map':
			return `new Dictionary<string, object?> { ${value.entries.map(({ key, value: item }) => `[${q(key)}] = ${expr(item, scope)}`).join(', ')} }`;
		case 'unop':
			return value.op === 'not'
				? `(!Truth(${expr(value.value, scope)}))`
				: `(-Number(${expr(value.value, scope)}))`;
		case 'ternary':
			return `(Truth(${expr(value.cond, scope)}) ? ${expr(value.then, scope)} : ${expr(value.otherwise, scope)})`;
		case 'lambda': {
			const bindings = value.params
				.map((name, index) => `local[${q(name)}] = args.ElementAtOrDefault(${index});`)
				.join(' ');
			return `new Func<object?[], object?>(args => { var local = new Dictionary<string, object?>(${scope}); ${bindings} return ${expr(value.body, 'local')}; })`;
		}
		case 'call':
			return builtins[value.fn]!.replace(/\$(\d+)/g, (_, index: string) =>
				expr(value.args[Number(index)]!, scope),
			);
		case 'binop': {
			const left = expr(value.left, scope);
			const right = expr(value.right, scope);
			switch (value.op) {
				case 'and':
					return `(Truth(${left}) && Truth(${right}))`;
				case 'or':
					return `(Truth(${left}) || Truth(${right}))`;
				case '??':
					return `Coalesce(${left}, ${right})`;
				case '+':
					return `Add(${left}, ${right})`;
				case '-':
				case '*':
					return `(Number(${left}) ${value.op} Number(${right}))`;
				case '/':
				case '%':
					return `Divide(${left}, ${right}, ${q(value.op)})`;
				case '==':
					return `Equal(${left}, ${right})`;
				case '!=':
					return `(!Equal(${left}, ${right}))`;
				default:
					return `(Compare(${left}, ${right}) ${value.op} 0)`;
			}
		}
	}
}

function dictionary(
	fields: Record<string, Expr | undefined>,
	rawFields: Record<string, string> = {},
): string {
	return `new Dictionary<string, object?> { ${[
		...Object.entries(fields).flatMap(([key, value]) =>
			value ? [`[${q(key)}] = ${expr(value)}`] : [],
		),
		...Object.entries(rawFields).map(([key, value]) => `[${q(key)}] = ${value}`),
	].join(', ')} }`;
}

function emit(project: EmitProject) {
	const writer = new Writer('//', project.commentPolicy, '\t');
	const names = flowNames(project.flows, 'pascal');
	const http = project.entryMode === 'http';
	writer.line(
		[
			'using System;',
			'using System.Collections.Generic;',
			'using System.Globalization;',
			'using System.Linq;',
			'using System.Text;',
			'using System.Text.Json;',
			'using System.Text.Json.Serialization;',
			'using System.Text.RegularExpressions;',
			'using System.Text.Unicode;',
			'using System.Threading.Tasks;',
			...(http ? ['using Microsoft.AspNetCore.Builder;', 'using Microsoft.AspNetCore.Http;'] : []),
		].join('\n'),
	);
	writer.line();
	for (const model of project.models) {
		writer.line(`public sealed class ${modelName(model.id)}`);
		writer.line('{');
		writer.block(() => {
			for (const [key, type] of Object.entries(model.fields))
				writer.line(
					`public ${typeName(type)} ${identifier(key, 'pascal')} { get; set; } = default!;`,
				);
		});
		writer.line('}');
	}
	writer.line('internal static class Program');
	writer.line('{');
	writer.block(() => {
		writer.line(
			'private delegate object? HostAdapter(string kind, Dictionary<string, object?> request);',
		);
		writer.line(
			'private sealed class ReturnSignal(Dictionary<string, object?> value) : Exception { public Dictionary<string, object?> Value { get; } = value; }',
		);
		writer.line('private sealed class BreakSignal : Exception { }');
		writer.line('private sealed class ContinueSignal : Exception { }');
		writer.line();
		for (const flow of project.flows) {
			const flowName = `Flow_${names.get(flow.id)!}`;
			writer.description(flow);
			writer.line(
				`private static Dictionary<string, object?> ${flowName}(Dictionary<string, object?> inputs, HostAdapter host)`,
			);
			writer.line('{');
			writer.block(() => {
				writer.line('var vars = new Dictionary<string, object?>(StringComparer.Ordinal);');
				writer.line(
					`var allowed = new HashSet<string>(${q(flow.inputs.map((input) => input.name))}, StringComparer.Ordinal);`,
				);
				writer.line(
					'foreach (var key in inputs.Keys) if (!allowed.Contains(key)) throw new ArgumentException("Unknown input: " + key);',
				);
				for (const [index, input] of flow.inputs.entries()) {
					const key = q(input.name);
					const local = `inputValue${index}`;
					if (!input.optional && !input.default)
						writer.line(
							`if (!inputs.ContainsKey(${key})) throw new ArgumentException("Required input is missing: " + ${key});`,
						);
					writer.line(
						`${variable(input.name)} = inputs.TryGetValue(${key}, out var ${local}) ? ${local} : ${input.default ? expr(input.default) : 'null'};`,
					);
				}
				writer.line('try');
				writer.line('{');
				writer.block(() =>
					body(
						flow.body,
						writer,
						flow.id,
						names,
						flow.outputs.map((output) => output.name),
					),
				);
				writer.line('}');
				writer.line('catch (ReturnSignal signal) { return signal.Value; }');
				if (flow.outputs.length)
					writer.line('throw new InvalidOperationException("Missing return from Flow.");');
				else writer.line('return new Dictionary<string, object?>();');
			});
			writer.line('}');
			writer.line();
		}
		writer.line(
			'private static object? MissingHost(string kind, Dictionary<string, object?> request) => throw new InvalidOperationException("Missing host adapter: " + kind);',
		);
		writer.line();
		writer.line('private static Dictionary<string, object?> Outputs(string[] keys, object? value)');
		writer.line('{');
		writer.block(() => {
			writer.line('if (keys.Length == 0) return new Dictionary<string, object?>();');
			writer.line(
				'if (keys.Length == 1) return new Dictionary<string, object?> { [keys[0]] = value };',
			);
			writer.line(
				'if (value is not Dictionary<string, object?> values || keys.Any(key => !values.ContainsKey(key))) throw new InvalidOperationException("A multi-output Flow must return an object containing each declared output.");',
			);
			writer.line(
				'return keys.ToDictionary(key => key, key => values[key], StringComparer.Ordinal);',
			);
		});
		writer.line('}');
		writer.line();
		writer.line(
			'private static object? ParseValue(string json) => ConvertJson(JsonSerializer.Deserialize<JsonElement>(json));',
		);
		writer.line(
			'private static object? ConvertJson(JsonElement element) => element.ValueKind switch',
		);
		writer.line('{');
		writer.block(() => {
			writer.line(
				'JsonValueKind.Object => element.EnumerateObject().ToDictionary(item => item.Name, item => ConvertJson(item.Value), StringComparer.Ordinal),',
			);
			writer.line('JsonValueKind.Array => element.EnumerateArray().Select(ConvertJson).ToList(),');
			writer.line('JsonValueKind.String => element.GetString(),');
			writer.line(
				'JsonValueKind.Number => element.TryGetInt64(out var integer) ? integer : element.GetDouble(),',
			);
			writer.line('JsonValueKind.True => true,');
			writer.line('JsonValueKind.False => false,');
			writer.line('JsonValueKind.Null or JsonValueKind.Undefined => null,');
			writer.line('_ => throw new FormatException("Unsupported JSON value."),');
		});
		writer.line('};');
		writer.line(
			'private static Dictionary<string, object?> ParseInput(string json) => ParseValue(string.IsNullOrWhiteSpace(json) ? "{}" : json) as Dictionary<string, object?> ?? throw new FormatException("Input must be a JSON object.");',
		);
		writer.line(
			'private static string Text(object? value) => value as string ?? throw new InvalidOperationException("Expected string.");',
		);
		writer.line(
			'private static double Number(object? value) => value switch { long n => n, int n => n, double n when double.IsFinite(n) => n, decimal n => (double)n, _ => throw new InvalidOperationException("Expected finite number.") };',
		);
		writer.line(
			'private static bool Truth(object? value) => value is bool result ? result : throw new InvalidOperationException("Expected boolean.");',
		);
		writer.line('private static object? Coalesce(object? left, object? right) => left ?? right;');
		writer.line(
			'private static object Add(object? left, object? right) => left is string a && right is string b ? a + b : Number(left) + Number(right);',
		);
		writer.line('private static object Divide(object? left, object? right, string op)');
		writer.line('{');
		writer.block(() => {
			writer.line('var a = Number(left); var b = Number(right);');
			writer.line(
				'if (op == "idiv" && (a % 1 != 0 || b % 1 != 0)) throw new InvalidOperationException("Expected integer operands.");',
			);
			writer.line('if (b == 0) throw new DivideByZeroException();');
			writer.line('return op == "/" ? a / b : op == "%" ? a % b : Math.Truncate(a / b);');
		});
		writer.line('}');
		writer.line('private static object? Get(object? value, object? key)');
		writer.line('{');
		writer.block(() => {
			writer.line(
				'if (value is null) throw new InvalidOperationException("Cannot read a field or index from null.");',
			);
			writer.line(
				'if (value is Dictionary<string, object?> map && key is string name) return map.TryGetValue(name, out var item) ? item : null;',
			);
			writer.line(
				'if (value is IList<object?> list && key is not null) { var index = checked((int)Number(key)); return index >= 0 && index < list.Count ? list[index] : throw new IndexOutOfRangeException(); }',
			);
			writer.line(
				'if (value is string text && key is string field && field == "length") return (long)text.EnumerateRunes().Count();',
			);
			writer.line(
				'if (value is string textValue && key is not null) { var runes = textValue.EnumerateRunes().ToList(); var index = checked((int)Number(key)); return index >= 0 && index < runes.Count ? runes[index].ToString() : throw new IndexOutOfRangeException(); }',
			);
			writer.line('throw new InvalidOperationException("Expected an object, list or string.");');
		});
		writer.line('}');
		writer.line('private static void Set(object? target, object? key, object? value)');
		writer.line('{');
		writer.block(() => {
			writer.line(
				'if (target is Dictionary<string, object?> map && key is string name) { map[name] = value; return; }',
			);
			writer.line(
				'if (target is IList<object?> list && key is not null) { var index = checked((int)Number(key)); if (index < 0 || index >= list.Count) throw new IndexOutOfRangeException(); list[index] = value; return; }',
			);
			writer.line('throw new InvalidOperationException("Invalid assignment target.");');
		});
		writer.line('}');
		writer.line(
			'private static object? SafeGet(object? value, string key) { try { return Get(value, key); } catch (Exception) { return null; } }',
		);
		writer.line(
			'private static List<object?> ListValue(object? value) => value as List<object?> ?? throw new InvalidOperationException("Expected list.");',
		);
		writer.line(
			'private static IEnumerable<KeyValuePair<object?, object?>> Entries(object? value)',
		);
		writer.line('{');
		writer.block(() => {
			writer.line(
				'if (value is Dictionary<string, object?> map) return map.Select(pair => new KeyValuePair<object?, object?>(pair.Key, pair.Value));',
			);
			writer.line(
				'if (value is IList<object?> list) return list.Select((item, index) => new KeyValuePair<object?, object?>((long)index, item));',
			);
			writer.line(
				'if (value is string text) return text.EnumerateRunes().Select((rune, index) => new KeyValuePair<object?, object?>((long)index, rune.ToString()));',
			);
			writer.line('throw new InvalidOperationException("foreach expects a list, map or string.");');
		});
		writer.line('}');
		writer.line('private static bool Equal(object? left, object? right)');
		writer.line('{');
		writer.block(() => {
			writer.line('if (ReferenceEquals(left, right)) return true;');
			writer.line('if (left is null || right is null) return false;');
			writer.line(
				'if (left is bool || right is bool) return left is bool a && right is bool b && a == b;',
			);
			writer.line(
				'if (left is string || right is string) return left is string a && right is string b && StringComparer.Ordinal.Equals(a, b);',
			);
			writer.line(
				'if (left is Dictionary<string, object?> x && right is Dictionary<string, object?> y) return x.Count == y.Count && x.All(pair => y.TryGetValue(pair.Key, out var item) && Equal(pair.Value, item));',
			);
			writer.line(
				'if (left is IList<object?> first && right is IList<object?> second) return first.Count == second.Count && first.Select((item, index) => Equal(item, second[index])).All(ok => ok);',
			);
			writer.line(
				'try { return Number(left) == Number(right); } catch (InvalidOperationException) { return false; }',
			);
		});
		writer.line('}');
		writer.line(
			'private static int Compare(object? left, object? right) => left is string a && right is string b ? StringComparer.Ordinal.Compare(a, b) : Number(left).CompareTo(Number(right));',
		);
		writer.line(
			'private static object? Unwrap(Dictionary<string, object?> value) => value.Count == 1 ? value.Values.First() : value;',
		);
		writer.line(
			'private static void Merge(Dictionary<string, object?> target, object? value) { if (value is not Dictionary<string, object?> fields) return; foreach (var item in fields) target[item.Key] = item.Value; }',
		);
		writer.line();
		if (http) {
			writer.line('public static async Task Main(string[] args)');
			writer.line('{');
			writer.block(() => {
				writer.line('var app = WebApplication.Create(args);');
				writer.line('app.MapPost("/run", async (HttpRequest request) =>');
				writer.line('{');
				writer.block(() => {
					writer.line(
						'try { using var reader = new System.IO.StreamReader(request.Body); var input = ParseInput(await reader.ReadToEndAsync()); return Results.Json(Flow_' +
							names.get(project.entryFlow)! +
							'(input, MissingHost)); }',
					);
					writer.line(
						'catch (Exception error) { return Results.BadRequest(new { error = error.Message }); }',
					);
				});
				writer.line('});');
				writer.line('app.Run("http://127.0.0.1:8000");');
			});
			writer.line('}');
		} else {
			writer.line('public static async Task Main(string[] args)');
			writer.line('{');
			writer.block(() => {
				writer.line(
					`var inputText = ${project.entryMode === 'cli' ? 'args.Length > 0 ? args[0] : ' : ''}await Console.In.ReadToEndAsync();`,
				);
				writer.line(
					`var result = Flow_${names.get(project.entryFlow)!}(ParseInput(inputText), MissingHost);`,
				);
				writer.line('Console.WriteLine(JsonSerializer.Serialize(result));');
			});
			writer.line('}');
		}
	});
	writer.line('}');
	const projectFile = `<Project Sdk="${http ? 'Microsoft.NET.Sdk.Web' : 'Microsoft.NET.Sdk'}">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n    <LangVersion>12.0</LangVersion>\n  </PropertyGroup>\n</Project>\n`;
	return [writer.file('Program.cs'), { path: 'GeneratedFlow.csproj', content: projectFile }];
}

function body(
	nodes: Statement[],
	writer: Writer,
	flowId: string,
	names: Map<string, string>,
	outputNames: string[],
): void {
	for (const node of nodes)
		writer.node(flowId, node, () => {
			const inner = (items: Statement[]) =>
				writer.block(() => body(items, writer, flowId, names, outputNames));
			switch (node.kind) {
				case 'let':
					writer.line(`${variable(node.name)} = ${expr(node.init)};`);
					break;
				case 'assign':
					if (node.target.kind === 'var')
						writer.line(`${variable(node.target.name)} = ${expr(node.value)};`);
					else if (node.target.kind === 'field' || node.target.kind === 'index')
						writer.line(
							`Set(${expr(node.target.object)}, ${node.target.kind === 'field' ? q(node.target.name) : expr(node.target.index)}, ${expr(node.value)});`,
						);
					else throw Error('Invalid assignment');
					break;
				case 'exprStmt':
					writer.line(`_ = ${expr(node.expr)};`);
					break;
				case 'return':
					writer.line(
						`throw new ReturnSignal(Outputs(${q(outputNames)}, ${node.value ? expr(node.value) : 'null'}));`,
					);
					break;
				case 'throw':
					writer.line(
						`throw new InvalidOperationException(Convert.ToString(${expr(node.value)}, CultureInfo.InvariantCulture));`,
					);
					break;
				case 'note':
					writer.comment(node.text);
					break;
				case 'break':
					writer.line('throw new BreakSignal();');
					break;
				case 'continue':
					writer.line('throw new ContinueSignal();');
					break;
				case 'if':
					writer.line(`if (Truth(${expr(node.cond)}))`);
					writer.line('{');
					inner(node.then);
					writer.line('}');
					if (node.else.length) {
						writer.line('else');
						writer.line('{');
						inner(node.else);
						writer.line('}');
					}
					break;
				case 'switch':
					writer.line('{');
					writer.block(() => {
						writer.line(`var match = ${expr(node.value)};`);
						node.cases.forEach((item, index) => {
							writer.line(`${index ? 'else ' : ''}if (Equal(match, ${expr(item.match)}))`);
							writer.line('{');
							inner(item.body);
							writer.line('}');
						});
						if (node.default.length) {
							writer.line(node.cases.length ? 'else' : 'if (true)');
							writer.line('{');
							inner(node.default);
							writer.line('}');
						}
					});
					writer.line('}');
					break;
				case 'foreach':
					writer.line(`foreach (var entry in Entries(${expr(node.collection)}))`);
					writer.line('{');
					writer.block(() => {
						writer.line(`${variable(node.item)} = entry.Value;`);
						if (node.index) writer.line(`${variable(node.index)} = entry.Key;`);
						writer.line('try');
						writer.line('{');
						inner(node.body);
						writer.line('}');
						writer.line('catch (ContinueSignal) { }');
						writer.line('catch (BreakSignal) { break; }');
					});
					writer.line('}');
					break;
				case 'while':
				case 'doWhile':
					writer.line(node.kind === 'while' ? `while (Truth(${expr(node.cond)}))` : 'do');
					writer.line('{');
					writer.block(() => {
						writer.line('try');
						writer.line('{');
						inner(node.body);
						writer.line('}');
						writer.line('catch (ContinueSignal) { }');
						writer.line('catch (BreakSignal) { break; }');
					});
					writer.line(node.kind === 'while' ? '}' : `} while (Truth(${expr(node.cond)}));`);
					break;
				case 'try':
					if (!node.catch && !node.finally.length) {
						inner(node.body);
						break;
					}
					writer.line('try');
					writer.line('{');
					inner(node.body);
					writer.line('}');
					if (node.catch) {
						writer.line('catch (ReturnSignal) { throw; }');
						writer.line('catch (BreakSignal) { throw; }');
						writer.line('catch (ContinueSignal) { throw; }');
						writer.line('catch (Exception error)');
						writer.line('{');
						writer.block(() => {
							writer.line(`${variable(node.catch!.errorVar)} = error.Message;`);
							body(node.catch!.body, writer, flowId, names, outputNames);
						});
						writer.line('}');
					}
					if (node.finally.length) {
						writer.line('finally');
						writer.line('{');
						inner(node.finally);
						writer.line('}');
					}
					break;
				case 'subflowCall': {
					const target = `Flow_${names.get(node.flowId) ?? 'MissingSubflow'}`;
					writer.line(
						`${node.assignTo ? variable(node.assignTo) + ' = ' : '_ = '}Unwrap(${target}(${dictionary(node.args)}, host));`,
					);
					break;
				}
				case 'http':
					writer.line(
						`${node.assignTo ? variable(node.assignTo) + ' = ' : '_ = '}host("http", ${dictionary({ method: { kind: 'lit', type: 'string', value: node.method }, url: node.url, headers: node.headers ? { kind: 'map', entries: Object.entries(node.headers).map(([key, value]) => ({ key, value })) } : undefined, body: node.body, timeoutMs: node.timeoutMs ? { kind: 'lit', type: 'number', value: node.timeoutMs } : undefined })});`,
					);
					break;
				case 'file':
					writer.line(
						`${node.assignTo ? variable(node.assignTo) + ' = ' : '_ = '}host("file", ${dictionary({ op: { kind: 'lit', type: 'string', value: node.op }, path: node.path, encoding: node.encoding ? { kind: 'lit', type: 'string', value: node.encoding } : undefined, content: node.content })});`,
					);
					break;
				case 'db':
					writer.line(
						`${node.assignTo ? variable(node.assignTo) + ' = ' : '_ = '}host("db", ${dictionary({ connection: { kind: 'lit', type: 'string', value: node.connection }, query: node.query, params: node.params ? { kind: 'list', items: node.params } : undefined })});`,
					);
					break;
				case 'ai':
					writer.line(
						`${node.assignTo ? variable(node.assignTo) + ' = ' : '_ = '}host("ai", ${dictionary({ prompt: node.prompt, model: node.model ? { kind: 'lit', type: 'string', value: node.model } : undefined }, node.schema === undefined ? {} : { schema: `ParseValue(${q(JSON.stringify(node.schema))})` })});`,
					);
					break;
				case 'nl': {
					const fields = Object.fromEntries(
						Object.keys(node.inputTypes).map((key) => [key, { kind: 'var', name: key } as Expr]),
					);
					const result = `host("nl", ${dictionary({ intent: { kind: 'lit', type: 'string', value: node.intent }, inputs: { kind: 'map', entries: Object.entries(fields).map(([key, value]) => ({ key, value })) } })})`;
					writer.line(
						node.assignTo ? `${variable(node.assignTo)} = ${result};` : `Merge(vars, ${result});`,
					);
					break;
				}
				case 'custom':
					writer.line(node.code);
					break;
			}
		});
}

export const csharpProfile: Profile = {
	target: 'csharp',
	metadata: {
		id: 'csharp',
		displayName: 'C# / .NET 8',
		version: '0.1.0',
		fileExtensions: ['.cs'],
		languageLevel: 'C# 12',
		webFramework: 'ASP.NET Core Minimal API',
		toolchainVersions: { dotnet: '8.0' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds,
		statements: allStatementKinds,
		builtins: Object.keys(builtins),
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'dotnet',
			manifest: 'GeneratedFlow.csproj',
			installCommand: ['dotnet', 'restore'],
		},
		testCommands: ['dotnet test'],
		formatCommands: ['dotnet format'],
		lintCommands: [],
		sandbox: { image: 'mcr.microsoft.com/dotnet/sdk:8.0', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'pascal',
	},
	builtins,
	typeName,
	emit,
	check: ['dotnet build', 'dotnet test'],
	usage: {
		script: 'dotnet run',
		cli: 'dotnet run',
		http: 'dotnet run',
	},
};
