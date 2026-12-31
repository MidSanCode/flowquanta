import { useState, useRef, type ReactNode, type MouseEvent, type CSSProperties } from 'react';
import {
	containers,
	getUiPlatformCapabilities,
	uiComponentKinds,
	uiPageNodes,
	UiDocSchema,
	UiPageNodeSchema,
	upgradePageDocToUiDoc,
	validateUiDoc,
	type UiDoc,
	type UiPageNode,
	type UiPlatform,
	type PageDoc,
	type PageNode,
	type FlowDoc,
} from '@flowquanta/ir';
import { classes, compileFullStack, pageCss, todoStarter } from '@flowquanta/profiles-react';
import { compileFlutterProject } from '@flowquanta/profiles-flutter';
import type { Project } from '@flowquanta/compiler';
import type { ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { executeFlow } from '@flowquanta/runtime';
import { usePageAI } from './ai-workspace';
import './page-editor.css';

type Props = {
	project: Project;
	pages: UiDoc[];
	adapter: ProjectFileAdapter | undefined;
	update: (pages: UiDoc[], extra?: FlowDoc) => void;
};
const labels = {
	container: '容器',
	row: '横排',
	col: '纵列',
	card: '卡片',
	text: '正文',
	heading: '标题',
	button: '按钮',
	input: '输入框',
	select: '下拉菜单',
	table: '表格',
	list: '列表',
	form: '表单',
	image: '图片',
	link: '链接',
	appBar: '应用栏',
	drawer: '侧边抽屉',
	tabBar: '标签栏',
	listView: '滚动列表',
	textField: '文本字段',
	switch: '开关',
	slider: '滑块',
	dialog: '对话框',
	snackbar: '提示条',
	datePicker: '日期选择器',
	webView: '网页视图',
};
const initial = (p: UiDoc): Record<string, unknown> =>
	Object.fromEntries(p.dataBindings.map((b) => [b.id, b.initial]));
const toUiDoc = (page: UiDoc | PageDoc): UiDoc => {
	const parsed = UiDocSchema.safeParse(page);
	return parsed.success ? parsed.data : upgradePageDocToUiDoc(page as PageDoc);
};
const tokenGroups = [
	['color', '文字颜色'],
	['backgroundColor', '背景颜色'],
	['spacing', '间距令牌'],
	['radius', '圆角令牌'],
	['typography', '字体样式'],
	['shadow', '阴影令牌'],
] as const;
export function PageEditor({ project, pages, adapter, update }: Props) {
	const ai = usePageAI();
	const [pageId, open] = useState(''),
		[selected, select] = useState(''),
		[message, notify] = useState(''),
		[live, preview] = useState(false),
		[state, setState] = useState<Record<string, unknown>>({}),
		[busy, wait] = useState(false);
	const [target, setTarget] = useState<'typescript' | 'python'>('typescript');
	const [breakpointId, setBreakpointId] = useState('auto');
	const uiPages = pages.map(toUiDoc);
	const page = uiPages.find((p) => p.id === pageId) ?? uiPages[0];
	const current = useRef(page);
	current.current = page;
	function switchTo(p: UiDoc) {
		open(p.id);
		select('');
		notify('');
		setState(initial(p));
		setBreakpointId('auto');
	}
	function create(starter: boolean) {
		const { page: demo, flow } = todoStarter();
		const id = 'page_' + crypto.randomUUID().slice(0, 8);
		const next = starter
			? toUiDoc(demo)
			: UiDocSchema.parse({
					irVersion: 1,
					id,
					title: '新页面',
					layout: 'compact',
					route: pages.length ? '/' + id : '/',
					components: [],
					dataBindings: [],
					actions: [],
					platform: 'web',
					accessibility: { language: 'zh-CN' },
					responsive: [
						{ id: 'mobile', name: '手机', maxWidth: 600 },
						{ id: 'desktop', name: '桌面', minWidth: 601 },
					],
				});
		if (pages.some((p) => p.id === next.id || p.route === next.route)) {
			notify('该页面或路由已存在。');
			return;
		}
		if (starter && project.flows.some((f) => f.id === flow.id)) {
			notify('已存在 add_todo 流程，请新建空白页面进行绑定。');
			return;
		}
		update([...uiPages, next], starter ? flow : undefined);
		switchTo(next);
	}
	const addPage = <button onClick={() => create(false)}>新建空白页</button>;
	if (!page)
		return (
			<section className="page-empty">
				<h2>创建第一个页面</h2>
				<p>从待办列表开始，试用输入绑定、按钮调用和列表更新。也可以从空白页搭建。</p>
				<div>
					<button className="solid" onClick={() => create(true)}>
						使用待办模板
					</button>
					{addPage}
				</div>
				<p role="status">{message}</p>
			</section>
		);
	const p = page,
		nodes = uiPageNodes(p.components),
		node = nodes.find((n) => n.id === selected);
	const issues = uiPages.flatMap((doc) =>
		validateUiDoc(doc, project.flows, { routes: uiPages.map((pg) => pg.route) }),
	);
	const values = live ? state : initial(p);
	const platform = p.platform ?? 'web';
	const platformCapabilities = getUiPlatformCapabilities(platform);
	const supportedKinds = new Set<string>(platformCapabilities.supportedComponents);
	const generatorSupportedKinds = new Set<string>(
		platformCapabilities.generatorSupportedComponents,
	);
	const hasUnsupportedComponents = nodes.some((item) => !supportedKinds.has(item.kind));
	const hasUnsupportedGeneratorComponents = nodes.some(
		(item) => !generatorSupportedKinds.has(item.kind),
	);
	const canRenderPlatform = platformCapabilities.rendererStatus === 'available';
	const canExportPlatform =
		platformCapabilities.generatorStatus === 'available' && !hasUnsupportedGeneratorComponents;
	const colors = p.designTokens?.colors ?? {};
	const previewBreakpoint = p.responsive?.find((item) => item.id === breakpointId);
	const previewWidth =
		breakpointId === 'auto'
			? undefined
			: previewBreakpoint?.minWidth !== undefined && previewBreakpoint.maxWidth !== undefined
				? Math.round((previewBreakpoint.minWidth + previewBreakpoint.maxWidth) / 2)
				: (previewBreakpoint?.minWidth ?? previewBreakpoint?.maxWidth ?? 390);
	function patch(change: Partial<UiDoc>) {
		const next = { ...p, ...change } as UiDoc;
		update(uiPages.map((v) => (v.id === p.id ? next : v)));
		notify('');
	}
	function applyJsonField(field: 'designTokens' | 'responsive', raw: string) {
		try {
			const value: unknown = JSON.parse(raw);
			const candidate = UiDocSchema.parse({ ...p, [field]: value });
			patch({ [field]: candidate[field] });
		} catch (err) {
			notify(String(err).slice(0, 240));
		}
	}
	function edit(transform: (items: UiPageNode[], idx: number) => void) {
		const components = structuredClone(p.components);
		function walk(items: UiPageNode[]): boolean {
			const idx = items.findIndex((n) => n.id === selected);
			if (idx >= 0) {
				transform(items, idx);
				return true;
			}
			return items.some((n) => walk(n.children));
		}
		if (walk(components)) patch({ components });
	}
	function setNode(change: Partial<UiPageNode>) {
		edit((arr, i) => {
			arr[i] = { ...arr[i]!, ...change };
		});
	}
	function add(kind: UiPageNode['kind']) {
		const props =
			kind === 'input'
				? { placeholder: '请输入内容' }
				: kind === 'select'
					? { options: ['选项一', '选项二'] }
					: { text: labels[kind] };
		const child = UiPageNodeSchema.parse({
			kind,
			id: 'c_' + crypto.randomUUID().slice(0, 8),
			props,
		});
		if (node && containers.has(node.kind)) setNode({ children: [...node.children, child] });
		else if (node) edit((arr, i) => arr.splice(i + 1, 0, child));
		else patch({ components: [...p.components, child] });
		select(child.id);
	}
	async function run(key?: string, v = state) {
		const action = p.actions.find((a) => a.id === key);
		if (!live || !action || busy) return;
		if (action.kind === 'setState') {
			setState({ ...v, [action.binding]: action.value });
			return;
		}
		if (action.kind === 'navigate') {
			const to = uiPages.find((pg) => pg.route === action.route);
			if (to) switchTo(to);
			return;
		}
		if (action.kind === 'openLink') {
			notify(`预览不打开外部链接：${action.url}`);
			return;
		}
		const flow = project.flows.find((f) => f.id === action.flowId);
		if (!flow) return;
		wait(true);
		try {
			const result = await executeFlow(
				flow,
				Object.fromEntries(action.inputs.map((b) => [b.field, v[b.binding]])),
				{ flows: project.flows },
			);
			if (result.error) throw Error(result.error.message);
			const next = { ...v };
			for (const b of p.dataBindings)
				if (b.source === 'output' && b.flowId === flow.id) next[b.id] = result.outputs[b.field!];
			if (action.append) {
				const { binding, field } = action.append;
				next[binding] = [...(v[binding] as unknown[]), result.outputs[field]];
			}
			setState(next);
			notify(`${flow.name} 已完成`);
		} catch (e) {
			notify(String(e));
		} finally {
			wait(false);
		}
	}
	function draw(n: UiPageNode): ReactNode {
		const { kind, props, events } = n,
			value = props.binding ? values[props.binding] : props.text,
			items: unknown[] = Array.isArray(value) ? value : [];
		if (!supportedKinds.has(kind))
			return (
				<div
					key={n.id}
					className="ui-ir-placeholder"
					data-node={n.id}
					data-picked={(!live && n.id === selected) || undefined}
					onClick={(e) => {
						e.stopPropagation();
						if (!live) select(n.id);
					}}
				>
					{labels[kind]}：
					{platform === 'flutter'
						? 'Flutter 内嵌预览未接入；可导出标准 Flutter 工程'
						: '仅写入 UiDoc IR，当前平台尚未接入预览与生成器'}
				</div>
			);
		const refs = n.style.tokens ?? {};
		const font = refs.typography ? p.designTokens?.typography?.[refs.typography] : undefined;
		const tokenStyle: CSSProperties = {
			color: refs.color ? colors[refs.color] : undefined,
			backgroundColor: refs.backgroundColor ? colors[refs.backgroundColor] : undefined,
			padding:
				refs.spacing && p.designTokens?.spacing?.[refs.spacing] !== undefined
					? String(p.designTokens.spacing[refs.spacing])
					: undefined,
			borderRadius: refs.radius ? p.designTokens?.radii?.[refs.radius] : undefined,
			boxShadow: refs.shadow ? p.designTokens?.shadows?.[refs.shadow] : undefined,
			fontFamily: font?.fontFamily,
			fontSize: font?.fontSize,
			fontWeight: font?.fontWeight as CSSProperties['fontWeight'],
			lineHeight: font?.lineHeight,
		};
		const attrs = {
			className: classes(n as PageNode),
			style: tokenStyle,
			'aria-label': n.accessibility?.label,
			'aria-description': n.accessibility?.hint,
			'aria-hidden': n.accessibility?.decorative || undefined,
			role: n.accessibility?.role,
			'data-node': n.id,
			'data-picked': (!live && n.id === selected) || undefined,
			onClick: (e: MouseEvent) => {
				e.stopPropagation();
				if (!live) {
					e.preventDefault();
					select(n.id);
				} else if (events?.click) void run(events.click);
				else if (n.kind === 'link') notify('编辑器不会打开外部链接。');
			},
		};
		const field = {
			value: String(value ?? ''),
			onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
				if (live) {
					const next = { ...state, [props.binding ?? n.id]: e.target.value };
					setState(next);
					void run(events?.change, next);
				}
			},
		};
		const content = n.children.length ? (
			n.children.map(draw)
		) : !live && containers.has(kind) ? (
			<small>{labels[kind]} · 选择后添加子组件</small>
		) : null;
		switch (kind) {
			case 'heading':
				return (
					<h1 key={n.id} {...attrs}>
						{String(value ?? '')}
					</h1>
				);
			case 'button':
				return (
					<button key={n.id} type={events?.click ? 'button' : 'submit'} {...attrs} disabled={busy}>
						{String(value ?? '')}
					</button>
				);
			case 'input':
				return (
					<input
						key={n.id}
						{...attrs}
						{...field}
						placeholder={props.placeholder}
						aria-label={props.placeholder || n.id}
					/>
				);
			case 'select':
				return (
					<select key={n.id} {...attrs} {...field} aria-label={n.id}>
						{props.options?.map((o, i) => (
							<option key={i}>{o}</option>
						))}
					</select>
				);
			case 'list':
				return (
					<ul key={n.id} {...attrs}>
						{items.map((x, i) => (
							<li key={i}>{typeof x === 'object' ? JSON.stringify(x) : String(x)}</li>
						))}
					</ul>
				);
			case 'table':
				return (
					<table key={n.id} {...attrs}>
						<tbody>
							{items.map((x, i) => (
								<tr key={i}>
									{(x && typeof x === 'object' ? Object.values(x) : [x]).map((c, j) => (
										<td key={j}>{String(c)}</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				);
			case 'image':
				return (
					<div key={n.id} {...attrs}>
						图片：{props.alt || '未设置替代文字'}（导出后加载）
					</div>
				);
			case 'link':
				return (
					<a key={n.id} {...attrs}>
						{String(value ?? '')}
					</a>
				);
			case 'text':
				return (
					<p key={n.id} {...attrs}>
						{String(value ?? '')}
					</p>
				);
			case 'form':
				return (
					<form
						key={n.id}
						{...attrs}
						onSubmit={(e) => {
							e.preventDefault();
							void run(events?.submit);
						}}
					>
						{content}
					</form>
				);
			default:
				return (
					<div key={n.id} {...attrs}>
						{content}
					</div>
				);
		}
	}
	async function generate() {
		if (!adapter) return;
		wait(true);
		try {
			const flutter = platform === 'flutter';
			const result = flutter
				? compileFlutterProject(
						project,
						pages.filter((item) => item.platform === 'flutter'),
					)
				: compileFullStack(project, pages, target, ai.skills, ai.config.budget);
			if (!result.files.length) throw Error(result.diagnostics.map((d) => d.message).join('；'));
			const root = flutter ? 'dist/flutter-app' : 'dist/web-' + target;
			for (const file of result.files) {
				const path = root + '/' + file.path;
				await adapter.mkdir(path.slice(0, path.lastIndexOf('/')));
				await adapter.writeText(path, file.content);
			}
			const resources = flutter
				? pages
						.flatMap((page) => page.resources ?? [])
						.filter(
							(item, index, all) => all.findIndex((other) => other.path === item.path) === index,
						)
				: [];
			for (const resource of resources) {
				const path = `${root}/${resource.path}`;
				await adapter.mkdir(path.slice(0, path.lastIndexOf('/')));
				await adapter.writeBytes(path, await adapter.readBytes(resource.path));
			}
			notify(
				`已导出 ${result.files.length} 个文件${resources.length ? `和 ${resources.length} 个资源` : ''}到 ${root}，工具链检查状态见 README。`,
			);
		} catch (e) {
			notify(String(e));
		} finally {
			wait(false);
		}
	}
	async function suggest(n: UiPageNode) {
		if (!ai.aiSupported) {
			notify('当前 Profile 暂不支持 AI 页面注释；不会发起模型请求。');
			return;
		}
		const context = ai.context();
		if (!context) return;
		wait(true);
		if (!supportedKinds.has(n.kind)) {
			notify('当前组件仅写入 UiDoc IR，暂不发送 AI 注释请求。');
			return;
		}
		try {
			const text = await ai.generator.suggestPage(n as PageNode, context);
			if (text && current.current === p) setNode({ autoComment: text });
			else notify('页面已更改或注释策略禁止补全。');
		} catch (e) {
			notify(String(e));
		} finally {
			wait(false);
		}
	}
	const event =
		node?.kind === 'form'
			? 'submit'
			: node?.kind === 'input' || node?.kind === 'select'
				? 'change'
				: 'click';
	return (
		<section className="page-desk">
			<style>{pageCss}</style>
			<aside className="page-tools">
				<label>
					页面
					<select
						disabled={busy}
						value={p.id}
						onChange={(e) => switchTo(uiPages.find((pg) => pg.id === e.target.value)!)}
					>
						{uiPages.map((pg) => (
							<option key={pg.id} value={pg.id}>
								{pg.title}
							</option>
						))}
					</select>
				</label>
				{!live && (
					<>
						{addPage}
						<h3>添加组件</h3>
						<div className="component-list">
							{uiComponentKinds.map((k) => (
								<button
									key={k}
									title={
										generatorSupportedKinds.has(k)
											? canRenderPlatform
												? '当前平台可以预览和生成'
												: '可导出为标准 Flutter 工程；桌面内嵌预览未接入'
											: '可编辑 UiDoc IR；当前平台生成器不支持此组件'
									}
									onClick={() => add(k)}
								>
									{labels[k]}{' '}
									<small>
										canRenderPlatform && supportedKinds.has(k) ? '可预览' :
										generatorSupportedKinds.has(k) ? '可生成' : '仅 IR'
									</small>
								</button>
							))}
						</div>
						<h3>页面结构</h3>
						<button onClick={() => select('')}>页面根节点</button>
						{nodes.map((n) => (
							<button
								key={n.id}
								aria-current={selected === n.id || undefined}
								onClick={() => select(n.id)}
							>
								{labels[n.kind]} · {n.id}
							</button>
						))}
					</>
				)}
			</aside>
			<div className="page-stage">
				<div className="page-bar">
					<span>{p.route}</span>
					<label className="viewport-picker">
						视口
						<select
							aria-label="断点预览"
							value={breakpointId}
							onChange={(e) => setBreakpointId(e.target.value)}
						>
							<option value="auto">自适应</option>
							{(p.responsive ?? []).map((item) => (
								<option key={item.id} value={item.id}>
									{item.name}
								</option>
							))}
						</select>
					</label>
					<button
						className="solid"
						disabled={
							busy || (!live && (!!issues.length || !canRenderPlatform || hasUnsupportedComponents))
						}
						onClick={() => {
							preview(!live);
							setState(initial(p));
							notify('');
						}}
					>
						{live ? '返回编辑' : '交互预览'}
					</button>
					{platform !== 'flutter' && (
						<select
							aria-label="全栈后端"
							value={target}
							onChange={(e) => {
								if (e.target.value === 'typescript' || e.target.value === 'python')
									setTarget(e.target.value);
							}}
						>
							<option value="typescript">TypeScript</option>
							<option value="python">Python</option>
						</select>
					)}
					<button
						disabled={!adapter || busy || !!issues.length || !canExportPlatform}
						title={
							!adapter
								? '先保存工程再导出'
								: !canExportPlatform
									? '当前 UiDoc 平台或组件尚无对应生成器'
									: platform === 'flutter'
										? '生成标准 Flutter 工程到 dist/flutter-app；不会在桌面内运行 Flutter SDK'
										: '导出到工程 dist 目录'
						}
						onClick={() => void generate()}
					>
						{platform === 'flutter' ? '导出 Flutter 工程' : '导出全栈'}
					</button>
				</div>
				<div className="page-sheet">
					{canRenderPlatform ? (
						<div
							className={'fq-page ' + p.layout}
							onClick={() => select('')}
							style={{
								width: previewWidth ? `${previewWidth}px` : undefined,
								maxWidth: '100%',
								backgroundColor: p.theme?.backgroundColor
									? colors[p.theme.backgroundColor]
									: undefined,
								color: p.theme?.foregroundColor ? colors[p.theme.foregroundColor] : undefined,
							}}
						>
							{p.components.length ? p.components.map(draw) : '从左侧添加第一个组件'}
						</div>
					) : (
						<div className="platform-preview-unavailable" role="status">
							<strong>{platform === 'flutter' ? 'Flutter' : '桌面'} 预览尚未接入</strong>
							<p>组件和设计令牌仍会保存到 UiDoc；此处不会伪装成可运行的平台预览。</p>
							<p>当前节点：{nodes.length} 个，可编辑 IR；没有平台渲染器。</p>
						</div>
					)}
				</div>
				<footer role="status">
					{message ||
						issues[0]?.message ||
						(live
							? '本地解释器预览，不执行外部请求。'
							: !canRenderPlatform
								? platform === 'flutter'
									? hasUnsupportedGeneratorComponents
										? 'Flutter 预览未接入，且当前页面含生成器不支持的组件。'
										: 'Flutter 预览未接入；可导出标准 Flutter 工程，并在本机 Flutter SDK 中运行。'
									: '桌面组件 IR 可编辑，预览与生成器尚未实现。'
								: hasUnsupportedComponents
									? '部分语义组件仅保存为 IR；当前 Web 预览与全栈生成器尚未支持。'
									: !adapter
										? '保存工程后可导出全栈项目。'
										: '选择容器可插入子组件；选择其他组件则插入到其后。')}
				</footer>
			</div>
			<aside className="page-tools">
				{live ? (
					<>
						<h3>页面状态</h3>
						<pre>{JSON.stringify(state, null, 2)}</pre>
					</>
				) : (
					<>
						<h3>{node ? `${labels[node.kind]}属性` : '页面属性'}</h3>
						{node ? (
							<>
								{(['input', 'select', 'textField', 'datePicker'].includes(node.kind)
									? ['placeholder']
									: node.kind === 'image'
										? ['alt', 'src']
										: ['link', 'webView'].includes(node.kind)
											? ['text', 'href']
											: [
														'button',
														'heading',
														'text',
														'appBar',
														'tabBar',
														'dialog',
														'snackbar',
												  ].includes(node.kind)
												? ['text']
												: []
								).map((k) => {
									const field = k as 'text' | 'placeholder' | 'alt' | 'src' | 'href';
									return (
										<label key={k}>
											{
												{
													text: '文字',
													placeholder: '提示',
													alt: '替代文字',
													src: node.kind === 'webView' ? '网页地址' : '图片地址',
													href: '链接地址',
												}[field]
											}
											<input
												value={node.props[field] ?? ''}
												onChange={(e) =>
													setNode({ props: { ...node.props, [field]: e.target.value } })
												}
											/>
										</label>
									);
								})}
								{node.kind === 'select' && (
									<label>
										选项（逗号分隔）
										<input
											value={node.props.options?.join(',') ?? ''}
											onChange={(e) =>
												setNode({ props: { ...node.props, options: e.target.value.split(',') } })
											}
										/>
									</label>
								)}
								<label>
									语气
									<select
										value={node.style.tone ?? 'normal'}
										onChange={(e) =>
											setNode({
												style: {
													...node.style,
													tone: e.target.value as 'accent' | 'muted' | 'normal',
												},
											})
										}
									>
										<option value="normal">默认</option>
										<option value="muted">次要</option>
										<option value="accent">强调</option>
									</select>
								</label>
								<details>
									<summary>设计令牌</summary>
									{tokenGroups.map(([key, label]) => {
										const bank =
											key === 'color' || key === 'backgroundColor'
												? colors
												: key === 'spacing'
													? p.designTokens?.spacing
													: key === 'radius'
														? p.designTokens?.radii
														: key === 'typography'
															? p.designTokens?.typography
															: p.designTokens?.shadows;
										return (
											<label key={key}>
												{label}
												<select
													value={node.style.tokens?.[key] ?? ''}
													onChange={(e) =>
														setNode({
															style: {
																...node.style,
																tokens: {
																	...node.style.tokens,
																	[key]: e.target.value || undefined,
																},
															},
														})
													}
												>
													<option value="">无</option>
													{Object.keys(bank ?? {}).map((name) => (
														<option key={name} value={name}>
															{name}
														</option>
													))}
												</select>
											</label>
										);
									})}
								</details>
								<details>
									<summary>可访问性</summary>
									<label>
										辅助标签
										<input
											value={node.accessibility?.label ?? ''}
											onChange={(e) =>
												setNode({
													accessibility: {
														...node.accessibility,
														label: e.target.value || undefined,
													},
												})
											}
										/>
									</label>
									<label>
										辅助说明
										<input
											value={node.accessibility?.hint ?? ''}
											onChange={(e) =>
												setNode({
													accessibility: {
														...node.accessibility,
														hint: e.target.value || undefined,
													},
												})
											}
										/>
									</label>
									<label>
										语义角色
										<select
											value={node.accessibility?.role ?? ''}
											onChange={(e) =>
												setNode({
													accessibility: {
														...node.accessibility,
														role: (e.target.value || undefined) as NonNullable<
															UiPageNode['accessibility']
														>['role'],
													},
												})
											}
										>
											<option value="">默认</option>
											{['button', 'link', 'image', 'heading', 'navigation', 'status', 'group'].map(
												(role) => (
													<option key={role}>{role}</option>
												),
											)}
										</select>
									</label>
									<label>
										<input
											type="checkbox"
											checked={!!node.accessibility?.decorative}
											onChange={(e) =>
												setNode({
													accessibility: {
														...node.accessibility,
														decorative: e.target.checked || undefined,
													},
												})
											}
										/>
										纯装饰元素
									</label>
								</details>
								{containers.has(node.kind) && (
									<label>
										间距
										<select
											value={node.style.gap ?? 'md'}
											onChange={(e) =>
												setNode({
													style: {
														...node.style,
														gap: e.target.value as 'sm' | 'md' | 'lg' | 'none',
													},
												})
											}
										>
											{['none', 'sm', 'md', 'lg'].map((g) => (
												<option key={g}>{g}</option>
											))}
										</select>
									</label>
								)}
								{!containers.has(node.kind) && node.kind !== 'image' && (
									<label>
										数据绑定
										<select
											value={node.props.binding ?? ''}
											onChange={(e) =>
												setNode({ props: { ...node.props, binding: e.target.value || undefined } })
											}
										>
											<option value="">无绑定</option>
											{p.dataBindings.map((b) => (
												<option key={b.id}>{b.id}</option>
											))}
										</select>
									</label>
								)}
								{['button', 'form', 'input', 'select', 'link'].includes(node.kind) && (
									<label>
										事件 · {event}
										<select
											value={node.events?.[event] ?? ''}
											onChange={(e) =>
												setNode({ events: e.target.value ? { [event]: e.target.value } : {} })
											}
										>
											<option value="">无动作</option>
											{p.actions.map((a) => (
												<option key={a.id}>{a.id}</option>
											))}
										</select>
									</label>
								)}
								<label>
									注释
									<input
										value={node.comment ?? ''}
										onChange={(e) => setNode({ comment: e.target.value })}
									/>
								</label>
								<label>
									<input
										type="checkbox"
										checked={!!node.commentLocked}
										onChange={(e) => setNode({ commentLocked: e.target.checked })}
									/>
									锁定注释
								</label>
								{node.autoComment && <p>{node.autoComment}</p>}
								<details>
									<summary>AI 注释与发送内容</summary>
									<pre>
										{JSON.stringify(
											{
												kind: node.kind,
												text: node.props.text,
												events: node.events,
												binding: node.props.binding,
											},
											null,
											2,
										)}
									</pre>
									<p>同时发送适用的 React Skills 文本，不发送页面状态。</p>
									{!ai.aiSupported && (
										<p role="status">
											当前 Profile「{ai.language}」尚未接入 AI 后端，不能生成组件注释。
										</p>
									)}
									<button
										disabled={
											!ai.aiSupported ||
											!ai.ready ||
											busy ||
											!!node.commentLocked ||
											!!node.comment?.trim() ||
											!!node.autoComment ||
											ai.context()?.policy !== 'user-first'
										}
										onClick={() => void suggest(node)}
									>
										生成组件注释
									</button>
								</details>
								<button
									onClick={() =>
										edit((arr, i) => {
											if (i) arr.splice(i - 1, 0, ...arr.splice(i, 1));
										})
									}
								>
									上移
								</button>
								<button
									onClick={() => {
										edit((arr, i) => arr.splice(i, 1));
										select('');
									}}
								>
									移除组件
								</button>
							</>
						) : (
							<>
								<label>
									界面平台
									<select
										value={platform}
										onChange={(e) => patch({ platform: e.target.value as UiPlatform })}
									>
										<option value="web">Web</option>
										<option value="flutter">Flutter</option>
										<option value="desktop">桌面</option>
									</select>
								</label>
								<p role="status">
									{platformCapabilities.rendererStatus === 'available'
										? 'Web 预览只支持基础组件；语义组件仍会标记为 IR-only。'
										: platform === 'flutter'
											? 'Flutter 组件和设计令牌可编辑并导出标准 Flutter 工程；桌面内嵌预览未接入。'
											: '桌面组件 IR 可编辑，但预览与生成器尚未实现。'}
								</p>
								<label>
									标题
									<input value={p.title} onChange={(e) => patch({ title: e.target.value })} />
								</label>
								<label>
									路由
									<input value={p.route} onChange={(e) => patch({ route: e.target.value })} />
								</label>
								<label>
									宽度
									<select
										value={p.layout}
										onChange={(e) =>
											patch({ layout: e.target.value === 'wide' ? 'wide' : 'compact' })
										}
									>
										<option value="compact">紧凑</option>
										<option value="wide">宽屏</option>
									</select>
								</label>
								<details>
									<summary>响应式断点（{p.responsive?.length ?? 0}）</summary>
									<p>每项包含 id、名称以及可选的最小/最大视口宽度（像素）。</p>
									<form
										onSubmit={(e) => {
											e.preventDefault();
											applyJsonField(
												'responsive',
												String(new FormData(e.currentTarget).get('json')),
											);
										}}
									>
										<textarea
											name="json"
											aria-label="响应式断点 JSON"
											rows={7}
											defaultValue={JSON.stringify(p.responsive ?? [], null, 2)}
										/>
										<button>校验并应用</button>
									</form>
								</details>
								<details>
									<summary>设计令牌值</summary>
									<p>颜色、间距、圆角、字体与阴影以 token 名称引用。</p>
									<form
										onSubmit={(e) => {
											e.preventDefault();
											applyJsonField(
												'designTokens',
												String(new FormData(e.currentTarget).get('json')),
											);
										}}
									>
										<textarea
											name="json"
											aria-label="设计令牌 JSON"
											rows={11}
											defaultValue={JSON.stringify(p.designTokens ?? {}, null, 2)}
										/>
										<button>校验并应用</button>
									</form>
								</details>
								<label>
									主题模式
									<select
										value={p.theme?.mode ?? 'system'}
										onChange={(e) =>
											patch({
												theme: { ...p.theme, mode: e.target.value as 'light' | 'dark' | 'system' },
											})
										}
									>
										<option value="system">跟随系统</option>
										<option value="light">浅色</option>
										<option value="dark">深色</option>
									</select>
								</label>
								{(['backgroundColor', 'foregroundColor', 'primaryColor'] as const).map((key) => (
									<label key={key}>
										{
											{
												backgroundColor: '主题背景颜色 token',
												foregroundColor: '主题文字颜色 token',
												primaryColor: '主题强调颜色 token',
											}[key]
										}
										<select
											value={p.theme?.[key] ?? ''}
											onChange={(e) =>
												patch({ theme: { ...p.theme, [key]: e.target.value || undefined } })
											}
										>
											<option value="">未指定</option>
											{Object.keys(colors).map((name) => (
												<option key={name}>{name}</option>
											))}
										</select>
									</label>
								))}
								<label>
									页面语言（BCP 47）
									<input
										value={p.accessibility?.language ?? ''}
										onChange={(e) =>
											patch({
												accessibility: {
													...p.accessibility,
													language: e.target.value || undefined,
												},
											})
										}
									/>
								</label>
								<label>
									页面辅助标签
									<input
										value={p.accessibility?.label ?? ''}
										onChange={(e) =>
											patch({
												accessibility: {
													...p.accessibility,
													label: e.target.value || undefined,
												},
											})
										}
									/>
								</label>
							</>
						)}
						<h3>数据与动作</h3>
						<p>可调用：{project.flows.map((f) => f.id).join('、')}</p>
						{(['dataBindings', 'actions'] as const).map((k) => (
							<details key={p.id + k}>
								<summary>
									{k === 'actions' ? '事件动作' : '数据绑定'}（{p[k].length}）
								</summary>
								<form
									onSubmit={(e) => {
										e.preventDefault();
										try {
											const value: unknown = JSON.parse(
												String(new FormData(e.currentTarget).get('json')),
											);
											const doc = UiDocSchema.parse({ ...p, [k]: value });
											patch({ [k]: doc[k] });
										} catch (err) {
											notify(String(err).slice(0, 210));
										}
									}}
								>
									<textarea
										name="json"
										aria-label={k}
										rows={10}
										defaultValue={JSON.stringify(p[k], null, 2)}
									/>
									<button>应用修改</button>
								</form>
							</details>
						))}
						{issues.map((d, i) => (
							<p key={i} role="alert">
								{d.nodeId} {d.message}
							</p>
						))}
					</>
				)}
			</aside>
		</section>
	);
}
