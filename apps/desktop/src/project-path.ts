export type ProjectPathEntry = {
	isFile: boolean;
	isDirectory: boolean;
	isSymlink: boolean;
};

export type ProjectPathMode = 'read-file' | 'write-file' | 'read-dir' | 'mkdir';

/** Resolve only project-relative paths and reject any existing symlink component. */
export async function resolveProjectPath(
	root: string,
	relative: string,
	inspect: (path: string) => Promise<ProjectPathEntry | undefined>,
	mode: ProjectPathMode,
): Promise<{ path: string; exists: boolean }> {
	if (relative === '' && mode === 'read-dir') return { path: root, exists: true };
	const parts = relative.split('/');
	if (
		!relative ||
		relative.startsWith('/') ||
		relative.includes('\\') ||
		parts.some(
			(part) =>
				!part ||
				part === '.' ||
				part === '..' ||
				/[<>:"|?*]/.test(part) ||
				[...part].some((character) => character.charCodeAt(0) < 32),
		)
	)
		throw Error('拒绝无效的工程相对路径。');
	const path = `${root}${root.endsWith('/') || root.endsWith('\\') ? '' : '/'}${parts.join('/')}`;
	for (let index = 0; index < parts.length; index++) {
		const prefix = `${root}${root.endsWith('/') || root.endsWith('\\') ? '' : '/'}${parts
			.slice(0, index + 1)
			.join('/')}`;
		const entry = await inspect(prefix);
		const last = index === parts.length - 1;
		if (entry?.isSymlink) throw Error('拒绝经过符号链接访问工程路径。');
		if (!entry) {
			if (mode === 'mkdir' || (mode === 'write-file' && last)) return { path, exists: false };
			throw Error('工程路径不存在或无法安全检查。');
		}
		if (!last && !entry.isDirectory) throw Error('工程路径的父项不是目录。');
		if (last && (mode === 'read-dir' || mode === 'mkdir') && !entry.isDirectory)
			throw Error('工程路径不是目录。');
		if (last && (mode === 'read-file' || mode === 'write-file') && !entry.isFile)
			throw Error('工程路径不是普通文件。');
	}
	return { path, exists: true };
}
