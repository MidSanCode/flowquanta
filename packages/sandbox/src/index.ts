import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

export type SandboxLanguage =
	'python' | 'typescript' | 'go' | 'java' | 'csharp' | 'rust' | 'php' | 'dart' | 'flutter';
type Source = { path: string; content: string };
export type SandboxOptions = {
	backend: 'docker' | 'local';
	trusted?: boolean;
	timeoutMs?: number;
	network?: boolean;
};
export const localWarning = '本地受限进程不隔离系统文件和网络，仅可用于已审阅的可信工程。';
const tools = {
	python: ['python:3.12-slim', 'python -s -m compileall -q .', 'python -s -X utf8 main.py'],
	typescript: [
		'flowquanta-ts:5',
		'tsc --typeRoots /usr/local/lib/node_modules/@types',
		'node build/main.js',
	],
	go: ['golang:1.23', 'go build -o flow ./...', './flow'],
	java: ['eclipse-temurin:21-jdk', 'javac Main.java', 'java Main'],
	csharp: [
		'mcr.microsoft.com/dotnet/sdk:8.0',
		'dotnet build --nologo -c Release -o build GeneratedFlow.csproj',
		'dotnet run --no-build --no-restore --project GeneratedFlow.csproj',
	],
	rust: [
		'rust:1.85-slim',
		'cargo build --offline --release',
		'cargo run --offline --quiet --release',
	],
	php: ['php:8.3-cli', 'php -l main.php', 'php main.php'],
	dart: ['dart:stable', 'dart analyze', 'dart run main.dart'],
	flutter: [
		'ghcr.io/cirruslabs/flutter:stable',
		'flutter pub get --offline && flutter analyze --no-pub && flutter test --no-pub',
		'flutter test --no-pub',
	],
} as const;
const python = process.platform === 'win32' ? 'python' : 'python3';
const requireModule = createRequire(import.meta.url);
const valid =
	/^(?:main\.py|flow_app\/__init__\.py|pyproject\.toml|Main\.java|Program\.cs|GeneratedFlow\.csproj|main\.rs|Cargo\.toml|main\.php|composer\.json|main\.dart|pubspec\.yaml|pubspec\.lock|analysis_options\.yaml|lib\/[A-Za-z0-9_.-]+\.dart|lib\/pages\/[A-Za-z0-9_.-]+\.dart|test\/[A-Za-z0-9_.-]+\.dart|[A-Za-z0-9_-]+\.(?:ts|go)|go\.mod|package\.json|tsconfig\.json|README\.md)$/;
function check(files: readonly Source[]) {
	if (
		!files.length ||
		files.length > 64 ||
		files.some((f) => !valid.test(f.path)) ||
		files.reduce((s, f) => s + Buffer.byteLength(f.content), 0) > 4_194_304
	)
		throw Error('不支持的源文件路径或大小');
}
/** Never copy the inherited environment to a compiler or generated process. */
export function restrictedEnvironment(
	cwd: string,
	includePubEnvironment = false,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		HOME: cwd,
		USERPROFILE: cwd,
		TEMP: dirname(cwd),
		TMP: dirname(cwd),
		TMPDIR: dirname(cwd),
		PYTHONUTF8: '1',
		PYTHONNOUSERSITE: '1',
		GOMAXPROCS: '1',
		GOFLAGS: '-p=1',
		GOWORK: 'off',
		GOENV: 'off',
		GOPROXY: 'off',
		GOTOOLCHAIN: 'local',
		GOCACHE: process.env.GOCACHE || join(tmpdir(), 'flowquanta-go-cache'),
		CARGO_NET_OFFLINE: 'true',
		CARGO_BUILD_JOBS: '1',
	};
	for (const k of [
		'PATH',
		'SystemRoot',
		'WINDIR',
		'PATHEXT',
		'ELECTRON_RUN_AS_NODE',
		'RUSTUP_HOME',
		'CARGO_HOME',
	])
		if (process.env[k]) env[k] = process.env[k];
	if (includePubEnvironment)
		for (const k of ['LOCALAPPDATA', 'PUB_CACHE', 'PUB_HOSTED_URL'])
			if (process.env[k]) env[k] = process.env[k];
	return env;
}
function run(
	cwd: string,
	exe: string,
	args: string[],
	input: string,
	timeout: number,
	docker = false,
) {
	const env = restrictedEnvironment(
		cwd,
		exe.toLowerCase() === 'flutter' || exe.toLowerCase() === 'flutter.bat',
	);
	if (docker) {
		if (process.env.HOME) env.HOME = process.env.HOME;
		if (process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;
	}
	const windowsBatch = process.platform === 'win32' && exe.toLowerCase().endsWith('.bat');
	if (
		windowsBatch &&
		(!/^(?:dart|flutter)\.bat$/i.test(exe) || args.some((arg) => !/^[A-Za-z0-9_.-]+$/.test(arg)))
	)
		throw Error('SANDBOX_COMMAND_INVALID: 拒绝不安全的 Windows 工具参数。');
	const command = windowsBatch ? 'cmd.exe' : exe;
	const commandArgs = windowsBatch ? ['/d', '/c', `${exe} ${args.join(' ')}`] : args;
	return new Promise<string>((resolve, reject) => {
		const child = execFile(
			command,
			commandArgs,
			{
				cwd,
				encoding: 'utf8',
				windowsHide: true,
				timeout,
				killSignal: 'SIGKILL',
				maxBuffer: 1_048_576,
				env,
			},
			(error, stdout, stderr) => {
				if (!error) return resolve(stdout);
				if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
					return reject(Error('SANDBOX_OUTPUT: 输出超过 1 MiB'));
				if (error.killed || (docker && error.code === 124))
					return reject(Error('SANDBOX_TIMEOUT: 超出运行时间限制'));
				if (
					docker &&
					(typeof error.code !== 'number' ||
						[125, 126, 127].includes(error.code) ||
						/daemon|engine did not start|no such image|cannot connect/i.test(stderr))
				)
					return reject(
						Error(
							`DOCKER_UNAVAILABLE: Docker 或本地镜像不可用，未自动切换到本机。${stderr.slice(0, 400)}`,
						),
					);
				reject(Error(`SANDBOX_FAILED: ${exe} ${error.code} ${(stderr || stdout).slice(0, 1600)}`));
			},
		);
		child.stdin?.on('error', (e) => {
			if ((e as NodeJS.ErrnoException).code !== 'EPIPE') reject(e);
		});
		child.stdin?.end(input);
	});
}
/** A tmpfs is the only writable workspace. Content travels on stdin, never in shell commands. */
export function dockerPlan(
	target: SandboxLanguage,
	files: readonly Source[],
	input: string | undefined,
	timeout: number,
	network = false,
) {
	check(files);
	const [image, compile, execute] = tools[target];
	const paths = new Map(files.map((f) => [f.path, f.content]));
	if (input !== undefined) paths.set('input.json', input);
	const lines = Array.from(paths.values(), (s) => Buffer.from(s).toString('base64'));
	const unpack = Array.from(
		paths.keys(),
		(path) =>
			`IFS= read -r line; mkdir -p "$(dirname '${path}')"; printf '%s' "$line" | base64 -d > '${path}'`,
	).join('; ');
	const command = `set -eu; mkdir -p source/flow_app; cd source; ${unpack}; ${compile}${input === undefined ? '' : ` && ${execute} < input.json`}`;
	const args = [
		'run',
		'--rm',
		'--pull=never',
		'-i',
		network ? '--network=bridge' : '--network=none',
		'--read-only',
		'--cap-drop=ALL',
		'--security-opt=no-new-privileges',
		'--pids-limit=64',
		'--memory=512m',
		'--cpus=1',
		'--user=65534:65534',
		'--tmpfs=/tmp:rw,exec,nosuid,nodev,size=256m,uid=65534,gid=65534',
		'-w',
		'/tmp',
		'-e',
		'HOME=/tmp',
		'-e',
		'GOPROXY=off',
		'-e',
		'CGO_ENABLED=0',
		'-e',
		'GOMAXPROCS=1',
		'-e',
		'GOCACHE=/tmp/cache',
		'-e',
		'CARGO_NET_OFFLINE=true',
		'-e',
		'CARGO_BUILD_JOBS=1',
		'--entrypoint=timeout',
		image,
		String(Math.ceil(timeout / 1000)),
		'sh',
		'-c',
		command,
	];
	return { args, stdin: lines.join('\n') + '\n' };
}
/** Prepare an isolated script/CLI runner, or compile only (including HTTP templates). */
export function prepareSandbox(
	target: SandboxLanguage,
	files: readonly Source[],
	options: SandboxOptions,
) {
	check(files);
	const timeout = options.timeoutMs ?? 30000;
	if (!Number.isInteger(timeout) || timeout < 10 || timeout > 120000) throw Error('无效的超时时间');
	if (options.backend === 'docker') {
		const invoke = (input?: string) => {
			const plan = dockerPlan(target, files, input, timeout, options.network);
			return run(tmpdir(), 'docker', plan.args, plan.stdin, timeout + 5000, true);
		};
		return {
			check: async () => {
				await invoke();
			},
			execute: async (inputs: Record<string, unknown>) => {
				if (target === 'flutter')
					throw Error(
						'SANDBOX_EXECUTION_UNAVAILABLE: Flutter UI 需要设备/模拟器；请导出工程后用 Flutter SDK 运行。',
					);
				return JSON.parse(await invoke(JSON.stringify(inputs))) as unknown;
			},
		};
	}
	if (options.backend !== 'local' || !options.trusted || options.network) throw Error(localWarning);
	const cwd = join(mkdtempSync(join(tmpdir(), 'flowquanta-')), 'source');
	for (const f of files) {
		const path = join(cwd, f.path);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, f.content, { flag: 'wx', mode: 0o600 });
	}
	const binary = join(cwd, process.platform === 'win32' ? 'flow.exe' : 'flow');
	let ready = false;
	async function compile() {
		if (ready) return;
		if (target === 'typescript') {
			const types = dirname(dirname(requireModule.resolve('@types/node/package.json')));
			const args = [requireModule.resolve('typescript/bin/tsc'), '--typeRoots', types];
			await run(cwd, process.execPath, [...args, '--noEmit'], '', timeout);
			await run(cwd, process.execPath, args, '', timeout);
		} else if (target === 'python')
			await run(cwd, python, ['-s', '-m', 'compileall', '-q', '.'], '', timeout);
		else if (target === 'go') {
			await run(cwd, 'go', ['build', '-o', binary, './...'], '', timeout);
			await run(cwd, 'go', ['test', './...'], '', timeout);
		} else if (target === 'java') await run(cwd, 'javac', ['Main.java'], '', timeout);
		else if (target === 'csharp')
			await run(
				cwd,
				'dotnet',
				['build', '--nologo', '-c', 'Release', '-o', 'build', 'GeneratedFlow.csproj'],
				'',
				timeout,
			);
		else if (target === 'rust')
			await run(cwd, 'cargo', ['build', '--offline', '--release'], '', timeout);
		else if (target === 'php') await run(cwd, 'php', ['-l', 'main.php'], '', timeout);
		else if (target === 'dart')
			await run(cwd, process.platform === 'win32' ? 'dart.bat' : 'dart', ['analyze'], '', timeout);
		else if (target === 'flutter') {
			const flutter = process.platform === 'win32' ? 'flutter.bat' : 'flutter';
			await run(cwd, flutter, ['pub', 'get', '--offline'], '', timeout);
			await run(cwd, flutter, ['analyze', '--no-pub'], '', timeout);
			await run(cwd, flutter, ['test', '--no-pub'], '', timeout);
		}
		ready = true;
	}
	return {
		check: compile,
		async execute(inputs: Record<string, unknown>) {
			if (target === 'flutter')
				throw Error(
					'SANDBOX_EXECUTION_UNAVAILABLE: Flutter UI 需要设备/模拟器；请导出工程后用 Flutter SDK 运行。',
				);
			await compile();
			const exe =
				target === 'go'
					? binary
					: target === 'python'
						? python
						: target === 'java'
							? 'java'
							: target === 'csharp'
								? 'dotnet'
								: target === 'rust'
									? 'cargo'
									: target === 'php'
										? 'php'
										: process.execPath;
			const args =
				target === 'go'
					? []
					: target === 'python'
						? ['-s', '-X', 'utf8', 'main.py']
						: target === 'java'
							? ['Main']
							: target === 'csharp'
								? ['build/GeneratedFlow.dll']
								: target === 'rust'
									? ['run', '--offline', '--quiet', '--release']
									: target === 'php'
										? ['main.php']
										: target === 'dart'
											? ['run', 'main.dart']
											: ['build/main.js'];
			return JSON.parse(await run(cwd, exe, args, JSON.stringify(inputs), timeout)) as unknown;
		},
	};
}
