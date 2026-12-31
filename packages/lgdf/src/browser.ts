import { serializeLgdfJson, serializeLgdfJsonText, parseLgdfJson, toCamelCaseJsonText } from './format.js';
export { exportBrowserProject, importBrowserProject } from './archive.js';

/** Narrow file adapter implemented by Tauri FS in the desktop client. */
export type ProjectFileAdapter = {
	readText(relativePath: string): Promise<string>;
	readBytes(relativePath: string): Promise<Uint8Array>;
	writeText(relativePath: string, content: string): Promise<void>;
	writeBytes(relativePath: string, content: Uint8Array): Promise<void>;
	mkdir(relativePath: string): Promise<void>;
	/** Remove a file or directory created by an operation; required for safe ZIP import commits. */
	remove?(relativePath: string): Promise<void>;
	/** Atomically move a fully written temporary path to its final path when supported. */
	move?(from: string, to: string): Promise<void>;
	list?(relativePath: string): Promise<{ name: string; isDirectory: boolean }[]>;
};
export type BrowserProjectInfo = {
	format: 'lgdf';
	min_sdk: number;
	name: string;
	display_name: string;
	description: string;
	created_time: number;
	last_update_time: number;
	version: number;
	defaultTarget?: 'python' | 'typescript' | 'go';
};
export type BrowserMetadata = {
	path: string;
	type: string;
	mime: string;
	size: number;
	sha256: string;
	hash_algorithm: 'sha256';
	created_time: number;
	last_update_time: number;
	encoding?: 'utf-8';
};

export async function sha256(data: Uint8Array): Promise<string> {
	const buffer = new ArrayBuffer(data.byteLength);
	new Uint8Array(buffer).set(data);
	const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
	return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

/** Create a valid LGDF project directory through the provided adapter. */
export async function createBrowserProject(
	adapter: ProjectFileAdapter,
	name: string,
	displayName = name,
): Promise<void> {
	if (!/^[a-z0-9_-]+$/.test(name))
		throw new Error('项目名仅可使用小写字母、数字、连字符和下划线。');
	const now = Math.floor(Date.now() / 1000);
	await adapter.mkdir('assets');
	await adapter.mkdir('metadata');
	await adapter.mkdir('spec');
	await adapter.mkdir('assets/flow');
	await adapter.mkdir('metadata/flow');
	await adapter.writeText(
		'info.json',
		serializeLgdfJson({
			format: 'lgdf',
			min_sdk: 1,
			name,
			display_name: displayName,
			description: '',
			created_time: now,
			last_update_time: now,
			version: 1,
		}),
	);
	await adapter.writeText(
		'registry.json',
		serializeLgdfJson({ registered_files: [], asset_count: 0 }),
	);
	await adapter.writeText(
		'spec/config.json',
		serializeLgdfJson({
			targets: ['typescript'],
			default_target: 'typescript',
			entry_flow: null,
			entry_mode: 'script',
			ai_model: null,
			comment_policy: 'user-first',
			skills: { enabled: [], disabled: [] },
		}),
	);
	await adapter.writeText(
		'spec/overview.md',
		`# ${displayName}\n\n由 FlowQuanta 创建的本地 LGDF 项目。\n`,
	);
}

/** Register a text resource, normalize JSON keys and write its LGDF mirror. */
export async function registerBrowserAsset(
	adapter: ProjectFileAdapter,
	relativePath: string,
	content: string,
	options: { type?: string; mime?: string } = {},
): Promise<BrowserMetadata> {
	if (
		!relativePath.startsWith('assets/') ||
		relativePath.startsWith('/') ||
		relativePath.split('/').some((part) => !part || part === '.' || part === '..')
	)
		throw new Error('资源路径必须是安全的 assets/ 相对路径。');
	const type =
		options.type ??
		(relativePath.endsWith('.json') || relativePath.endsWith('.md') ? 'text' : 'binary');
	let text = content;
	if (type === 'text') {
		new TextEncoder().encode(text);
		if (relativePath.toLowerCase().endsWith('.json')) text = serializeLgdfJsonText(content);
	}
	const data = new TextEncoder().encode(text);
	const now = Math.floor(Date.now() / 1000);
	let oldMeta: BrowserMetadata | undefined;
	try {
		oldMeta = JSON.parse(
			await adapter.readText(`metadata/${relativePath.slice('assets/'.length)}.json`),
		) as BrowserMetadata;
	} catch {
		/* First registration. */
	}
	const metadata: BrowserMetadata = {
		path: relativePath,
		type,
		mime:
			options.mime ??
			oldMeta?.mime ??
			(relativePath.endsWith('.json') ? 'application/json' : 'text/plain'),
		size: data.byteLength,
		sha256: await sha256(data),
		hash_algorithm: 'sha256',
		created_time: oldMeta?.created_time ?? now,
		last_update_time: now,
		...(type === 'text' ? { encoding: 'utf-8' as const } : {}),
	};
	const relativeAsset = relativePath.slice('assets/'.length);
	await adapter.mkdir(
		relativeAsset
			.split('/')
			.slice(0, -1)
			.reduce((path, segment) => (path ? `${path}/${segment}` : segment), 'assets'),
	);
	await adapter.mkdir(`metadata/${relativeAsset.split('/').slice(0, -1).join('/')}`);
	await adapter.writeBytes(relativePath, data);
	await adapter.writeText(`metadata/${relativeAsset}.json`, serializeLgdfJson(metadata));
	const registry = parseLgdfJson<{ registeredFiles: string[]; assetCount?: number }>(
		await adapter.readText('registry.json'),
	);
	registry.registeredFiles = [...new Set([...registry.registeredFiles, relativePath])].sort();
	registry.assetCount = registry.registeredFiles.length;
	await adapter.writeText('registry.json', serializeLgdfJson(registry));
	return metadata;
}

/** Read compile inputs without trusting registry paths as filesystem paths. */
export async function loadBrowserSources(adapter: ProjectFileAdapter) {
	const info = JSON.parse(await adapter.readText('info.json')) as BrowserProjectInfo;
	const config = parseLgdfJson<{
		defaultTarget?: 'typescript' | 'python' | 'go';
		entryFlow?: string;
		entryMode?: 'script' | 'cli' | 'http';
		commentPolicy?: 'user-first' | 'user-only' | 'off';
	}>(await adapter.readText('spec/config.json'));
	const { registeredFiles } = parseLgdfJson<{ registeredFiles: string[] }>(
		await adapter.readText('registry.json'),
	);
	const flows: { path: string; data: unknown; text: string }[] = [];
	const pages: { path: string; data: unknown }[] = [];
	const models: unknown[] = [];
	for (const path of registeredFiles) {
		if (!/^assets\/(flow|models|pages|ui)\/.+\.json$/.test(path)) continue;
		if (
			/[\\:]/.test(path) ||
			path.split('/').some((part) => !part || part === '.' || part === '..')
		)
			throw Error('无效的工程资源路径。');
		const text = new TextDecoder('utf-8', { fatal: true }).decode(await adapter.readBytes(path));
		const data = parseLgdfJson<unknown>(text);
		if (path.startsWith('assets/flow/')) flows.push({ path, data, text: toCamelCaseJsonText(text) });
		else if (path.startsWith('assets/pages/') || path.startsWith('assets/ui/'))
			pages.push({ path, data });
		else models.push(data);
	}
	return { info, config, flows, models, pages };
}

/** Read the first registered Flow from a project using the IR camelCase API shape. */
export async function loadFirstBrowserFlow(
	adapter: ProjectFileAdapter,
): Promise<{ flow: unknown; project: BrowserProjectInfo }> {
	const project = parseLgdfJson<BrowserProjectInfo>(await adapter.readText('info.json'));
	try {
		const config = parseLgdfJson<{ defaultTarget?: 'python' | 'typescript' | 'go' }>(
			await adapter.readText('spec/config.json'),
		);
		if (config.defaultTarget) project.defaultTarget = config.defaultTarget;
	} catch {
		/* Older or incomplete projects retain the UI default. */
	}
	const registry = parseLgdfJson<{ registeredFiles: string[] }>(
		await adapter.readText('registry.json'),
	);
	const flowPath = registry.registeredFiles.find(
		(item) => item.startsWith('assets/flow/') && item.endsWith('.json'),
	);
	if (!flowPath) throw new Error('此工程尚无 Flow 资源。');
	const flowData = new TextDecoder('utf-8', { fatal: true }).decode(
		await adapter.readBytes(flowPath),
	);
	return { flow: parseLgdfJson<unknown>(flowData), project };
}

/** Persist enabled/disabled Skills in spec/config.json using LGDF JSON rules. */
export async function saveBrowserSkillsConfig(
	adapter: ProjectFileAdapter,
	skillIds: string[],
	enabledIds: string[],
	orderIds: string[] = skillIds,
): Promise<void> {
	let config: Record<string, unknown> = {};
	try {
		config = parseLgdfJson<Record<string, unknown>>(await adapter.readText('spec/config.json'));
	} catch {
		/* A project may not have config yet. */
	}
	const skills = (
		config.skills && typeof config.skills === 'object' ? config.skills : {}
	) as Record<string, unknown>;
	config.skills = {
		...skills,
		enabled: enabledIds,
		disabled: skillIds.filter((id) => !enabledIds.includes(id)),
		order: orderIds,
	};
	await adapter.writeText('spec/config.json', serializeLgdfJson(config));
}

/** Persist a project target language without changing unrelated config keys. */
export async function saveBrowserTarget(
	adapter: ProjectFileAdapter,
	target: 'python' | 'typescript' | 'go',
	entry?: { entryFlow: string; entryMode: 'script' | 'http' | 'cli' },
): Promise<void> {
	let config: Record<string, unknown> = {};
	try {
		config = parseLgdfJson<Record<string, unknown>>(await adapter.readText('spec/config.json'));
	} catch {
		/* A project may not have config yet. */
	}
	const targets = Array.isArray(config.targets) ? config.targets : ['python', 'typescript', 'go'];
	config.targets = targets;
	config.defaultTarget = target;
	if (entry) Object.assign(config, entry);
	await adapter.writeText('spec/config.json', serializeLgdfJson(config));
}

/** Read named test suites without altering user-supplied data keys. */
export async function loadSuites(adapter: ProjectFileAdapter) {
	const files: { path: string; data: unknown }[] = [];
	if (
		!adapter.list ||
		!(await adapter.list('spec')).some((e) => e.isDirectory && e.name === 'tests')
	)
		return files;
	async function visit(dir: string) {
		for (const e of await adapter.list!(dir)) {
			const path = dir + '/' + e.name;
			if (!/^spec\/tests\/(?:[^/:\\]+\/)*[^/:\\]+$/.test(path) || ['.', '..'].includes(e.name))
				throw Error('无效测试路径');
			if (e.isDirectory) await visit(path);
			else if (path.endsWith('.json'))
				files.push({ path, data: JSON.parse(await adapter.readText(path)) });
		}
	}
	await visit('spec/tests');
	return files;
}
export async function saveSuite(
	adapter: ProjectFileAdapter,
	path: string,
	flowId: string,
	cases: readonly {
		name?: string;
		inputs: Record<string, unknown>;
		expectedOutputs: Record<string, unknown>;
	}[],
) {
	if (
		!/^spec\/tests\/(?:[^/:\\]+\/)*[^/:\\]+\.json$/.test(path) ||
		path.split('/').some((p) => p === '.' || p === '..')
	)
		throw Error('无效测试路径');
	await adapter.mkdir('spec/tests');
	await adapter.writeText(
		path,
		JSON.stringify(
			{
				flow_id: flowId,
				cases: cases.map((c) => ({
					name: c.name,
					inputs: c.inputs,
					expected_outputs: c.expectedOutputs,
				})),
			},
			null,
			'\t',
		) + '\n',
	);
}

/** Save project-scoped skill markdown as a description-layer file (not an executable asset). */
export async function writeBrowserSkill(
	adapter: ProjectFileAdapter,
	id: string,
	markdown: string,
): Promise<void> {
	if (!/^[a-z0-9_-]+$/.test(id)) throw new Error('Skill ID 只允许小写字母、数字、- 和 _。');
	await adapter.mkdir(`spec/skills/${id}`);
	await adapter.writeText(`spec/skills/${id}/SKILL.md`, markdown);
}
