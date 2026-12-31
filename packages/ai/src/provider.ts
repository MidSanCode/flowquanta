import { z } from 'zod';
export type Message = { role: 'system' | 'user' | 'assistant'; content: string };
export type ChatOptions = {
	model: string;
	temperature: number;
	jsonSchema?: Record<string, unknown>;
};
export interface Provider {
	chat(
		messages: Message[],
		options: ChatOptions,
	): Promise<{ text: string; usage: { total: number } }>;
}
export type Transport = (baseUrl: string, body: Record<string, unknown>) => Promise<unknown>;
export function endpoint(url: string) {
	const u = new URL(url);
	if (
		u.username ||
		u.password ||
		u.search ||
		u.hash ||
		!(
			u.protocol === 'https:' ||
			(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
		)
	)
		throw Error('仅支持 HTTPS 或本机 HTTP 地址，不能含凭据或参数');
	return u.href.replace(/\/+$/, '');
}
const payload = z.object({
	choices: z.array(z.object({ message: z.object({ content: z.string().max(128000) }) })).nonempty(),
	usage: z.object({ total_tokens: z.number() }).optional(),
});
export class OpenAIProvider implements Provider {
	constructor(
		private config: { baseUrl: string; apiKey?: string; transport?: Transport; schema?: boolean },
	) {}
	async chat(messages: Message[], { model, jsonSchema, temperature }: ChatOptions) {
		const base = endpoint(this.config.baseUrl);
		const body = {
			messages,
			model,
			temperature,
			...(jsonSchema
				? {
						response_format:
							this.config.schema === false
								? { type: 'json_object' }
								: { type: 'json_schema', json_schema: { name: 'flowquanta', schema: jsonSchema } },
					}
				: {}),
		};
		if (jsonSchema && this.config.schema === false)
			body.messages = [
				...messages,
				{ role: 'user', content: `JSON Schema: ${JSON.stringify(jsonSchema)}` },
			];
		const transport: Transport =
			this.config.transport ??
			(async (url, data) => {
				const res = await fetch(url + '/chat/completions', {
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
					},
					body: JSON.stringify(data),
					signal: AbortSignal.timeout(60000),
					redirect: 'error',
				});
				if (!res.ok) throw Error(`模型服务 HTTP ${res.status}`);
				return res.json();
			});
		const result = payload.safeParse(await transport(base, body));
		if (!result.success) throw Error('模型响应缺少有效消息');
		return {
			text: result.data.choices[0].message.content,
			usage: { total: result.data.usage?.total_tokens ?? 0 },
		};
	}
}
