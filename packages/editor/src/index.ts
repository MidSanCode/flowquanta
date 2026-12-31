/** Pure statement-tree operations shared by editor clients. */
import type { Statement } from '@flowquanta/ir';

export type NodeKind =
	| 'let'
	| 'assign'
	| 'if'
	| 'switch'
	| 'foreach'
	| 'while'
	| 'try'
	| 'return'
	| 'note'
	| 'nl'
	| 'http'
	| 'file';

export type UnknownNode = Record<string, unknown> & { id: string; kind: string };

const newId = (): string => `n_${crypto.randomUUID().slice(0, 8)}`;

export function createStatement(kind: NodeKind): Statement {
	const id = newId();
	const literal = (value: unknown, type = 'string') => ({ kind: 'lit', type, value });
	switch (kind) {
		case 'let':
			return { id, kind, name: 'value', type: 'string', init: literal('') } as Statement;
		case 'assign':
			return { id, kind, target: { kind: 'var', name: 'value' }, value: literal('') } as Statement;
		case 'if':
			return { id, kind, cond: { kind: 'lit', type: 'boolean', value: true }, then: [], else: [] } as Statement;
		case 'switch':
			return { id, kind, value: literal(''), cases: [{ match: literal('case 1'), body: [] }], default: [] } as Statement;
		case 'foreach':
			return { id, kind, item: 'item', collection: { kind: 'list', items: [] }, body: [] } as Statement;
		case 'while':
			return { id, kind, cond: { kind: 'lit', type: 'boolean', value: false }, body: [] } as Statement;
		case 'try':
			return { id, kind, body: [], catch: { errorVar: 'error', body: [] }, finally: [] } as Statement;
		case 'return':
			return { id, kind, value: literal('') } as Statement;
		case 'note':
			return { id, kind, text: '补充说明' } as Statement;
		case 'nl':
			return {
				id, kind, intent: '用自然语言描述需要完成的任务', inputTypes: {}, outputType: 'string',
				constraints: [], examples: [],
			} as Statement;
		case 'http':
			return { id, kind, method: 'GET', url: literal('https://example.invalid'), assignTo: 'response' } as Statement;
		case 'file':
			return { id, kind, op: 'read', path: literal('data.txt'), assignTo: 'content' } as Statement;
	}
}

export function visitSlots(node: UnknownNode, fn: (slot: string, list: UnknownNode[]) => void): void {
	if (node.kind === 'if') {
		fn('then', node.then as UnknownNode[]);
		fn('else', node.else as UnknownNode[]);
	} else if (node.kind === 'switch') {
		(node.cases as { match: unknown; body: UnknownNode[] }[]).forEach((_item, index) => fn(`case_${index}`, _item.body));
		fn('default', node.default as UnknownNode[]);
	} else if (node.kind === 'foreach' || node.kind === 'while' || node.kind === 'doWhile')
		fn('body', node.body as UnknownNode[]);
	else if (node.kind === 'try') {
		fn('body', node.body as UnknownNode[]);
		const catchBlock = node.catch as { body: UnknownNode[] } | undefined;
		if (catchBlock) fn('catch', catchBlock.body);
		fn('finally', node.finally as UnknownNode[]);
	}
}

export function patchTree(nodes: UnknownNode[], id: string, patch: Record<string, unknown>): UnknownNode[] {
	const updatedNodes = nodes.map((node) => {
		if (node.id === id) {
			if (node.kind === 'nl' && ['intent', 'inputTypes', 'outputType', 'constraints', 'examples', 'skills', 'generated'].some((key) => key in patch)) {
				if (node.locked) return node;
				return { ...node, generated: undefined, ...patch };
			}
			return { ...node, ...patch };
		}
		let next = node;
		visitSlots(node, (slot, items) => {
			const updated = patchTree(items, id, patch);
			if (updated !== items) {
				next = { ...next };
				if (slot === 'catch') next.catch = { ...(next.catch as object), body: updated };
				else if (slot.startsWith('case_'))
					next.cases = (node.cases as UnknownNode[]).map((c, i) => slot === `case_${i}` ? { ...c, body: updated } : c);
				else next[slot] = updated;
			}
		});
		return next;
	});
	return updatedNodes.some((node, index) => node !== nodes[index]) ? updatedNodes : nodes;
}

export function insertInSlot(nodes: UnknownNode[], parentId: string, slotName: string, item: UnknownNode): UnknownNode[] {
	const updatedNodes = nodes.map((node) => {
		if (node.id === parentId) {
			const next = { ...node };
			const caseIndex = slotName.startsWith('case_') ? Number(slotName.slice(5)) : -1;
			const slot = slotName === 'catch' ? (node.catch as { body: UnknownNode[] }).body
				: caseIndex >= 0 ? ((node.cases as { body: UnknownNode[] }[])[caseIndex]?.body ?? [])
					: (node[slotName] as UnknownNode[]);
			if (caseIndex >= 0)
				next.cases = (node.cases as { match: unknown; body: UnknownNode[] }[]).map((entry, index) => index === caseIndex ? { ...entry, body: [...entry.body, item] } : entry);
			else if (slotName === 'catch') next.catch = { ...(node.catch as object), body: [...slot, item] };
			else next[slotName] = [...slot, item];
			return next;
		}
		let next = node;
		visitSlots(node, (slot, children) => {
			const updated = insertInSlot(children, parentId, slotName, item);
			if (updated !== children) {
				next = { ...next };
				if (slot === 'catch') next.catch = { ...(next.catch as object), body: updated };
				else if (slot.startsWith('case_'))
					next.cases = (node.cases as { match: unknown; body: UnknownNode[] }[]).map((entry, index) =>
						slot === `case_${index}` ? { ...entry, body: updated } : entry,
					);
				else next[slot] = updated;
			}
		});
		return next;
	});
	return updatedNodes.some((node, index) => node !== nodes[index]) ? updatedNodes : nodes;
}

function containsNode(nodes: UnknownNode[], id: string): boolean {
	return nodes.some((node) => node.id === id || (() => {
		let found = false;
		visitSlots(node, (_slot, children) => { if (containsNode(children, id)) found = true; });
		return found;
	})());
}

export function removeTree(nodes: UnknownNode[], id: string): UnknownNode[] {
	if (!containsNode(nodes, id)) return nodes;
	const updatedNodes = nodes.filter((node) => node.id !== id).map((node) => {
		let next = node;
		visitSlots(node, (slot, children) => {
			if (!containsNode(children, id)) return;
			const updated = removeTree(children, id);
			next = { ...next };
			if (slot.startsWith('case_')) {
				const caseIndex = Number(slot.slice(5));
				next.cases = (node.cases as { match: unknown; body: UnknownNode[] }[]).map((item, index) => index === caseIndex ? { ...item, body: updated } : item);
			} else if (slot === 'catch') next.catch = { ...(next.catch as object), body: updated };
			else next[slot] = updated;
		});
		return next;
	});
	return updatedNodes.length !== nodes.length || updatedNodes.some((node, index) => node !== nodes[index]) ? updatedNodes : nodes;
}
