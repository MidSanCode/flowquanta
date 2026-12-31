import { UnzipInflate, zipSync } from 'fflate';
import { sha256, type ProjectFileAdapter } from './browser.js';
import type { AssetMetadata, LgdfInfo, LgdfRegistry } from './index.js';

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 16;
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const allowedRoot = new Set([
	'info.json',
	'registry.json',
	'.lgdfignore',
	'lgdf-standard.md',
	'LICENSE',
]);
const assetTypes = new Set(['image', 'audio', 'video', 'model', 'text', 'binary', 'other']);

/** Pack the saved project only, validating the same bytes that go into the ZIP. */
export async function exportBrowserProject(adapter: ProjectFileAdapter): Promise<string> {
	const files: Record<string, Uint8Array> = Object.create(null);
	let expandedTotal = 0;
	const allowed = new Set([...allowedRoot, 'assets', 'metadata', 'spec']);
	async function visit(dir: string): Promise<void> {
		if (!adapter.list) throw Error('此文件系统不支持列出工程目录。');
		for (const { name, isDirectory } of await adapter.list(dir)) {
			if (!dir && !allowed.has(name)) continue;
			if (
				!name ||
				name === '.' ||
				name === '..' ||
				/[/\\:]/.test(name) ||
				hasControl(name) ||
				/[. ]$/.test(name)
			)
				throw Error(`非法文件名：${name}`);
			const path = dir ? `${dir}/${name}` : name;
			if (isDirectory) await visit(path);
			else {
				if (Object.keys(files).length >= MAX_ENTRIES)
					throw Error('LGDF ZIP entry count exceeds 16-entry limit.');
				const data = await adapter.readBytes(path);
				if (data.byteLength > MAX_ENTRY_BYTES)
					throw Error(`LGDF ZIP entry exceeds 256 KiB expanded limit: ${path}`);
				expandedTotal += data.byteLength;
				if (expandedTotal > MAX_TOTAL_BYTES)
					throw Error('LGDF ZIP expanded data exceeds 1 MiB total limit.');
				files[path] = data;
			}
		}
	}
	await visit('');
	const json = <T>(path: string): T => {
		if (!files[path]) throw Error(`缺少文件：${path}`);
		return JSON.parse(decoder.decode(files[path])) as T;
	};
	const info = json<LgdfInfo>('info.json');
	const validTimes = (x: LgdfInfo | AssetMetadata) =>
		Number.isInteger(x.created_time) &&
		Number.isInteger(x.last_update_time) &&
		x.last_update_time >= x.created_time;
	if (
		info.format !== 'lgdf' ||
		info.min_sdk !== 1 ||
		!/^[a-z0-9_-]+$/.test(info.name) ||
		!Number.isInteger(info.version) ||
		info.version < 1 ||
		!validTimes(info)
	)
		throw Error('请检查 LGDF 工程信息和版本。');
	const { registered_files: paths, asset_count: count } = json<LgdfRegistry>('registry.json');
	if (
		!Array.isArray(paths) ||
		!paths.length ||
		new Set(paths).size !== paths.length ||
		(count !== undefined && count !== paths.length)
	)
		throw Error('资源登记表为空或不一致，请先保存工程。');
	const expected = new Set<string>();
	for (const path of paths) {
		const data = files[path];
		const mirror = `metadata/${path.slice(7)}.json`;
		if (!path.startsWith('assets/') || !data) throw Error(`缺少资源：${path}`);
		const meta = json<AssetMetadata>(mirror);
		if (
			meta.path !== path ||
			meta.size !== data.length ||
			meta.hash_algorithm !== 'sha256' ||
			meta.sha256 !== (await sha256(data)) ||
			!validTimes(meta) ||
			!assetTypes.has(meta.type) ||
			!validMime(meta.mime) ||
			!validExtra(meta.extra)
		)
			throw Error(`资源校验失败：${path}`);
		if (meta.type === 'text') {
			if (meta.encoding !== 'utf-8') throw Error(`文本编码错误：${path}`);
			decoder.decode(data);
		}
		expected.add(path);
		expected.add(mirror);
	}
	for (const path of Object.keys(files))
		if (/^(assets|metadata)\//.test(path) && !expected.has(path))
			throw Error(`存在未登记的文件：${path}`);
	const bytes = zipSync(files, { level: 6 });
	if (bytes.byteLength > MAX_ARCHIVE_BYTES)
		throw Error('LGDF ZIP exceeds 8 MiB compressed archive limit.');
	const name = `${info.name}.lgdf`;
	const path = `dist/${name}`;
	const sidecar = `${path}.sha256`;
	const tempPath = `${path}.tmp`;
	const tempSidecar = `${sidecar}.tmp`;
	if (!adapter.remove && !adapter.move)
		throw Error('LGDF export adapter must provide remove() or move() for atomic publication.');
	const sidecarText = `${await sha256(bytes)}  ${name}\n`;
	await adapter.mkdir('dist');
	try {
		await adapter.writeBytes(tempPath, bytes);
		await adapter.writeText(tempSidecar, sidecarText);
		if (adapter.move) {
			await adapter.move(tempPath, path);
			await adapter.move(tempSidecar, sidecar);
		} else {
			await adapter.writeBytes(path, bytes);
			await adapter.writeText(sidecar, sidecarText);
		}
	} catch (error) {
		if (adapter.remove) {
			for (const target of [tempSidecar, tempPath, sidecar, path])
				await adapter.remove(target).catch(() => undefined);
		}
		throw error;
	}
	return path;
}

function u16(b: Uint8Array, p: number): number {
	return b[p]! | (b[p + 1]! << 8);
}
function u32(b: Uint8Array, p: number): number {
	return (b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24)) >>> 0;
}
function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	return (crc ^ 0xffffffff) >>> 0;
}
function hasControl(value: string): boolean {
	return [...value].some((char) => {
		const code = char.charCodeAt(0);
		return code <= 0x1f || code === 0x7f;
	});
}
function safeName(name: string): boolean {
	return (
		!!name &&
		!name.startsWith('/') &&
		!name.includes('\\') &&
		!name.includes(':') &&
		!hasControl(name) &&
		!name.startsWith('//') &&
		name.split('/').every((p) => p && p !== '.' && p !== '..' && !/[. ]$/.test(p))
	);
}
function allowedName(name: string): boolean {
	return allowedRoot.has(name) || /^(assets|metadata|spec)\/.+/.test(name);
}
function validMime(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;\s*[A-Za-z0-9!#$&^_.+-]+=(?:[A-Za-z0-9!#$&^_.+-]+|"[^"\r\n]*"))*$/.test(
			value,
		)
	);
}
function validExtra(value: unknown): boolean {
	return (
		value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value))
	);
}

/**
 * Safely import an LGDF ZIP into an adapter. All ZIP structure, expanded bytes,
 * LGDF registration, metadata, hashes and text encodings are validated in memory
 * before the first adapter write, so rejected input cannot leave a partial project.
 * Limits: ZIP <=8 MiB, <=16 file entries, each <=256 KiB expanded, <=1 MiB total.
 */
export async function importBrowserProject(
	input: Uint8Array,
	adapter: ProjectFileAdapter,
): Promise<LgdfInfo> {
	if (input.byteLength > MAX_ARCHIVE_BYTES) throw Error('LGDF ZIP exceeds 8 MiB input limit.');
	const bytes = new Uint8Array(input);
	let eocd = -1;
	for (let p = bytes.length - 22; p >= Math.max(0, bytes.length - 65557); p--)
		if (u32(bytes, p) === 0x06054b50) {
			eocd = p;
			break;
		}
	if (eocd < 0 || eocd + 22 + u16(bytes, eocd + 20) !== bytes.length)
		throw Error('Malformed ZIP end record.');
	if (u16(bytes, eocd + 4) || u16(bytes, eocd + 6))
		throw Error('Multi-disk ZIP archives are unsupported.');
	const count = u16(bytes, eocd + 10);
	const centralSize = u32(bytes, eocd + 12);
	const centralOffset = u32(bytes, eocd + 16);
	if (
		!count ||
		count > MAX_ENTRIES ||
		count !== u16(bytes, eocd + 8) ||
		centralOffset + centralSize !== eocd
	)
		throw Error('ZIP entry count or central directory is invalid.');
	const files = new Map<string, Uint8Array>();
	const ranges: [number, number][] = [];
	let total = 0;
	let pos = centralOffset;
	for (let i = 0; i < count; i++) {
		if (u32(bytes, pos) !== 0x02014b50 || pos + 46 > eocd)
			throw Error('Malformed ZIP central directory.');
		const flags = u16(bytes, pos + 8),
			method = u16(bytes, pos + 10),
			crc = u32(bytes, pos + 16),
			csize = u32(bytes, pos + 20),
			usize = u32(bytes, pos + 24);
		const nl = u16(bytes, pos + 28),
			xl = u16(bytes, pos + 30),
			cl = u16(bytes, pos + 32),
			local = u32(bytes, pos + 42);
		if (pos + 46 + nl + xl + cl > eocd || local + 30 > centralOffset)
			throw Error('ZIP header fields exceed archive bounds.');
		if (flags & ~0x0800 || flags & 8 || (method !== 0 && method !== 8))
			throw Error('Unsupported ZIP flags, data descriptor or compression method.');
		if (usize > MAX_ENTRY_BYTES || total + usize > MAX_TOTAL_BYTES)
			throw Error('LGDF ZIP expanded data exceeds limits.');
		const nameBytes = bytes.subarray(pos + 46, pos + 46 + nl);
		let name: string;
		try {
			name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
		} catch {
			throw Error('ZIP entry name is not valid UTF-8.');
		}
		if (!safeName(name) || !allowedName(name))
			throw Error(`Unsafe or unsupported ZIP entry rejected: ${name}`);
		if (files.has(name)) throw Error(`Duplicate ZIP entry rejected: ${name}`);
		if (u32(bytes, local) !== 0x04034b50 || local + 30 > centralOffset)
			throw Error('Malformed ZIP local header.');
		const lflags = u16(bytes, local + 6),
			lmethod = u16(bytes, local + 8),
			lcrc = u32(bytes, local + 14),
			lcsize = u32(bytes, local + 18),
			lusize = u32(bytes, local + 22),
			lnl = u16(bytes, local + 26),
			lxl = u16(bytes, local + 28);
		const dataStart = local + 30 + lnl + lxl;
		const dataEnd = dataStart + csize;
		const localName = decoder.decode(bytes.subarray(local + 30, local + 30 + lnl));
		if (
			lflags !== flags ||
			lmethod !== method ||
			lcrc !== crc ||
			lcsize !== csize ||
			lusize !== usize ||
			localName !== name ||
			dataEnd > centralOffset
		)
			throw Error('ZIP local and central headers disagree.');
		if (ranges.some(([a, b]) => local < b && dataEnd > a))
			throw Error('Overlapping ZIP entries rejected.');
		ranges.push([local, dataEnd]);
		let output: Uint8Array;
		if (method === 0) output = bytes.slice(dataStart, dataEnd);
		else {
			const chunks: Uint8Array[] = [];
			let actual = 0;
			const inflate = new UnzipInflate();
			inflate.ondata = (err, chunk, final) => {
				if (err) throw err;
				actual += chunk.length;
				if (actual > MAX_ENTRY_BYTES || total + actual > MAX_TOTAL_BYTES)
					throw Error('LGDF ZIP inflate output exceeds limits.');
				chunks.push(chunk.slice());
				void final;
			};
			inflate.push(bytes.subarray(dataStart, dataEnd), true);
			output = new Uint8Array(actual);
			let offset = 0;
			for (const chunk of chunks) {
				output.set(chunk, offset);
				offset += chunk.length;
			}
		}
		if (output.length !== usize || crc32(output) !== crc)
			throw Error(`ZIP size or CRC mismatch: ${name}`);
		total += output.length;
		files.set(name, output);
		pos += 46 + nl + xl + cl;
	}
	if (pos !== eocd) throw Error('Unexpected bytes in ZIP central directory.');
	const json = <T>(path: string): T => {
		const value = files.get(path);
		if (!value) throw Error(`ZIP package is missing ${path}.`);
		return JSON.parse(decoder.decode(value)) as T;
	};
	const info = json<LgdfInfo>('info.json');
	const registry = json<LgdfRegistry>('registry.json');
	if (
		info.format !== 'lgdf' ||
		!Number.isInteger(info.min_sdk) ||
		info.min_sdk < 1 ||
		info.min_sdk > 1 ||
		!/^[a-z0-9_-]+$/.test(info.name) ||
		!Number.isInteger(info.version) ||
		info.version < 1 ||
		!Number.isInteger(info.created_time) ||
		!Number.isInteger(info.last_update_time) ||
		info.last_update_time < info.created_time
	)
		throw Error('ZIP package has invalid LGDF identity, version, timestamps or SDK requirement.');
	const paths = registry.registered_files;
	if (
		!Array.isArray(paths) ||
		!paths.length ||
		paths.length > MAX_ENTRIES ||
		new Set(paths).size !== paths.length ||
		(registry.asset_count !== undefined && registry.asset_count !== paths.length)
	)
		throw Error('ZIP package registry is empty, duplicated or inconsistent.');
	const expectedAssets = new Set<string>(),
		expectedMeta = new Set<string>();
	for (const path of paths) {
		if (!safeName(path) || !path.startsWith('assets/'))
			throw Error(`Unsafe registered path: ${path}`);
		const asset = files.get(path),
			mirror = `metadata/${path.slice(7)}.json`,
			metaBytes = files.get(mirror);
		if (!asset || !metaBytes)
			throw Error(`ZIP package is missing asset or metadata mirror for ${path}`);
		const meta = JSON.parse(decoder.decode(metaBytes)) as AssetMetadata;
		if (
			meta.path !== path ||
			meta.size !== asset.byteLength ||
			meta.hash_algorithm !== 'sha256' ||
			!/^[0-9a-f]{64}$/.test(meta.sha256) ||
			meta.sha256 !== (await sha256(asset))
		)
			throw Error(`ZIP package metadata integrity check failed: ${path}`);
		if (
			!assetTypes.has(meta.type) ||
			!validMime(meta.mime) ||
			!validExtra(meta.extra) ||
			!Number.isInteger(meta.created_time) ||
			!Number.isInteger(meta.last_update_time) ||
			meta.last_update_time < meta.created_time
		)
			throw Error(`ZIP package metadata fields are invalid: ${mirror}`);
		if (meta.type === 'text') {
			if (meta.encoding !== 'utf-8')
				throw Error(`Text resource metadata encoding must be utf-8: ${mirror}`);
			decoder.decode(asset);
		}
		expectedAssets.add(path);
		expectedMeta.add(mirror);
	}
	for (const name of files.keys()) {
		if (name.startsWith('assets/') && !expectedAssets.has(name))
			throw Error(`Unregistered asset in ZIP package: ${name}`);
		if (name.startsWith('metadata/') && !expectedMeta.has(name))
			throw Error(`Orphan metadata in ZIP package: ${name}`);
	}
	for (const [name, data] of files)
		if (name.endsWith('.json') || allowedRoot.has(name)) decoder.decode(data);
	if (!adapter.list)
		throw Error('LGDF import adapter must provide list() to verify an empty destination.');
	if ((await adapter.list('')).length) throw Error('LGDF import destination must be empty.');
	if (!adapter.remove)
		throw Error('LGDF import adapter must provide remove() for rollback-safe commit.');
	const writtenFiles: string[] = [];
	const createdDirs: string[] = [];
	try {
		for (const [name, data] of files) {
			const parent = name.split('/').slice(0, -1).join('/');
			if (parent) {
				await adapter.mkdir(parent);
				if (!createdDirs.includes(parent)) createdDirs.push(parent);
			}
			writtenFiles.push(name);
			if (name.endsWith('.json') || allowedRoot.has(name))
				await adapter.writeText(name, decoder.decode(data));
			else await adapter.writeBytes(name, data);
		}
	} catch (error) {
		for (const name of [...writtenFiles].reverse())
			await adapter.remove(name).catch(() => undefined);
		for (const dir of [...createdDirs].sort((a, b) => b.length - a.length))
			await adapter.remove(dir).catch(() => undefined);
		throw error;
	}
	return info;
}
