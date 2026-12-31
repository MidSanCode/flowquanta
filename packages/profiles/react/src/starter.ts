import { FlowDocSchema, PageDocSchema } from '@flowquanta/ir';
/** A self-contained starter; the Flow returns a task and the page owns the list. */
export function todoStarter() {
	const flow = FlowDocSchema.parse({
		irVersion: 1,
		id: 'add_todo',
		name: 'addTodo',
		inputs: [{ name: 'task', type: 'string' }],
		outputs: [{ name: 'item', type: 'string' }],
		body: [{ id: 'accept', kind: 'return', value: { kind: 'var', name: 'task' } }],
	});
	const page = PageDocSchema.parse({
		irVersion: 1,
		id: 'todos',
		title: '待办列表',
		route: '/',
		layout: 'compact',
		components: [
			{ id: 'title', kind: 'heading', props: { text: '待办列表' } },
			{
				id: 'addRow',
				kind: 'row',
				style: { gap: 'sm' },
				children: [
					{ id: 'draft', kind: 'input', props: { placeholder: '下一件要做的事', binding: 'task' } },
					{
						id: 'add',
						kind: 'button',
						props: { text: '添加待办' },
						events: { click: 'submitTask' },
						comment: '通过流程接收新任务',
					},
				],
			},
			{ id: 'items', kind: 'list', props: { binding: 'tasks' } },
		],
		dataBindings: [
			{ id: 'task', source: 'input', flowId: flow.id, field: 'task', initial: '' },
			{ id: 'tasks', source: 'state', initial: ['核对本周计划', '整理会议记录'] },
		],
		actions: [
			{
				id: 'submitTask',
				kind: 'callFlow',
				flowId: flow.id,
				inputs: [{ field: 'task', binding: 'task' }],
				append: { field: 'item', binding: 'tasks' },
			},
		],
	});
	return { flow, page };
}
