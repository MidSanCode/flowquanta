import {
	AppManifestSchema,
	type AppManifest,
	type Diagnostic,
	type FlowDoc,
	type TypeRef,
} from '@flowquanta/ir';
import type { GeneratedFile, Model, Project } from '@flowquanta/shared';

export type GeneratedAppContracts = {
	manifest?: AppManifest;
	openapi?: Record<string, unknown>;
	runtime?: {
		schemas: Record<string, unknown>;
		flows: Record<
			string,
			{ route: string; method: string; inputSchema: unknown; outputSchema: unknown }
		>;
	};
	files: GeneratedFile[];
	diagnostics: Diagnostic[];
};

const fail = (code: string, message: string): Diagnostic => ({ severity: 'error', code, message });
const json = (value: unknown) => JSON.stringify(value);
const safeTypeName = (value: string) =>
	`Model_${Array.from(value, (character) => character.codePointAt(0)!.toString(16)).join('_')}`;
const refName = safeTypeName;
const refPath = (value: string) =>
	`#/components/schemas/${refName(value).replace(/~/g, '~0').replace(/\//g, '~1')}`;
const sourceString = (value: string) =>
	JSON.stringify(value)
		.replace(/\u2028/g, '\\u2028')
		.replace(/\u2029/g, '\\u2029');

function propertySchema(type: TypeRef, knownModels: ReadonlySet<string>): Record<string, unknown> {
	if (typeof type === 'string') {
		if (type === 'any') return {};
		return { type };
	}
	if (type.kind === 'list') return { type: 'array', items: propertySchema(type.item, knownModels) };
	if (type.kind === 'map')
		return { type: 'object', additionalProperties: propertySchema(type.value, knownModels) };
	if (!knownModels.has(type.modelId)) throw Error(`APP_MODEL_UNKNOWN: 未定义模型 ${type.modelId}`);
	return { $ref: refPath(type.modelId) };
}

function objectSchema(
	fields: readonly {
		name: string;
		type: TypeRef;
		optional?: boolean | undefined;
		default?: unknown;
	}[],
	knownModels: ReadonlySet<string>,
): Record<string, unknown> {
	const properties: Record<string, unknown> = {};
	const required: string[] = [];
	for (const field of fields) {
		properties[field.name] = propertySchema(field.type, knownModels);
		if (!field.optional && field.default === undefined) required.push(field.name);
	}
	return {
		type: 'object',
		properties,
		...(required.length ? { required } : {}),
		additionalProperties: false,
	};
}

function tsType(type: TypeRef): string {
	if (typeof type === 'string')
		return {
			string: 'string',
			number: 'number',
			integer: 'number',
			boolean: 'boolean',
			null: 'null',
			any: 'unknown',
		}[type];
	if (type.kind === 'list') return `ReadonlyArray<${tsType(type.item)}>`;
	if (type.kind === 'map') return `Readonly<Record<string, ${tsType(type.value)}>>`;
	return safeTypeName(type.modelId);
}

function tsObjectType(
	fields: readonly {
		name: string;
		type: TypeRef;
		optional?: boolean | undefined;
		default?: unknown;
	}[],
): string {
	return `{ ${fields
		.map(
			(field) =>
				`${json(field.name)}${field.optional || field.default !== undefined ? '?' : ''}: ${tsType(field.type)}`,
		)
		.join('; ')} }`;
}

function makeTypescriptContract(
	models: readonly Model[],
	flows: readonly { flow: FlowDoc; route: string; method: string; operationId: string }[],
): string {
	const modelTypes = models
		.map((model) => {
			const fields = Object.entries(model.fields).map(([name, type]) => ({ name, type }));
			return `export type ${safeTypeName(model.id)} = ${tsObjectType(fields)};`;
		})
		.join('\n');
	const flowTypes = flows
		.map(
			({ flow, route, method }) =>
				`  ${sourceString(flow.id)}: { input: ${tsObjectType(flow.inputs)}; output: ${tsObjectType(flow.outputs)}; method: ${sourceString(method)}; path: ${sourceString(route)} };`,
		)
		.join('\n');
	const endpoints = flows
		.map(
			({ flow, route, method }) =>
				`${sourceString(flow.id)}: { method: ${sourceString(method)}, path: ${sourceString(route)} }`,
		)
		.join(',\n');
	return `// Generated from AppManifest and Flow IR. Do not place secrets here.\n${modelTypes}\n\nexport interface Flows {\n${flowTypes}\n}\nexport type FlowId = keyof Flows;\nexport const flowEndpoints: Record<FlowId, { method: string; path: string }> = {\n${endpoints}\n};\n`;
}

/** Build OpenAPI 3.1 and frontend-facing TypeScript contracts from validated IR. */
export function generateAppContracts(project: Project, input: unknown): GeneratedAppContracts {
	const parsed = AppManifestSchema.safeParse(input);
	if (!parsed.success)
		return {
			files: [],
			diagnostics: [
				fail('APP_MANIFEST_INVALID', parsed.error.issues.map((issue) => issue.message).join('；')),
			],
		};
	const manifest = parsed.data;
	const diagnostics: Diagnostic[] = [];
	const flowsById = new Map(project.flows.map((flow) => [flow.id, flow]));
	const models = project.models ?? [];
	const knownModels = new Set(models.map((model) => model.id));
	const endpoints: { flow: FlowDoc; route: string; method: string; operationId: string }[] = [];
	const seenOperationIds = new Set<string>();
	for (const endpoint of manifest.flows) {
		const flow = flowsById.get(endpoint.flowId);
		if (!flow) {
			diagnostics.push(fail('APP_FLOW_UNKNOWN', `AppManifest 引用了未知 Flow：${endpoint.flowId}`));
			continue;
		}
		const route = endpoint.route ?? `${manifest.apiBasePath.replace(/\/$/, '')}/${flow.id}`;
		if (!route.startsWith(`${manifest.apiBasePath.replace(/\/$/, '')}/`))
			diagnostics.push(
				fail('APP_ROUTE_BASE_PATH', `API 路由必须位于 ${manifest.apiBasePath} 下：${route}`),
			);
		if (route === manifest.healthCheckPath)
			diagnostics.push(
				fail('APP_ROUTE_HEALTH_COLLISION', `Flow route 与健康检查路由冲突：${route}`),
			);
		const operationId = endpoint.operationId ?? `flow_${flow.id}`;
		if (seenOperationIds.has(operationId))
			diagnostics.push(
				fail('APP_OPERATION_ID_DUPLICATE', `OpenAPI operationId 必须唯一：${operationId}`),
			);
		seenOperationIds.add(operationId);
		endpoints.push({
			flow,
			route,
			method: endpoint.method ?? 'POST',
			operationId,
		});
	}
	const componentSchemas: Record<string, unknown> = {
		FlowError: {
			type: 'object',
			properties: {
				error: {
					type: 'object',
					properties: { code: { type: 'string' }, message: { type: 'string' } },
					required: ['code', 'message'],
					additionalProperties: false,
				},
			},
			required: ['error'],
			additionalProperties: false,
		},
		Health: {
			type: 'object',
			properties: { status: { const: 'ok' } },
			required: ['status'],
			additionalProperties: false,
		},
	};
	try {
		for (const model of models)
			componentSchemas[refName(model.id)] = objectSchema(
				Object.entries(model.fields).map(([name, type]) => ({ name, type })),
				knownModels,
			);
		const paths: Record<string, Record<string, unknown>> = {
			[manifest.healthCheckPath]: {
				get: {
					operationId: 'healthCheck',
					responses: {
						'200': {
							description: 'Service health',
							content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } },
						},
					},
				},
			},
		};
		for (const endpoint of endpoints) {
			const inputName = `Flow_${endpoint.flow.id}_Input`;
			const outputName = `Flow_${endpoint.flow.id}_Output`;
			componentSchemas[inputName] = objectSchema(endpoint.flow.inputs, knownModels);
			componentSchemas[outputName] = objectSchema(endpoint.flow.outputs, knownModels);
			paths[endpoint.route] = {
				[endpoint.method.toLowerCase()]: {
					operationId: endpoint.operationId,
					requestBody: {
						required: true,
						content: {
							'application/json': { schema: { $ref: `#/components/schemas/${inputName}` } },
						},
					},
					responses: {
						'200': {
							description: 'Flow output',
							content: {
								'application/json': { schema: { $ref: `#/components/schemas/${outputName}` } },
							},
						},
						'400': {
							description: 'Invalid request',
							content: {
								'application/json': { schema: { $ref: '#/components/schemas/FlowError' } },
							},
						},
						'500': {
							description: 'Flow failed',
							content: {
								'application/json': { schema: { $ref: '#/components/schemas/FlowError' } },
							},
						},
					},
				},
			};
		}
		const runtime = {
			schemas: componentSchemas,
			flows: Object.fromEntries(
				endpoints.map((endpoint) => [
					endpoint.flow.id,
					{
						route: endpoint.route,
						method: endpoint.method,
						inputSchema: { $ref: `#/components/schemas/Flow_${endpoint.flow.id}_Input` },
						outputSchema: { $ref: `#/components/schemas/Flow_${endpoint.flow.id}_Output` },
					},
				]),
			),
		};
		const openapi: Record<string, unknown> = {
			openapi: '3.1.0',
			info: { title: manifest.name, version: manifest.version },
			servers: [{ url: '/' }],
			paths,
			components: { schemas: componentSchemas },
		};
		const files: GeneratedFile[] = [
			{ path: 'contracts/openapi.json', content: JSON.stringify(openapi, null, 2) + '\n' },
			{ path: 'contracts/contract.ts', content: makeTypescriptContract(models, endpoints) },
			{ path: 'contracts/app.manifest.json', content: JSON.stringify(manifest, null, 2) + '\n' },
			{ path: 'contracts/runtime.json', content: JSON.stringify(runtime, null, 2) + '\n' },
		];
		if (diagnostics.some((diagnostic) => diagnostic.severity === 'error'))
			return { manifest, files: [], diagnostics };
		return { manifest, openapi, runtime, files, diagnostics };
	} catch (cause) {
		diagnostics.push(
			fail('APP_CONTRACT_INVALID', cause instanceof Error ? cause.message : String(cause)),
		);
		return { manifest, files: [], diagnostics };
	}
}
