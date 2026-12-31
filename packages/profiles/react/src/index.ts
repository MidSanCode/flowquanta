import {
	PageDocSchema,
	UiDocSchema,
	getUiPlatformCapabilities,
	validateUiDoc,
	validatePage,
	type AppManifest,
	type PageDoc,
	type PageNode,
	type UiDoc,
	type Diagnostic,
	type TypeRef,
} from '@flowquanta/ir';
import {
	compileProject,
	generateAppContracts,
	type GeneratedProject,
	type Project,
	type GeneratedFile,
} from '@flowquanta/compiler';
import { flowNames, Writer } from '@flowquanta/shared';
import { selectSkills, type Skill } from '@flowquanta/skills';
export { todoStarter } from './starter.js';
const q = (value: unknown) => JSON.stringify(value);
type ReactNode = Omit<PageNode, 'kind' | 'props' | 'style' | 'children'> & {
	kind: string;
	props: PageNode['props'] & Record<string, unknown>;
	style: PageNode['style'] & { tokens?: Record<string, string> };
	accessibility?: { label?: string; hint?: string; role?: string; decorative?: boolean };
	children: ReactNode[];
};
type ReactDoc = Omit<PageDoc, 'components'> & {
	components: ReactNode[];
	platform?: 'web' | 'flutter' | 'desktop';
	designTokens?: UiDoc['designTokens'];
	responsive?: UiDoc['responsive'];
	theme?: UiDoc['theme'];
	accessibility?: UiDoc['accessibility'];
};
export const pageCss = `.fq-page{--action:#226f67;--rule:#d4e1dd;--sub:#546c70;box-sizing:border-box;background:#fff;color:#19353b;font:16px/1.55 'Segoe UI','Microsoft YaHei',sans-serif;max-width:1040px;margin:0 auto;padding:clamp(18px,4vw,48px);overflow-wrap:anywhere}
.fq-page.compact{max-width:680px}.fq-page *{box-sizing:border-box}.fq-page :where(h1,p,ul){margin:0}.fq-page h1{font-size:1.8em;letter-spacing:-.025em}.fq-page,.fq-page :is(.container,.col,.row,.card,.form){display:flex;flex-direction:column;gap:16px}.fq-page .row{flex-flow:row wrap;align-items:center}.fq-page .card{padding:18px;border:1px solid var(--rule);border-radius:10px}
.fq-page :is(input,button,select){font:inherit;padding:9px 14px;border:1px solid var(--rule);border-radius:6px;min-width:0;color:inherit;background:white}.fq-page .row :is(input,select){flex:1 1 160px}.fq-page button{background:var(--action);border-color:var(--action);color:white;cursor:pointer}.fq-page button:hover{background:#194e47}.fq-page button:disabled{opacity:.55;cursor:wait}.fq-page :focus-visible{outline:2px solid var(--action);outline-offset:3px}
.fq-page :is(li,td){padding:12px 4px;border-bottom:1px solid var(--rule)}.fq-page ul{padding:0;list-style:inside circle}.fq-page table{border-collapse:collapse}.fq-page img{max-width:100%}.fq-page :is(a,.accent){color:var(--action)}.fq-page .muted{color:var(--sub)}.fq-page .gap-none{gap:0}.fq-page .gap-sm{gap:8px}.fq-page .gap-lg{gap:28px}.fq-page .align-center{text-align:center;justify-content:center}.fq-page .align-end{text-align:end;justify-content:flex-end}.fq-page [role=alert]{color:#9c3434}`;
export function classes(n: ReactNode) {
	return [
		n.kind,
		n.style.tone,
		'gap-' + (n.style.gap ?? 'md'),
		'align-' + (n.style.align ?? 'start'),
	]
		.filter(Boolean)
		.join(' ');
}
function safeCssValue(value: unknown): string {
	return [...String(value ?? '')]
		.filter((character) => {
			const code = character.charCodeAt(0);
			return code >= 32 && code !== 127;
		})
		.join('')
		.replace(/[{};]/g, '')
		.trim()
		.slice(0, 256);
}
function tokenCss(docs: readonly ReactDoc[]): string {
	const lines: string[] = [];
	for (const doc of docs) {
		for (const [key, value] of Object.entries(doc.designTokens?.colors ?? {}))
			lines.push(`--fq-color-${key}:${safeCssValue(value)}`);
		for (const [key, value] of Object.entries(doc.designTokens?.spacing ?? {}))
			lines.push(`--fq-spacing-${key}:${safeCssValue(value)}`);
		for (const [key, value] of Object.entries(doc.designTokens?.radii ?? {}))
			lines.push(`--fq-radius-${key}:${safeCssValue(value)}`);
		for (const [key, value] of Object.entries(doc.designTokens?.shadows ?? {}))
			lines.push(`--fq-shadow-${key}:${safeCssValue(value)}`);
		for (const [key, value] of Object.entries(doc.designTokens?.typography ?? {})) {
			if (value.fontFamily) lines.push(`--fq-font-${key}:${safeCssValue(value.fontFamily)}`);
			if (value.fontSize !== undefined)
				lines.push(`--fq-font-size-${key}:${safeCssValue(value.fontSize)}`);
			if (value.fontWeight !== undefined)
				lines.push(`--fq-font-weight-${key}:${safeCssValue(value.fontWeight)}`);
			if (value.lineHeight !== undefined)
				lines.push(`--fq-line-height-${key}:${safeCssValue(value.lineHeight)}`);
		}
	}
	const responsive = docs.flatMap((doc) =>
		(doc.responsive ?? []).flatMap((point) => {
			const rules: string[] = [];
			if (point.minWidth !== undefined)
				rules.push(`min-width:${safeCssValue(`${point.minWidth}px`)}`);
			if (point.maxWidth !== undefined)
				rules.push(`max-width:${safeCssValue(`${point.maxWidth}px`)}`);
			return rules.length
				? [`@media (${rules.join(' and ')}){.fq-page{--fq-breakpoint:${q(point.id)}}}`]
				: [];
		}),
	);
	return lines.length ? `:root{${lines.join(';')}}${responsive.join('')}` : responsive.join('');
}
function pageFile(p: ReactDoc, project: Project, index: number, ui = false) {
	const w = new Writer('//', project.commentPolicy ?? 'user-first', '  ');
	w.line(
		`import { useState } from 'react';\nimport { useNavigate } from 'react-router';\nimport { callFlow } from './api';`,
	);
	w.line(`type State = Record<string,unknown>;
function rows(value:unknown): unknown[]{ return Array.isArray(value)?value:[] }
function cells(value:unknown):unknown[]{return value && typeof value==='object'?Object.values(value):[value]}`);
	w.description(p);
	w.line(`export default function Page${index}(){`);
	w.block(() => {
		w.line(`const [state,setState]=useState<State>(${q(Object.fromEntries(p.dataBindings.map((b) => [b.id, b.initial])))});
const [error,fail]=useState('');
const [busy,setBusy]=useState(false);
const navigate=useNavigate();
function change(key:string,value:string,action?:string){const next={...state,[key]:value};setState(next);if(action)void act(action,next)}
async function act(action:string,values=state){
  if(busy)return;
  fail('');setBusy(true);
  try{ switch(action){`);
		for (const a of p.actions) {
			w.line(`case ${q(a.id)}: {`);
			if (a.kind === 'callFlow') {
				const args = a.inputs.map((v) => `[${q(v.field)}]:values[${q(v.binding)}]`).join(',');
				w.line(`const out=await callFlow(${q(a.flowId)},{${args}});`);
				const updates = p.dataBindings
					.filter((b) => b.source === 'output' && b.flowId === a.flowId)
					.map((b) => `[${q(b.id)}]:out[${q(b.field)}]`);
				if (a.append) {
					const k = q(a.append.binding);
					updates.push(`[${k}]:[...rows(old[${k}]),out[${q(a.append.field)}]]`);
				}
				w.line(`setState(old=>({...old,${updates.join(',')}}));`);
			} else if (a.kind === 'setState')
				w.line(`setState(old=>({...old,[${q(a.binding)}]:${q(a.value)}}));`);
			else if (a.kind === 'navigate') w.line(`navigate(${q(a.route)});`);
			else w.line(`window.open(${q(a.url)},'_blank','noopener,noreferrer');`);
			w.line('break; }');
		}
		w.line(
			`} } catch { fail('调用失败，请检查服务和输入后重试。') } finally { setBusy(false) }\n}`,
		);
		function component(node: ReactNode): string {
			const { kind, props, events } = node;
			const children = node.children.map(component);
			const tag: string | undefined = {
				container: 'div',
				row: 'div',
				col: 'div',
				card: 'section',
				form: 'form',
				heading: 'h1',
				text: 'p',
				input: 'input',
				button: 'button',
				image: 'img',
				select: 'select',
				link: 'a',
				table: 'table',
				list: 'ul',
				appBar: 'header',
				drawer: 'aside',
				tabBar: 'nav',
				listView: 'ul',
				textField: 'input',
				switch: 'input',
				slider: 'input',
				dialog: 'dialog',
				snackbar: 'output',
				datePicker: 'input',
				webView: 'iframe',
			}[kind];
			const val = props.binding ? `state[${q(props.binding)}]` : q(props.text ?? '');
			const display = props.binding ? `String(${val}??'')` : val;
			const attrs = [`className={${q(classes(node))}}`, `data-node={${q(node.id)}}`];
			if (node.accessibility?.label) attrs.push(`aria-label={${q(node.accessibility.label)}}`);
			if (node.accessibility?.hint) attrs.push(`aria-description={${q(node.accessibility.hint)}}`);
			if (node.accessibility?.role) attrs.push(`role={${q(node.accessibility.role)}}`);
			if (node.accessibility?.decorative) attrs.push('aria-hidden="true"');
			if (events?.click)
				attrs.push(`onClick={e=>{e.preventDefault();void act(${q(events.click)})}}`);
			if (kind === 'form')
				attrs.push(
					`onSubmit={e=>{e.preventDefault();${events?.submit ? `void act(${q(events.submit)})` : ''}}}`,
				);
			if (kind === 'button')
				attrs.push(`type="${events?.click ? 'button' : 'submit'}" disabled={busy}`);
			if (kind === 'image')
				attrs.push(
					`src={${q(props.src)}} alt={${q(props.alt ?? '')}} referrerPolicy="no-referrer"`,
				);
			if (kind === 'webView')
				attrs.push(
					`src={${q(props.src)}} title={${q(props.text ?? props.alt ?? node.id)}} sandbox="allow-forms allow-modals" referrerPolicy="no-referrer"`,
				);
			if (kind === 'link') attrs.push(`href={${q(props.href)}} rel="noopener noreferrer"`);
			if (kind === 'switch') attrs.push('type="checkbox"');
			if (kind === 'slider') attrs.push('type="range"');
			if (kind === 'datePicker') attrs.push('type="date"');
			if (
				kind === 'select' ||
				kind === 'input' ||
				kind === 'textField' ||
				kind === 'switch' ||
				kind === 'slider' ||
				kind === 'datePicker'
			) {
				attrs.push(`aria-label={${q(props.placeholder || props.text || node.id)}}`);
				if (props.binding) attrs.push(`value={String(${val}??'')}`);
				if (props.binding || events?.change)
					attrs.push(
						`onChange={e=>change(${q(props.binding ?? node.id)},e.currentTarget.value,${q(events?.change)})}`,
					);
				if (kind === 'input') attrs.push(`placeholder={${q(props.placeholder)}}`);
			}
			let body = children.map((c) => `{${c}}`).join('');
			if (
				[
					'heading',
					'text',
					'button',
					'link',
					'appBar',
					'drawer',
					'tabBar',
					'dialog',
					'snackbar',
				].includes(kind)
			)
				body = `{${display}}`;
			if (kind === 'select')
				body = (props.options ?? []).map((o) => `<option>{${q(o)}}</option>`).join('');
			if (kind === 'list' || kind === 'listView')
				body = `{rows(${val}).map((v,i)=><li key={i}>{typeof v==='object'?JSON.stringify(v):String(v)}</li>)}`;
			if (kind === 'table')
				body = `<tbody>{rows(${val}).map((v,i)=><tr key={i}>{cells(v).map((x,j)=><td key={j}>{String(x)}</td>)}</tr>)}</tbody>`;
			const name = 'node' + ++serial;
			w.description(node);
			if (!tag) return name;
			w.line(
				`const ${name}=<${tag} ${attrs.join(' ')}${['input', 'image', 'textField', 'switch', 'slider', 'datePicker'].includes(kind) ? '/' : `>${body}</${tag}`}>;`,
			);
			return name;
		}
		let serial = 0;
		const children = p.components.map(component);
		const rootAttrs = ui
			? `${p.accessibility?.label ? ` aria-label={${q(p.accessibility.label)}}` : ''}${p.accessibility?.language ? ` lang={${q(p.accessibility.language)}}` : ''}`
			: '';
		w.line(
			`return <main className="fq-page ${p.layout}"${rootAttrs}><title>{${q(p.title)}}</title>${children.map((c) => `{${c}}`).join('')}{error&&<p role="alert">{error}</p>}</main>;`,
		);
	});
	w.line('}');
	return w.file(`frontend/src/Page${index}.tsx`);
}
function tsType(t: TypeRef): string {
	if (typeof t === 'object')
		return t.kind === 'list'
			? `Array<${tsType(t.item)}>`
			: t.kind === 'map'
				? `Record<string,${tsType(t.value)}>`
				: 'Record<string,unknown>';
	return t === 'any' ? 'unknown' : t === 'integer' ? 'number' : t;
}
/** Generate an independent backend, Vite application and typed shared HTTP contract. */
export function compileFullStack(
	project: Project,
	pages: readonly (PageDoc | UiDoc)[],
	target: 'typescript' | 'python',
	skills: Skill[] = [],
	budget = 4000,
): GeneratedProject {
	const diagnostics: Diagnostic[] = [];
	const routes = pages.map((p) => p.route);
	if (
		!pages.length ||
		new Set(routes.map((r) => r.toLowerCase())).size !== pages.length ||
		new Set(pages.map((p) => p.id)).size !== pages.length
	)
		diagnostics.push({
			severity: 'error',
			code: 'PAGE_ROUTES',
			message: '请添加页面，并确保 ID 和路由唯一。',
		});
	const isUiDoc = (page: PageDoc | UiDoc): page is UiDoc => {
		const value = page as Record<string, unknown>;
		return [
			'platform',
			'designTokens',
			'responsive',
			'navigation',
			'theme',
			'accessibility',
			'resources',
		].some((key) => Object.hasOwn(value, key));
	};
	const docs: ReactDoc[] = [];
	for (const page of pages) {
		if (isUiDoc(page)) {
			const doc = UiDocSchema.parse(page) as unknown as ReactDoc;
			const capabilities = getUiPlatformCapabilities(doc.platform ?? 'web');
			if (capabilities.rendererStatus !== 'available')
				diagnostics.push({
					severity: 'error',
					code: 'UI_PLATFORM_UNSUPPORTED',
					message: `React Web Profile 不支持 ${doc.platform ?? 'web'} 平台。`,
					nodeId: doc.id,
				});
			diagnostics.push(...validateUiDoc(doc, project.flows, { routes }));
			docs.push(doc);
		} else {
			const doc = PageDocSchema.parse(page) as ReactDoc;
			diagnostics.push(...validatePage(doc, project.flows, routes));
			docs.push(doc);
		}
	}
	for (const doc of docs) {
		const supportedKinds = new Set<string>(
			getUiPlatformCapabilities(doc.platform ?? 'web').supportedComponents,
		);
		const visit = (node: ReactNode): void => {
			if (!supportedKinds.has(node.kind))
				diagnostics.push({
					severity: 'error',
					code: 'UI_UNSUPPORTED_COMPONENT',
					message: `React Web Profile 不支持组件 ${node.kind}。`,
					nodeId: node.id,
				});
			if (node.kind === 'webView') {
				let safe = false;
				try {
					const source = new URL(String(node.props.src ?? ''));
					safe = source.protocol === 'https:' && !source.username && !source.password;
				} catch {
					safe = false;
				}
				if (!safe)
					diagnostics.push({
						severity: 'error',
						code: 'UI_WEBVIEW_SOURCE',
						message: 'WebView 仅允许无凭据的 HTTPS 地址。',
						nodeId: node.id,
					});
			}
			node.children.forEach(visit);
		};
		doc.components.forEach(visit);
	}
	const backend = compileProject({ ...project, entryMode: 'http' }, target);
	diagnostics.push(...backend.diagnostics);
	if (diagnostics.some((d) => d.severity === 'error')) return { files: [], diagnostics };
	const exposed = new Set(
		docs.flatMap((p) => p.actions.flatMap((a) => (a.kind === 'callFlow' ? [a.flowId] : []))),
	);
	const flows = project.flows.filter((f) => exposed.has(f.id));
	const names = flowNames(project.flows, target === 'python' ? 'snake' : 'camel');
	const file = (path: string, content: string): GeneratedFile => ({
		path,
		content: content + '\n',
	});
	const files = backend.files.map((f) => ({ ...f, path: 'backend/' + f.path }));
	const instructions = files.find((f) => f.path === 'backend/README.md');
	if (instructions) instructions.content = instructions.content.replace('/run ', '/api/<flow-id> ');
	if (target === 'typescript') {
		const entry = files.find((f) => f.path === 'backend/main.ts')!;
		entry.content = `import {createServer} from 'node:http';
import * as flows from './flows.js';
const endpoints = new Map<string,typeof flows.run>([${flows.map((f) => `[${q('/api/' + f.id)},flows.${names.get(f.id)}]`).join(',')}]);
createServer(async (req,res)=>{
  res.setHeader('content-type','application/json');
  const run=endpoints.get(req.url??'');
  if(!run||req.method!=='POST'){res.writeHead(404).end();return}
  try{let data='';req.setEncoding('utf8');for await(const part of req){data+=part;if(data.length>1048576)throw Error()}
    res.end(flows.stringify(run(JSON.parse(data))));
  }catch{res.writeHead(400).end('{"error":"Invalid request"}');}
}).listen(8000,'127.0.0.1');\n`;
	} else {
		const entry = files.find((f) => f.path === 'backend/main.py')!;
		entry.content =
			entry.content.slice(0, entry.content.lastIndexOf("@app.post('/run')")) +
			flows
				.map(
					(f, i) =>
						`@app.post(${q('/api/' + f.id)})\ndef handle_${i}(inputs: dict):\n    return ${names.get(f.id)}(inputs)\n`,
				)
				.join('\n');
	}
	const selection = selectSkills(
		skills,
		'react',
		['page', 'react-page', 'interaction', 'comment'],
		[],
		budget,
	);
	for (const message of selection.warnings)
		diagnostics.push({ severity: 'warning', code: 'PAGE_SKILL', message });
	const shape = (fields: (typeof project.flows)[number]['inputs']) =>
		'{' +
		fields
			.map((v) => `${q(v.name)}${v.optional || v.default ? '?' : ''}:${tsType(v.type)}`)
			.join(';') +
		'}';
	files.push(
		file(
			'shared/contract.ts',
			`export interface Flows {\n${flows.map((f) => `  ${q(f.id)}:{input:${shape(f.inputs)};output:${shape(f.outputs)}};`).join('\n')}\n}`,
		),
		file('shared/skills.json', JSON.stringify(selection.used, null, 2)),
		file(
			'frontend/package.json',
			JSON.stringify(
				{
					name: 'flowquanta-web',
					private: true,
					type: 'module',
					scripts: {
						dev: 'vite --host 127.0.0.1',
						build: 'tsc --noEmit && vite build',
						preview: 'vite preview --host 127.0.0.1',
					},
					dependencies: { react: '19.2.4', 'react-dom': '19.2.4', 'react-router': '7.13.1' },
					devDependencies: {
						vite: '6.4.1',
						typescript: '5.9.3',
						'@types/react': '19.2.14',
						'@types/react-dom': '19.2.3',
					},
				},
				null,
				2,
			),
		),
		file(
			'frontend/tsconfig.json',
			JSON.stringify(
				{
					compilerOptions: {
						target: 'ES2022',
						module: 'ESNext',
						moduleResolution: 'Bundler',
						strict: true,
						jsx: 'react-jsx',
						skipLibCheck: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
		),
		file(
			'frontend/index.html',
			'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
		),
		file(
			'frontend/vite.config.ts',
			`import {defineConfig} from 'vite';\nconst proxy={'/api/':'http://127.0.0.1:8000'};\nexport default defineConfig({server:{proxy},preview:{proxy}});`,
		),
		file(
			'frontend/src/api.ts',
			`import type {Flows} from '../../shared/contract';
export async function callFlow(id:keyof Flows,input:Record<string,unknown>):Promise<Record<string,unknown>>{
 const r=await fetch('/api/'+encodeURIComponent(id),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
 if(!r.ok)throw Error('HTTP '+r.status);return r.json();
}`,
		),
		file(
			'frontend/src/main.tsx',
			`import {createRoot} from 'react-dom/client';
import {BrowserRouter,Route,Routes,Navigate} from 'react-router';
import './style.css';
${docs.map((_, i) => `import Page${i} from './Page${i}';`).join('\n')}
createRoot(document.getElementById('root')!).render(<BrowserRouter><Routes>
${docs.map((p, i) => `  <Route path={${q(p.route)}} element={<Page${i}/>}/>`).join('\n')}
  <Route path="*" element={<Navigate replace to={${q(routes[0])}}/>}/>
</Routes></BrowserRouter>);`,
		),
		file('frontend/src/style.css', 'body{margin:0}' + pageCss + tokenCss(docs)),
		...docs.map((p, i) => pageFile(p, project, i, isUiDoc(p as PageDoc | UiDoc))),
		file(
			'README.md',
			`# FlowQuanta 全栈工程\n\n仅运行已审阅的工程。后端只监听本机 8000，使用两个终端：\n\n1. 进入 backend，${target === 'python' ? '在虚拟环境运行 `python -m pip install fastapi uvicorn`，再运行 `python -m uvicorn main:app --host 127.0.0.1 --port 8000`' : '运行 `pnpm install` 和 `pnpm start`'}。\n2. 进入 frontend，运行 \`pnpm install\`、\`pnpm build\`、\`pnpm dev\`，打开终端显示的本机地址。\n\nVite 将 POST /api/<flow-id> 转发给后端；部署静态产物时需配置同源代理和 SPA 路由回退。共享契约在 shared/contract.ts。`,
		),
	);
	return { files, diagnostics };
}

function splitTypeScriptServer(
	project: Project,
	manifest: AppManifest,
	runtime: NonNullable<ReturnType<typeof generateAppContracts>['runtime']>,
): string {
	const names = flowNames(project.flows, 'camel');
	const endpointEntries = Object.entries(runtime.flows)
		.map(([flowId]) => {
			const functionName = names.get(flowId);
			return functionName ? `[${q(flowId)}, flows.${functionName}]` : '';
		})
		.filter(Boolean)
		.join(',\n');
	return `import { createServer } from 'node:http';
import * as flows from './flows.js';
const contract: { schemas: Record<string, any>; flows: Record<string, { route: string; method: string; inputSchema: any; outputSchema: any }> } = ${JSON.stringify(runtime)};
const endpoints = new Map<string, (input: Record<string, unknown>) => unknown>([${endpointEntries}]);
const allowedOrigins = new Set<string>(${JSON.stringify(manifest.corsAllowlist)});
function valid(value: unknown, schema: any): boolean {
  if (schema.$ref) return valid(value, contract.schemas[schema.$ref.split('/').pop()!]);
  if (schema.const !== undefined && value !== schema.const) return false;
  if (!schema.type) return true;
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    if ((schema.required ?? []).some((key: string) => !Object.hasOwn(object, key))) return false;
    if (schema.additionalProperties === false && Object.keys(object).some((key) => !Object.hasOwn(properties, key))) return false;
    return Object.entries(object).every(([key, item]) => !properties[key] || valid(item, properties[key]));
  }
  if (schema.type === 'array') return Array.isArray(value) && value.every((item) => valid(item, schema.items ?? {}));
  if (schema.type === 'string') return typeof value === 'string';
  if (schema.type === 'integer') return typeof value === 'number' && Number.isSafeInteger(value);
  if (schema.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'null') return value === null;
  return false;
}
const error = (res: import('node:http').ServerResponse, status: number, code: string, message: string) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message } }));
};
const server = createServer(async (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('vary', 'Origin');
  const origin = req.headers.origin;
  if (origin && !allowedOrigins.has(origin)) { error(res, 403, 'CORS_DENIED', 'Origin not allowed'); return; }
  if (origin) res.setHeader('access-control-allow-origin', origin);
  if (req.method === 'OPTIONS') {
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'Content-Type');
    res.writeHead(204).end();
    return;
  }
  if (req.method === 'GET' && req.url === ${q(manifest.healthCheckPath)}) {
    res.setHeader('content-type', 'application/json');
    res.end('{"status":"ok"}');
    return;
  }
  const flowId = Object.entries(contract.flows).find(([, spec]) => req.method === spec.method && req.url === spec.route)?.[0];
  const run = flowId ? endpoints.get(flowId) : undefined;
  if (!flowId || !run) { error(res, 404, 'NOT_FOUND', 'Route not found'); return; }
  let input: unknown;
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const part of req) {
      body += part;
      if (Buffer.byteLength(body, 'utf8') > 1048576) {
        res.writeHead(413, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
        res.end(JSON.stringify({ error: { code: 'BODY_TOO_LARGE', message: 'Request exceeds 1 MiB' } }), () => req.destroy());
        return;
      }
    }
    input = JSON.parse(body || '{}');
  } catch {
    error(res, 400, 'INVALID_REQUEST', 'Request must be valid JSON');
    return;
  }
  if (!valid(input, contract.flows[flowId]!.inputSchema)) { error(res, 400, 'INVALID_INPUT', 'Request does not match the Flow contract'); return; }
  try {
    const output = await run(input as Record<string, unknown>);
    if (!valid(output, contract.flows[flowId]!.outputSchema)) { error(res, 500, 'INVALID_OUTPUT', 'Flow output does not match its contract'); return; }
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.end(flows.stringify(output));
  } catch {
    error(res, 500, 'FLOW_FAILED', 'Flow execution failed');
  }
});
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 100;
server.listen(Number(process.env.PORT ?? 8000), process.env.HOST ?? '127.0.0.1');
`;
}

function splitPythonServer(
	project: Project,
	manifest: AppManifest,
	runtime: NonNullable<ReturnType<typeof generateAppContracts>['runtime']>,
): string {
	const names = flowNames(project.flows, 'snake');
	const flowRoutes = Object.entries(runtime.flows)
		.map(([flowId, endpoint], index) => {
			const functionName = names.get(flowId);
			if (!functionName) return '';
			return `\n@app.post(${q(endpoint.route)})\nasync def endpoint_${index}(request: Request):\n    try:\n        body = b""\n        async for chunk in request.stream():\n            if len(body) + len(chunk) > 1048576:\n                return JSONResponse({"error": {"code": "BODY_TOO_LARGE", "message": "Request exceeds 1 MiB"}}, status_code=413)\n            body += chunk\n        inputs = json.loads(body or b"{}")\n    except Exception:\n        return JSONResponse({"error": {"code": "INVALID_REQUEST", "message": "Request must be valid JSON"}}, status_code=400)\n    schema = CONTRACT["flows"][${q(flowId)}]\n    if not _valid(inputs, schema["inputSchema"]):\n        return JSONResponse({"error": {"code": "INVALID_INPUT", "message": "Request does not match the Flow contract"}}, status_code=400)\n    try:\n        output = ${functionName}(inputs)\n    except Exception:\n        return JSONResponse({"error": {"code": "FLOW_FAILED", "message": "Flow execution failed"}}, status_code=500)\n    if not _valid(output, schema["outputSchema"]):\n        return JSONResponse({"error": {"code": "INVALID_OUTPUT", "message": "Flow output does not match its contract"}}, status_code=500)\n    return output\n`;
		})
		.join('');
	return `\nfrom fastapi import Request\nfrom fastapi.middleware.cors import CORSMiddleware\nfrom fastapi.responses import JSONResponse\nimport json\nimport math\n\napp = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)\nCONTRACT = json.loads(${JSON.stringify(JSON.stringify(runtime))})\napp.add_middleware(CORSMiddleware, allow_origins=${JSON.stringify(manifest.corsAllowlist)}, allow_credentials=False, allow_methods=["GET", "POST", "OPTIONS"], allow_headers=["Content-Type"])\n@app.middleware("http")\nasync def enforce_origin_allowlist(request: Request, call_next):\n    origin = request.headers.get("origin")\n    if origin and origin not in ${JSON.stringify(manifest.corsAllowlist)}:\n        return JSONResponse({"error": {"code": "CORS_DENIED", "message": "Origin not allowed"}}, status_code=403)\n    return await call_next(request)\n\ndef _valid(value, schema):\n    if "$ref" in schema:\n        return _valid(value, CONTRACT["schemas"].get(schema["$ref"].rsplit("/", 1)[-1], {}))\n    if "const" in schema and value != schema["const"]:\n        return False\n    kind = schema.get("type")\n    if kind is None:\n        return True\n    if kind == "object":\n        if not isinstance(value, dict): return False\n        properties = schema.get("properties", {})\n        if any(key not in value for key in schema.get("required", [])): return False\n        if schema.get("additionalProperties") is False and any(key not in properties for key in value): return False\n        return all(key not in properties or _valid(item, properties[key]) for key, item in value.items())\n    if kind == "array": return isinstance(value, list) and all(_valid(item, schema.get("items", {})) for item in value)\n    if kind == "string": return isinstance(value, str)\n    if kind == "integer": return type(value) is int\n    if kind == "number": return type(value) in (int, float) and math.isfinite(value)\n    if kind == "boolean": return type(value) is bool\n    if kind == "null": return value is None\n    return False\n\n@app.get(${q(manifest.healthCheckPath)})\ndef health_check():\n    return {"status": "ok"}\n${flowRoutes}`;
}

/** Generate separated frontend/backend/deploy artifacts from one validated AppManifest. */
export function compileSplitWebProject(
	project: Project,
	pages: readonly (PageDoc | UiDoc)[],
	inputManifest: AppManifest,
): GeneratedProject {
	const contracts = generateAppContracts(project, inputManifest);
	const diagnostics = [...contracts.diagnostics];
	const manifest = contracts.manifest;
	if (!manifest || !contracts.runtime) return { files: [], diagnostics };
	const backendTarget = manifest.backend === 'typescript' || manifest.backend === 'python';
	if (!backendTarget)
		diagnostics.push({
			severity: 'error',
			code: 'SPLIT_BACKEND_UNSUPPORTED',
			message: 'M14 分离 Web 模板当前仅实现 TypeScript 与 Python 后端。',
		});
	if (manifest.auth !== 'none')
		diagnostics.push({
			severity: 'error',
			code: 'SPLIT_AUTH_UNSUPPORTED',
			message: 'Bearer/OIDC 仅为清单占位；M14 不生成或模拟认证。',
		});
	if (manifest.databaseAdapter !== 'memory')
		diagnostics.push({
			severity: 'error',
			code: 'SPLIT_DATABASE_UNSUPPORTED',
			message: 'M14 仅支持无持久化的 memory 模式；SQLite/PostgreSQL 尚未接入 Flow 运行时。',
		});
	const referenced = new Set(
		pages.flatMap((page) =>
			page.actions.flatMap((action) => (action.kind === 'callFlow' ? [action.flowId] : [])),
		),
	);
	const declared = new Set(manifest.flows.map((flow) => flow.flowId));
	for (const flowId of referenced)
		if (!declared.has(flowId))
			diagnostics.push({
				severity: 'error',
				code: 'APP_FLOW_NOT_DECLARED',
				message: `页面引用的 Flow 未在 AppManifest 中声明：${flowId}`,
			});
	for (const flowId of declared)
		if (!referenced.has(flowId))
			diagnostics.push({
				severity: 'error',
				code: 'APP_FLOW_NOT_REFERENCED',
				message: `AppManifest 暴露了页面未引用的 Flow：${flowId}`,
			});
	for (const flow of manifest.flows)
		if ((flow.method ?? 'POST') !== 'POST')
			diagnostics.push({
				severity: 'error',
				code: 'APP_METHOD_UNSUPPORTED',
				message: `M14 Flow endpoint 仅支持 POST：${flow.flowId}`,
			});
	for (const endpoint of manifest.flows) {
		const route = endpoint.route ?? `${manifest.apiBasePath.replace(/\/$/, '')}/${endpoint.flowId}`;
		if (pages.some((page) => page.route === route))
			diagnostics.push({
				severity: 'error',
				code: 'APP_ROUTE_UI_COLLISION',
				message: `API 路由与 UiDoc 页面路由冲突：${route}`,
			});
	}
	if (manifest.apiBasePath === '/')
		diagnostics.push({
			severity: 'error',
			code: 'APP_API_BASE_PATH_ROOT',
			message: 'API base path 不能与前端根路径冲突。',
		});
	if (
		manifest.healthCheckPath === '/' ||
		manifest.healthCheckPath.startsWith(`${manifest.apiBasePath.replace(/\/$/, '')}/`)
	)
		diagnostics.push({
			severity: 'error',
			code: 'APP_HEALTH_PATH_INVALID',
			message: '健康检查路径不能是根路径或位于 API base path 下。',
		});
	if (pages.some((page) => page.route === manifest.healthCheckPath))
		diagnostics.push({
			severity: 'error',
			code: 'APP_HEALTH_ROUTE_COLLISION',
			message: '健康检查路由与 UiDoc 页面路由冲突。',
		});
	if (diagnostics.some((diagnostic) => diagnostic.severity === 'error'))
		return { files: [], diagnostics };
	const base = compileFullStack(project, pages, manifest.backend as 'typescript' | 'python');
	diagnostics.push(...base.diagnostics);
	if (diagnostics.some((diagnostic) => diagnostic.severity === 'error'))
		return { files: [], diagnostics };
	const files = new Map(base.files.map((file) => [file.path, file.content]));
	const set = (path: string, content: string) =>
		files.set(path, content.endsWith('\n') ? content : `${content}\n`);
	const shared = contracts.files.find((file) => file.path === 'contracts/contract.ts');
	if (shared) set('shared/contract.ts', shared.content);
	for (const file of contracts.files) set(file.path, file.content);
	set('backend/runtime-schema.json', JSON.stringify(contracts.runtime, null, 2));
	if (manifest.backend === 'typescript') {
		set('backend/main.ts', splitTypeScriptServer(project, manifest, contracts.runtime));
		set(
			'backend/package.json',
			JSON.stringify(
				{
					name: 'flowquanta-split-backend',
					private: true,
					type: 'module',
					scripts: { build: 'tsc -b', start: 'node build/main.js' },
					devDependencies: { '@types/node': '22.15.3', typescript: '5.9.3' },
				},
				null,
				2,
			),
		);
		set(
			'backend/tsconfig.json',
			JSON.stringify(
				{
					compilerOptions: {
						target: 'ES2022',
						module: 'NodeNext',
						moduleResolution: 'NodeNext',
						strict: true,
						rootDir: '.',
						outDir: 'build',
						types: ['node'],
					},
					include: ['*.ts'],
				},
				null,
				2,
			),
		);
	} else {
		set('backend/requirements.txt', 'fastapi==0.115.12\nuvicorn[standard]==0.34.0\n');
		const content = files.get('backend/main.py') ?? '';
		const appStart = content.indexOf('\napp = FastAPI()');
		const header = appStart < 0 ? content : content.slice(0, appStart);
		set('backend/main.py', header + splitPythonServer(project, manifest, contracts.runtime));
	}
	set(
		'frontend/src/api.ts',
		`import type { FlowId, Flows } from '../../shared/contract';
import { flowEndpoints } from '../../shared/contract';
const apiBase = import.meta.env.VITE_API_BASE_URL ?? '';
export async function callFlow<K extends FlowId>(id: K, input: Flows[K]['input']): Promise<Flows[K]['output']> {
  const endpoint = flowEndpoints[id];
  const response = await fetch(apiBase + endpoint.path, { method: endpoint.method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
  if (!response.ok) throw Error('HTTP ' + response.status);
  return response.json() as Promise<Flows[K]['output']>;
}`,
	);
	set('frontend/src/vite-env.d.ts', '/// <reference types="vite/client" />');
	const apiPrefix = manifest.apiBasePath.endsWith('/')
		? manifest.apiBasePath
		: `${manifest.apiBasePath}/`;
	set(
		'deploy/Dockerfile.backend',
		manifest.backend === 'typescript'
			? `FROM node:22-alpine\nWORKDIR /app\nCOPY backend/package.json ./package.json\nRUN npm install --no-audit --no-fund\nCOPY backend/ ./\nRUN npm run build\nENV HOST=0.0.0.0 PORT=8000\nEXPOSE 8000\nCMD ["node", "build/main.js"]`
			: `FROM python:3.12-slim\nWORKDIR /app\nCOPY backend/ ./\nRUN pip install --no-cache-dir -r requirements.txt\nENV HOST=0.0.0.0 PORT=8000\nEXPOSE 8000\nCMD ["python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]`,
	);
	set(
		'deploy/Dockerfile.frontend',
		`FROM node:22-alpine AS build\nWORKDIR /app\nCOPY frontend/package.json ./package.json\nRUN npm install --no-audit --no-fund\nCOPY frontend/ ./\nARG VITE_API_BASE_URL=\nENV VITE_API_BASE_URL=$VITE_API_BASE_URL\nRUN npm run build\nFROM nginx:1.27-alpine\nCOPY --from=build /app/dist /usr/share/nginx/html\nCOPY deploy/nginx.conf /etc/nginx/conf.d/default.conf`,
	);
	set(
		'deploy/nginx.conf',
		`server {\n  listen 80;\n  server_name _;\n  root /usr/share/nginx/html;\n  location ${apiPrefix} { proxy_pass http://backend:8000; proxy_set_header Host $host; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; }\n  location ${manifest.healthCheckPath} { proxy_pass http://backend:8000${manifest.healthCheckPath}; proxy_set_header Host $host; }\n  location / { try_files $uri $uri/ /index.html; }\n}`,
	);
	set(
		'deploy/compose.yaml',
		`services:\n  backend:\n    build:\n      context: ..\n      dockerfile: deploy/Dockerfile.backend\n    environment:\n      HOST: 0.0.0.0\n      PORT: 8000\n  frontend:\n    build:\n      context: ..\n      dockerfile: deploy/Dockerfile.frontend\n      args:\n        VITE_API_BASE_URL: \${VITE_API_BASE_URL:-}\n    ports:\n      - "\${WEB_PORT:-8080}:80"\n    depends_on:\n      - backend`,
	);
	set('deploy/.env.example', 'WEB_PORT=8080\nVITE_API_BASE_URL=');
	set('.dockerignore', 'node_modules\n**/node_modules\ndist\n**/dist\n.git\nwork\n');
	const readme = files.get('README.md') ?? '';
	set(
		'README.md',
		`${readme}\n## Split Web\n\nThis project builds independent backend/ and frontend/ apps. OpenAPI 3.1 and shared TypeScript contracts are in contracts/.\n\n- Backend Flow endpoints: only page-referenced, manifest-declared POST routes; request/response JSON is checked against the generated contract.\n- Health: ${manifest.healthCheckPath}. Configure an exact CORS allowlist in spec/app.json; an empty list means same-origin proxy only.\n- Auth is not implemented; do not treat this template as authenticated. The memory profile is ephemeral and has no database persistence.\n- Local: follow the backend/frontend commands above. Container template: docker compose -f deploy/compose.yaml up --build. TLS and secret management belong to the deployment environment.`,
	);
	return {
		files: [...files].map(([path, content]) => ({ path, content })),
		diagnostics: [...diagnostics, ...contracts.diagnostics],
	};
}
