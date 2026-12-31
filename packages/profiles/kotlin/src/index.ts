import { builtins as builtinDefinitions, type Expr, type Statement, type TypeRef } from '@flowquanta/ir';
import { allExpressionKinds, allStatementKinds, allTypeCapabilities, flowNames, identifier, type EmitProject, type Profile } from '@flowquanta/shared';

const q = (value: unknown) => JSON.stringify(value) ?? "null";
const builtinNames = ['str.contains', 'str.length', 'list.length', 'math.round', 'math.abs', 'safeGet', 'idiv'] as const;
const builtinMap: Record<(typeof builtinNames)[number], string> = {
  'str.contains': 'contains', 'str.length': 'stringLength', 'list.length': 'listLength',
  'math.round': 'roundNumber', 'math.abs': 'absolute', safeGet: 'safeGet', idiv: 'integerDivide',
};

function typeName(type: TypeRef): string {
  if (typeof type !== 'string') return type.kind === 'list' ? `List<${typeName(type.item)}>` : type.kind === 'map' ? `Map<String, ${typeName(type.value)}>` : identifier(`model_${type.modelId}`, 'pascal');
  return ({ string: 'String', number: 'Double', integer: 'Long', boolean: 'Boolean', null: 'Any?', any: 'Any?' } as const)[type];
}
function terminated(items: Statement[]): boolean {
  const last = items.at(-1);
  if (!last) return false;
  if (last.kind === 'return' || last.kind === 'throw') return true;
  if (last.kind === 'if') return terminated(last.then) && terminated(last.else);
  if (last.kind === 'switch') return last.cases.length > 0 && last.cases.every(c => terminated(c.body)) && terminated(last.default);
  return false;
}
function expr(node: Expr, scope = 'vars'): string {
  switch (node.kind) {
    case 'lit': return node.value === undefined ? 'null' : q(node.value);
    case 'var': return `${scope}[${q(node.name)}]`;
    case 'field': return `get(${expr(node.object, scope)}, ${q(node.name)})`;
    case 'index': return `get(${expr(node.object, scope)}, ${expr(node.index, scope)})`;
    case 'list': return `mutableListOf<Any?>(${node.items.map(x => expr(x, scope)).join(', ')})`;
    case 'map': return `linkedMapOf<String, Any?>(${node.entries.map(x => `${q(x.key)} to ${expr(x.value, scope)}`).join(', ')})`;
    case 'unop': return node.op === 'not' ? `(!truth(${expr(node.value, scope)}))` : `(-number(${expr(node.value, scope)}))`;
    case 'ternary': return `(if (truth(${expr(node.cond, scope)})) ${expr(node.then, scope)} else ${expr(node.otherwise, scope)})`;
    case 'lambda': return `({ args: List<Any?> -> val scope = LinkedHashMap(${scope}); ${node.params.map((p, i) => `scope[${q(p)}] = args.getOrNull(${i})`).join('; ')}; ${expr(node.body, 'scope')} })`;
    case 'call': {
      const fn = builtinMap[node.fn as keyof typeof builtinMap];
      if (!fn) throw Error(`Unsupported Kotlin builtin: ${node.fn}`);
      return `${fn}(${node.args.map(x => expr(x, scope)).join(', ')})`;
    }
    case 'binop': {
      const a = expr(node.left, scope), b = expr(node.right, scope);
      if (node.op === '+') return `add(${a}, ${b})`;
      if (node.op === 'and') return `(truth(${a}) && truth(${b}))`;
      if (node.op === 'or') return `(truth(${a}) || truth(${b}))`;
      if (node.op === '??') return `(${a} ?: ${b})`;
      if (node.op === '==') return `(${a} == ${b})`;
      if (node.op === '!=') return `(${a} != ${b})`;
      if (['<', '<=', '>', '>='].includes(node.op)) return `(compare(${a}, ${b}) ${node.op} 0)`;
      if (node.op === '/') return `(number(${a}) / number(${b}))`;
      if (node.op === '%') return `(number(${a}) % number(${b}))`;
      return `(number(${a}) ${node.op} number(${b}))`;
    }
  }
}

const runtime = `
private fun number(v: Any?): Double = (v as? Number)?.toDouble()?.takeIf { it.isFinite() } ?: error("Expected finite number")
private fun truth(v: Any?): Boolean = v as? Boolean ?: error("Expected boolean")
private fun add(a: Any?, b: Any?): Any? = if (a is String && b is String) a + b else number(a) + number(b)
private fun compare(a: Any?, b: Any?): Int = when { a is Number && b is Number -> number(a).compareTo(number(b)); a is String && b is String -> a.compareTo(b); else -> error("Values are not comparable") }
private fun get(v: Any?, k: Any?): Any? = when(v) { is Map<*, *> -> v[k.toString()]; is List<*> -> v[(number(k).toInt())]; is String -> v[(number(k).toInt())].toString(); else -> error("Value is not indexable") }
private fun set(v: Any?, k: Any?, value: Any?) { when(v) { is MutableMap<*, *> -> (v as MutableMap<String, Any?>)[k.toString()] = value; is MutableList<*> -> (v as MutableList<Any?>)[number(k).toInt()] = value; else -> error("Value is not mutable") } }
private fun entries(v: Any?): List<Pair<Any?, Any?>> = when(v) { is Map<*, *> -> v.entries.map { it.key to it.value }; is Iterable<*> -> v.mapIndexed { i, item -> i.toLong() to item }; is String -> v.mapIndexed { i, item -> i.toLong() to item.toString() }; else -> error("foreach expects list, map or string") }
private fun contains(v: Any?, p: Any?) = (v as String).contains(p as String)
private fun stringLength(v: Any?) = (v as String).codePointCount(0, v.length).toLong()
private fun listLength(v: Any?) = (v as List<*>).size.toLong()
private fun roundNumber(v: Any?) = kotlin.math.floor(number(v) + 0.5).toLong()
private fun absolute(v: Any?) = kotlin.math.abs(number(v))
private fun safeGet(v: Any?, k: Any?) = runCatching { get(v, k) }.getOrNull()
private fun integerDivide(a: Any?, b: Any?): Long { val x = number(a); val y = number(b); require(x % 1.0 == 0.0 && y % 1.0 == 0.0 && y != 0.0); return (x / y).toLong() }
private fun outputs(keys: List<String>, value: Any?): Map<String, Any?> = if (keys.size <= 1) if (keys.isEmpty()) emptyMap() else mapOf(keys[0] to value) else (value as? Map<String, Any?>)?.let { m -> keys.associateWith { key -> require(m.containsKey(key)) { "Missing output: $key" }; m[key] } } ?: error("Multiple outputs require a map")
private fun missingHost(kind: String): Any? = error("Missing host: $kind")
`;

function emit(project: EmitProject) {
  const names = flowNames(project.flows, 'camel');
  const lines = ['import kotlin.system.exitProcess', 'import java.util.LinkedHashMap', '', 'object Main {', runtime];
  for (const flow of project.flows) {
    const method = names.get(flow.id)!;
    lines.push(`fun ${method}(inputs: Map<String, Any?>): Map<String, Any?> {`, '  val vars = LinkedHashMap<String, Any?>()');
    const allowed = flow.inputs.map(x => x.name);
    lines.push(`  require(inputs.keys.all { it in setOf(${allowed.map(q).join(', ')}) }) { "Unknown input" }`);
    for (const p of flow.inputs) {
      const fallback = p.default !== undefined ? expr(p.default) : p.optional ? 'null' : `error("Missing input: ${p.name}")`;
      lines.push(`  vars[${q(p.name)}] = if (inputs.containsKey(${q(p.name)})) inputs[${q(p.name)}] else ${fallback}`);
    }
    const body = (items: Statement[], pad = '  '): void => {
      for (const s of items) {
        switch (s.kind) {
          case 'let': lines.push(`${pad}vars[${q(s.name)}] = ${expr(s.init)}`); break;
          case 'assign': {
            if (s.target.kind === 'var') lines.push(`${pad}vars[${q(s.target.name)}] = ${expr(s.value)}`);
            else if (s.target.kind === 'field') lines.push(`${pad}set(${expr(s.target.object)}, ${q(s.target.name)}, ${expr(s.value)})`);
            else if (s.target.kind === 'index') lines.push(`${pad}set(${expr(s.target.object)}, ${expr(s.target.index)}, ${expr(s.value)})`);
            else throw Error('Invalid assignment target');
            break;
          }
          case 'exprStmt': lines.push(`${pad}${expr(s.expr)}`); break;
          case 'return': lines.push(`${pad}return outputs(listOf(${flow.outputs.map(x => q(x.name)).join(', ')}), ${s.value ? expr(s.value) : 'null'})`); break;
          case 'throw': lines.push(`${pad}error(${expr(s.value)}.toString())`); break;
          case 'note': lines.push(`${pad}// ${s.text.replace(/[\r\n]/g, ' ')}`); break;
          case 'break': case 'continue': lines.push(`${pad}${s.kind}`); break;
          case 'if': lines.push(`${pad}if (truth(${expr(s.cond)})) {`); body(s.then, pad + '  '); if (s.else.length) { lines.push(`${pad}} else {`); body(s.else, pad + '  '); } lines.push(`${pad}}`); break;
          case 'while': lines.push(`${pad}while (truth(${expr(s.cond)})) {`); body(s.body, pad + '  '); lines.push(`${pad}}`); break;
          case 'doWhile': lines.push(`${pad}do {`); body(s.body, pad + '  '); lines.push(`${pad}} while (truth(${expr(s.cond)}))`); break;
          case 'foreach': lines.push(`${pad}for ((key, item) in entries(${expr(s.collection)})) {`, `${pad}  vars[${q(s.item)}] = item`); if (s.index) lines.push(`${pad}  vars[${q(s.index)}] = key`); body(s.body, pad + '  '); lines.push(`${pad}}`); break;
          case 'switch': {
            if (!s.cases.length) body(s.default, pad);
            else {
              for (const [i, c] of s.cases.entries()) { lines.push(`${pad}${i ? 'else ' : ''}if (${expr(s.value)} == ${expr(c.match)}) {`); body(c.body, pad + '  '); lines.push(`${pad}}`); }
              if (s.default.length) { lines.push(`${pad}else {`); body(s.default, pad + '  '); lines.push(`${pad}}`); }
            }
            break;
          }
          case 'try': lines.push(`${pad}try {`); body(s.body, pad + '  '); if (s.catch) { lines.push(`${pad}} catch (e: Exception) {`, `${pad}  vars[${q(s.catch.errorVar)}] = e.message`); body(s.catch.body, pad + '  '); } if (s.finally.length) { lines.push(`${pad}} finally {`); body(s.finally, pad + '  '); } lines.push(`${pad}}`); break;
          case 'subflowCall': lines.push(`${pad}${s.assignTo ? `vars[${q(s.assignTo)}] = ` : ''}${names.get(s.flowId)}(mapOf(${Object.entries(s.args).map(([k,v]) => `${q(k)} to ${expr(v)}`).join(', ')}))`); break;
          case 'http': case 'file': case 'db': case 'ai': case 'nl': throw Error(`Unsupported Kotlin statement: ${s.kind}; no host adapter is available`);
          case 'custom': lines.push(`${pad}${s.code}`); break;
        }
      }
    };
    body(flow.body);
    if (!flow.outputs.length) lines.push('  return emptyMap()');
    else if (!terminated(flow.body)) lines.push('  error("Missing return")');
    lines.push('}', '');
  }
  lines.push(`@JvmStatic fun main(args: Array<String>) {`, `  if (args.isNotEmpty()) error("JSON decoding is not provided by the standard-library-only template")`, `  println(${names.get(project.entryFlow)}(emptyMap()))`, '}');
  lines.push('}', '');
  const gradle = `plugins { kotlin("jvm") version "2.0.21"; application }\nrepositories { mavenCentral() }\nkotlin { jvmToolchain(17) }\napplication { mainClass.set("Main") }\n`;
  const readme = `# FlowQuanta Kotlin / ${project.entryMode}\n\nKotlin 2.0.21 targeting JVM 17; generated code uses only Kotlin/JDK standard libraries. The script entry point runs no-input flows. HTTP, CLI JSON decoding, json.parse, and external-effect statements are not supported by this template.\n\nRun with Gradle: \`./gradlew run\` (add the Gradle wrapper from a trusted local Gradle installation).\n`;
  return [{ path: 'src/main/kotlin/Main.kt', content: lines.join('\n') }, { path: 'build.gradle.kts', content: gradle }, { path: 'settings.gradle.kts', content: 'rootProject.name = "flowquanta-generated"\n' }, { path: 'README.md', content: readme }];
}

export const kotlinProfile: Profile = {
  target: 'kotlin',
  metadata: { id: 'kotlin', displayName: 'Kotlin/JVM', version: '0.1.0', fileExtensions: ['.kt', '.kts'], languageLevel: '2.0', toolchainVersions: { kotlin: '2.0.21', jvm: '17', gradle: '8.10' } },
  capabilities: { types: allTypeCapabilities, expressions: allExpressionKinds, statements: allStatementKinds.filter(kind => !['http', 'file', 'db', 'ai', 'nl'].includes(kind)), builtins: [...builtinNames], entryModes: ['script'], dependencyManagement: { manager: 'Gradle Kotlin DSL', manifest: 'build.gradle.kts', installCommand: ['gradle', 'build'] }, testCommands: ['gradle test'], formatCommands: [], lintCommands: [], sandbox: { image: 'eclipse-temurin:17-jdk', architectures: ['amd64', 'arm64'] }, fieldNameStyle: 'identity', semanticNotes: ['json.parse is unsupported and excluded from builtins; Kotlin/JVM standard library has no JSON parser.', 'External-effect statements (http, file, db, ai, nl) are unsupported and excluded because no host adapter is generated.'] },
  builtins: Object.fromEntries(builtinDefinitions.filter(item => item.name !== 'json.parse').map(item => [item.name, builtinMap[item.name as keyof typeof builtinMap] ?? item.name])), typeName, emit, check: ['gradle build'], usage: { script: 'gradle run (no-input flows only)' },
};
