import { FlowDocSchema, StatementSchema, type FlowDoc } from '@flowquanta/ir';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses a draft for visual display; the parsed value must never be written back as-is. */
export function readFlowForCanvas(source: string): FlowDoc | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		const result = FlowDocSchema.safeParse(parsed);
		return result.success ? result.data : undefined;
	} catch {
		return undefined;
	}
}

function skipWhitespace(source: string, index: number): number {
	while (index < source.length && /\s/.test(source[index]!)) index++;
	return index;
}

function stringEnd(source: string, start: number): number | undefined {
	if (source[start] !== '"') return undefined;
	for (let index = start + 1; index < source.length; index++) {
		if (source[index] === '\\') index++;
		else if (source[index] === '"') return index + 1;
	}
	return undefined;
}

function valueEnd(source: string, start: number): number | undefined {
	const first = source[start];
	if (first === '"') return stringEnd(source, start);
	if (first !== '{' && first !== '[') {
		let index = start;
		while (index < source.length && !/[\s,\]}]/.test(source[index]!)) index++;
		return index > start ? index : undefined;
	}
	const closers: string[] = [];
	for (let index = start; index < source.length; index++) {
		const character = source[index]!;
		if (character === '"') {
			const end = stringEnd(source, index);
			if (end === undefined) return undefined;
			index = end - 1;
		} else if (character === '{') closers.push('}');
		else if (character === '[') closers.push(']');
		else if (character === '}' || character === ']') {
			if (closers.pop() !== character) return undefined;
			if (closers.length === 0) return index + 1;
		}
	}
	return undefined;
}

function bodyArrayRange(source: string): { start: number; end: number } | undefined {
	let index = skipWhitespace(source, 0);
	if (source[index] !== '{') return undefined;
	index++;
	let sawBody = false;
	let range: { start: number; end: number } | undefined;
	while (index < source.length) {
		index = skipWhitespace(source, index);
		if (source[index] === '}') return sawBody ? range : undefined;
		const keyEnd = stringEnd(source, index);
		if (keyEnd === undefined) return undefined;
		const key: unknown = JSON.parse(source.slice(index, keyEnd));
		index = skipWhitespace(source, keyEnd);
		if (source[index] !== ':') return undefined;
		const valueStart = skipWhitespace(source, index + 1);
		const end = valueEnd(source, valueStart);
		if (end === undefined) return undefined;
		if (key === 'body') {
			sawBody = true;
			range = source[valueStart] === '[' ? { start: valueStart, end } : undefined;
		}
		index = skipWhitespace(source, end);
		if (source[index] === ',') index++;
		else if (source[index] !== '}') return undefined;
	}
	return undefined;
}

function rawArrayItems(
	source: string,
	range: { start: number; end: number },
):
	| { items: string[]; ranges: { start: number; end: number }[]; prefix: string; suffix: string }
	| undefined {
	let index = range.start + 1;
	const firstItem = skipWhitespace(source, index);
	const prefix = source.slice(index, firstItem);
	if (source[firstItem] === ']') return { items: [], ranges: [], prefix, suffix: '' };
	const items: string[] = [];
	const ranges: { start: number; end: number }[] = [];
	while (firstItem < range.end - 1) {
		const itemStart = items.length === 0 ? firstItem : index;
		const itemEnd = valueEnd(source, itemStart);
		if (itemEnd === undefined || itemEnd > range.end - 1) return undefined;
		items.push(source.slice(itemStart, itemEnd));
		ranges.push({ start: itemStart, end: itemEnd });
		const next = skipWhitespace(source, itemEnd);
		if (source[next] === ']') return { items, ranges, prefix, suffix: source.slice(itemEnd, next) };
		if (source[next] !== ',') return undefined;
		index = skipWhitespace(source, next + 1);
	}
	return undefined;
}

function objectPropertyRange(
	source: string,
	range: { start: number; end: number },
	property: string,
): { start: number; end: number } | undefined {
	let index = skipWhitespace(source, range.start);
	if (source[index] !== '{') return undefined;
	index++;
	let matched: { start: number; end: number } | undefined;
	while (index < range.end) {
		index = skipWhitespace(source, index);
		if (source[index] === '}') return matched;
		const keyEnd = stringEnd(source, index);
		if (keyEnd === undefined || keyEnd > range.end) return undefined;
		const key: unknown = JSON.parse(source.slice(index, keyEnd));
		index = skipWhitespace(source, keyEnd);
		if (source[index] !== ':') return undefined;
		const valueStart = skipWhitespace(source, index + 1);
		const valueStop = valueEnd(source, valueStart);
		if (valueStop === undefined || valueStop > range.end) return undefined;
		if (key === property) matched = { start: valueStart, end: valueStop };
		index = skipWhitespace(source, valueStop);
		if (source[index] === ',') index++;
		else if (source[index] !== '}') return undefined;
	}
	return matched;
}

/** Updates a string-valued field on one root statement without reserializing its siblings. */
function replaceFlowRootScalarField(
	source: string,
	id: string,
	propertyPath: readonly string[],
	value: string | boolean,
	expectedType: 'string' | 'boolean',
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body) || propertyPath.length === 0)
			return undefined;
		const ids = parsed.body.map((item) => (isRecord(item) ? item.id : undefined));
		const nodeIndex = ids.indexOf(id);
		if (nodeIndex < 0 || ids.lastIndexOf(id) !== nodeIndex) return undefined;
		const body = bodyArrayRange(source);
		if (!body) return undefined;
		const items = rawArrayItems(source, body);
		const nodeRange = items?.ranges[nodeIndex];
		if (!nodeRange) return undefined;
		let fieldRange: { start: number; end: number } | undefined = nodeRange;
		for (const property of propertyPath) {
			fieldRange = objectPropertyRange(source, fieldRange, property);
			if (!fieldRange) return undefined;
		}
		if (typeof JSON.parse(source.slice(fieldRange.start, fieldRange.end)) !== expectedType)
			return undefined;
		return `${source.slice(0, fieldRange.start)}${JSON.stringify(value)}${source.slice(fieldRange.end)}`;
	} catch {
		return undefined;
	}
}

export function replaceFlowRootStringField(
	source: string,
	id: string,
	propertyPath: readonly string[],
	text: string,
): string | undefined {
	return replaceFlowRootScalarField(source, id, propertyPath, text, 'string');
}

export function replaceFlowRootBooleanField(
	source: string,
	id: string,
	propertyPath: readonly string[],
	value: boolean,
): string | undefined {
	return replaceFlowRootScalarField(source, id, propertyPath, value, 'boolean');
}

function canonicalDecimalToken(token: string): string | undefined {
	const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
	if (!match) return undefined;
	const sign = match[1]!;
	let digits = `${match[2]}${match[3] ?? ''}`.replace(/^0+/, '');
	if (digits.length === 0) return sign === '-' ? '-0' : '0';
	let exponent = Number(match[4] ?? '0') - (match[3]?.length ?? 0);
	if (!Number.isSafeInteger(exponent)) return undefined;
	while (digits.endsWith('0')) {
		digits = digits.slice(0, -1);
		exponent++;
	}
	return `${sign}${digits}e${exponent}`;
}

function isExactNumericToken(token: string): number | undefined {
	if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) return undefined;
	const value = Number(token);
	if (
		!Number.isFinite(value) ||
		canonicalDecimalToken(token) !== canonicalDecimalToken(value.toString())
	)
		return undefined;
	return value;
}

/** Updates a numeric literal token on a supported root statement without normalizing siblings. */
export function replaceFlowRootNumberField(
	source: string,
	id: string,
	propertyPath: readonly string[],
	jsonNumber: string,
): string | undefined {
	const numericValue = isExactNumericToken(jsonNumber);
	if (numericValue === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body) || propertyPath.length === 0)
			return undefined;
		const ids = parsed.body.map((item) => (isRecord(item) ? item.id : undefined));
		const nodeIndex = ids.indexOf(id);
		if (nodeIndex < 0 || ids.lastIndexOf(id) !== nodeIndex) return undefined;
		const node = parsed.body[nodeIndex];
		if (!isRecord(node)) return undefined;
		const pathKey = propertyPath.join('.');
		const literal =
			node.kind === 'return' && pathKey === 'value.value'
				? node.value
				: node.kind === 'let' && pathKey === 'init.value'
					? node.init
					: node.kind === 'assign' && pathKey === 'value.value'
						? node.value
						: undefined;
		if (
			!isRecord(literal) ||
			literal.kind !== 'lit' ||
			(literal.type !== 'number' && literal.type !== 'integer') ||
			typeof literal.value !== 'number' ||
			!Number.isFinite(literal.value) ||
			(Number.isInteger(numericValue) && !Number.isSafeInteger(numericValue)) ||
			(literal.type === 'integer' && !Number.isInteger(numericValue))
		)
			return undefined;
		const body = bodyArrayRange(source);
		if (!body) return undefined;
		const items = rawArrayItems(source, body);
		const nodeRange = items?.ranges[nodeIndex];
		if (!nodeRange) return undefined;
		let fieldRange: { start: number; end: number } | undefined = nodeRange;
		for (const property of propertyPath) {
			fieldRange = objectPropertyRange(source, fieldRange, property);
			if (!fieldRange) return undefined;
		}
		if (typeof JSON.parse(source.slice(fieldRange.start, fieldRange.end)) !== 'number')
			return undefined;
		return `${source.slice(0, fieldRange.start)}${jsonNumber}${source.slice(fieldRange.end)}`;
	} catch {
		return undefined;
	}
}

/** Edits a supported numeric literal in one direct child of an editable root slot. */
export function replaceFlowRootSlotNumberField(
	source: string,
	ownerId: string,
	slotName: EditableSlotName,
	childId: string,
	propertyPath: readonly string[],
	jsonNumber: string,
): string | undefined {
	const numericValue = isExactNumericToken(jsonNumber);
	if (numericValue === undefined) return undefined;
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const ownerIndexes = parsed.body.flatMap((node, index) =>
			isRecord(node) && node.id === ownerId ? [index] : [],
		);
		if (ownerIndexes.length !== 1) return undefined;
		const owner = parsed.body[ownerIndexes[0]!];
		if (!isEditableRootSlot(owner, slotName)) return undefined;
		const children = owner[slotName];
		if (!Array.isArray(children)) return undefined;
		const childIndexes = children.flatMap((node, index) =>
			isRecord(node) && node.id === childId ? [index] : [],
		);
		if (childIndexes.length !== 1) return undefined;
		const child = children[childIndexes[0]!];
		if (!isRecord(child) || !StatementSchema.safeParse(child).success) return undefined;
		const pathKey = propertyPath.join('.');
		const literal =
			child.kind === 'return' && pathKey === 'value.value'
				? child.value
				: child.kind === 'let' && pathKey === 'init.value'
					? child.init
					: child.kind === 'assign' && pathKey === 'value.value'
						? child.value
						: undefined;
		if (
			!isRecord(literal) ||
			literal.kind !== 'lit' ||
			(literal.type !== 'number' && literal.type !== 'integer') ||
			typeof literal.value !== 'number' ||
			!Number.isFinite(literal.value) ||
			(Number.isInteger(numericValue) && !Number.isSafeInteger(numericValue)) ||
			(literal.type === 'integer' && !Number.isInteger(numericValue))
		)
			return undefined;
		const rootBody = bodyArrayRange(source);
		if (!rootBody) return undefined;
		const rawRoots = rawArrayItems(source, rootBody);
		const ownerRange = rawRoots?.ranges[ownerIndexes[0]!];
		if (!rawRoots || rawRoots.items.length !== parsed.body.length || !ownerRange) return undefined;
		const slotRange = objectPropertyRange(source, ownerRange, slotName);
		if (!slotRange || source[slotRange.start] !== '[') return undefined;
		const rawSlot = rawArrayItems(source, slotRange);
		const childRange = rawSlot?.ranges[childIndexes[0]!];
		if (!rawSlot || rawSlot.items.length !== children.length || !childRange) return undefined;
		let fieldRange: { start: number; end: number } | undefined = childRange;
		for (const property of propertyPath) {
			fieldRange = objectPropertyRange(source, fieldRange, property);
			if (!fieldRange) return undefined;
		}
		if (typeof JSON.parse(source.slice(fieldRange.start, fieldRange.end)) !== 'number')
			return undefined;
		return `${source.slice(0, fieldRange.start)}${jsonNumber}${source.slice(fieldRange.end)}`;
	} catch {
		return undefined;
	}
}

function collectStatementIds(value: unknown, ids: Set<string>): boolean {
	if (Array.isArray(value)) return value.every((item) => collectStatementIds(item, ids));
	if (!isRecord(value)) return true;
	if (typeof value.id === 'string' && typeof value.kind === 'string') {
		if (ids.has(value.id)) return false;
		ids.add(value.id);
	}
	return Object.values(value).every((item) => collectStatementIds(item, ids));
}

type EditableSlotName = 'then' | 'else' | 'body';

function isEditableRootSlot(
	owner: unknown,
	slotName: EditableSlotName,
): owner is Record<string, unknown> & { kind: string } {
	if (
		!isRecord(owner) ||
		typeof owner.kind !== 'string' ||
		!StatementSchema.safeParse(owner).success
	)
		return false;
	const allowedSlotsByKind: Partial<Record<string, readonly EditableSlotName[]>> = {
		if: ['then', 'else'],
		foreach: ['body'],
		while: ['body'],
		doWhile: ['body'],
	};
	return allowedSlotsByKind[owner.kind]?.includes(slotName) ?? false;
}

/** Rewrites a root sequence from source slices without normalizing unknown values or numeric tokens. */
export function rewriteFlowRootNodes(
	source: string,
	orderedIds: readonly string[],
	appendedNode?: { id: string; json: string },
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
		const flow = parsed as Record<string, unknown>;
		if (!Array.isArray(flow.body)) return undefined;
		const original = flow.body;
		if (new Set(orderedIds).size !== orderedIds.length) return undefined;
		const body = bodyArrayRange(source);
		if (!body) return undefined;
		const rawItems = rawArrayItems(source, body);
		if (!rawItems || rawItems.items.length !== original.length) return undefined;
		const byId = new Map<string, string>();
		for (const item of original) {
			if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined;
			const node = item as Record<string, unknown>;
			if (typeof node.id !== 'string' || byId.has(node.id)) return undefined;
			byId.set(node.id, rawItems.items[byId.size]!);
		}
		const nextBody = orderedIds.map((id) => byId.get(id));
		if (nextBody.some((node) => node === undefined)) return undefined;
		if (appendedNode) {
			if (byId.has(appendedNode.id)) return undefined;
			const appended: unknown = JSON.parse(appendedNode.json);
			if (
				!isRecord(appended) ||
				appended.id !== appendedNode.id ||
				!StatementSchema.safeParse(appended).success
			)
				return undefined;
			const existingIds = new Set<string>();
			const appendedIds = new Set<string>();
			if (
				!collectStatementIds(parsed, existingIds) ||
				!collectStatementIds(appended, appendedIds) ||
				[...appendedIds].some((id) => existingIds.has(id))
			)
				return undefined;
			nextBody.push(appendedNode.json);
		}
		const replacement = `[${rawItems.prefix}${nextBody.join(`,${rawItems.prefix}`)}${rawItems.suffix}]`;
		return `${source.slice(0, body.start)}${replacement}${source.slice(body.end)}`;
	} catch {
		return undefined;
	}
}

/** Rewrites one direct child slot on a root statement while preserving untouched source slices. */
export function rewriteFlowRootSlot(
	source: string,
	ownerId: string,
	slotName: 'then' | 'else' | 'body',
	orderedIds: readonly string[],
	appendedNode?: { id: string; json: string },
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		if (new Set(orderedIds).size !== orderedIds.length) return undefined;

		const rootNodes = parsed.body;
		const rootIds: string[] = [];
		let ownerIndex = -1;
		for (let index = 0; index < rootNodes.length; index++) {
			const node = rootNodes[index];
			if (!isRecord(node) || typeof node.id !== 'string') return undefined;
			if (rootIds.includes(node.id)) return undefined;
			rootIds.push(node.id);
			if (node.id === ownerId) ownerIndex = index;
		}
		if (ownerIndex < 0) return undefined;

		const rootBody = bodyArrayRange(source);
		if (!rootBody) return undefined;
		const rootItems = rawArrayItems(source, rootBody);
		const ownerRange = rootItems?.ranges[ownerIndex];
		if (!rootItems || rootItems.items.length !== rootNodes.length || !ownerRange) return undefined;
		const owner = rootNodes[ownerIndex];
		if (!isEditableRootSlot(owner, slotName)) return undefined;
		const slotRange = objectPropertyRange(source, ownerRange, slotName);
		if (!slotRange || source[slotRange.start] !== '[') return undefined;
		const rawSlot = rawArrayItems(source, slotRange);
		const slotNodes = JSON.parse(source.slice(slotRange.start, slotRange.end)) as unknown;
		if (!rawSlot || !Array.isArray(slotNodes) || rawSlot.items.length !== slotNodes.length)
			return undefined;

		const byId = new Map<string, string>();
		for (let index = 0; index < slotNodes.length; index++) {
			const child = slotNodes[index];
			if (!isRecord(child) || typeof child.id !== 'string' || byId.has(child.id)) return undefined;
			byId.set(child.id, rawSlot.items[index]!);
		}
		const nextItems = orderedIds.map((id) => byId.get(id));
		if (nextItems.some((item) => item === undefined)) return undefined;

		if (appendedNode) {
			if (typeof appendedNode.id !== 'string' || byId.has(appendedNode.id)) return undefined;
			const appended: unknown = JSON.parse(appendedNode.json);
			if (
				!isRecord(appended) ||
				appended.id !== appendedNode.id ||
				!StatementSchema.safeParse(appended).success
			)
				return undefined;
			const existingIds = new Set<string>();
			const appendedIds = new Set<string>();
			if (
				!collectStatementIds(parsed, existingIds) ||
				!collectStatementIds(appended, appendedIds) ||
				[...appendedIds].some((id) => existingIds.has(id))
			)
				return undefined;
			nextItems.push(appendedNode.json);
		}

		const replacement = `[${rawSlot.prefix}${nextItems.join(`,${rawSlot.prefix}`)}${rawSlot.suffix}]`;
		return `${source.slice(0, slotRange.start)}${replacement}${source.slice(slotRange.end)}`;
	} catch {
		return undefined;
	}
}

/** Edits a supported string field on a direct child without rewriting the other slot bytes. */
export function replaceFlowRootSlotStringField(
	source: string,
	ownerId: string,
	slotName: EditableSlotName,
	childId: string,
	propertyPath: readonly string[],
	text: string,
): string | undefined {
	try {
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body) || propertyPath.length === 0)
			return undefined;
		const rootNodes = parsed.body;
		const ownerIndexes = rootNodes.flatMap((node, index) =>
			isRecord(node) && node.id === ownerId ? [index] : [],
		);
		if (ownerIndexes.length !== 1) return undefined;
		const ownerIndex = ownerIndexes[0]!;
		const owner = rootNodes[ownerIndex];
		if (!isEditableRootSlot(owner, slotName)) return undefined;
		const rootBody = bodyArrayRange(source);
		if (!rootBody) return undefined;
		const rawRoots = rawArrayItems(source, rootBody);
		const ownerRange = rawRoots?.ranges[ownerIndex];
		if (!rawRoots || rawRoots.items.length !== rootNodes.length || !ownerRange) return undefined;
		const slotRange = objectPropertyRange(source, ownerRange, slotName);
		if (!slotRange || source[slotRange.start] !== '[') return undefined;
		const rawSlot = rawArrayItems(source, slotRange);
		const slotNodes: unknown = JSON.parse(source.slice(slotRange.start, slotRange.end));
		if (!rawSlot || !Array.isArray(slotNodes) || rawSlot.items.length !== slotNodes.length)
			return undefined;
		const childIndexes = slotNodes.flatMap((node, index) =>
			isRecord(node) && node.id === childId ? [index] : [],
		);
		if (childIndexes.length !== 1) return undefined;
		const childIndex = childIndexes[0]!;
		const child = slotNodes[childIndex];
		if (!isRecord(child) || !StatementSchema.safeParse(child).success) return undefined;
		const isSupportedPath =
			(child.kind === 'note' && propertyPath.length === 1 && propertyPath[0] === 'text') ||
			(child.kind === 'return' &&
				propertyPath.length === 2 &&
				propertyPath[0] === 'value' &&
				propertyPath[1] === 'value' &&
				isRecord(child.value) &&
				child.value.kind === 'lit' &&
				child.value.type === 'string') ||
			(child.kind === 'let' &&
				((propertyPath.length === 1 && propertyPath[0] === 'name') ||
					(propertyPath.length === 2 &&
						propertyPath[0] === 'init' &&
						propertyPath[1] === 'value' &&
						isRecord(child.init) &&
						child.init.kind === 'lit' &&
						child.init.type === 'string'))) ||
			(child.kind === 'assign' &&
				((propertyPath.length === 2 &&
					propertyPath[0] === 'target' &&
					propertyPath[1] === 'name' &&
					isRecord(child.target) &&
					child.target.kind === 'var') ||
					(propertyPath.length === 2 &&
						propertyPath[0] === 'value' &&
						propertyPath[1] === 'value' &&
						isRecord(child.value) &&
						child.value.kind === 'lit' &&
						child.value.type === 'string'))) ||
			(child.kind === 'foreach' &&
				propertyPath.length === 1 &&
				(propertyPath[0] === 'item' || propertyPath[0] === 'index'));
		if (!isSupportedPath) return undefined;
		const childRange = rawSlot.ranges[childIndex];
		if (!childRange) return undefined;
		let fieldRange: { start: number; end: number } | undefined = childRange;
		for (const property of propertyPath) {
			fieldRange = objectPropertyRange(source, fieldRange, property);
			if (!fieldRange) return undefined;
		}
		if (typeof JSON.parse(source.slice(fieldRange.start, fieldRange.end)) !== 'string')
			return undefined;
		return `${source.slice(0, fieldRange.start)}${JSON.stringify(text)}${source.slice(fieldRange.end)}`;
	} catch {
		return undefined;
	}
}

/** Edits a literal boolean condition on a direct nested if/loop child. */
export function replaceFlowRootSlotBooleanField(
	source: string,
	ownerId: string,
	slotName: EditableSlotName,
	childId: string,
	propertyPath: readonly string[],
	value: boolean,
): string | undefined {
	try {
		if (propertyPath.length !== 2 || propertyPath[0] !== 'cond' || propertyPath[1] !== 'value')
			return undefined;
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed) || !Array.isArray(parsed.body)) return undefined;
		const ownerIndexes = parsed.body.flatMap((node, index) =>
			isRecord(node) && node.id === ownerId ? [index] : [],
		);
		if (ownerIndexes.length !== 1) return undefined;
		const owner = parsed.body[ownerIndexes[0]!];
		if (!isEditableRootSlot(owner, slotName)) return undefined;
		const children: unknown = owner[slotName];
		if (!Array.isArray(children)) return undefined;
		const childIndexes = children.flatMap((node, index) =>
			isRecord(node) && node.id === childId ? [index] : [],
		);
		if (childIndexes.length !== 1) return undefined;
		const child = children[childIndexes[0]!];
		if (
			!isRecord(child) ||
			!StatementSchema.safeParse(child).success ||
			(child.kind !== 'if' && child.kind !== 'while' && child.kind !== 'doWhile') ||
			!isRecord(child.cond) ||
			child.cond.kind !== 'lit' ||
			child.cond.type !== 'boolean' ||
			typeof child.cond.value !== 'boolean'
		)
			return undefined;
		const rootBody = bodyArrayRange(source);
		if (!rootBody) return undefined;
		const rawRoots = rawArrayItems(source, rootBody);
		const ownerRange = rawRoots?.ranges[ownerIndexes[0]!];
		if (!rawRoots || rawRoots.items.length !== parsed.body.length || !ownerRange) return undefined;
		const slotRange = objectPropertyRange(source, ownerRange, slotName);
		if (!slotRange || source[slotRange.start] !== '[') return undefined;
		const rawSlot = rawArrayItems(source, slotRange);
		const childRange = rawSlot?.ranges[childIndexes[0]!];
		if (!rawSlot || rawSlot.items.length !== children.length || !childRange) return undefined;
		let fieldRange: { start: number; end: number } | undefined = childRange;
		for (const property of propertyPath) {
			fieldRange = objectPropertyRange(source, fieldRange, property);
			if (!fieldRange) return undefined;
		}
		if (typeof JSON.parse(source.slice(fieldRange.start, fieldRange.end)) !== 'boolean')
			return undefined;
		return `${source.slice(0, fieldRange.start)}${String(value)}${source.slice(fieldRange.end)}`;
	} catch {
		return undefined;
	}
}

/** Reorders only the root sequence and preserves unrecognized values byte-for-byte. */
export function reorderFlowRoot(source: string, orderedIds: string[]): string | undefined {
	try {
		const parsed = JSON.parse(source) as { body?: unknown };
		if (!Array.isArray(parsed.body) || parsed.body.length !== orderedIds.length) return undefined;
		return rewriteFlowRootNodes(source, orderedIds);
	} catch {
		return undefined;
	}
}
