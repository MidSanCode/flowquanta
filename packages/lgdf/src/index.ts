import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import { serializeLgdfJson, serializeLgdfJsonText } from './format.js';

export {
	parseLgdfJson,
	serializeLgdfJson,
	serializeLgdfJsonText,
	toCamelCaseKeys,
	toSnakeCaseKeys,
} from './format.js';

export type LgdfDiagnostic = { severity: 'error'|'warning'; code: string; path?: string; message: string };
export type LgdfInfo = { format: 'lgdf'; min_sdk: number; name: string; display_name?: string; description?: string; created_time: number; last_update_time: number; version: number; [key: string]: unknown };
export type LgdfRegistry = { registered_files: string[]; asset_count?: number; [key: string]: unknown };
export type AssetMetadata = { path: string; type: string; mime: string; size: number; sha256: string; hash_algorithm: 'sha256'; created_time: number; last_update_time: number; encoding?: 'utf-8'; extra?: Record<string, unknown> };
export type LgdfProject = { root: string; info: LgdfInfo; registry: LgdfRegistry; assets: Record<string, Uint8Array>; metadata: Record<string, AssetMetadata>; spec: Record<string, string | Uint8Array> };
const CURRENT_SDK = 1;
const ASSET_TYPE = new Set(['image','audio','video','model','text','binary','other']);
const textExtensions = new Set(['.json','.md','.txt','.yaml','.yml','.toml','.ts','.tsx','.js','.py','.go','.css','.html','.svg']);
const mimeFor = (filePath: string): string => filePath.endsWith('.json') ? 'application/json' : filePath.endsWith('.md') ? 'text/markdown' : filePath.endsWith('.svg') ? 'image/svg+xml' : 'text/plain';
const safeRel = (p: string): boolean => !!p && !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((part) => part === '..' || part === '.' || part === '');
const jsonText = serializeLgdfJson;
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const bytes = (value: string | Uint8Array): Uint8Array => typeof value === 'string' ? new TextEncoder().encode(value) : value;

function normalizeJsonResource(relativePath: string, data: Uint8Array, type: string): Uint8Array {
	if (type !== 'text' || !relativePath.toLowerCase().endsWith('.json')) return data;
	const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
	return new TextEncoder().encode(serializeLgdfJsonText(text));
}

async function readJson<T>(file: string): Promise<T> { return JSON.parse(await fs.readFile(file, 'utf8')) as T; }

/** Create a minimally valid FlowQuanta LGDF directory. */
export async function createProject(root: string, name: string, displayName = name): Promise<void> {
	if (!/^[a-z0-9_-]+$/.test(name)) throw new Error('LGDF project name must match ^[a-z0-9_-]+$.');
	const now = Math.floor(Date.now() / 1000);
	await fs.mkdir(path.join(root, 'assets'), { recursive: true });
	await fs.mkdir(path.join(root, 'metadata'), { recursive: true });
	await fs.mkdir(path.join(root, 'spec'), { recursive: true });
	await fs.writeFile(path.join(root, 'info.json'), jsonText({ format: 'lgdf', min_sdk: 1, name, display_name: displayName, description: '', created_time: now, last_update_time: now, version: 1 }));
	await fs.writeFile(path.join(root, 'registry.json'), jsonText({ registered_files: [], asset_count: 0 }));
	await fs.writeFile(path.join(root, 'spec/config.json'), jsonText({ targets: ['typescript'], default_target: 'typescript', entry_flow: null, entry_mode: 'script', ai_model: null, comment_policy: 'user-first', skills: { enabled: [], disabled: [] } }));
}

/** Hash/register a resource, write its mirror metadata, then update the registry. */
export async function registerAsset(root: string, relativePath: string, content: string | Uint8Array, options: { type?: string; mime?: string; encoding?: string } = {}): Promise<AssetMetadata> {
	if (!safeRel(relativePath) || !relativePath.startsWith('assets/')) throw new Error(`Invalid asset path: ${relativePath}`);
	let data = bytes(content);
	const now = Math.floor(Date.now() / 1000);
	const type = options.type ?? (textExtensions.has(path.posix.extname(relativePath)) ? 'text' : 'binary');
	if (!ASSET_TYPE.has(type)) throw new Error(`Invalid asset type: ${type}`);
	if (type === 'text') { new TextDecoder('utf-8', { fatal: true }).decode(data); data = normalizeJsonResource(relativePath, data, type); }
	const metaPath = path.join(root, 'metadata', `${relativePath.slice('assets/'.length)}.json`);
	const previous = await readJson<AssetMetadata>(metaPath).catch(() => undefined);
	const meta: AssetMetadata = { path: relativePath, type, mime: options.mime ?? previous?.mime ?? mimeFor(relativePath), size: data.byteLength, sha256: hash(data), hash_algorithm: 'sha256', created_time: previous?.created_time ?? now, last_update_time: now, ...(type === 'text' ? { encoding: 'utf-8' as const } : {}) };
	const asset = path.join(root, ...relativePath.split('/'));
	const mirror = metaPath;
	await fs.mkdir(path.dirname(asset), { recursive: true }); await fs.mkdir(path.dirname(mirror), { recursive: true });
	await fs.writeFile(asset, data); await fs.writeFile(mirror, jsonText(meta));
	const registry = await readJson<LgdfRegistry>(path.join(root, 'registry.json'));
	const registered = new Set(registry.registered_files); registered.add(relativePath);
	registry.registered_files = [...registered].sort(); registry.asset_count = registry.registered_files.length;
	await fs.writeFile(path.join(root, 'registry.json'), jsonText(registry));
	return meta;
}

/** Load a project directory through the LGDF reader boundary. */
export async function loadProject(root: string): Promise<LgdfProject> {
	const info = await readJson<LgdfInfo>(path.join(root, 'info.json'));
	const registry = await readJson<LgdfRegistry>(path.join(root, 'registry.json'));
	const assets: Record<string, Uint8Array> = {}; const metadata: Record<string, AssetMetadata> = {}; const spec: Record<string, string | Uint8Array> = {};
	for (const rel of registry.registered_files) {
		if (!safeRel(rel) || !rel.startsWith('assets/')) throw new Error(`Unsafe registered path: ${rel}`);
		assets[rel] = new Uint8Array(await fs.readFile(path.join(root, ...rel.split('/'))));
		const mirror = `metadata/${rel.slice('assets/'.length)}.json`;
		metadata[rel] = await readJson<AssetMetadata>(path.join(root, ...mirror.split('/')));
	}
	const visit = async (base: string, rel = ''): Promise<void> => {
		for (const entry of await fs.readdir(base, { withFileTypes: true })) {
			const next = rel ? `${rel}/${entry.name}` : entry.name; const full = path.join(base, entry.name);
			if (entry.isSymbolicLink()) throw new Error(`Symlinks are not allowed in project: ${next}`);
			if (entry.isDirectory()) await visit(full, next); else spec[next] = new Uint8Array(await fs.readFile(full));
		}
	};
	const specDir = path.join(root, 'spec'); if (await fs.stat(specDir).catch(() => null)) await visit(specDir, 'spec');
	return { root, info, registry, assets, metadata, spec };
}

/** Save all project data through the LGDF writer; excludes work/ and dist/. */
export async function saveProject(project: LgdfProject): Promise<void> {
	await fs.mkdir(project.root, { recursive: true });
	await fs.writeFile(path.join(project.root, 'info.json'), jsonText(project.info));
	await fs.writeFile(path.join(project.root, 'registry.json'), jsonText(project.registry));
	for (const [rel, data] of Object.entries(project.assets)) {
		const current = project.metadata[rel];
		await registerAsset(project.root, rel, data, { ...(current?.type ? { type: current.type } : {}), ...(current?.mime ? { mime: current.mime } : {}) });
	}
	for (const [rel, content] of Object.entries(project.spec)) {
		const file = path.join(project.root, ...rel.split('/'));
		if (!safeRel(rel) || !rel.startsWith('spec/')) throw new Error(`Invalid spec path: ${rel}`);
		await fs.mkdir(path.dirname(file), { recursive: true });
	const data = bytes(content);
		const normalized = rel.toLowerCase().endsWith('.json') ? normalizeJsonResource(rel, data, 'text') : data;
		await fs.writeFile(file, normalized);
	}
}

/** Validate LGDF registration, hashes, UTF-8 text and asset/metadata mirror symmetry. */
export async function validateProject(root: string): Promise<LgdfDiagnostic[]> {
	const diagnostics: LgdfDiagnostic[] = [];
	const err = (code: string, message: string, rel?: string): void => { diagnostics.push({ severity: 'error', code, message, ...(rel ? { path: rel } : {}) }); };
	let info: LgdfInfo; let registry: LgdfRegistry;
	try { info = await readJson<LgdfInfo>(path.join(root, 'info.json')); } catch { err('INFO_INVALID', 'Missing or invalid info.json'); return diagnostics; }
	if (info.format !== 'lgdf') err('FORMAT_INVALID', 'format must equal lgdf', 'info.json');
	if (!Number.isInteger(info.min_sdk) || info.min_sdk < 1 || info.min_sdk > CURRENT_SDK) err('MIN_SDK_UNSUPPORTED', `min_sdk ${info.min_sdk} is not supported by reader SDK ${CURRENT_SDK}`, 'info.json');
	if (!/^[a-z0-9_-]+$/.test(info.name)) err('PROJECT_NAME_INVALID', 'Project name must match ^[a-z0-9_-]+$.', 'info.json');
	if (!Number.isInteger(info.version) || info.version < 1) err('VERSION_INVALID', 'version must be an integer >= 1', 'info.json');
	if (!Number.isInteger(info.created_time) || !Number.isInteger(info.last_update_time) || info.last_update_time < info.created_time) err('TIME_INVALID', 'created_time and last_update_time must be Unix seconds, and last_update_time >= created_time', 'info.json');
	try { registry = await readJson<LgdfRegistry>(path.join(root, 'registry.json')); } catch { err('REGISTRY_INVALID', 'Missing or invalid registry.json'); return diagnostics; }
	if (!Array.isArray(registry.registered_files) || registry.registered_files.length === 0) err('REGISTRY_EMPTY', 'registered_files must be a non-empty array', 'registry.json');
	const paths = Array.isArray(registry.registered_files) ? registry.registered_files : [];
	if (new Set(paths).size !== paths.length) err('REGISTRY_DUPLICATE', 'registered_files contains duplicate paths', 'registry.json');
	if (registry.asset_count !== undefined && registry.asset_count !== paths.length) err('ASSET_COUNT_MISMATCH', 'asset_count does not match registered_files length', 'registry.json');
	for (const requiredDirectory of ['assets', 'metadata']) {
		if (!(await fs.stat(path.join(root, requiredDirectory)).catch(() => null))?.isDirectory()) err('DIRECTORY_MISSING', `Required ${requiredDirectory}/ directory is missing`, requiredDirectory);
	}
	for (const rel of paths) {
		if (!safeRel(rel) || !rel.startsWith('assets/')) { err('PATH_UNSAFE', 'Invalid registered relative path', rel); continue; }
		const assetFile = path.join(root, ...rel.split('/')); const metaRel = `metadata/${rel.slice(7)}.json`; const metaFile = path.join(root, ...metaRel.split('/'));
		let data: Uint8Array; let meta: AssetMetadata;
		try { data = new Uint8Array(await fs.readFile(assetFile)); } catch { err('ASSET_MISSING', 'Registered resource does not exist', rel); continue; }
		try { meta = await readJson<AssetMetadata>(metaFile); } catch { err('METADATA_MISSING', 'Resource metadata mirror is missing or invalid', metaRel); continue; }
		if (meta.path !== rel) err('METADATA_PATH_MISMATCH', 'Metadata path does not match asset path', metaRel);
		if (!/^[0-9a-f]{64}$/.test(meta.sha256) || hash(data) !== meta.sha256) err('HASH_MISMATCH', 'Metadata SHA-256 does not match asset bytes', rel);
		if (meta.hash_algorithm !== 'sha256') err('HASH_ALGORITHM_INVALID', 'Metadata hash_algorithm must be sha256', metaRel);
		if (meta.size !== data.byteLength) err('SIZE_MISMATCH', 'Metadata size does not match asset bytes', rel);
		if (!ASSET_TYPE.has(meta.type)) err('ASSET_TYPE_INVALID', 'Unknown resource type', metaRel);
		if (!Number.isInteger(meta.created_time) || !Number.isInteger(meta.last_update_time) || meta.last_update_time < meta.created_time) err('METADATA_TIME_INVALID', 'Metadata timestamps are invalid', metaRel);
		if (meta.type === 'text' && meta.encoding !== 'utf-8') err('TEXT_ENCODING_METADATA_INVALID', 'Text resource metadata encoding must be utf-8', metaRel);
		if (meta.type === 'text') try { new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { err('TEXT_ENCODING_INVALID', 'Text asset is not valid UTF-8', rel); }
	}
	const assetRoot = path.join(root, 'assets'); const metaRoot = path.join(root, 'metadata');
	const scan = async (base: string, prefix: string): Promise<string[]> => {
		const out: string[] = [];
		const walk = async (dir: string): Promise<void> => { for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) { const full = path.join(dir, entry.name); if (entry.isSymbolicLink()) { err('SYMLINK_FORBIDDEN', 'Symlinks are not allowed in assets or metadata', full); continue; } if (entry.isDirectory()) await walk(full); else out.push(`${prefix}${path.relative(base, full).split(path.sep).join('/')}`); } };
		await walk(base); return out;
	};
	const assetsOnDisk = await scan(assetRoot, 'assets/'); const metadataOnDisk = await scan(metaRoot, 'metadata/');
	for (const rel of assetsOnDisk) if (!paths.includes(rel)) err('ASSET_UNREGISTERED', 'Asset is not registered', rel);
	for (const rel of paths) { const mirror = `metadata/${rel.slice(7)}.json`; if (!metadataOnDisk.includes(mirror)) err('METADATA_MISSING', 'Mirror metadata is absent', mirror); }
	for (const mirror of metadataOnDisk) { const asset = `assets/${mirror.slice('metadata/'.length).replace(/\.json$/, '')}`; if (!assetsOnDisk.includes(asset)) err('METADATA_ORPHAN', 'Metadata has no matching asset', mirror); }
	return diagnostics;
}

/** Export validated project files as ZIP plus a SHA-256 sidecar; excludes work/dist. */
export async function exportProject(root: string, outFile: string): Promise<{ packagePath: string; sha256Path: string; sha256: string }> {
	const diagnostics = await validateProject(root); if (diagnostics.some((d) => d.severity === 'error')) throw new Error(`Project validation failed: ${diagnostics.map((d) => d.code).join(', ')}`);
	const archive: Record<string, Uint8Array> = {};
	const allowRoot = new Set(['info.json','registry.json','assets','metadata','spec']);
	const walk = async (dir: string, rel = ''): Promise<void> => { for (const entry of await fs.readdir(dir, { withFileTypes: true })) { const childRel = rel ? `${rel}/${entry.name}` : entry.name; if (!rel && !allowRoot.has(entry.name)) continue; const full = path.join(dir, entry.name); if (entry.isSymbolicLink()) throw new Error(`Symlinks are not exportable: ${childRel}`); if (entry.isDirectory()) await walk(full, childRel); else archive[childRel] = new Uint8Array(await fs.readFile(full)); } };
	await walk(root); const zip = zipSync(archive, { level: 6 }); await fs.mkdir(path.dirname(outFile), { recursive: true }); await fs.writeFile(outFile, zip);
	const digest = hash(zip); const shaPath = `${outFile}.sha256`; await fs.writeFile(shaPath, `${digest}  ${path.basename(outFile)}\n`, 'utf8'); return { packagePath: outFile, sha256Path: shaPath, sha256: digest };
}

/** Import a ZIP package after path traversal checks; destination must not exist. */
export async function importProject(zipFile: string, destination: string): Promise<void> {
	const archive = unzipSync(new Uint8Array(await fs.readFile(zipFile)));
	const safeEntries: [string, Uint8Array][] = [];
	for (const [name, data] of Object.entries(archive)) {
		const rel = name.replace(/\/$/, ''); if (!rel) continue;
		if (!safeRel(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('//')) throw new Error(`Unsafe ZIP entry rejected: ${name}`);
		if (!(rel === 'info.json' || rel === 'registry.json' || rel === '.lgdfignore' || rel === 'lgdf-standard.md' || rel === 'LICENSE' || rel.startsWith('assets/') || rel.startsWith('metadata/') || rel.startsWith('spec/'))) throw new Error(`Unsupported LGDF ZIP entry rejected: ${name}`);
		safeEntries.push([rel, data]);
	}
	if (await fs.stat(destination).catch(() => null)) throw new Error('Import destination must not already exist.');
	const files = new Map(safeEntries);
	let info: LgdfInfo; let registry: LgdfRegistry;
	try {
		info = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get('info.json') ?? new Uint8Array())) as LgdfInfo;
		registry = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get('registry.json') ?? new Uint8Array())) as LgdfRegistry;
	} catch { throw new Error('ZIP package is missing valid info.json or registry.json.'); }
	if (info.format !== 'lgdf' || !Number.isInteger(info.min_sdk) || info.min_sdk < 1 || info.min_sdk > CURRENT_SDK || !/^[a-z0-9_-]+$/.test(info.name) || !Number.isInteger(info.version) || info.version < 1 || !Number.isInteger(info.created_time) || !Number.isInteger(info.last_update_time) || info.last_update_time < info.created_time) throw new Error('ZIP package has invalid LGDF identity, version, timestamps or SDK requirement.');
	if (!Array.isArray(registry.registered_files) || registry.registered_files.length === 0 || new Set(registry.registered_files).size !== registry.registered_files.length || (registry.asset_count !== undefined && registry.asset_count !== registry.registered_files.length)) throw new Error('ZIP package registry is empty, has duplicate paths or an invalid asset_count.');
	const knownAssets = new Set<string>(); const knownMetadata = new Set<string>();
	for (const rel of registry.registered_files) {
		if (!safeRel(rel) || !rel.startsWith('assets/')) throw new Error(`Unsafe registered path: ${rel}`);
		const asset = files.get(rel); const metaPath = `metadata/${rel.slice(7)}.json`; const metaBytes = files.get(metaPath);
		if (!asset || !metaBytes) throw new Error(`ZIP package is missing asset or metadata mirror for ${rel}`);
		let meta: AssetMetadata;
		try { meta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metaBytes)) as AssetMetadata; } catch { throw new Error(`Invalid metadata JSON: ${metaPath}`); }
		if (meta.path !== rel || meta.size !== asset.byteLength || meta.sha256 !== hash(asset) || !/^[0-9a-f]{64}$/.test(meta.sha256)) throw new Error(`ZIP package metadata integrity check failed: ${rel}`);
		if (!ASSET_TYPE.has(meta.type) || !Number.isInteger(meta.created_time) || !Number.isInteger(meta.last_update_time) || meta.last_update_time < meta.created_time) throw new Error(`ZIP package metadata fields are invalid: ${metaPath}`);
		if (meta.type === 'text') { if (meta.encoding !== 'utf-8') throw new Error(`Text resource metadata encoding must be utf-8: ${metaPath}`); try { new TextDecoder('utf-8', { fatal: true }).decode(asset); } catch { throw new Error(`Invalid UTF-8 text resource: ${rel}`); } }
		knownAssets.add(rel); knownMetadata.add(metaPath);
	}
	for (const rel of files.keys()) {
		if (rel.startsWith('assets/') && !knownAssets.has(rel)) throw new Error(`Unregistered asset in ZIP package: ${rel}`);
		if (rel.startsWith('metadata/') && !knownMetadata.has(rel)) throw new Error(`Orphan metadata in ZIP package: ${rel}`);
	}
	await fs.mkdir(destination, { recursive: true });
	for (const [rel, data] of safeEntries) { const full = path.resolve(destination, ...rel.split('/')); if (!full.startsWith(`${path.resolve(destination)}${path.sep}`)) throw new Error(`ZIP entry escapes destination: ${rel}`); await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, data); }
	const diagnostics = await validateProject(destination); if (diagnostics.some((d) => d.severity === 'error')) throw new Error(`Imported project validation failed: ${diagnostics.map((d) => d.code).join(', ')}`);
}

export const LGDF_PACKAGE_STATUS = 'implemented' as const;
