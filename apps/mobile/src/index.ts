/**
 * Platform-neutral host seam for a future mobile client.
 *
 * This package intentionally has no React Native, Expo, Flutter, DOM, Tauri,
 * Node fs, or keychain dependency. Adapters supplied by a real app must keep
 * those details behind these interfaces.
 */
import type { Diagnostic, FlowDoc } from '@flowquanta/ir';
import { validateFlow } from '@flowquanta/ir';
import type { ProjectFileAdapter } from '@flowquanta/lgdf/browser';
import { executeFlow, type ExecuteResult } from '@flowquanta/runtime';

export type { ProjectFileAdapter } from '@flowquanta/lgdf/browser';

/** Capabilities are explicit so a mobile UI never assumes desktop facilities. */
export type MobileCapability =
	'project-files' | 'runtime-preview' | 'secure-credentials' | 'network' | 'biometrics';

/** Capability declaration consumed by a mobile UI before invoking host ports. */
export type MobileCapabilities = Readonly<Record<MobileCapability, boolean>>;

/** Stable error returned when a host operation is unavailable on this platform. */
export class UnsupportedMobileCapabilityError extends Error {
	constructor(readonly capability: MobileCapability) {
		super(`MOBILE_CAPABILITY_UNAVAILABLE: ${capability}`);
		this.name = 'UnsupportedMobileCapabilityError';
	}
}

/** Opaque reference; secret material must not be placed in a flow document. */
export type CredentialRef = Readonly<{ id: string; scope: string }>;

/**
 * A real adapter should implement this with iOS Keychain, Android Keystore,
 * or an equivalent platform facility. `withSecret` limits the plaintext
 * lifetime to the callback and keeps credentials out of runtime inputs/traces.
 */
export type SecureCredentialStore = {
	put(ref: CredentialRef, secret: string): Promise<void>;
	remove(ref: CredentialRef): Promise<void>;
	has(ref: CredentialRef): Promise<boolean>;
	withSecret<T>(ref: CredentialRef, consume: (secret: string) => Promise<T>): Promise<T>;
};

/** Resource caps for a no-host IR preview. */
export type RuntimePreviewOptions = {
	readonly maxSteps?: number;
	readonly timeoutMs?: number;
};

/** Validation and optional execution result; diagnostics may omit execution on invalid IR. */
export type RuntimePreviewResult = {
	readonly diagnostics: readonly Diagnostic[];
	readonly execution?: ExecuteResult;
};

/** Validation and no-host execution are the only runtime operations promised by the spike. */
export type RuntimePreview = {
	validate(flow: unknown): readonly Diagnostic[];
	run(
		flow: FlowDoc,
		inputs?: Record<string, unknown>,
		options?: RuntimePreviewOptions,
	): Promise<RuntimePreviewResult>;
};

/** Shared host ports assembled by a future native application. */
export type MobileHostContract = {
	readonly capabilities: MobileCapabilities;
	readonly projects: ProjectFileAdapter;
	readonly credentials: SecureCredentialStore;
	readonly preview: RuntimePreview;
};

const defaultCapabilities: MobileCapabilities = {
	'project-files': true,
	'runtime-preview': true,
	'secure-credentials': false,
	network: false,
	biometrics: false,
};

/** Build a no-host runtime preview. Host effects fail closed instead of using device globals. */
export function createRuntimePreview(): RuntimePreview {
	return {
		validate(flow) {
			return validateFlow(flow);
		},
		async run(flow, inputs = {}, options = {}) {
			const diagnostics = validateFlow(flow);
			if (diagnostics.some((item) => item.severity === 'error')) return { diagnostics };
			const executionOptions = {
				...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
				...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
			};
			return {
				diagnostics,
				execution: await executeFlow(flow, inputs, executionOptions),
			};
		},
	};
}

/**
 * Assemble the seam used by a mobile UI. This does not claim to be a native
 * application; callers must provide storage and credential adapters.
 */
export function createMobileHost(
	projects: ProjectFileAdapter,
	credentials: SecureCredentialStore,
	capabilities: Partial<MobileCapabilities> = {},
): MobileHostContract {
	const resolvedCapabilities = { ...defaultCapabilities, ...capabilities };
	const unsupportedProjects: ProjectFileAdapter = {
		async readText() {
			throw new UnsupportedMobileCapabilityError('project-files');
		},
		async readBytes() {
			throw new UnsupportedMobileCapabilityError('project-files');
		},
		async writeText() {
			throw new UnsupportedMobileCapabilityError('project-files');
		},
		async writeBytes() {
			throw new UnsupportedMobileCapabilityError('project-files');
		},
		async mkdir() {
			throw new UnsupportedMobileCapabilityError('project-files');
		},
		async list() {
			throw new UnsupportedMobileCapabilityError('project-files');
		},
	};
	const unsupportedCredentials: SecureCredentialStore = {
		async put() {
			throw new UnsupportedMobileCapabilityError('secure-credentials');
		},
		async remove() {
			throw new UnsupportedMobileCapabilityError('secure-credentials');
		},
		async has() {
			throw new UnsupportedMobileCapabilityError('secure-credentials');
		},
		async withSecret() {
			throw new UnsupportedMobileCapabilityError('secure-credentials');
		},
	};
	const unavailablePreview: RuntimePreview = {
		validate(flow) {
			return validateFlow(flow);
		},
		async run() {
			return {
				diagnostics: [
					{
						severity: 'error',
						code: 'MOBILE_CAPABILITY_UNAVAILABLE',
						message: 'runtime-preview is not available on this host.',
					},
				],
			};
		},
	};
	return {
		projects: resolvedCapabilities['project-files'] ? projects : unsupportedProjects,
		credentials: resolvedCapabilities['secure-credentials'] ? credentials : unsupportedCredentials,
		preview: resolvedCapabilities['runtime-preview'] ? createRuntimePreview() : unavailablePreview,
		capabilities: resolvedCapabilities,
	};
}
