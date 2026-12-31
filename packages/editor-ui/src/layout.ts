import dagre from 'dagre';

export type FlowLayoutItem = {
	id: string;
	width: number;
	height: number;
};

export type FlowLayoutPosition = {
	id: string;
	position: { x: number; y: number };
};

/** Layouts sequence nodes with opaque graph keys, never user-controlled Flow IDs. */
export function layoutSequentialNodes(items: readonly FlowLayoutItem[]): FlowLayoutPosition[] {
	const graph = new dagre.graphlib.Graph();
	graph.setDefaultEdgeLabel(() => ({}));
	graph.setGraph({ rankdir: 'TB', ranksep: 52, nodesep: 44, marginx: 36, marginy: 26 });
	const graphKey = (index: number) => `flow-node-${index}`;
	items.forEach((item, index) =>
		graph.setNode(graphKey(index), { width: item.width, height: item.height }),
	);
	for (let index = 0; index < items.length - 1; index++)
		graph.setEdge(graphKey(index), graphKey(index + 1));
	dagre.layout(graph);
	return items.map((item, index) => {
		const point = graph.node(graphKey(index));
		if (!point) throw new Error(`Flow canvas layout omitted node ${index}.`);
		return { id: item.id, position: { x: point.x, y: point.y } };
	});
}
