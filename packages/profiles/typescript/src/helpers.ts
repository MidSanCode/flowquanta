// Standalone helpers for IR operations whose semantics differ from JavaScript.
export const helpers = `type Values = Record<string, unknown>;
export type Host = (kind: string, request: Values) => unknown;
const missingHost: Host = kind => { throw Error('Missing host: ' + kind); };
function required(name: string): never { throw Error('Required input is missing: ' + name); }
function bool(v: unknown): boolean {
  if (typeof v !== 'boolean') throw Error('Conditions must evaluate to a boolean.');
  return v;
}
function num(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw Error('Expected finite number');
  return v;
}
function text(v: unknown): string {
  if (typeof v !== 'string') throw Error('Expected string');
  return v;
}
function list(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw Error('Expected list');
  return v;
}
function entries(v: unknown): [string | number, unknown][] {
  if (typeof v === 'string') return [...[...v].entries()];
  if (Array.isArray(v) || v instanceof Map) return [...v.entries()];
  if (v && typeof v === 'object') return Object.entries(v);
  throw Error('foreach expects a list, map or string.');
}
function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b) || a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = entries(a), right = entries(b);
  if (left.length !== right.length) return false;
  if (a instanceof Map && b instanceof Map) return left.every(([k,v],i) => right[i][0] === k && equal(right[i][1],v));
  const other = new Map(right);
  return left.every(([k,v]) => other.has(k) && equal(other.get(k),v));
}
function get(v: unknown, k: unknown): unknown {
  if (v == null) throw Error('Cannot read a field or index from null.');
  if (typeof v === 'string') v = [...v];
  if (Array.isArray(v)) {
    if (k === 'length') return v.length;
    if (!Number.isInteger(Number(k)) || Number(k) < 0 || Number(k) >= v.length) throw Error('Index out of range');
    return v[Number(k)];
  }
  if (v instanceof Map) return v.get(k);
  if (v === null || typeof v !== 'object') throw Error('Invalid member access');
  return Object.hasOwn(v, text(k)) ? (v as Values)[text(k)] : undefined;
}
function set(v: unknown, k: unknown, x: unknown): void {
  if (v instanceof Map) { v.set(k,x); return; }
  if (Array.isArray(v)) { get(v,Number(k)); v[Number(k)] = x; return; }
  if (!v || typeof v !== 'object') throw Error('Invalid assignment');
  Object.defineProperty(v,text(k),{value:x, enumerable:true, writable:true, configurable:true});
}
function safeGet(v: unknown,k: unknown) { try { return get(v,k) ?? null; } catch { return null; } }
function add(a: unknown,b: unknown) { return typeof a === 'string' && typeof b === 'string' ? a + b : num(a) + num(b); }
function div(a: unknown,b: unknown,op: string) {
  const x = num(a), y = num(b);
  if (!y) throw Error(op === '%' ? 'Modulo by zero.' : op === 'idiv' ? 'Integer division by zero.' : 'Division by zero.');
  if (op === 'idiv' && (!Number.isInteger(x) || !Number.isInteger(y))) throw Error('Expected integer');
  return op === 'idiv' ? Math.trunc(x/y) : op === '%' ? x%y : x/y;
}
function compare(a: unknown,b: unknown) {
  if (typeof a !== 'string' || typeof b !== 'string') return num(a) - num(b);
  const x = [...a], y = [...b];
  for (let i=0; i<Math.min(x.length,y.length); i++) if (x[i] !== y[i]) return x[i].codePointAt(0)! - y[i].codePointAt(0)!;
  return x.length - y.length;
}
function outputs(keys: string[], v: unknown): Values {
  if (keys.length === 1) return { [keys[0]]: v };
  return Object.fromEntries(keys.map(k => {
    if (!(v instanceof Map ? v.has(k) : v != null && Object.hasOwn(v,k))) throw Error('Missing output: ' + k);
    return [k,get(v,k)];
  }));
}
function unwrap(v: Values) { return Object.keys(v).length === 1 ? Object.values(v)[0] : v; }
export function stringify(v: unknown) { return JSON.stringify(v, (_, x) => x instanceof Map ? Object.fromEntries(x) : x); }
`;
