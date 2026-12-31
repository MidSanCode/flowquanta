import { createBrowserProject, registerBrowserAsset, type ProjectFileAdapter } from '@flowquanta/lgdf/browser';

const flow = JSON.stringify({
	ir_version: 1,
	id: 'add_todo',
	name: 'addTodo',
	inputs: [{ name: 'task', type: 'string' }],
	outputs: [{ name: 'item', type: 'string' }],
	body: [{ id: 'accept', kind: 'return', value: { kind: 'var', name: 'task' } }],
});
const page = JSON.stringify({
	ir_version: 1,
	id: 'todos',
	route: '/',
	title: '待办列表',
	layout: 'compact',
	components: [{ id: 'title', kind: 'heading', props: { text: '待办列表' }, style: {}, children: [] }],
	data_bindings: [],
	actions: [],
});

/** Seeds only trusted, bundled IR; generated code is never executed in the browser. */
const seedPromises = new WeakMap<object, Promise<void>>();
export function seedTodoWeb(adapter: ProjectFileAdapter): Promise<void> {
	const existing = seedPromises.get(adapter);
	if (existing) return existing;
	const pending = (async () => {
		try {
			await adapter.readText('info.json');
			return;
		} catch {
			/* First launch. */
		}
		await createBrowserProject(adapter, 'todo-web', '待办列表');
		await registerBrowserAsset(adapter, 'assets/flow/add_todo.flow.json', flow, { type: 'text', mime: 'application/json' });
		await registerBrowserAsset(adapter, 'assets/pages/todos.page.json', page, { type: 'text', mime: 'application/json' });
	})();
	seedPromises.set(adapter, pending);
	return pending;
}
