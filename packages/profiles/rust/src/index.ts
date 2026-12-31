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

function rustString(value: string): string {
	let out = '"';
	for (const char of value) {
		const code = char.codePointAt(0)!;
		switch (char) {
			case '"':
				out += '\\"';
				break;
			case '\\':
				out += '\\\\';
				break;
			case '\n':
				out += '\\n';
				break;
			case '\r':
				out += '\\r';
				break;
			case '\t':
				out += '\\t';
				break;
			case '\0':
				out += '\\0';
				break;
			default:
				out += code < 0x20 || code === 0x7f ? `\\u{${code.toString(16)}}` : char;
		}
	}
	return `${out}"`;
}
const jsonText = (value: unknown): string => JSON.stringify(value) ?? 'null';
const literal = (value: unknown): string => `parse_literal(${rustString(jsonText(value))})`;
const rustKeywords = new Set([
	'as',
	'async',
	'await',
	'break',
	'const',
	'continue',
	'crate',
	'dyn',
	'else',
	'enum',
	'extern',
	'false',
	'fn',
	'for',
	'gen',
	'if',
	'impl',
	'in',
	'let',
	'loop',
	'match',
	'mod',
	'move',
	'mut',
	'pub',
	'ref',
	'return',
	'self',
	'Self',
	'static',
	'struct',
	'super',
	'trait',
	'true',
	'type',
	'unsafe',
	'use',
	'where',
	'while',
	'abstract',
	'become',
	'box',
	'do',
	'final',
	'macro',
	'override',
	'priv',
	'typeof',
	'unsized',
	'virtual',
	'yield',
	'try',
]);

function rustName(raw: string, style: 'snake' | 'camel' | 'pascal'): string {
	const value = identifier(raw, style);
	return rustKeywords.has(value) ? `fq_${value}` : value;
}

function modelTypeName(modelId: string): string {
	let hash = 0x811c9dc5;
	for (const char of modelId) {
		hash ^= char.codePointAt(0)!;
		hash = Math.imul(hash, 0x01000193);
	}
	return `Model${rustName(modelId, 'pascal')}_${(hash >>> 0).toString(16)}`;
}

function typeName(type: TypeRef): string {
	if (typeof type === 'string')
		return {
			string: 'String',
			number: 'f64',
			integer: 'i64',
			boolean: 'bool',
			null: 'Value',
			any: 'Value',
		}[type];
	if (type.kind === 'list') return `Vec<${typeName(type.item)}>`;
	if (type.kind === 'map') return `std::collections::BTreeMap<String, ${typeName(type.value)}>`;
	return `Box<${modelTypeName(type.modelId)}>`;
}

const builtinMap: Record<string, string> = {
	'str.contains': 'string_contains',
	'str.length': 'string_length',
	'list.length': 'list_length',
	'math.round': 'round_number',
	'math.abs': 'absolute',
	'json.parse': 'parse_json_builtin',
	safeGet: 'safe_get',
	idiv: 'integer_divide',
};

function expr(node: Expr, scope = 'vars'): string {
	switch (node.kind) {
		case 'lit':
			return literal(node.value);
		case 'var':
			return `${scope}.get(${rustString(node.name)}).cloned().unwrap_or(Value::Null)`;
		case 'field':
			return `get(${expr(node.object, scope)}, Value::String(${rustString(node.name)}.to_owned()))?`;
		case 'index':
			return `get(${expr(node.object, scope)}, ${expr(node.index, scope)})?`;
		case 'list':
			return `Value::Array(vec![${node.items.map((item) => expr(item, scope)).join(', ')}])`;
		case 'map':
			return `object(vec![${node.entries
				.map(({ key, value }) => `(${rustString(key)}.to_owned(), ${expr(value, scope)})`)
				.join(', ')}])`;
		case 'unop':
			return node.op === 'not'
				? `Value::Bool(!truth(${expr(node.value, scope)})?)`
				: `Value::Number(-number(${expr(node.value, scope)})?)`;
		case 'ternary':
			return `(if truth(${expr(node.cond, scope)})? { ${expr(node.then, scope)} } else { ${expr(node.otherwise, scope)} })`;
		case 'lambda':
			return literal({ $flow_lambda: { params: node.params, body: node.body } });
		case 'call': {
			const fn = builtinMap[node.fn];
			if (!fn) throw Error(`Unsupported Rust builtin: ${node.fn}`);
			return `${fn}(${node.args.map((item) => expr(item, scope)).join(', ')})?`;
		}
		case 'binop': {
			const left = expr(node.left, scope);
			const right = expr(node.right, scope);
			switch (node.op) {
				case '+':
					return `add(${left}, ${right})?`;
				case '-':
				case '*':
					return `Value::Number(number(${left})? ${node.op} number(${right})?)`;
				case '/':
				case '%':
					return `divide(${left}, ${right}, ${rustString(node.op)})?`;
				case 'and':
					return `Value::Bool(truth(${left})? && truth(${right})?)`;
				case 'or':
					return `Value::Bool(truth(${left})? || truth(${right})?)`;
				case '??':
					return `coalesce(${left}, ${right})`;
				case '==':
					return `Value::Bool(equal(&${left}, &${right}))`;
				case '!=':
					return `Value::Bool(!equal(&${left}, &${right}))`;
				default:
					return `Value::Bool(compare(&${left}, &${right})? ${node.op} 0)`;
			}
		}
	}
}

function assignmentPath(target: Expr): { root: string; path: string[] } {
	if (target.kind === 'var') return { root: target.name, path: [] };
	if (target.kind === 'field' || target.kind === 'index') {
		const base = assignmentPath(target.object);
		base.path.push(
			target.kind === 'field'
				? `Value::String(${rustString(target.name)}.to_owned())`
				: expr(target.index),
		);
		return base;
	}
	throw Error('Invalid Rust assignment target');
}

function definitelyExits(statements: Statement[]): boolean {
	for (const statement of statements) {
		if (statement.kind === 'return' || statement.kind === 'throw') return true;
		if (statement.kind === 'if' && statement.else.length > 0) {
			if (definitelyExits(statement.then) && definitelyExits(statement.else)) return true;
		}
		if (statement.kind === 'switch' && statement.default.length > 0) {
			if (
				definitelyExits(statement.default) &&
				statement.cases.every((item) => definitelyExits(item.body))
			)
				return true;
		}
	}
	return false;
}

const helpers = String.raw`#[derive(Clone, Debug, PartialEq)]
enum Value { Null, Bool(bool), Number(f64), String(String), Array(Vec<Value>), Object(BTreeMap<String, Value>) }
type Object = BTreeMap<String, Value>;
type Host = fn(&str, Object) -> Result<Value, String>;
#[derive(Debug)]
enum FlowControl { Next, Return(Object), Break, Continue }

fn object(items: Vec<(String, Value)>) -> Value { Value::Object(items.into_iter().collect()) }
fn parse_literal(source: &str) -> Value { parse_json(source).expect("generated literal must be valid JSON") }
struct Parser { chars: Vec<char>, pos: usize }
impl Parser {
    fn new(source: &str) -> Self { Self { chars: source.chars().collect(), pos: 0 } }
    fn peek(&self) -> Option<char> { self.chars.get(self.pos).copied() }
    fn next(&mut self) -> Option<char> { let ch = self.peek()?; self.pos += 1; Some(ch) }
    fn ws(&mut self) { while self.peek().is_some_and(char::is_whitespace) { self.pos += 1; } }
    fn expect(&mut self, ch: char) -> Result<(), String> { if self.next() == Some(ch) { Ok(()) } else { Err(format!("Expected '{}' at character {}", ch, self.pos)) } }
    fn word(&mut self, text: &str) -> bool { let wanted: Vec<char> = text.chars().collect(); if self.chars.get(self.pos..self.pos + wanted.len()) == Some(wanted.as_slice()) { self.pos += wanted.len(); true } else { false } }
    fn hex4(&mut self) -> Result<u32, String> { let mut n = 0; for _ in 0..4 { n = n * 16 + self.next().and_then(|ch| ch.to_digit(16)).ok_or_else(|| "Invalid Unicode escape".to_owned())?; } Ok(n) }
    fn string(&mut self) -> Result<String, String> {
        self.expect('"')?; let mut out = String::new();
        loop { match self.next().ok_or_else(|| "Unterminated JSON string".to_owned())? {
            '"' => return Ok(out),
            '\\' => match self.next().ok_or_else(|| "Unterminated JSON escape".to_owned())? {
                '"' => out.push('"'), '\\' => out.push('\\'), '/' => out.push('/'), 'b' => out.push('\u{8}'), 'f' => out.push('\u{c}'),
                'n' => out.push('\n'), 'r' => out.push('\r'), 't' => out.push('\t'),
                'u' => { let hi = self.hex4()?; let code = if (0xd800..=0xdbff).contains(&hi) {
                    if self.next() != Some('\\') || self.next() != Some('u') { return Err("Missing low surrogate".to_owned()); }
                    let lo = self.hex4()?; if !(0xdc00..=0xdfff).contains(&lo) { return Err("Invalid low surrogate".to_owned()); }
                    0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00)
                } else if (0xdc00..=0xdfff).contains(&hi) { return Err("Unexpected low surrogate".to_owned()); } else { hi };
                    out.push(char::from_u32(code).ok_or_else(|| "Invalid Unicode scalar".to_owned())?);
                }
                _ => return Err("Invalid JSON escape".to_owned()),
            },
            ch if ch < ' ' => return Err("Control character in JSON string".to_owned()),
            ch => out.push(ch),
        } }
    }
    fn number(&mut self) -> Result<Value, String> {
        let start = self.pos;
        if self.peek() == Some('-') { self.pos += 1; }
        match self.peek() { Some('0') => self.pos += 1, Some('1'..='9') => while self.peek().is_some_and(|c| c.is_ascii_digit()) { self.pos += 1; }, _ => return Err("Invalid JSON number".to_owned()) }
        if self.peek() == Some('.') { self.pos += 1; let before = self.pos; while self.peek().is_some_and(|c| c.is_ascii_digit()) { self.pos += 1; } if before == self.pos { return Err("Missing fraction digits".to_owned()); } }
        if matches!(self.peek(), Some('e' | 'E')) { self.pos += 1; if matches!(self.peek(), Some('+' | '-')) { self.pos += 1; } let before = self.pos; while self.peek().is_some_and(|c| c.is_ascii_digit()) { self.pos += 1; } if before == self.pos { return Err("Missing exponent digits".to_owned()); } }
        let raw: String = self.chars[start..self.pos].iter().collect(); let value = raw.parse::<f64>().map_err(|_| "Invalid JSON number".to_owned())?;
        if !value.is_finite() { return Err("JSON number is out of range".to_owned()); } Ok(Value::Number(value))
    }
    fn value(&mut self) -> Result<Value, String> {
        self.ws(); match self.peek() {
            Some('n') if self.word("null") => Ok(Value::Null), Some('t') if self.word("true") => Ok(Value::Bool(true)), Some('f') if self.word("false") => Ok(Value::Bool(false)),
            Some('"') => self.string().map(Value::String),
            Some('[') => { self.pos += 1; self.ws(); let mut out = Vec::new(); if self.peek() == Some(']') { self.pos += 1; return Ok(Value::Array(out)); }
                loop { out.push(self.value()?); self.ws(); match self.next() { Some(',') => {}, Some(']') => break, _ => return Err("Expected ',' or ']' in array".to_owned()) } } Ok(Value::Array(out))
            }
            Some('{') => { self.pos += 1; self.ws(); let mut out = BTreeMap::new(); if self.peek() == Some('}') { self.pos += 1; return Ok(Value::Object(out)); }
                loop { self.ws(); if self.peek() != Some('"') { return Err("Expected object key".to_owned()); } let key = self.string()?; self.ws(); self.expect(':')?; out.insert(key, self.value()?); self.ws();
                    match self.next() { Some(',') => {}, Some('}') => break, _ => return Err("Expected ',' or '}' in object".to_owned()) } } Ok(Value::Object(out))
            }
            Some('-' | '0'..='9') => self.number(), Some(_) => Err(format!("Unexpected JSON character at {}", self.pos)), None => Err("Unexpected end of JSON".to_owned()),
        }
    }
}
fn parse_json(source: &str) -> Result<Value, String> { let mut p = Parser::new(source); let value = p.value()?; p.ws(); if p.pos != p.chars.len() { Err("Trailing content after JSON value".to_owned()) } else { Ok(value) } }
fn quote(value: &str, out: &mut String) { out.push('"'); for ch in value.chars() { match ch { '"' => out.push_str("\\\""), '\\' => out.push_str("\\\\"), '\u{8}' => out.push_str("\\b"), '\u{c}' => out.push_str("\\f"), '\n' => out.push_str("\\n"), '\r' => out.push_str("\\r"), '\t' => out.push_str("\\t"), c if c < ' ' => out.push_str(&format!("\\u{:04x}", c as u32)), c => out.push(c) } } out.push('"'); }
fn write_value(value: &Value, out: &mut String) -> Result<(), String> { match value {
    Value::Null => out.push_str("null"), Value::Bool(v) => out.push_str(if *v { "true" } else { "false" }),
    Value::Number(v) => { if !v.is_finite() { return Err("Cannot serialize a non-finite number".to_owned()); } out.push_str(&v.to_string()); }, Value::String(v) => quote(v, out),
    Value::Array(items) => { out.push('['); for (i, item) in items.iter().enumerate() { if i > 0 { out.push(','); } write_value(item, out)?; } out.push(']'); },
    Value::Object(items) => { out.push('{'); for (i, (key, item)) in items.iter().enumerate() { if i > 0 { out.push(','); } quote(key, out); out.push(':'); write_value(item, out)?; } out.push('}'); },
} Ok(()) }
fn stringify(value: &Value) -> Result<String, String> { let mut out = String::new(); write_value(value, &mut out)?; Ok(out) }
fn parse_input(source: &str) -> Result<Object, String> { if source.trim().is_empty() { return Ok(Object::new()); } match parse_json(source)? { Value::Object(v) => Ok(v), _ => Err("Input must be a JSON object".to_owned()) } }
fn text(value: Value) -> Result<String, String> { if let Value::String(v) = value { Ok(v) } else { Err("Expected string".to_owned()) } }
fn number(value: Value) -> Result<f64, String> { if let Value::Number(v) = value { if v.is_finite() { Ok(v) } else { Err("Expected finite number".to_owned()) } } else { Err("Expected number".to_owned()) } }
fn truth(value: Value) -> Result<bool, String> { if let Value::Bool(v) = value { Ok(v) } else { Err("Expected boolean".to_owned()) } }
fn add(a: Value, b: Value) -> Result<Value, String> { match (a, b) { (Value::String(x), Value::String(y)) => Ok(Value::String(x + &y)), (x, y) => Ok(Value::Number(number(x)? + number(y)?)) } }
fn divide(a: Value, b: Value, op: &str) -> Result<Value, String> { let x = number(a)?; let y = number(b)?; if y == 0.0 { return Err("Division by zero".to_owned()); } Ok(Value::Number(if op == "/" { x / y } else { x % y })) }
fn coalesce(a: Value, b: Value) -> Value { if a == Value::Null { b } else { a } }
fn equal(a: &Value, b: &Value) -> bool { a == b }
fn compare(a: &Value, b: &Value) -> Result<i8, String> { match (a, b) { (Value::String(x), Value::String(y)) => Ok(match x.cmp(y) { std::cmp::Ordering::Less => -1, std::cmp::Ordering::Equal => 0, std::cmp::Ordering::Greater => 1 }), (Value::Number(x), Value::Number(y)) => Ok(if x < y { -1 } else if x > y { 1 } else { 0 }), _ => Err("Values are not comparable".to_owned()) } }
fn index(value: Value) -> Result<usize, String> { let value = number(value)?; if value < 0.0 || value.fract() != 0.0 || value > usize::MAX as f64 { Err("Index must be a non-negative integer".to_owned()) } else { Ok(value as usize) } }
fn get(value: Value, key: Value) -> Result<Value, String> { match value {
    Value::Object(items) => { let key = text(key)?; Ok(items.get(&key).cloned().unwrap_or(Value::Null)) },
    Value::Array(items) => items.get(index(key)?).cloned().ok_or_else(|| "Index out of range".to_owned()),
    Value::String(value) => { if key == Value::String("length".to_owned()) { return Ok(Value::Number(value.chars().count() as f64)); } value.chars().nth(index(key)?).map(|ch| Value::String(ch.to_string())).ok_or_else(|| "Index out of range".to_owned()) },
    Value::Null => Err("Cannot read from null".to_owned()), _ => Err("Value is not indexable".to_owned()),
} }
fn set_at(target: &mut Value, path: &[Value], value: Value) -> Result<(), String> { if path.is_empty() { *target = value; return Ok(()); } let last = path.len() == 1; match target {
    Value::Object(items) => { let key = text(path[0].clone())?; if last { items.insert(key, value); Ok(()) } else { let next = items.get_mut(&key).ok_or_else(|| "Missing assignment path".to_owned())?; set_at(next, &path[1..], value) } },
    Value::Array(items) => { let i = index(path[0].clone())?; let next = items.get_mut(i).ok_or_else(|| "Index out of range".to_owned())?; if last { *next = value; Ok(()) } else { set_at(next, &path[1..], value) } },
    _ => Err("Assignment target is not mutable".to_owned()),
} }
fn set_path(vars: &mut Object, root: &str, path: &[Value], value: Value) -> Result<(), String> { if path.is_empty() { vars.insert(root.to_owned(), value); return Ok(()); } let target = vars.get_mut(root).ok_or_else(|| format!("Unknown assignment variable: {}", root))?; set_at(target, path, value) }
fn entries(value: Value) -> Result<Vec<(Value, Value)>, String> { match value {
    Value::Object(items) => Ok(items.into_iter().map(|(k, v)| (Value::String(k), v)).collect()),
    Value::Array(items) => Ok(items.into_iter().enumerate().map(|(i, v)| (Value::Number(i as f64), v)).collect()),
    Value::String(value) => Ok(value.chars().enumerate().map(|(i, v)| (Value::Number(i as f64), Value::String(v.to_string()))).collect()),
    _ => Err("foreach expects a list, map or string".to_owned()),
} }
fn outputs(keys: &[&str], value: Value) -> Result<Object, String> { let mut out = Object::new(); if keys.is_empty() { return Ok(out); } if keys.len() == 1 { out.insert(keys[0].to_owned(), value); return Ok(out); } let values = if let Value::Object(v) = value { v } else { return Err("Multiple outputs require an object".to_owned()); }; for key in keys { out.insert((*key).to_owned(), values.get(*key).cloned().ok_or_else(|| format!("Missing output: {}", key))?); } Ok(out) }
fn unwrap_flow(control: FlowControl) -> Result<Value, String> { match control { FlowControl::Return(mut v) if v.len() == 1 => Ok(v.pop_first().expect("one output exists").1), FlowControl::Return(v) => Ok(Value::Object(v)), FlowControl::Next => Ok(Value::Object(Object::new())), _ => Err("Loop control escaped a subflow".to_owned()) } }
fn vec_to_object(items: Vec<(String, Value)>) -> Object { items.into_iter().collect() }
fn merge(target: &mut Object, value: Value) -> Result<(), String> { if let Value::Object(items) = value { target.extend(items); Ok(()) } else { Err("NL host result must be an object".to_owned()) } }
fn display(value: Value) -> String { if let Value::String(v) = value { v } else { stringify(&value).unwrap_or_else(|_| "null".to_owned()) } }
fn missing_host(kind: &str, _request: Object) -> Result<Value, String> { Err(format!("Missing host adapter: {}", kind)) }
fn string_contains(a: Value, b: Value) -> Result<Value, String> { Ok(Value::Bool(text(a)?.contains(&text(b)?))) }
fn string_length(a: Value) -> Result<Value, String> { Ok(Value::Number(text(a)?.chars().count() as f64)) }
fn list_length(a: Value) -> Result<Value, String> { if let Value::Array(v) = a { Ok(Value::Number(v.len() as f64)) } else { Err("Expected list".to_owned()) } }
fn round_number(a: Value) -> Result<Value, String> { Ok(Value::Number((number(a)? + 0.5).floor())) }
fn absolute(a: Value) -> Result<Value, String> { Ok(Value::Number(number(a)?.abs())) }
fn parse_json_builtin(a: Value) -> Result<Value, String> { parse_json(&text(a)?) }
fn safe_get(a: Value, b: Value) -> Result<Value, String> { Ok(get(a, b).unwrap_or(Value::Null)) }
fn integer_divide(a: Value, b: Value) -> Result<Value, String> { let x = number(a)?; let y = number(b)?; if x.fract() != 0.0 || y.fract() != 0.0 { return Err("Expected integer operands".to_owned()); } if y == 0.0 { return Err("Integer division by zero".to_owned()); } Ok(Value::Number((x / y).trunc())) }`;

function emit(project: EmitProject) {
	const writer = new Writer('//', project.commentPolicy, '\t');
	const names = flowNames(project.flows, 'snake');
	let tempIndex = 0;
	if (project.entryMode === 'http') {
		writer.line('use std::io::{BufRead, BufReader, Read, Write};');
		writer.line('use std::net::{TcpListener, TcpStream};');
	} else writer.line('use std::io::{self, Read};');
	writer.line();
	for (const model of project.models) {
		writer.line('#[allow(dead_code)]');
		writer.line('#[derive(Clone, Debug)]');
		writer.line(`struct ${modelTypeName(model.id)} {`);
		writer.block(() => {
			const used = new Set<string>();
			for (const [key, type] of Object.entries(model.fields)) {
				const base = rustName(key, 'snake');
				let field = base;
				for (let suffix = 2; used.has(field); suffix++) field = `${base}_${suffix}`;
				used.add(field);
				writer.line(`pub ${field}: ${typeName(type)},`);
			}
		});
		writer.line('}');
		writer.line();
	}
	writer.line('#[allow(dead_code)]');
	writer.line('mod __fq_runtime {');
	writer.block(() => {
		writer.line('use std::collections::BTreeMap;');
		writer.line(helpers.replace(/^(enum|type|fn) /gm, 'pub(super) $1 '));
	});
	writer.line('}');
	writer.line('use __fq_runtime::*;');
	writer.line();

	for (const flow of project.flows) {
		const method = names.get(flow.id)!;
		writer.description(flow);
		writer.line('#[allow(dead_code)]');
		writer.line(`fn ${method}(inputs: Object, host: Host) -> Result<FlowControl, String> {`);
		writer.block(() => {
			writer.line('let mut vars = Object::new();');
			writer.line('let _ = &mut vars;');
			writer.line('let _ = host;');
			writer.line(
				`let allowed = [${flow.inputs.map((item) => rustString(item.name)).join(', ')}];`,
			);
			writer.line(
				'for key in inputs.keys() { if !allowed.contains(&key.as_str()) { return Err(format!("Unknown input: {}", key)); } }',
			);
			for (const input of flow.inputs) {
				const key = rustString(input.name);
				if (!input.optional && !input.default)
					writer.line(
						`if !inputs.contains_key(${key}) { return Err(format!("Required input is missing: {}", ${key})); }`,
					);
				const fallback = input.default ? expr(input.default) : 'Value::Null';
				writer.line(
					`vars.insert(${key}.to_owned(), match inputs.get(${key}) { Some(value) => value.clone(), None => ${fallback} });`,
				);
			}

			const emitBody = (statements: Statement[]) => {
				for (const statement of statements)
					writer.node(flow.id, statement, () => emitStatement(statement));
			};
			const controlClosure = (statements: Statement[]) => {
				writer.line('(|| -> Result<FlowControl, String> {');
				writer.block(() => {
					emitBody(statements);
					writer.line('Ok(FlowControl::Next)');
				});
				writer.line('})()');
			};
			const propagateNested = (statements: Statement[]) => {
				writer.line('match');
				controlClosure(statements);
				writer.line('? {');
				writer.block(() => {
					writer.line('FlowControl::Next => {},');
					writer.line('signal => return Ok(signal),');
				});
				writer.line('}');
			};
			function emitStatement(statement: Statement): void {
				switch (statement.kind) {
					case 'let':
						writer.line(
							`vars.insert(${rustString(statement.name)}.to_owned(), ${expr(statement.init)});`,
						);
						break;
					case 'assign': {
						const path = assignmentPath(statement.target);
						writer.line(
							`set_path(&mut vars, ${rustString(path.root)}, &[${path.path.join(', ')}], ${expr(statement.value)})?;`,
						);
						break;
					}
					case 'exprStmt':
						writer.line(`let _ = ${expr(statement.expr)};`);
						break;
					case 'return':
						writer.line(
							`return Ok(FlowControl::Return(outputs(&[${flow.outputs.map((item) => rustString(item.name)).join(', ')}], ${statement.value ? expr(statement.value) : 'Value::Null'})?));`,
						);
						break;
					case 'throw':
						writer.line(`return Err(display(${expr(statement.value)}));`);
						break;
					case 'note':
						writer.comment(statement.text);
						break;
					case 'break':
					case 'continue':
						writer.line(
							`return Ok(FlowControl::${statement.kind === 'break' ? 'Break' : 'Continue'});`,
						);
						break;
					case 'if':
						writer.line(`if truth(${expr(statement.cond)})? {`);
						writer.block(() => propagateNested(statement.then));
						if (statement.else.length) {
							writer.line('} else {');
							writer.block(() => propagateNested(statement.else));
						}
						writer.line('}');
						break;
					case 'switch': {
						writer.line('{');
						writer.block(() => {
							writer.line(`let match_value = ${expr(statement.value)};`);
							statement.cases.forEach((item, index) => {
								writer.line(
									`${index ? '} else ' : ''}if equal(&match_value, &${expr(item.match)}) {`,
								);
								writer.block(() => propagateNested(item.body));
							});
							if (statement.default.length) {
								writer.line(statement.cases.length ? '} else {' : 'if true {');
								writer.block(() => propagateNested(statement.default));
							}
							if (statement.cases.length || statement.default.length) writer.line('}');
						});
						writer.line('}');
						break;
					}
					case 'foreach':
						writer.line(`for (key, item) in entries(${expr(statement.collection)})? {`);
						writer.block(() => {
							writer.line(`vars.insert(${rustString(statement.item)}.to_owned(), item);`);
							if (statement.index)
								writer.line(`vars.insert(${rustString(statement.index)}.to_owned(), key);`);
							writer.line('match');
							controlClosure(statement.body);
							writer.line('? {');
							writer.block(() => {
								writer.line('FlowControl::Next | FlowControl::Continue => {},');
								writer.line('FlowControl::Break => break,');
								writer.line('signal => return Ok(signal),');
							});
							writer.line('}');
						});
						writer.line('}');
						break;
					case 'while':
					case 'doWhile':
						writer.line('loop {');
						writer.block(() => {
							if (statement.kind === 'while')
								writer.line(`if !truth(${expr(statement.cond)})? { break; }`);
							writer.line('match');
							controlClosure(statement.body);
							writer.line('? {');
							writer.block(() => {
								writer.line('FlowControl::Next | FlowControl::Continue => {},');
								writer.line('FlowControl::Break => break,');
								writer.line('signal => return Ok(signal),');
							});
							writer.line('}');
							if (statement.kind === 'doWhile')
								writer.line(`if !truth(${expr(statement.cond)})? { break; }`);
						});
						writer.line('}');
						break;
					case 'try': {
						const id = tempIndex++;
						const tryName = `__fq_try_${id}`;
						const handledName = `__fq_handled_${id}`;
						writer.line(`let ${tryName} =`);
						controlClosure(statement.body);
						writer.line(';');
						if (statement.catch) {
							writer.line(`let ${handledName}: Result<FlowControl, String> = match ${tryName} {`);
							writer.block(() => {
								writer.line('Ok(signal) => Ok(signal),');
								writer.line('Err(error) => {');
								writer.block(() => {
									writer.line(
										`vars.insert(${rustString(statement.catch!.errorVar)}.to_owned(), Value::String(error));`,
									);
									controlClosure(statement.catch!.body);
								});
								writer.line('},');
							});
							writer.line('};');
						} else writer.line(`let ${handledName} = ${tryName};`);
						if (statement.finally.length) {
							const finalName = `__fq_finally_${id}`;
							writer.line(`let ${finalName} =`);
							controlClosure(statement.finally);
							writer.line(';');
							writer.line(`match ${finalName}? {`);
							writer.block(() => {
								writer.line(`FlowControl::Next => match ${handledName}? {`);
								writer.block(() => {
									writer.line('FlowControl::Next => {},');
									writer.line('signal => return Ok(signal),');
								});
								writer.line('},');
								writer.line('signal => return Ok(signal),');
							});
							writer.line('}');
						} else {
							writer.line(`match ${handledName}? {`);
							writer.block(() => {
								writer.line('FlowControl::Next => {},');
								writer.line('signal => return Ok(signal),');
							});
							writer.line('}');
						}
						break;
					}
					case 'subflowCall': {
						const args = Object.entries(statement.args)
							.map(([key, value]) => `(${rustString(key)}.to_owned(), ${expr(value)})`)
							.join(', ');
						const call = `unwrap_flow(${names.get(statement.flowId) ?? 'missing_subflow'}(vec_to_object(vec![${args}]), host)?)?`;
						writer.line(
							statement.assignTo
								? `vars.insert(${rustString(statement.assignTo)}.to_owned(), ${call});`
								: `let _ = ${call};`,
						);
						break;
					}
					case 'http':
					case 'file':
					case 'db':
					case 'ai':
					case 'nl': {
						const requestNode = requestExpr(statement);
						if (requestNode.kind !== 'map') throw Error('Invalid effect request');
						const requestCode = expr(requestNode);
						const hostCall = `host(${rustString(statement.kind)}, match ${requestCode} { Value::Object(value) => value, _ => return Err("Invalid effect request".to_owned()) })?`;
						if (statement.kind === 'nl' && !statement.assignTo)
							writer.line(`merge(&mut vars, ${hostCall})?;`);
						else if (statement.assignTo)
							writer.line(
								`vars.insert(${rustString(statement.assignTo)}.to_owned(), ${hostCall});`,
							);
						else writer.line(`let _ = ${hostCall};`);
						break;
					}
					case 'custom':
						writer.line(statement.code);
						break;
				}
			}
			emitBody(flow.body);
			if (!definitelyExits(flow.body)) {
				if (!flow.outputs.length) writer.line('Ok(FlowControl::Return(Object::new()))');
				else writer.line('Err("Missing return".to_owned())');
			}
		});
		writer.line('}');
		writer.line();
	}
	writer.line(
		`fn run(inputs: Object) -> Result<Object, String> { match ${names.get(project.entryFlow)!}(inputs, missing_host)? { FlowControl::Return(values) => Ok(values), FlowControl::Next => Ok(Object::new()), _ => Err("Loop control escaped the entry flow".to_owned()) } }`,
	);

	if (project.entryMode === 'http') {
		writer.line(String.raw`fn handle_http(stream: &mut TcpStream) -> Result<(), String> {
    let mut reader = BufReader::new(stream.try_clone().map_err(|error| error.to_string())?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line).map_err(|error| error.to_string())?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    let mut content_length = 0usize;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).map_err(|error| error.to_string())? == 0 { break; }
        if header == "\r\n" || header == "\n" { break; }
        if let Some((name, value)) = header.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") { content_length = value.trim().parse().map_err(|_| "Invalid Content-Length".to_owned())?; }
        }
    }
    if content_length > 8 * 1024 * 1024 { return Err("Request body is too large".to_owned()); }
    let mut bytes = vec![0u8; content_length];
    reader.read_exact(&mut bytes).map_err(|error| error.to_string())?;
    let (status, value) = if method != "POST" || path != "/run" {
        (if method == "POST" { 404 } else { 405 }, object(vec![("error".to_owned(), Value::String("Expected POST /run".to_owned()))]))
    } else {
        match String::from_utf8(bytes).map_err(|error| error.to_string()).and_then(|source| parse_input(&source)).and_then(run) {
            Ok(value) => (200, Value::Object(value)),
            Err(error) => (400, object(vec![("error".to_owned(), Value::String(error))])),
        }
    };
    let body = stringify(&value)?.into_bytes();
    let reason = if status == 200 { "OK" } else if status == 404 { "Not Found" } else if status == 405 { "Method Not Allowed" } else { "Bad Request" };
    write!(stream, "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", status, reason, body.len()).map_err(|error| error.to_string())?;
    stream.write_all(&body).map_err(|error| error.to_string())?;
    stream.flush().map_err(|error| error.to_string())
}
fn serve() -> Result<(), String> {
    let listener = TcpListener::bind("127.0.0.1:8000").map_err(|error| error.to_string())?;
    for connection in listener.incoming() { if let Ok(mut stream) = connection { let _ = handle_http(&mut stream); } }
    Ok(())
}`);
		writer.line(
			'fn main() { if let Err(error) = serve() { eprintln!("{}", error); std::process::exit(1); } }',
		);
	} else {
		writer.line('fn entry() -> Result<(), String> {');
		writer.block(() => {
			if (project.entryMode === 'cli')
				writer.line(
					'let source = match std::env::args().nth(1) { Some(value) => value, None => { let mut value = String::new(); io::stdin().read_to_string(&mut value).map_err(|error| error.to_string())?; value } };',
				);
			else
				writer.line(
					'let mut source = String::new(); io::stdin().read_to_string(&mut source).map_err(|error| error.to_string())?;',
				);
			writer.line('let result = run(parse_input(&source)?)?;');
			writer.line('println!("{}", stringify(&Value::Object(result))?);');
			writer.line('Ok(())');
		});
		writer.line('}');
		writer.line(
			'fn main() { if let Err(error) = entry() { eprintln!("{}", error); std::process::exit(1); } }',
		);
	}

	const manifest = [
		'[package]',
		'name = "flowquanta-generated"',
		'version = "0.1.0"',
		'edition = "2024"',
		'rust-version = "1.85"',
		'',
		'[[bin]]',
		'name = "flowquanta-generated"',
		'path = "main.rs"',
		'',
	].join('\n');
	const readme = `# FlowQuanta · Rust 1.85 / ${project.entryMode}

This generated project uses only the Rust standard library and does not fetch crates. It includes a small JSON parser/serializer; HTTP mode uses a local HTTP/1.1 listener.

\`\`\`sh
cargo run --offline --manifest-path Cargo.toml
\`\`\`

${project.entryMode === 'http' ? 'HTTP binds only to 127.0.0.1:8000 and accepts POST /run with a JSON object.' : project.entryMode === 'cli' ? 'CLI accepts a JSON object as its first argument, or reads JSON from stdin when no argument is provided.' : 'Reads a JSON object from stdin.'}
Flows that use external services require a host adapter; the standalone entry point reports a missing host adapter.
`;
	return [
		writer.file('main.rs'),
		{ path: 'Cargo.toml', content: manifest },
		{ path: 'README.md', content: readme },
	];
}

export const rustProfile: Profile = {
	target: 'rust',
	metadata: {
		id: 'rust',
		displayName: 'Rust 1.85 (Edition 2024)',
		version: '0.1.0',
		fileExtensions: ['.rs'],
		languageLevel: 'Rust 1.85 / Edition 2024',
		webFramework: 'std::net (HTTP/1.1)',
		toolchainVersions: { rustc: '1.85.0', cargo: '1.85.0' },
	},
	capabilities: {
		types: allTypeCapabilities,
		expressions: allExpressionKinds.filter((kind) => kind !== 'lambda'),
		statements: allStatementKinds,
		builtins: [...builtinDefinitions.map((item) => item.name)],
		entryModes: ['script', 'cli', 'http'],
		dependencyManagement: {
			manager: 'Cargo (standard-library only)',
			manifest: 'Cargo.toml',
			installCommand: ['cargo', 'build', '--offline', '--manifest-path', 'Cargo.toml'],
		},
		testCommands: ['cargo test --offline --manifest-path Cargo.toml'],
		formatCommands: ['cargo fmt --manifest-path Cargo.toml -- --check'],
		lintCommands: [],
		sandbox: { image: 'rust:1.85-slim', architectures: ['amd64', 'arm64'] },
		fieldNameStyle: 'snake',
		semanticNotes: [
			'Runtime values are owned Rust values. Reading variables, object fields, indexes, and collection items clones dynamic Value data to avoid borrowing across generated mutations; assignment updates owned values in the root variable map.',
			'foreach snapshots its collection into owned entries before iterating, so loop-body changes to the source collection do not alter the active iteration sequence.',
			'Declared type names are emitted for record/model struct fields, but flow inputs, outputs, expressions, and assignments execute through the dynamic Value enum; runtime values are not statically checked against every declared TypeRef.',
			'lambda expressions are not declared as supported: the emitter can serialize a JSON descriptor, but the standalone runtime does not execute it as a closure.',
			'HTTP, file, database, AI, and natural-language statements call the host adapter hook; the standalone entry point has no adapter and returns a missing-host error for these operations.',
		],
	},
	builtins: Object.fromEntries(
		builtinDefinitions.map((item) => [item.name, builtinMap[item.name] ?? item.name]),
	),
	typeName,
	emit,
	check: ['cargo check --offline --manifest-path Cargo.toml'],
	usage: {
		script: 'cargo run --offline --manifest-path Cargo.toml',
		cli: 'cargo run --offline --manifest-path Cargo.toml -- \'{"key":"value"}\'',
		http: 'cargo run --offline --manifest-path Cargo.toml',
	},
};
