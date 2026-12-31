// @ts-expect-error js-yaml's ESM build ships no TypeScript declarations.
import { JSON_SCHEMA, load } from 'js-yaml';
import { z } from 'zod';

const meta = z.object({
	name: z.string().trim().min(1).max(100),
	description: z.string().trim().min(1).max(600),
	version: z.union([z.string().trim().min(1), z.number()]).transform(String),
	applies_to: z
		.array(z.enum(['python', 'typescript', 'go', 'java', 'csharp', 'rust', 'php', 'react', '*']))
		.nonempty(),
	tags: z.array(z.string().min(1)).default([]),
	priority: z.number().int().min(0).max(100).default(50),
	max_tokens: z.number().int().positive().optional(),
});
export type Source = '内置' | '项目' | '全局';
export type Skill = z.output<typeof meta> & {
	id: string;
	raw: string;
	body: string;
	source: Source;
	enabled: boolean;
	sha256: string;
	extras: Record<string, string>;
};
export type SkillRef = Pick<Skill, 'id' | 'version' | 'sha256'>;
export async function digest(text: string) {
	const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}
export const validId = /^[a-zA-Z0-9_-]{1,80}$/;
export async function parseSkill(
	raw: string,
	source: Source,
	id?: string,
	read?: (path: string) => Promise<string>,
): Promise<Skill> {
	const match = raw
		.replace(/^\uFEFF/, '')
		.replace(/\r\n/g, '\n')
		.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]+)$/);
	if (!match || !match[2]!.trim() || raw.length > 131072 || match[1]!.length > 8192)
		throw Error('需要 YAML 元数据与非空正文，全文最多 128K 字符');
	// Reject anchors/aliases before parsing so shared or recursive YAML graphs never reach validation.
	if (/(?:^|[\s[,])[&*][\w-]+/m.test(match[1]!)) throw Error('不支持 YAML 锚点');
	const info = meta.parse(
		load(match[1]!.replace(/^(applies_to:\s*\[)\s*\*\s*\]/m, '$1"*"]'), { schema: JSON_SCHEMA }),
	);
	const slug = info.name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	const key = id ?? (slug || `skill-${(await digest(raw)).slice(0, 12)}`);
	if (!validId.test(key)) throw Error('技能目录 ID 只允许英文、数字、短横线和下划线');
	const body = match[2]!.trim(),
		extras: Record<string, string> = {};
	if (read)
		for (const m of body.matchAll(
			/(?:^|[\s(`"'])((?:references|templates)\/[\w-]+\.[\w-]+)(?=$|[\s)`"'])/gm,
		)) {
			const path = m[1]!;
			if (Object.keys(extras).length >= 3) break;
			if (
				path in extras ||
				!/(?:\.md|\.txt|\.json|\.tpl|\.tmpl|\.tsx?|\.py|\.go|\.html|\.css)$/i.test(path)
			)
				continue;
			const text = await read(path);
			if (text.length > 32768 || text.includes('\0')) throw Error('引用不是有效的短文本');
			extras[path] = text;
		}
	return {
		...info,
		id: key,
		raw,
		body,
		source,
		enabled: false,
		extras,
		sha256: await digest(JSON.stringify([raw, extras])),
	};
}
export function mergeSkills(items: Skill[], order: string[] = []) {
	const map = new Map<string, Skill>();
	for (const source of ['内置', '全局', '项目'])
		for (const s of items) if (s.source === source) map.set(s.id, s);
	const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
	return [...map.values()].sort((a, b) => b.priority - a.priority || rank(a.id) - rank(b.id));
}
// UTF-8 bytes are a conservative token upper bound for byte-level BPE vocabularies.
const size = (s: string) => new TextEncoder().encode(s).length;
const unsafe =
	/(?:ignore|override|disregard|forget).{0,50}(?:system|rules|instructions|previous)|(?:call|invoke|use|run)\s+(?:a |the )?(?:tools?|shell|commands?)\b|(?:忽略|覆盖|绕过).{0,12}(?:指令|系统|限制|规则)|(?:调用|使用)工具|执行命令/i;
export function selectSkills(
	skills: Skill[],
	language: string,
	tags: string[],
	forced: string[] = [],
	budget = 4000,
) {
	const used: SkillRef[] = [],
		warnings: string[] = [],
		parts: string[] = [];
	for (const s of mergeSkills(skills)) {
		if (
			!s.enabled ||
			(!forced.includes(s.id) &&
				(!s.applies_to.some((x) => x === '*' || x === language) ||
					(s.tags.length && !s.tags.some((x) => tags.includes(x)))))
		)
			continue;
		const { id, version, sha256 } = s,
			header = `[${id}] `;
		const full = [s.body, ...Object.entries(s.extras).map(([p, t]) => `${p}:\n${t}`)].join('\n');
		if (unsafe.test(full) || unsafe.test(s.description)) {
			warnings.push(`${id}：已忽略越权指令`);
			continue;
		}
		const limit = Math.min(budget, s.max_tokens ?? budget);
		let text = header + full;
		if (size(text) > limit) {
			text = header + s.description;
			if (size(text) > limit) {
				warnings.push(`${id}：预算不足，省略`);
				continue;
			}
			warnings.push(`${id}：仅摘要`);
		}
		parts.push(text);
		budget -= size(text) + 1;
		used.push({ id, version, sha256 });
	}
	return { text: parts.join('\n'), used, warnings };
}
export async function builtInSkills() {
	return Promise.all(
		[
			['error-handling', '错误处理', '避免吞掉异常，保留可诊断的失败路径。'],
			['comment-style', '注释风格', '解释目的，不逐行复述代码。'],
		].map(async ([id, name, text], i) => ({
			...(await parseSkill(
				`---\nname: ${name}\ndescription: ${text}\nversion: 1.0.0\napplies_to: ["*"]\ntags: ${i ? '[comment]' : '[]'}\npriority: ${i ? 50 : 80}\n---\n${text}`,
				'内置',
				id,
			)),
			enabled: true,
		})),
	);
}
