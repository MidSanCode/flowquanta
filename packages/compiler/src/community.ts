import { builtins, type Diagnostic } from '@flowquanta/ir';
import type { ProfileCapabilities, ProfileMetadata } from '@flowquanta/shared';
import { validateProfile } from './registry.js';

export type CommunityProfileManifest = Readonly<{
	schemaVersion: 1;
	name: string;
	version: string;
	profileApiVersion: string;
	module: string;
	metadata: ProfileMetadata;
	capabilities: ProfileCapabilities;
	fixtures: readonly Readonly<{ name: string; path: string; expectedProfileId: string }>[];
}>;

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const PROFILE_API_VERSION = '0.1.0';

function supportsProfileApi(version: string): boolean {
	const match = /^(\^|~)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
	if (!match) return false;
	const api = PROFILE_API_VERSION.split('.').map(Number);
	const requested = match.slice(2).map(Number);
	if (!match[1]) return requested.every((value, index) => value === api[index]);
	if (requested[0] !== api[0]) return false;
	if (requested[0] === 0 && requested[1] !== api[1]) return false;
	if (requested[1]! > api[1]!) return false;
	return requested[1] !== api[1] || requested[2]! <= api[2]!;
}

/** Validates inert JSON only. It never imports the package module or runs declared commands. */
export function validateCommunityProfileManifest(input: unknown): Diagnostic[] {
	const errors: Diagnostic[] = [];
	const fail = (message: string) => errors.push({ severity: 'error', code: 'INVALID_COMMUNITY_PROFILE', message });
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		fail('Profile manifest 必须是 JSON 对象。');
		return errors;
	}
	const manifest = input as Record<string, unknown>;
	if (manifest.schemaVersion !== 1) fail('schemaVersion 必须为 1。');
	if (typeof manifest.name !== 'string' || !/^@flowquanta\/profile-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(manifest.name))
		fail('包名必须符合 @flowquanta/profile-<name>。');
	if (typeof manifest.version !== 'string' || !VERSION.test(manifest.version)) fail('version 必须为有效的 semver。');
	if (typeof manifest.profileApiVersion !== 'string' || !supportsProfileApi(manifest.profileApiVersion))
		fail(`profileApiVersion 必须兼容 ${PROFILE_API_VERSION}（支持精确版本、^ 或 ~ 范围）。`);
	if (
		typeof manifest.module !== 'string' ||
		!manifest.module.startsWith('./') ||
		manifest.module.split('/').some((part) => part === '..' || part === '') ||
		!/^\.\/[A-Za-z0-9._/-]+\.(?:js|mjs)$/u.test(manifest.module)
	)
		fail('module 必须是包内的相对 JS/MJS 路径，不能穿越目录。');
	const metadata = manifest.metadata as ProfileMetadata | undefined;
	const capabilities = manifest.capabilities as ProfileCapabilities | undefined;
	if (!metadata || !capabilities) {
		fail('manifest 必须声明 metadata 与 capabilities。');
	} else {
		const packageId = typeof manifest.name === 'string' ? manifest.name.slice('@flowquanta/profile-'.length) : '';
		if (metadata.id !== packageId) fail('metadata.id 必须与包名后缀一致。');
		const placeholders = Object.fromEntries(
			builtins
				.filter(({ name }) => capabilities.builtins.includes(name))
				.map(({ name }) => [name, 'declared host implementation']),
		);
		const profileErrors = validateProfile({
			metadata,
			capabilities,
			builtins: placeholders,
			typeName: () => 'unknown',
			emit: () => [],
		});
		for (const diagnostic of profileErrors) fail(diagnostic.message);
	}
	if (
		!Array.isArray(manifest.fixtures) ||
		manifest.fixtures.length === 0 ||
		manifest.fixtures.some(
			(fixture) =>
				!fixture ||
				typeof fixture !== 'object' ||
				typeof fixture.name !== 'string' ||
				!fixture.name.trim() ||
				typeof fixture.path !== 'string' ||
				!fixture.path.startsWith('./') ||
				fixture.path.split('/').some((part: string) => part === '..' || part === '') ||
				typeof fixture.expectedProfileId !== 'string' ||
				fixture.expectedProfileId !== metadata?.id,
		)
	)
		fail('fixtures 必须包含包内样例路径，并绑定该 Profile id。');
	return errors;
}

export function parseCommunityProfileManifest(text: string): CommunityProfileManifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text) as unknown;
	} catch {
		throw new Error('PROFILE_MANIFEST_JSON_INVALID');
	}
	const errors = validateCommunityProfileManifest(parsed);
	if (errors.length) throw new Error(errors.map((item) => `${item.code}: ${item.message}`).join('\n'));
	return parsed as CommunityProfileManifest;
}
