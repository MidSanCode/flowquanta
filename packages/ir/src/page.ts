import { z } from 'zod';
import type { Diagnostic, FlowDoc, TypeRef } from './index.js';
export const componentKinds = [
	'container',
	'row',
	'col',
	'card',
	'text',
	'heading',
	'button',
	'input',
	'select',
	'table',
	'list',
	'form',
	'image',
	'link',
] as const;
export const uiComponentKinds = Object.freeze([
	...componentKinds,
	'appBar',
	'drawer',
	'tabBar',
	'listView',
	'textField',
	'switch',
	'slider',
	'dialog',
	'snackbar',
	'datePicker',
	'webView',
] as const);
export type UiPlatform = 'web' | 'flutter' | 'desktop';
export type UiPlatformCapabilities = {
	platform: UiPlatform;
	rendererStatus: 'available' | 'not-implemented';
	generatorStatus: 'available' | 'not-implemented';
	supportedComponents: readonly (typeof uiComponentKinds)[number][];
	unsupportedComponents: readonly (typeof uiComponentKinds)[number][];
	generatorSupportedComponents: readonly (typeof uiComponentKinds)[number][];
	generatorUnsupportedComponents: readonly (typeof uiComponentKinds)[number][];
};
const semanticComponentKinds = Object.freeze(uiComponentKinds.slice(componentKinds.length));
export const uiPlatformCapabilities: Readonly<Record<UiPlatform, UiPlatformCapabilities>> =
	Object.freeze({
		web: Object.freeze({
			platform: 'web',
			rendererStatus: 'available',
			generatorStatus: 'available',
			supportedComponents: Object.freeze([...componentKinds]),
			unsupportedComponents: semanticComponentKinds,
			generatorSupportedComponents: Object.freeze([...componentKinds]),
			generatorUnsupportedComponents: semanticComponentKinds,
		}),
		flutter: Object.freeze({
			platform: 'flutter',
			rendererStatus: 'not-implemented',
			generatorStatus: 'available',
			supportedComponents: Object.freeze([] as (typeof uiComponentKinds)[number][]),
			unsupportedComponents: Object.freeze([...uiComponentKinds]),
			generatorSupportedComponents: Object.freeze(
				uiComponentKinds.filter((kind) => kind !== 'webView'),
			),
			generatorUnsupportedComponents: Object.freeze(['webView'] as const),
		}),
		desktop: Object.freeze({
			platform: 'desktop',
			rendererStatus: 'not-implemented',
			generatorStatus: 'not-implemented',
			supportedComponents: Object.freeze([] as (typeof uiComponentKinds)[number][]),
			unsupportedComponents: Object.freeze([...uiComponentKinds]),
			generatorSupportedComponents: Object.freeze([] as (typeof uiComponentKinds)[number][]),
			generatorUnsupportedComponents: Object.freeze([...uiComponentKinds]),
		}),
	});

/** Renderer support declaration only; this does not generate platform UI code. */
export function getUiPlatformCapabilities(platform: UiPlatform): UiPlatformCapabilities {
	return uiPlatformCapabilities[platform];
}
export const containers = new Set<string>(['container', 'row', 'col', 'card', 'form']);
const id = z
	.string()
	.regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/)
	.refine((v) => !['constructor', 'prototype', 'toString'].includes(v));
const route = z.string().regex(/^\/(?:[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*)?$/);
const url = z
	.string()
	.url()
	.regex(/^https?:\/\//i)
	.refine((v) => {
		try {
			const u = new URL(v);
			return !u.username && !u.password;
		} catch {
			return false;
		}
	});
const comments = {
	comment: z.string().optional(),
	autoComment: z.string().optional(),
	commentLocked: z.boolean().optional(),
};
const base = z
	.object({
		id,
		kind: z.enum(componentKinds),
		...comments,
		props: z
			.object({
				text: z.string().optional(),
				placeholder: z.string().optional(),
				href: url.optional(),
				src: url.optional(),
				alt: z.string().optional(),
				options: z.array(z.string()).optional(),
				binding: id.optional(),
			})
			.strict()
			.default({}),
		style: z
			.object({
				gap: z.enum(['none', 'sm', 'md', 'lg']).optional(),
				tone: z.enum(['normal', 'muted', 'accent']).optional(),
				align: z.enum(['start', 'center', 'end']).optional(),
			})
			.strict()
			.default({}),
		events: z
			.object({ click: id.optional(), change: id.optional(), submit: id.optional() })
			.strict()
			.optional(),
	})
	.strict();
export type PageNode = z.infer<typeof base> & { children: PageNode[] };
export const PageNodeSchema: z.ZodType<PageNode, z.ZodTypeDef, unknown> = z.lazy(() =>
	base.extend({ children: z.array(PageNodeSchema).default([]) }),
);
export type BindingData =
	null | string | number | boolean | BindingData[] | { [key: string]: BindingData };
const data: z.ZodType<BindingData> = z.lazy(() =>
	z.union([z.string(), z.number().finite(), z.boolean(), z.null(), z.array(data), z.record(data)]),
);
const bindingTypeSchema: z.ZodType<TypeRef> = z.lazy(
	() =>
		z.union([
			z.enum(['string', 'number', 'integer', 'boolean', 'null', 'any']),
			z.object({ kind: z.literal('list'), item: bindingTypeSchema }),
			z.object({ kind: z.literal('map'), value: bindingTypeSchema }),
			z.object({ kind: z.literal('record'), modelId: z.string().min(1) }),
		]) as z.ZodType<TypeRef>,
);
export const BindingSchema = z
	.object({
		id,
		source: z.enum(['state', 'input', 'output']),
		initial: data,
		type: bindingTypeSchema.optional(),
		flowId: id.optional(),
		field: z.string().min(1).optional(),
	})
	.strict();
export const ActionSchema = z.discriminatedUnion('kind', [
	z
		.object({
			id,
			kind: z.literal('callFlow'),
			flowId: id,
			inputs: z.array(z.object({ field: z.string(), binding: id }).strict()).default([]),
			append: z.object({ field: z.string(), binding: id }).strict().optional(),
		})
		.strict(),
	z.object({ id, kind: z.literal('setState'), binding: id, value: data }).strict(),
	z.object({ id, kind: z.literal('navigate'), route }).strict(),
	z.object({ id, kind: z.literal('openLink'), url }).strict(),
]);
export const PageDocSchema = z
	.object({
		irVersion: z.literal(1),
		id,
		route,
		title: z.string().min(1),
		layout: z.enum(['compact', 'wide']),
		components: z.array(PageNodeSchema),
		dataBindings: z.array(BindingSchema),
		actions: z.array(ActionSchema),
		...comments,
	})
	.strict();
export type PageDoc = z.infer<typeof PageDocSchema>;
export type Binding = z.infer<typeof BindingSchema>;
export type Action = z.infer<typeof ActionSchema>;

const tokenKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const tokenValues = z.record(tokenKey, z.string());
const responsiveBreakpointSchema = z
	.object({
		id,
		name: z.string().min(1),
		minWidth: z.number().finite().min(0).optional(),
		maxWidth: z.number().finite().min(0).optional(),
	})
	.strict()
	.refine(
		(item) =>
			item.minWidth === undefined || item.maxWidth === undefined || item.minWidth <= item.maxWidth,
		{ message: 'minWidth must not exceed maxWidth' },
	);
const accessibilitySchema = z
	.object({
		label: z.string().min(1).optional(),
		hint: z.string().min(1).optional(),
		role: z
			.enum(['button', 'link', 'image', 'heading', 'navigation', 'status', 'group'])
			.optional(),
		decorative: z.boolean().optional(),
	})
	.strict();
const uiPropsSchema = z
	.object({
		text: z.string().optional(),
		placeholder: z.string().optional(),
		href: url.optional(),
		src: url.optional(),
		alt: z.string().optional(),
		options: z.array(z.string()).optional(),
		binding: id.optional(),
		resourceId: id.optional(),
	})
	.strict()
	.default({});
const uiStyleSchema = z
	.object({
		gap: z.enum(['none', 'sm', 'md', 'lg']).optional(),
		tone: z.enum(['normal', 'muted', 'accent']).optional(),
		align: z.enum(['start', 'center', 'end']).optional(),
		tokens: z
			.object({
				color: tokenKey.optional(),
				backgroundColor: tokenKey.optional(),
				spacing: tokenKey.optional(),
				radius: tokenKey.optional(),
				typography: tokenKey.optional(),
				shadow: tokenKey.optional(),
			})
			.strict()
			.optional(),
	})
	.strict()
	.default({});
const uiBase = base.extend({
	kind: z.enum(uiComponentKinds),
	props: uiPropsSchema,
	style: uiStyleSchema,
});
export type UiPageNode = Omit<PageNode, 'kind' | 'props' | 'style' | 'children'> & {
	kind: (typeof uiComponentKinds)[number];
	props: z.infer<typeof uiPropsSchema>;
	style: z.infer<typeof uiStyleSchema>;
	accessibility?: z.infer<typeof accessibilitySchema> | undefined;
	children: UiPageNode[];
};
export const UiPageNodeSchema: z.ZodType<UiPageNode, z.ZodTypeDef, unknown> = z.lazy(() =>
	uiBase.extend({
		accessibility: accessibilitySchema.optional(),
		children: z.array(UiPageNodeSchema).default([]),
	}),
);

export const UiResourceSchema = z
	.object({
		id,
		kind: z.enum(['image', 'icon', 'font', 'file']),
		path: z
			.string()
			.regex(/^assets\/[A-Za-z0-9._/-]+$/)
			.refine((path) => !path.split('/').some((part) => part === '.' || part === '..')),
		mediaType: z.string().min(1).optional(),
	})
	.strict();
export const UiNavigationSchema = z
	.object({
		initialRoute: route.optional(),
		items: z
			.array(
				z
					.object({
						id,
						route,
						label: z.string().min(1),
						iconResourceId: id.optional(),
					})
					.strict(),
			)
			.default([]),
	})
	.strict();
export const UiDocSchema = PageDocSchema.extend({
	components: z.array(UiPageNodeSchema),
	platform: z.enum(['web', 'flutter', 'desktop']).optional(),
	designTokens: z
		.object({
			colors: tokenValues.optional(),
			spacing: z.record(tokenKey, z.union([z.string(), z.number().finite()])).optional(),
			radii: z.record(tokenKey, z.union([z.string(), z.number().finite()])).optional(),
			typography: z
				.record(
					tokenKey,
					z
						.object({
							fontFamily: z.string().optional(),
							fontSize: z.union([z.string(), z.number().finite()]).optional(),
							fontWeight: z.union([z.string(), z.number().finite()]).optional(),
							lineHeight: z.union([z.string(), z.number().finite()]).optional(),
						})
						.strict(),
				)
				.optional(),
			shadows: tokenValues.optional(),
		})
		.strict()
		.optional(),
	responsive: z.array(responsiveBreakpointSchema).optional(),
	navigation: UiNavigationSchema.optional(),
	theme: z
		.object({
			mode: z.enum(['light', 'dark', 'system']).optional(),
			backgroundColor: tokenKey.optional(),
			foregroundColor: tokenKey.optional(),
			primaryColor: tokenKey.optional(),
		})
		.strict()
		.optional(),
	accessibility: z
		.object({
			language: z
				.string()
				.regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/)
				.optional(),
			label: z.string().min(1).optional(),
		})
		.strict()
		.optional(),
	resources: z.array(UiResourceSchema).optional(),
});
export type UiDoc = z.infer<typeof UiDocSchema>;
export type UiResource = z.infer<typeof UiResourceSchema>;
export type UiNavigation = z.infer<typeof UiNavigationSchema>;

/** Upgrade a PageDoc or an unmarked UiDoc without dropping optional UI fields. */
export function upgradePageDocToUiDoc(page: PageDoc | UiDoc): UiDoc {
	const platform = 'platform' in page ? (page.platform ?? 'web') : 'web';
	return UiDocSchema.parse({ ...page, platform });
}

export function pageNodes(nodes: PageNode[]): PageNode[] {
	return nodes.flatMap((n) => [n, ...pageNodes(n.children)]);
}
export function uiPageNodes(nodes: UiPageNode[]): UiPageNode[] {
	return nodes.flatMap((node) => [node, ...uiPageNodes(node.children)]);
}
function accepts(t: TypeRef, value: BindingData): boolean {
	if (t === 'any') return true;
	if (typeof t === 'object') {
		if (t.kind === 'list')
			return Array.isArray(value) && value.every((item) => accepts(t.item, item));
		if (t.kind === 'map')
			return (
				value !== null &&
				typeof value === 'object' &&
				!Array.isArray(value) &&
				Object.values(value).every((item) => accepts(t.value, item))
			);
		return value !== null && typeof value === 'object' && !Array.isArray(value);
	}
	if (t === 'null') return value === null;
	return t === 'integer'
		? typeof value === 'number' && Number.isInteger(value)
		: typeof value === t;
}
/** Validate references against the project, never execute bindings or arbitrary JS. */
export function validatePage(
	input: unknown,
	flows: readonly FlowDoc[],
	routes?: readonly string[],
): Diagnostic[] {
	const parsed = PageDocSchema.safeParse(input);
	if (!parsed.success)
		return parsed.error.issues.map((i) => ({
			severity: 'error',
			code: 'PAGE_SCHEMA',
			message: `${i.path.join('.')}: ${i.message}`,
		}));
	const p = parsed.data,
		issues: Diagnostic[] = [];
	const fail = (code: string, nodeId: string, message: string) =>
		issues.push({ severity: 'error', nodeId, code, message });
	const bindings = new Map(p.dataBindings.map((b) => [b.id, b])),
		actions = new Map(p.actions.map((a) => [a.id, a]));
	const flow = (key: string | undefined) => flows.find((f) => f.id === key);
	for (const list of [p.dataBindings, p.actions, pageNodes(p.components)]) {
		const seen = new Set<string>();
		for (const n of list) {
			if (seen.has(n.id)) fail('PAGE_DUPLICATE', n.id, `重复 ID：${n.id}`);
			seen.add(n.id);
		}
	}
	for (const b of p.dataBindings) {
		if (b.source === 'state') continue;
		const f = flow(b.flowId),
			field = f?.[b.source === 'input' ? 'inputs' : 'outputs'].find((v) => v.name === b.field);
		if (!field) fail('BINDING_FIELD', b.id, '请选择有效的 Flow 字段');
		else if (!accepts(field.type, b.initial))
			fail('BINDING_TYPE', b.id, '初始值与 Flow 字段类型不匹配');
	}
	for (const a of p.actions) {
		if (a.kind === 'navigate' && routes && !routes.includes(a.route))
			fail('PAGE_ROUTE', a.id, `未找到路由 ${a.route}`);
		if (a.kind === 'setState') {
			const b = bindings.get(a.binding);
			if (!b || b.source === 'output' || typeof b.initial !== typeof a.value)
				fail('ACTION_STATE', a.id, '目标不可写或值类型错误');
		}
		if (a.kind !== 'callFlow') continue;
		const f = flow(a.flowId);
		if (!f) {
			fail('ACTION_FLOW', a.id, `未找到 Flow：${a.flowId}`);
			continue;
		}
		const fields = new Set<string>();
		for (const arg of a.inputs) {
			const b = bindings.get(arg.binding),
				v = f.inputs.find((v) => v.name === arg.field);
			if (fields.has(arg.field) || !b || !v || !accepts(v.type, b.initial))
				fail('ACTION_INPUT', a.id, `请检查输入 ${arg.field} 的绑定与类型`);
			fields.add(arg.field);
		}
		for (const v of f.inputs)
			if (!v.default && !v.optional && !fields.has(v.name))
				fail('ACTION_REQUIRED', a.id, `缺少必填输入 ${v.name}`);
		if (a.append) {
			const b = bindings.get(a.append.binding);
			if (
				!b ||
				b.source !== 'state' ||
				!Array.isArray(b.initial) ||
				!f.outputs.some((v) => v.name === a.append?.field && v.type === 'string')
			)
				fail('ACTION_APPEND', a.id, '追加需要字符串输出和列表状态');
		}
	}
	function visit(n: PageNode, inForm: boolean) {
		const key = n.props.binding,
			b = key && bindings.get(key),
			array = ['list', 'table'].includes(n.kind),
			editor = ['input', 'select'].includes(n.kind);
		if ((n.children.length && !containers.has(n.kind)) || (inForm && n.kind === 'form'))
			fail('PAGE_TREE', n.id, '此处不能嵌套子组件');
		if (key && !b) fail('BINDING_MISSING', n.id, `绑定不存在：${key}`);
		if (
			b &&
			((editor && (b.source === 'output' || typeof b.initial !== 'string')) ||
				array !== Array.isArray(b.initial) ||
				!['text', 'heading', 'input', 'button', 'select', 'list', 'table', 'link'].includes(n.kind))
		)
			fail('BINDING_TYPE', n.id, '组件与绑定类型不匹配');
		for (const [event, ref] of Object.entries(n.events ?? {})) {
			const allowed =
				event === 'submit'
					? n.kind === 'form'
					: event === 'change'
						? editor
						: ['button', 'link'].includes(n.kind);
			if (!allowed || !ref || !actions.has(ref))
				fail('PAGE_EVENT', n.id, `请检查事件 ${event} 和动作 ${ref}`);
		}
		for (const child of n.children) visit(child, inForm || n.kind === 'form');
	}
	for (const n of p.components) visit(n, false);
	return issues;
}

export type UiDocValidationOptions = {
	routes?: readonly string[];
};

function sameType(left: TypeRef, right: TypeRef): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function validateInitialType(type: TypeRef, value: BindingData): boolean {
	return accepts(type, value);
}

/** Validate a UiDoc against Flow contracts and references without executing UI actions. */
export function validateUiDoc(
	input: unknown,
	flows: readonly FlowDoc[],
	options: UiDocValidationOptions = {},
): Diagnostic[] {
	const parsed = UiDocSchema.safeParse(input);
	if (!parsed.success)
		return parsed.error.issues.map((issue) => ({
			severity: 'error',
			code: 'UI_SCHEMA',
			message: `${issue.path.join('.')}: ${issue.message}`,
		}));
	const doc = parsed.data;
	const diagnostics: Diagnostic[] = [];
	const fail = (code: string, message: string, nodeId?: string) =>
		diagnostics.push({ severity: 'error', code, message, ...(nodeId ? { nodeId } : {}) });
	const warn = (code: string, message: string, nodeId?: string) =>
		diagnostics.push({ severity: 'warning', code, message, ...(nodeId ? { nodeId } : {}) });
	const newKindProjection: Partial<Record<UiPageNode['kind'], PageNode['kind']>> = {
		appBar: 'container',
		drawer: 'container',
		tabBar: 'row',
		listView: 'list',
		textField: 'input',
		switch: 'text',
		slider: 'text',
		dialog: 'container',
		snackbar: 'text',
		datePicker: 'text',
		webView: 'container',
	};
	const newKinds = new Set<string>(semanticComponentKinds);
	const stripNode = (node: UiPageNode): PageNode => {
		const { accessibility: _accessibility, props, style, children, ...baseNode } = node;
		const { resourceId: _resourceId, ...baseProps } = props;
		const { tokens: _tokens, ...baseStyle } = style;
		void _accessibility;
		void _resourceId;
		void _tokens;
		const projectedProps =
			node.kind === 'switch' || node.kind === 'slider' || node.kind === 'datePicker'
				? (() => {
						const { binding: _binding, ...rest } = baseProps;
						void _binding;
						return rest;
					})()
				: baseProps;
		return {
			...baseNode,
			kind: newKindProjection[node.kind] ?? (node.kind as PageNode['kind']),
			props: projectedProps,
			style: baseStyle,
			events: newKinds.has(node.kind) ? undefined : node.events,
			children: children.map(stripNode),
		};
	};
	const {
		platform: _platform,
		designTokens: _designTokens,
		responsive: _responsive,
		navigation: _navigation,
		theme: _theme,
		accessibility: _accessibility,
		resources: _resources,
		...legacyFields
	} = doc;
	void _platform;
	void _designTokens;
	void _responsive;
	void _navigation;
	void _theme;
	void _accessibility;
	void _resources;
	const legacy: PageDoc = {
		...legacyFields,
		components: doc.components.map(stripNode),
	};
	diagnostics.push(...validatePage(legacy, flows, options.routes));

	const bindings = new Map(doc.dataBindings.map((binding) => [binding.id, binding]));
	const actionIds = new Set(doc.actions.map((action) => action.id));
	const resources = new Map((doc.resources ?? []).map((resource) => [resource.id, resource]));
	const routes = options.routes ? new Set(options.routes) : undefined;
	const tokenSets = {
		color: new Set(Object.keys(doc.designTokens?.colors ?? {})),
		backgroundColor: new Set(Object.keys(doc.designTokens?.colors ?? {})),
		spacing: new Set(Object.keys(doc.designTokens?.spacing ?? {})),
		radius: new Set(Object.keys(doc.designTokens?.radii ?? {})),
		typography: new Set(Object.keys(doc.designTokens?.typography ?? {})),
		shadow: new Set(Object.keys(doc.designTokens?.shadows ?? {})),
	};
	const breakpointIds = new Set<string>();
	for (const breakpoint of doc.responsive ?? []) {
		if (breakpointIds.has(breakpoint.id))
			fail('UI_BREAKPOINT_DUPLICATE', `重复断点 ID：${breakpoint.id}`, breakpoint.id);
		breakpointIds.add(breakpoint.id);
	}
	const resourceIds = new Set<string>();
	for (const resource of doc.resources ?? []) {
		if (resourceIds.has(resource.id))
			fail('UI_RESOURCE_DUPLICATE', `重复资源 ID：${resource.id}`, resource.id);
		resourceIds.add(resource.id);
	}
	const navigationIds = new Set<string>();
	for (const item of doc.navigation?.items ?? []) {
		if (navigationIds.has(item.id)) fail('UI_NAV_DUPLICATE', `重复导航项 ID：${item.id}`, item.id);
		navigationIds.add(item.id);
		if (routes && !routes.has(item.route))
			fail('UI_NAV_TARGET', `导航目标路由不存在：${item.route}`, item.id);
		if (item.iconResourceId && !resources.has(item.iconResourceId))
			fail('UI_RESOURCE_MISSING', `图标资源不存在：${item.iconResourceId}`, item.id);
	}
	if (doc.navigation?.initialRoute && routes && !routes.has(doc.navigation.initialRoute))
		fail('UI_NAV_TARGET', `初始导航路由不存在：${doc.navigation.initialRoute}`, doc.id);
	for (const binding of doc.dataBindings) {
		if (!binding.type) continue;
		if (!validateInitialType(binding.type, binding.initial))
			fail('UI_BINDING_TYPE', `绑定 ${binding.id} 的初始值与声明类型不匹配`, binding.id);
		if (binding.source === 'state') continue;
		const flow = flows.find((candidate) => candidate.id === binding.flowId);
		const field = flow?.[binding.source === 'input' ? 'inputs' : 'outputs'].find(
			(candidate) => candidate.name === binding.field,
		);
		if (field && !sameType(binding.type, field.type))
			fail('UI_BINDING_TYPE', `绑定 ${binding.id} 的声明类型与 Flow 字段不匹配`, binding.id);
	}
	for (const action of doc.actions) {
		if (action.kind === 'navigate' && routes && !routes.has(action.route))
			fail('UI_ACTION_TARGET', `动作目标路由不存在：${action.route}`, action.id);
		if (action.kind === 'setState') {
			const binding = bindings.get(action.binding);
			if (binding?.type && !validateInitialType(binding.type, action.value))
				fail('UI_ACTION_TYPE', `动作 ${action.id} 的值与绑定类型不匹配`, action.id);
		}
	}
	for (const node of uiPageNodes(doc.components)) {
		if (newKinds.has(node.kind))
			for (const [event, actionId] of Object.entries(node.events ?? {}))
				if (actionId && !actionIds.has(actionId))
					fail('PAGE_EVENT', `事件 ${event} 引用的动作不存在：${actionId}`, node.id);
		if (node.props.resourceId && !resources.has(node.props.resourceId))
			fail('UI_RESOURCE_MISSING', `组件资源不存在：${node.props.resourceId}`, node.id);
		for (const key of Object.keys(tokenSets) as Array<keyof typeof tokenSets>) {
			const name = node.style.tokens?.[key];
			if (name && !tokenSets[key].has(name))
				fail('UI_TOKEN_MISSING', `未定义 ${key} token：${name}`, node.id);
		}
		const binding = node.props.binding ? bindings.get(node.props.binding) : undefined;
		if (binding && node.kind === 'switch' && !accepts('boolean', binding.initial))
			fail('UI_BINDING_TYPE', 'switch 需要 boolean 绑定', node.id);
		if (
			binding &&
			node.kind === 'slider' &&
			!(accepts('number', binding.initial) || accepts('integer', binding.initial))
		)
			fail('UI_BINDING_TYPE', 'slider 需要 number/integer 绑定', node.id);
		if (binding && node.kind === 'datePicker' && !accepts('string', binding.initial))
			fail('UI_BINDING_TYPE', 'datePicker 需要 string 绑定', node.id);
		if (
			['button', 'input', 'select', 'link', 'textField', 'switch', 'slider', 'datePicker'].includes(
				node.kind,
			) &&
			!node.accessibility?.label &&
			!node.props.text
		)
			warn('UI_A11Y_LABEL', '交互组件建议提供可访问性 label', node.id);
		if (
			node.kind === 'image' &&
			!node.props.alt &&
			!node.accessibility?.label &&
			!node.accessibility?.decorative
		)
			warn('UI_A11Y_LABEL', '图片建议提供 alt/label，或标记为 decorative', node.id);
	}
	for (const token of [
		doc.theme?.backgroundColor,
		doc.theme?.foregroundColor,
		doc.theme?.primaryColor,
	])
		if (token && !tokenSets.color.has(token))
			fail('UI_TOKEN_MISSING', `未定义 color token：${token}`, doc.id);
	return diagnostics;
}
