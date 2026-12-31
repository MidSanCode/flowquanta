import { create } from 'zustand';
import { temporal } from 'zundo';
import type { FlowDoc, Statement } from '@flowquanta/ir';
import {
	createStatement,
	insertInSlot,
	patchTree,
	removeTree,
	type NodeKind,
	type UnknownNode,
} from '@flowquanta/editor';
export type { NodeKind } from '@flowquanta/editor';

export type EditorState = {
	flow: FlowDoc;
	selectedId: string | null;
	projectName: string;
	projectPath: string | null;
	activePane: 'flow' | 'skills' | 'code' | 'ai' | 'ai-settings' | 'pages' | 'release' | 'cloud';
	setFlow: (flow: FlowDoc) => void;
	select: (id: string | null) => void;
	setName: (name: string) => void;
	setProject: (name: string, path: string | null) => void;
	setPane: (pane: EditorState['activePane']) => void;
	add: (kind: NodeKind) => string;
	addChild: (parentId: string, slot: string, kind: NodeKind) => string;
	update: (id: string, patch: Record<string, unknown>) => void;
	remove: (id: string) => void;
	reorder: (ids: string[]) => void;
};

const baseFlow = (name = 'main'): FlowDoc => ({
	irVersion: 1,
	id: 'flow_main',
	name,
	description: '',
	inputs: [],
	outputs: [],
	body: [],
});
const flowStore = create<EditorState>()(
	temporal(
		(set, get) => ({
			flow: baseFlow(),
			selectedId: null,
			projectName: '未命名项目',
			projectPath: null,
			activePane: 'flow',
			setFlow: (flow) => set({ flow, selectedId: null }),
			select: (id) => set({ selectedId: id }),
			setName: (name) => set((state) => ({ flow: { ...state.flow, name } })),
			setProject: (projectName, projectPath) => set({ projectName, projectPath }),
			setPane: (activePane) => set({ activePane }),
			add: (kind) => {
				const item = createStatement(kind);
				set((state) => ({ flow: { ...state.flow, body: [...state.flow.body, item] } }));
				get().select(item.id);
				return item.id;
			},
			addChild: (parentId, slot, kind) => {
				const item = createStatement(kind);
				set((state) => ({
					flow: {
						...state.flow,
						body: insertInSlot(
							state.flow.body as unknown as UnknownNode[],
							parentId,
							slot,
							item as unknown as UnknownNode,
						) as unknown as Statement[],
					},
				}));
				get().select(item.id);
				return item.id;
			},
			update: (id, patch) =>
				set((state) => ({
					flow: {
						...state.flow,
						body: patchTree(
							state.flow.body as unknown as UnknownNode[],
							id,
							patch,
						) as unknown as Statement[],
					},
				})),
			remove: (id) =>
				set((state) => ({
					flow: {
						...state.flow,
						body: removeTree(
							state.flow.body as unknown as UnknownNode[],
							id,
						) as unknown as Statement[],
					},
					selectedId: state.selectedId === id ? null : state.selectedId,
				})),
			reorder: (ids) =>
				set((state) => {
					const byId = new Map(state.flow.body.map((node) => [node.id, node]));
					const reordered = ids
						.map((id) => byId.get(id))
						.filter((node): node is Statement => Boolean(node));
					return reordered.length === state.flow.body.length
						? { flow: { ...state.flow, body: reordered } }
						: state;
				}),
		}),
		{
			limit: 100,
			partialize: (state) => ({ flow: state.flow }),
			equality: (past, current) => past.flow === current.flow,
		},
	),
);

export const useEditorStore = flowStore;
export const useHistoryStore = flowStore.temporal;
export const blankFlow = baseFlow;
