import {
	getProfile,
	getProfileCapabilities,
	listProfiles,
	type ProfileId,
} from '@flowquanta/compiler';
import type { Statement } from '@flowquanta/ir';

export type AiLanguage = 'typescript' | 'python' | 'go';
export type MonacoLanguage = AiLanguage | 'java' | 'csharp' | 'rust' | 'php' | 'dart';

export function isBuiltInProfile(id: ProfileId): id is AiLanguage {
	return id === 'typescript' || id === 'python' || id === 'go';
}

export function toAiLanguage(id: ProfileId): AiLanguage | undefined {
	return isBuiltInProfile(id) ? id : undefined;
}

export function isReactFullstackProfile(id: ProfileId): id is 'typescript' | 'python' {
	return id === 'typescript' || id === 'python';
}

export function monacoLanguageForProfile(id: ProfileId): MonacoLanguage | 'plaintext' {
	if (isBuiltInProfile(id)) return id;
	if (id === 'dart' || id === 'flutter') return 'dart';
	return id === 'java' || id === 'csharp' || id === 'rust' || id === 'php' ? id : 'plaintext';
}

export function getStatementSupportReason(
	profileId: ProfileId,
	kind: Statement['kind'],
): string | undefined {
	const profile = getProfile(profileId);
	if (!profile) return `Profile「${profileId || '未选择'}」未注册，节点能力不可用。`;
	const capabilities = getProfileCapabilities(profileId);
	if (!capabilities) return `${profile.metadata.displayName} 尚未声明节点能力。`;
	if (capabilities.statements.includes(kind)) return undefined;
	return `${profile.metadata.displayName} 不支持「${kind}」节点。`;
}

export function getDefaultProfileId(): ProfileId {
	const profiles = listProfiles();
	return (
		profiles.find((profile) => profile.metadata.id === 'typescript' && !profile.metadata.experimental)?.metadata.id ??
		profiles.find((profile) => !profile.metadata.experimental)?.metadata.id ??
		''
	);
}
