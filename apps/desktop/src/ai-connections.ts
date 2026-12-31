export type AiConnection = {
	id: string;
	name: string;
	baseUrl: string;
	model: string;
	schema: boolean;
	budget: number;
};

export type AiConnections = { activeId: string; connections: AiConnection[] };

const emptyConnection: AiConnection = {
	id: 'default',
	name: '默认渠道',
	baseUrl: '',
	model: '',
	schema: true,
	budget: 4000,
};

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConnection(value: unknown): AiConnection | undefined {
	if (!record(value)) return undefined;
	const { id, name, baseUrl, model, schema, budget } = value;
	if (
		typeof id !== 'string' ||
		!/^[a-z0-9_-]{1,64}$/i.test(id) ||
		typeof name !== 'string' ||
		!name.trim() ||
		name.length > 80 ||
		typeof baseUrl !== 'string' ||
		baseUrl.length > 2048 ||
		typeof model !== 'string' ||
		model.length > 256 ||
		typeof schema !== 'boolean' ||
		typeof budget !== 'number' ||
		!Number.isSafeInteger(budget) ||
		budget < 0 ||
		budget > 32000
	)
		return undefined;
	return { id, name: name.trim(), baseUrl: baseUrl.trim(), model: model.trim(), schema, budget };
}

/** Migrate legacy single-provider preferences; API keys are never part of this record. */
export function readAiConnections(value: unknown, legacy?: unknown): AiConnections {
	const source = record(value) ? value : undefined;
	const legacyItem = record(legacy) ? [{ id: 'default', name: '默认渠道', ...legacy }] : [];
	const rawItems = source && Array.isArray(source.connections) ? source.connections : legacyItem;
	const seen = new Set<string>();
	const connections = rawItems
		.map(parseConnection)
		.filter((item): item is AiConnection => {
			if (!item || seen.has(item.id)) return false;
			seen.add(item.id);
			return true;
		})
		.slice(0, 24);
	if (!connections.length) connections.push({ ...emptyConnection });
	const requested = source?.activeId;
	const activeId =
		typeof requested === 'string' && connections.some((item) => item.id === requested)
			? requested
			: connections[0]!.id;
	return { activeId, connections };
}

export function selectAiConnection(settings: AiConnections, id: string): AiConnections {
	return settings.connections.some((item) => item.id === id)
		? { ...settings, activeId: id }
		: settings;
}

export function upsertAiConnection(
	settings: AiConnections,
	connection: AiConnection,
	activate: boolean,
): AiConnections {
	const parsed = parseConnection(connection);
	if (!parsed) throw new Error('渠道配置无效');
	const exists = settings.connections.some((item) => item.id === parsed.id);
	if (!exists && settings.connections.length >= 24) throw new Error('最多保存 24 个 AI 渠道');
	const connections = exists
		? settings.connections.map((item) => (item.id === parsed.id ? parsed : item))
		: [...settings.connections, parsed];
	return { activeId: activate ? parsed.id : settings.activeId, connections };
}

export function removeAiConnection(settings: AiConnections, id: string): AiConnections {
	const connections = settings.connections.filter((item) => item.id !== id);
	if (!connections.length) connections.push({ ...emptyConnection });
	const activeId = settings.activeId === id ? connections[0]!.id : settings.activeId;
	return { activeId, connections };
}
