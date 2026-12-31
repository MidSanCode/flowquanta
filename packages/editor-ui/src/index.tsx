import React, { memo, useMemo } from 'react';
import {
	Background,
	BackgroundVariant,
	Controls,
	Handle,
	Position,
	ReactFlow,
	type Edge,
	type Node,
	type NodeProps,
} from '@xyflow/react';
import { validateFlow, type FlowDoc, type Statement } from '@flowquanta/ir';
import { layoutSequentialNodes } from './layout';

type FlowNodeData = { statement: Statement; diagnostics: string[]; onPick: (id: string) => void };
type FlowNode = Node<FlowNodeData, 'flowNode'>;

const kindTitle: Record<string, string> = {
	let: '赋值',
	assign: '更新变量',
	if: '条件分支',
	foreach: '遍历集合',
	while: '循环条件',
	try: '异常处理',
	return: '返回结果',
	note: '说明',
	nl: '自然语言',
	http: 'HTTP 请求',
	file: '文件操作',
	break: '跳出循环',
	continue: '继续循环',
	switch: '多路分支',
};
const palettes: Record<string, string> = {
	let: 'data',
	assign: 'data',
	if: 'control',
	switch: 'control',
	foreach: 'control',
	while: 'control',
	try: 'exception',
	nl: 'ai',
	http: 'integration',
	file: 'integration',
	return: 'terminal',
	note: 'note',
};

function slotsOf(statement: Statement): { name: string; title: string; items: Statement[] }[] {
	const node = statement as unknown as Record<string, unknown>;
	if (node.kind === 'if')
		return [
			{ name: 'then', title: '满足条件', items: node.then as Statement[] },
			{ name: 'else', title: '否则', items: node.else as Statement[] },
		];
	if (node.kind === 'switch')
		return [
			...(node.cases as { match: unknown; body: Statement[] }[]).map((item, index) => ({
				name: `case_${index}`,
				title: `分支 ${index + 1}`,
				items: item.body,
			})),
			{ name: 'default', title: '默认分支', items: node.default as Statement[] },
		];
	if (node.kind === 'foreach' || node.kind === 'while' || node.kind === 'doWhile')
		return [
			{
				name: 'body',
				title: node.kind === 'foreach' ? '每项执行' : '循环体',
				items: node.body as Statement[],
			},
		];
	if (node.kind === 'try')
		return [
			{ name: 'body', title: '尝试', items: node.body as Statement[] },
			...(node.catch
				? [{ name: 'catch', title: '捕获错误', items: (node.catch as { body: Statement[] }).body }]
				: []),
			{ name: 'finally', title: '总是执行', items: node.finally as Statement[] },
		];
	return [];
}

function summary(statement: Statement): string {
	const node = statement as unknown as Record<string, unknown>;
	if (node.kind === 'let') return `${String(node.name)} ← 表达式`;
	if (node.kind === 'if') return '按条件进入不同执行槽';
	if (node.kind === 'switch') return '按值匹配分支后执行';
	if (node.kind === 'foreach') return `逐项处理 ${String(node.item)}`;
	if (node.kind === 'while') return '条件成立时重复执行';
	if (node.kind === 'return') return '结束流程并返回';
	if (node.kind === 'nl') return String(node.intent);
	if (node.kind === 'note') return String(node.text);
	if (node.kind === 'http') return `${String(node.method)} 请求`;
	if (node.kind === 'file') return `文件${String(node.op)}`;
	return kindTitle[String(node.kind)] ?? String(node.kind);
}

function Glyph({
	name,
	size = 17,
}: {
	name: 'flow' | 'branch' | 'comment' | 'plus';
	size?: number;
}): React.JSX.Element {
	const paths = {
		flow: 'M4 5h6v5H4zM14 14h6v5h-6zM10 7.5h3a2 2 0 0 1 2 2V14M7 10v5a2 2 0 0 0 2 2h5',
		branch: 'M6 4v5a3 3 0 0 0 3 3h6a3 3 0 0 1 3 3v5M6 4v5a3 3 0 0 1 3 3h6a3 3 0 0 0 3-3V4',
		comment:
			'M20 11.5a7.5 7.5 0 0 1-8 7.5 8.4 8.4 0 0 1-3-.6L4 20l1.5-4A7 7 0 0 1 4 11.5 7.5 7.5 0 0 1 12 4a7.5 7.5 0 0 1 8 7.5Z',
		plus: 'M12 5v14M5 12h14',
	};
	return (
		<svg
			aria-hidden="true"
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d={paths[name]} />
		</svg>
	);
}

const FlowNodeView = memo(({ data, selected }: NodeProps<FlowNode>): React.JSX.Element => {
	const { statement } = data;
	const slots = slotsOf(statement);
	return (
		<div
			className={`flow-node ${palettes[statement.kind] ?? 'data'} ${selected ? 'is-selected' : ''}`}
			onClick={() => data.onPick(statement.id)}
		>
			<Handle
				type="target"
				position={Position.Top}
				isConnectable={false}
				className="sequence-handle"
			/>
			<div className="node-heading">
				<span className="node-symbol">
					<Glyph
						name={
							statement.kind === 'if' ? 'branch' : statement.kind === 'note' ? 'comment' : 'flow'
						}
					/>
				</span>
				<span className="node-title">{kindTitle[statement.kind] ?? statement.kind}</span>
				<span className="node-id">{statement.id}</span>
				{data.diagnostics.length > 0 && (
					<span className="node-error" title={data.diagnostics.join('\n')}>
						!
					</span>
				)}
			</div>
			<div className="node-summary">{summary(statement)}</div>
			{slots.length > 0 && (
				<div className="node-slots">
					{slots.map((slot) => (
						<div className="node-slot" key={slot.name}>
							<span className="slot-branch" />
							<span className="slot-title">{slot.title}</span>
							<span className="slot-count">{slot.items.length}</span>
							<div className="slot-preview">
								{slot.items.length ? (
									slot.items
										.slice(0, 2)
										.map((item) => <span key={item.id}>{kindTitle[item.kind] ?? item.kind}</span>)
								) : (
									<span>空槽位</span>
								)}
							</div>
						</div>
					))}
				</div>
			)}
			{(statement.comment || statement.autoComment) && (
				<div className="node-comment">
					<Glyph name="comment" size={13} />
					{statement.comment ? '有用户注释' : '有 AI 建议'}
				</div>
			)}
			<Handle
				type="source"
				position={Position.Bottom}
				isConnectable={false}
				className="sequence-handle"
			/>
		</div>
	);
});

const nodeTypes = { flowNode: FlowNodeView };
function layoutFlow(
	flow: FlowDoc,
	diagnostics: ReturnType<typeof validateFlow>,
	onPick: (id: string) => void,
	selectedId: string | null,
): { nodes: FlowNode[]; edges: Edge[] } {
	const positions = layoutSequentialNodes(
		flow.body.map((statement) => {
			const slots = slotsOf(statement);
			return {
				id: statement.id,
				width: 322,
				height: slots.length
					? Math.min(300, 118 + slots.reduce((sum, slot) => sum + 49 + slot.items.length * 21, 0))
					: 116,
			};
		}),
	);
	const nodes = flow.body.map((statement, index) => {
		const point = positions[index]?.position ?? { x: 250, y: 100 };
		const issues = diagnostics
			.filter((diagnostic) => diagnostic.nodeId === statement.id)
			.map((diagnostic) => diagnostic.message);
		return {
			id: statement.id,
			type: 'flowNode',
			position: { x: point.x - 161, y: point.y - 58 },
			data: { statement, diagnostics: issues, onPick },
			selected: statement.id === selectedId,
			draggable: true,
			connectable: false,
			selectable: true,
		} satisfies FlowNode;
	});
	const edges: Edge[] = flow.body.slice(0, -1).map((statement, index) => ({
		id: `${statement.id}-${flow.body[index + 1]!.id}`,
		source: statement.id,
		target: flow.body[index + 1]!.id,
		type: 'smoothstep',
		selectable: false,
		style: { stroke: '#92a6a4', strokeWidth: 1.5 },
	}));
	return { nodes, edges };
}

export type FlowCanvasProps = {
	flow: FlowDoc;
	selectedId: string | null;
	onSelect: (id: string | null) => void;
	onReorder: (ids: string[]) => void;
	emptyMessage?: string;
	onAddFirst?: () => void;
};

type PositionedNode = { id: string; position: { x: number; y: number } };

/** Builds a complete root order after React Flow reports only the nodes moved by a drag. */
export function orderRootNodesByPosition(
	rootIds: readonly string[],
	layoutNodes: readonly PositionedNode[],
	movedNodes: readonly PositionedNode[],
): string[] | undefined {
	const positions = new Map(layoutNodes.map((node) => [node.id, node.position]));
	for (const node of movedNodes) positions.set(node.id, node.position);
	if (rootIds.some((id) => !positions.has(id))) return undefined;
	return rootIds
		.map((id, index) => ({ id, position: positions.get(id)!, index }))
		.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x || a.index - b.index)
		.map(({ id }) => id);
}

export function FlowCanvas({
	flow,
	selectedId,
	onSelect,
	onReorder,
	emptyMessage,
	onAddFirst,
}: FlowCanvasProps): React.JSX.Element {
	const diagnostics = useMemo(() => validateFlow(flow), [flow]);
	const graph = useMemo(
		() => layoutFlow(flow, diagnostics, (id) => onSelect(id), selectedId),
		[flow, diagnostics, onSelect, selectedId],
	);
	return (
		<section className="canvas-shell" aria-label="流程画布">
			<div className="canvas-topline">
				<div>
					<span className="canvas-flow-id">{flow.id}</span>
					<span className="canvas-flow-sep">/</span>
					<strong>{flow.name}</strong>
				</div>
				<div className="canvas-meta">
					<span>{flow.body.length} 个节点</span>
					<span className="meta-divider" />
					<span>{flow.outputs.length} 个输出</span>
				</div>
			</div>
			<div className="flow-canvas">
				<ReactFlow
					nodes={graph.nodes}
					edges={graph.edges}
					nodeTypes={nodeTypes}
					onNodeClick={(_event, node) => onSelect(node.id)}
					onPaneClick={() => onSelect(null)}
					onNodeDragStop={(_event, _node, movedNodes) => {
						const orderedIds = orderRootNodesByPosition(
							flow.body.map((statement) => statement.id),
							graph.nodes,
							movedNodes,
						);
						if (orderedIds) onReorder(orderedIds);
					}}
					nodesConnectable={false}
					fitView
					fitViewOptions={{ padding: 0.28 }}
					minZoom={0.3}
					maxZoom={1.6}
					proOptions={{ hideAttribution: true }}
				>
					<Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#c8d4d0" />
					<Controls showInteractive={false} position="bottom-left" />
				</ReactFlow>
				{flow.body.length === 0 && (
					<div className="empty-flow">
						<div className="empty-branch">
							<span />
							<span />
							<span />
						</div>
						<h2>从第一步开始搭建</h2>
						<p>{emptyMessage ?? '从左侧添加一个节点。条件与循环的内容会留在各自的槽位里。'}</p>
						{onAddFirst && (
							<button onClick={onAddFirst}>
								<Glyph name="plus" size={15} />
								添加条件分支
							</button>
						)}
					</div>
				)}
			</div>
			<div className="canvas-footer">
				<span>
					<kbd>拖动</kbd>调整顺序
				</span>
				<span>
					<kbd>点击</kbd>编辑节点
				</span>
				<span className="canvas-footer-state">
					{selectedId ? `已选择 ${selectedId}` : '画布已就绪'}
				</span>
			</div>
		</section>
	);
}

export { kindTitle as flowNodeTitles };
