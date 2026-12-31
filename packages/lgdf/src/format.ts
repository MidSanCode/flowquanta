/** Pure-format helpers shared by Node and the desktop WebView. */
export function toSnakeCaseKeys<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => toSnakeCaseKeys(item)) as T;
	if (!value || typeof value !== 'object' || value instanceof Uint8Array) return value;
	const result: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		const snake = key
			.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
			.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
			.toLowerCase();
		if (Object.prototype.hasOwnProperty.call(result, snake))
			throw new Error(`JSON key collision after snake_case conversion: ${snake}`);
		result[snake] = toSnakeCaseKeys(child);
	}
	return result as T;
}

/** Convert parsed LGDF JSON keys to the camelCase TypeScript API shape. */
export function toCamelCaseKeys<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => toCamelCaseKeys(item)) as T;
	if (!value || typeof value !== 'object' || value instanceof Uint8Array) return value;
	const result: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		const camel = key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
		if (Object.prototype.hasOwnProperty.call(result, camel))
			throw new Error(`JSON key collision after camelCase conversion: ${camel}`);
		result[camel] = toCamelCaseKeys(child);
	}
	return result as T;
}

/** Deterministically serialize JSON using LGDF snake_case keys and tab indentation. */
export function serializeLgdfJson(value: unknown): string {
	return `${JSON.stringify(toSnakeCaseKeys(value), null, '\t')}\n`;
}

type RawJsonValue =
	| { kind: 'scalar'; token: string }
	| { kind: 'array'; items: RawJsonValue[] }
	| { kind: 'object'; entries: { key: string; value: RawJsonValue }[] };

/** Canonicalizes JSON text without converting numeric tokens through JavaScript Number. */
export function serializeLgdfJsonText(input: string): string {
	return rewriteJsonKeys(input, 'snake_case', (key) =>
		key.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(),
	);
}

/** Convert storage keys for editing without converting the original numeric tokens. */
export function toCamelCaseJsonText(input: string): string {
	return rewriteJsonKeys(input, 'camelCase', (key) =>
		key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase()),
	);
}

function rewriteJsonKeys(input: string, keyStyle: string, renameKey: (key: string) => string): string {
	const maxDepth = 128;
	let cursor = 0;
	const whitespace = (): void => {
		while (cursor < input.length && /[ \t\r\n]/.test(input[cursor]!)) cursor++;
	};
	const readString = (): string => {
		const start = cursor;
		if (input[cursor] !== '"') throw new Error('Expected JSON string.');
		cursor++;
		while (cursor < input.length) {
			if (input[cursor] === '\\') cursor += 2;
			else if (input[cursor++] === '"') {
				return JSON.parse(input.slice(start, cursor)) as string;
			}
		}
		throw new Error('Unterminated JSON string.');
	};
	const parseValue = (depth = 0): RawJsonValue => {
		if (depth > maxDepth) throw new Error(`JSON nesting exceeds ${maxDepth} levels.`);
		whitespace();
		const start = cursor;
		const character = input[cursor];
		if (character === '"') return { kind: 'scalar', token: JSON.stringify(readString()) };
		if (character === '[') {
			cursor++;
			whitespace();
			const items: RawJsonValue[] = [];
			if (input[cursor] === ']') {
				cursor++;
				return { kind: 'array', items };
			}
			while (true) {
				items.push(parseValue(depth + 1));
				whitespace();
				if (input[cursor] === ']') {
					cursor++;
					return { kind: 'array', items };
				}
				if (input[cursor++] !== ',') throw new Error('Expected comma in JSON array.');
			}
		}
		if (character === '{') {
			cursor++;
			whitespace();
			const entries: { key: string; value: RawJsonValue }[] = [];
			const entryIndexes = new Map<string, number>();
			const originalKeys = new Map<string, string>();
			if (input[cursor] === '}') {
				cursor++;
				return { kind: 'object', entries };
			}
			while (true) {
				whitespace();
				const originalKey = readString();
				const key = renameKey(originalKey);
				const previousKey = originalKeys.get(key);
				if (previousKey !== undefined && previousKey !== originalKey)
					throw new Error(`JSON key collision after ${keyStyle} conversion: ${key}`);
				originalKeys.set(key, originalKey);
				whitespace();
				if (input[cursor++] !== ':') throw new Error('Expected colon in JSON object.');
				const value = parseValue(depth + 1);
				const existingIndex = entryIndexes.get(key);
				if (existingIndex !== undefined) entries[existingIndex]!.value = value;
				else {
					entryIndexes.set(key, entries.length);
					entries.push({ key, value });
				}
				whitespace();
				if (input[cursor] === '}') {
					cursor++;
					return { kind: 'object', entries };
				}
				if (input[cursor++] !== ',') throw new Error('Expected comma in JSON object.');
			}
		}
		const number = input.slice(cursor).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
		if (number) {
			cursor += number[0].length;
			return { kind: 'scalar', token: number[0] };
		}
		for (const token of ['true', 'false', 'null']) {
			if (input.startsWith(token, cursor)) {
				cursor += token.length;
				return { kind: 'scalar', token };
			}
		}
		throw new Error(`Invalid JSON value at offset ${start}.`);
	};
	const root = parseValue();
	whitespace();
	if (cursor !== input.length) throw new Error('Unexpected trailing JSON content.');
	const write = (value: RawJsonValue, depth: number): string => {
		if (value.kind === 'scalar') return value.token;
		const indent = '\t'.repeat(depth);
		const childIndent = '\t'.repeat(depth + 1);
		if (value.kind === 'array')
			return value.items.length
				? `[\n${value.items.map((item) => `${childIndent}${write(item, depth + 1)}`).join(',\n')}\n${indent}]`
				: '[]';
		const arrayIndex = (key: string): number | undefined => {
			if (!/^(0|[1-9]\d*)$/.test(key)) return undefined;
			const number = Number(key);
			return number < 0xffff_ffff ? number : undefined;
		};
		const entries = [...value.entries].sort((left, right) => {
			const leftIndex = arrayIndex(left.key);
			const rightIndex = arrayIndex(right.key);
			if (leftIndex === undefined) return rightIndex === undefined ? 0 : 1;
			if (rightIndex === undefined) return -1;
			return leftIndex - rightIndex;
		});
		return entries.length
			? `{\n${entries
					.map(
						(entry) =>
							`${childIndent}${JSON.stringify(entry.key)}: ${write(entry.value, depth + 1)}`,
					)
					.join(',\n')}\n${indent}}`
			: '{}';
	};
	return `${write(root, 0)}\n`;
}

/** Parse LGDF JSON text into a camelCase API object, e.g. an IR FlowDoc. */
export function parseLgdfJson<T>(input: string): T {
	return toCamelCaseKeys(JSON.parse(input) as T);
}
