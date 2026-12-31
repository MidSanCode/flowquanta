import {
	exists,
	lstat,
	mkdir,
	readDir,
	readFile,
	readTextFile,
	writeFile,
	writeTextFile,
	type DirEntry,
} from '@tauri-apps/plugin-fs';
import type { ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { resolveProjectPath, type ProjectPathMode } from './project-path';

export type TauriProjectFileApi = Readonly<{
	exists: typeof exists;
	lstat: typeof lstat;
	mkdir: typeof mkdir;
	readDir: typeof readDir;
	readFile: typeof readFile;
	readTextFile: typeof readTextFile;
	writeFile: typeof writeFile;
	writeTextFile: typeof writeTextFile;
}>;

const tauriFileApi: TauriProjectFileApi = {
	exists,
	lstat,
	mkdir,
	readDir,
	readFile,
	readTextFile,
	writeFile,
	writeTextFile,
};

/** Desktop-only LGDF adapter. Tauri FS calls remain behind this host boundary. */
export function createTauriProjectAdapter(
	root: string,
	fs: TauriProjectFileApi = tauriFileApi,
): ProjectFileAdapter {
	const inspect = async (path: string) => {
		try {
			return await fs.lstat(path);
		} catch (cause) {
			if (await fs.exists(path)) throw cause;
			return undefined;
		}
	};
	const checked = (relative: string, mode: ProjectPathMode) =>
		resolveProjectPath(root, relative, inspect, mode);
	return {
		readText: async (relative) => fs.readTextFile((await checked(relative, 'read-file')).path),
		readBytes: async (relative) => fs.readFile((await checked(relative, 'read-file')).path),
		writeText: async (relative, content) => {
			const target = await checked(relative, 'write-file');
			await fs.writeTextFile(target.path, content, target.exists ? undefined : { createNew: true });
		},
		writeBytes: async (relative, content) => {
			const target = await checked(relative, 'write-file');
			await fs.writeFile(target.path, content, target.exists ? undefined : { createNew: true });
		},
		mkdir: async (relative) => {
			const target = await checked(relative, 'mkdir');
			await fs.mkdir(target.path, { recursive: true });
			await checked(relative, 'read-dir');
		},
		list: async (relative) => {
			const target = await checked(relative, 'read-dir');
			return (await fs.readDir(target.path)).map((entry: DirEntry) => {
				if (entry.isSymlink) throw Error(`不能打包符号链接：${entry.name}`);
				return { name: entry.name, isDirectory: entry.isDirectory };
			});
		},
	};
}
