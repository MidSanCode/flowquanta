import { z } from 'zod';

/** Identifiers are used for Flow and operation names, not arbitrary code. */
const identifier = z
	.string()
	.regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/)
	.refine((value) => !['constructor', 'prototype', 'toString'].includes(value));

const version = z
	.string()
	.regex(
		/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
	);

const path = z
	.string()
	.regex(/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/)
	.refine((value) => value.split('/').every((segment) => segment !== '.' && segment !== '..'));

const backendTarget = z.enum(['typescript', 'python', 'go', 'java', 'csharp', 'rust', 'php']);

const frontendTarget = z.enum(['react']);

const httpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** A declared API entry. It never contains executable code. */
export const AppFlowEntrySchema = z
	.object({
		flowId: identifier,
		route: path.optional(),
		method: httpMethod.optional(),
		operationId: identifier.optional(),
	})
	.strict();
export type AppFlowEntry = z.infer<typeof AppFlowEntrySchema>;

/** Environment metadata deliberately has no value or secret field. */
export const AppEnvVarSchema = z
	.object({
		name: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/),
		required: z.boolean(),
		description: z.string().min(1).max(500).optional(),
	})
	.strict();
export type AppEnvVar = z.infer<typeof AppEnvVarSchema>;

const origin = z.string().refine((value) => {
	if (value === '*') return false;
	try {
		const parsed = new URL(value);
		return (
			(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
			!parsed.username &&
			!parsed.password &&
			!parsed.pathname.slice(1) &&
			!parsed.search &&
			!parsed.hash &&
			parsed.origin === value
		);
	} catch {
		return false;
	}
});

/** Declarative contract for an independently deployable frontend/backend app. */
const appManifestShape = z
	.object({
		name: z
			.string()
			.min(1)
			.max(80)
			.regex(/^[A-Za-z][A-Za-z0-9 _.-]*$/),
		version,
		backend: backendTarget,
		frontend: frontendTarget,
		apiBasePath: path,
		flows: z.array(AppFlowEntrySchema).min(1),
		env: z.array(AppEnvVarSchema).default([]),
		corsAllowlist: z.array(origin).default([]),
		databaseAdapter: z.enum(['memory', 'sqlite', 'postgres']),
		/** Display-only hints; consumers must never execute these values. */
		buildCommand: z.string().min(1).max(500).optional(),
		runCommand: z.string().min(1).max(500).optional(),
		healthCheckPath: path.default('/healthz'),
		auth: z.enum(['none', 'bearer', 'oidc']).default('none'),
	})
	.strict();

export type AppManifest = z.infer<typeof appManifestShape>;

export const AppManifestSchema: z.ZodType<
	AppManifest,
	z.ZodTypeDef,
	z.input<typeof appManifestShape>
> = appManifestShape.superRefine((manifest, context) => {
	const flowIds = new Set<string>();
	const routes = new Set<string>();
	const operationIds = new Set<string>();
	for (const flow of manifest.flows) {
		if (flowIds.has(flow.flowId))
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['flows'],
				message: 'flowId 必须唯一。',
			});
		flowIds.add(flow.flowId);
		if (flow.route) {
			if (routes.has(flow.route))
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ['flows'],
					message: 'API route 必须唯一。',
				});
			routes.add(flow.route);
		}
		if (flow.operationId) {
			if (operationIds.has(flow.operationId))
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ['flows'],
					message: 'operationId 必须唯一。',
				});
			operationIds.add(flow.operationId);
		}
	}
	const envNames = new Set<string>();
	for (const env of manifest.env) {
		if (envNames.has(env.name))
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['env'],
				message: '环境变量名必须唯一。',
			});
		envNames.add(env.name);
	}
	if (new Set(manifest.corsAllowlist).size !== manifest.corsAllowlist.length)
		context.addIssue({
			code: z.ZodIssueCode.custom,
			path: ['corsAllowlist'],
			message: 'CORS origin 必须唯一。',
		});
});
