import { parseArgs, isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { mkdir, lstat, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import {
	loadProject,
	validateProject,
	parseLgdfJson,
	serializeLgdfJson,
	exportProject,
} from '@flowquanta/lgdf';
import {
	PageDocSchema,
	UiDocSchema,
	AppManifestSchema,
	upgradePageDocToUiDoc,
	type CommentPolicy,
} from '@flowquanta/ir';
import {
	compileProject,
	listProfiles,
	getProfile,
	getProfileCapabilities,
	checkProfile,
	validateCommunityProfileManifest,
	profileRegistry,
	type ProfileRegistry,
	type EntryMode,
	type Target,
	type Project,
	type Model,
	type GeneratedFile,
} from '@flowquanta/compiler';
import { compileFullStack, compileSplitWebProject } from '@flowquanta/profiles-react';
import { compileFlutterProject } from '@flowquanta/profiles-flutter';
import { demoteImportedHelpers, walkStatements } from '@flowquanta/ai';
import { parseTestCaseDocument, executeFlow } from '@flowquanta/runtime';
import { localWarning, prepareSandbox } from '@flowquanta/sandbox';

type Config = {
	entryFlow?: string;
	entryMode?: EntryMode;
	commentPolicy?: CommentPolicy;
	defaultTarget?: Target;
	aiModel?: string;
};
const text = (data: Uint8Array | string) =>
	typeof data === 'string' ? data : new TextDecoder('utf8', { fatal: true }).decode(data);
const usage = [
	'flowquanta validate|build|run|test [LGDF directory]',
	'--target PROFILE_ID --entry FLOW_ID --mode script|cli|http',
	'build: --out NEW_DIR --web --archive --check',
	'build: --split reads spec/app.json and emits backend/frontend/contracts/deploy separately',
	'run: --input JSON',
	'run/test/check: --sandbox interpreter|docker|local --trust-local --timeout MS --network (Docker only)',
	'flowquanta profiles list | profiles check <id> | profiles validate <profile.json>',
	'Use --profile-module @flowquanta/profile-name to explicitly load trusted installed code.',
];

/** Explicit opt-in only: imported Profile packages execute host code and must be trusted. */
async function loadTrustedProfileModules(
	modules: readonly string[],
	registry: ProfileRegistry,
	moduleResolutionRoot: string,
): Promise<void> {
	const require = createRequire(resolve(moduleResolutionRoot, 'package.json'));
	for (const name of modules) {
		if (!/^@flowquanta\/profile-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name))
			throw Error('PROFILE_MODULE_NAME_INVALID: use an installed @flowquanta/profile-* package name.');
		let entry: string;
		try {
			entry = require.resolve(name);
		} catch {
			throw Error(`PROFILE_MODULE_NOT_FOUND: ${name}`);
		}
		const loaded = (await import(pathToFileURL(entry).href)) as {
			profile?: unknown;
			default?: unknown;
			profiles?: unknown;
		};
		const candidates = Array.isArray(loaded.profiles)
			? loaded.profiles
			: [loaded.profile ?? loaded.default];
		if (!candidates.length || candidates.some((profile) => !profile || typeof profile !== 'object'))
			throw Error(`PROFILE_MODULE_EXPORT_INVALID: ${name} must export profile, default, or profiles[].`);
		for (const profile of candidates) registry.register(profile as Parameters<ProfileRegistry['register']>[0]);
	}
}
async function ensureDir(path: string) {
	await mkdir(path, { recursive: true });
	const stat = await lstat(path);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('不允许链接目录：' + path);
}
function requireValid(issues: readonly { severity: string; code: string; message: string }[]) {
	if (issues.some((d) => d.severity === 'error'))
		throw Error(issues.map((d) => `${d.code}: ${d.message}`).join('\n'));
}
/** One command with JSON-serializable results. No implicit shell or AI calls. */
export async function cli(
	args: string[],
	registry: ProfileRegistry = profileRegistry,
	moduleResolutionRoot = process.cwd(),
) {
	const {
		positionals: [command, dir, ...extra],
		values: v,
	} = parseArgs({
		args,
		allowPositionals: true,
		options: {
			help: { type: 'boolean', short: 'h' },
			target: { type: 'string' },
			entry: { type: 'string' },
			mode: { type: 'string' },
			input: { type: 'string' },
			out: { type: 'string' },
			web: { type: 'boolean' },
			split: { type: 'boolean' },
			archive: { type: 'boolean' },
			check: { type: 'boolean' },
			sandbox: { type: 'string' },
			'trust-local': { type: 'boolean' },
			timeout: { type: 'string' },
			network: { type: 'boolean' },
			experimental: { type: 'boolean' },
			'profile-module': { type: 'string', multiple: true },
		},
	});
	if (!command || v.help) return usage;
	if (command === 'profiles') {
		const moduleNames = v['profile-module'] ?? [];
		if (Object.keys(v).some((key) => key !== 'profile-module'))
			throw Error('profiles 命令不接受选项；用法：flowquanta profiles list | profiles check <id>');
		if (moduleNames.length) await loadTrustedProfileModules(moduleNames, registry, moduleResolutionRoot);
		if (dir === 'list' && extra.length === 0) {
			return {
				profiles: listProfiles(registry).map(({ metadata }) => ({
					metadata,
					capabilities: getProfileCapabilities(metadata.id, registry),
				})),
			};
		}
		if (dir === 'validate' && extra.length === 1 && moduleNames.length === 0) {
			const manifestPath = resolve(extra[0]!);
			const stat = await lstat(manifestPath);
			if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024)
				throw Error('PROFILE_MANIFEST_FILE_INVALID');
			const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown;
			const diagnostics = validateCommunityProfileManifest(manifest);
			if (diagnostics.length)
				throw Error(diagnostics.map((item) => `${item.code}: ${item.message}`).join('\n'));
			return { valid: true, name: (manifest as { name: string }).name, diagnostics };
		}
		if (dir === 'check' && extra.length === 1) {
			const id = extra[0]!;
			if (!getProfile(id, registry)) throw Error('未知目标语言配置：' + id);
			const report = checkProfile(id, registry);
			if (!report.passed) throw Error(JSON.stringify(report));
			return report;
		}
		throw Error('无效的 profiles 参数；用法：flowquanta profiles list | profiles check <id>');
	}
	if (!['build', 'validate', 'run', 'test'].includes(command) || extra.length)
		throw Error(usage.join('\n'));
	if (v['profile-module']?.length)
		await loadTrustedProfileModules(v['profile-module'], registry, moduleResolutionRoot);
	const root = resolve(dir ?? '.');
	requireValid(await validateProject(root));
	const { assets, spec, info } = await loadProject(root);
	const config = parseLgdfJson<Config>(text(spec['spec/config.json'] ?? '{}'));
	const appManifest = spec['spec/app.json']
		? AppManifestSchema.parse(parseLgdfJson<unknown>(text(spec['spec/app.json'])))
		: undefined;
	const load = (prefix: string) =>
		Object.entries(assets)
			.filter(([p]) => p.startsWith(`assets/${prefix}/`) && p.endsWith('.json'))
			.map(([, bytes]) => parseLgdfJson<unknown>(text(bytes)));
	const flows = load('flow').map(demoteImportedHelpers),
		pages = [
			...load('pages').map((p) => upgradePageDocToUiDoc(PageDocSchema.parse(p))),
			...load('ui').map((p) => UiDocSchema.parse(p)),
		];
	const docs = Object.entries(spec)
		.filter(([k]) => k.startsWith('spec/tests/') && k.endsWith('.json'))
		.map(([, data]) => parseTestCaseDocument(JSON.parse(text(data))));
	for (const doc of docs)
		if (!flows.some((f) => f.id === doc.flowId)) throw Error('未知测试 Flow：' + doc.flowId);
	const target =
		v.split && appManifest
			? appManifest.backend
			: (v.target ?? config.defaultTarget ?? 'typescript');
	const selectedProfile = getProfile(target, registry);
	if (config.defaultTarget && getProfile(config.defaultTarget, registry)?.metadata.experimental)
		throw Error(`实验性 Profile ${config.defaultTarget} 不能作为 spec/config.json defaultTarget。`);
	if (selectedProfile?.metadata.experimental && (!v.experimental || !v.target))
		throw Error(`实验性 Profile ${target} 必须通过 --target ${target} --experimental 显式启用。`);
	if (v.experimental && !selectedProfile?.metadata.experimental)
		throw Error('--experimental 仅适用于 metadata.experimental=true 的 Profile。');
	if (v.split && command !== 'build' && command !== 'validate')
		throw Error('--split 目前仅支持 build/validate；run/test 仍是解释器用例，不启动分离服务。');
	if (v.split && v.web) throw Error('--split 与 --web 互斥；分离 Web 配置读取 spec/app.json。');
	if (v.split && !appManifest) throw Error('--split 需要有效的 spec/app.json AppManifest。');
	if (v.split && appManifest && v.target && v.target !== appManifest.backend)
		throw Error('--split 的 --target 必须与 spec/app.json backend 一致。');
	const isFlutter = target === 'flutter';
	const mode = (v.mode ?? config.entryMode ?? 'script') as EntryMode;
	const entry = v.entry ?? config.entryFlow ?? flows[0]?.id;
	if (!entry || !getProfile(target, registry) || !['script', 'cli', 'http'].includes(mode))
		throw Error('请检查目标语言、入口类型和 Flow');
	const project: Project = {
		flows,
		models: load('models') as Model[],
		entryFlow: entry,
		entryMode: mode,
		commentPolicy: config.commentPolicy ?? 'user-first',
	};
	if (isFlutter && v.web) throw Error('Flutter 目标使用 UiDoc 生成客户端；请勿同时指定 --web。');
	const flutterPages = pages.filter((page) => page.platform === 'flutter');
	const generated =
		v.split && appManifest
			? compileSplitWebProject(project, pages, appManifest)
			: target === 'flutter'
				? compileFlutterProject(project, flutterPages)
				: compileProject(project, target, registry);
	requireValid(generated.diagnostics);
	if (!v.split && !isFlutter && v.web && (target === 'go' || (v.mode && mode !== 'http')))
		throw Error('全栈工程需要 TypeScript 或 Python HTTP 入口');
	const fullStackTarget =
		target === 'python' ? 'python' : target === 'typescript' ? 'typescript' : undefined;
	if (!v.split && !isFlutter && (pages.length || v.web) && !fullStackTarget)
		throw Error('全栈工程需要 TypeScript 或 Python HTTP 入口');
	const web =
		!v.split && !isFlutter && (pages.length || v.web) && fullStackTarget
			? compileFullStack(project, pages, fullStackTarget)
			: undefined;
	if (web && target !== 'go') requireValid(web.diagnostics);
	if (target === 'go' && web)
		requireValid(
			web.diagnostics.filter(
				(d) =>
					d.code.startsWith('PAGE_') ||
					d.code.startsWith('ACTION_') ||
					d.code.startsWith('BINDING_'),
			),
		);
	const cases = docs.flatMap((d) => d.cases);
	if (command === 'validate')
		return {
			name: info.name,
			flows: flows.length,
			pages: pages.length,
			cases: cases.length,
			diagnostics: generated.diagnostics,
		};
	const backend = v.sandbox ?? (v.check ? 'docker' : 'interpreter');
	const timeoutMs = Number(v.timeout ?? 60000);
	if (
		!Number.isInteger(timeoutMs) ||
		timeoutMs < 10 ||
		timeoutMs > 120000 ||
		!['local', 'docker', 'interpreter'].includes(backend) ||
		(v.network && backend !== 'docker') ||
		(v.check && backend === 'interpreter')
	)
		throw Error('请检查沙箱选项和超时时间');
	if (backend === 'local') {
		console.warn(localWarning);
		if (
			!v['trust-local'] ||
			flows.some((f) => walkStatements(f.body).some((n) => n.kind === 'custom' || n.kind === 'nl'))
		)
			throw Error('本地执行必须显式指定 --trust-local，且不能包含 custom 或 NL 节点');
	}
	const sandbox = (files: GeneratedFile[]) => {
		const sandboxTarget =
			target === 'typescript' ||
			target === 'python' ||
			target === 'go' ||
			target === 'java' ||
			target === 'csharp' ||
			target === 'rust' ||
			target === 'php' ||
			target === 'dart' ||
			target === 'flutter'
				? target
				: undefined;
		if (!sandboxTarget)
			throw Error(`SANDBOX_PROFILE_UNAVAILABLE: 目标语言配置 ${target} 没有沙箱适配器`);
		return prepareSandbox(sandboxTarget, files, {
			backend: backend === 'local' ? 'local' : 'docker',
			trusted: !!v['trust-local'],
			timeoutMs,
			network: !!v.network,
		});
	};
	const product = v.web && web ? web : generated;
	const hash = createHash('sha256')
		.update(JSON.stringify(product.files.map((f) => [f.path, f.content])))
		.digest('hex');
	const stamp = `${Date.now()}-${randomUUID()}`;
	const history = async (ok: boolean, diagnostics: string[]) => {
		await ensureDir(join(root, 'work'));
		await ensureDir(join(root, 'work/history'));
		await writeFile(
			join(root, 'work/history', stamp + '.json'),
			serializeLgdfJson({
				timestamp: new Date().toISOString(),
				hash,
				model: typeof config.aiModel === 'string' ? config.aiModel : null,
				target,
				entry,
				command,
				backend,
				ok,
				diagnostics,
			}),
			{ flag: 'wx' },
		);
	};
	try {
		if (command === 'build') {
			if (v.check)
				await sandbox(
					v.web
						? product.files
								.filter((f) => f.path.startsWith('backend/'))
								.map((f) => ({ ...f, path: f.path.slice(8) }))
						: product.files,
				).check();
			const out = resolve(v.out ?? join(root, 'dist', `${v.web ? 'web-' : ''}${target}-${stamp}`));
			const rel = relative(root, out);
			if (!rel || (!isAbsolute(rel) && !rel.startsWith('..') && !/^dist[\\/]/i.test(rel)))
				throw Error('工程内的输出目录必须位于 dist 下');
			if (!v.out) await ensureDir(join(root, 'dist'));
			await mkdir(dirname(out), { recursive: true });
			await mkdir(out);
			for (const f of product.files) {
				const path = join(out, f.path);
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, f.content, { flag: 'wx' });
			}
			const archive = v.archive
				? await exportProject(root, join(out, info.name + '.lgdf'))
				: undefined;
			await history(
				true,
				product.diagnostics.map((d) => d.code),
			);
			return {
				out,
				hash,
				files: product.files.map((f) => f.path),
				archive,
				diagnostics: product.diagnostics,
			};
		}
		const runners = new Map<string, ReturnType<typeof prepareSandbox>>();
		async function execute(id: string, inputs: Record<string, unknown>) {
			const flow = flows.find((f) => f.id === id);
			if (!flow) throw Error('未知入口：' + id);
			if (backend === 'interpreter') {
				const result = await executeFlow(flow, inputs, { flows, timeoutMs });
				if (result.error) throw Error(`${result.error.code}: ${result.error.message}`);
				return result.outputs;
			}
			let runner = runners.get(id);
			if (!runner) {
				const script = compileProject(
					{ ...project, entryFlow: id, entryMode: mode === 'http' ? 'script' : mode },
					target,
					registry,
				);
				requireValid(script.diagnostics);
				runner = sandbox(script.files);
				runners.set(id, runner);
			}
			return runner.execute(inputs);
		}
		if (command === 'run') {
			const inputs = JSON.parse(v.input ?? '{}');
			if (!inputs || Array.isArray(inputs) || typeof inputs !== 'object')
				throw Error('输入必须是 JSON 对象');
			const outputs = await execute(entry, inputs);
			await history(true, []);
			return { backend, outputs };
		}
		const selected = cases.filter((c) => !v.entry || c.flowId === entry);
		if (!selected.length) throw Error('没有可执行的测试用例');
		const failures = [];
		for (const c of selected) {
			try {
				const actual = await execute(c.flowId ?? entry, c.inputs);
				if (!isDeepStrictEqual(actual, c.expectedOutputs))
					failures.push({ name: c.name, flow: c.flowId, expected: c.expectedOutputs, actual });
			} catch (error) {
				failures.push({ name: c.name, flow: c.flowId, error: String(error) });
			}
		}
		if (failures.length) throw Error(JSON.stringify({ failed: failures.length, failures }));
		await history(true, []);
		return { backend, passed: selected.length, failed: 0 };
	} catch (error) {
		await history(false, [`${command.toUpperCase()}_FAILED`]);
		throw error;
	}
}
