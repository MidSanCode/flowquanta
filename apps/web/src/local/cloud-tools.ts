import type { CloudClient, Event } from '@flowquanta/cloud-api';

const MAX_REPLAY_BYTES = 1024 * 1024;
const DEFAULT_REPLAY_TIMEOUT_MS = 15_000;

/** Read the server's finite SSE history replay; this does not stay subscribed. */
export async function readFiniteProjectEventReplay(
	client: CloudClient,
	projectId: string,
	options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Event[]> {
	const controller = new AbortController();
	const timeout = setTimeout(
		() => controller.abort('timeout'),
		options.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS,
	);
	const abort = (): void => controller.abort('caller');
	options.signal?.addEventListener('abort', abort, { once: true });
	if (options.signal?.aborted) abort();
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		let stream: ReadableStream<Uint8Array>;
		try {
			stream = await client.events(projectId, controller.signal);
		} catch (error) {
			if (controller.signal.aborted)
				throw new Error(
					controller.signal.reason === 'timeout'
						? 'EVENT_REPLAY_TIMEOUT'
						: 'EVENT_REPLAY_CANCELLED',
				);
			throw error;
		}
		reader = stream.getReader();
		const decoder = new TextDecoder();
		const events: Event[] = [];
		let buffered = '';
		let dataLines: string[] = [];
		let bytesRead = 0;
		const finishFrame = (): void => {
			if (!dataLines.length) return;
			let event: unknown;
			try {
				event = JSON.parse(dataLines.join('\n'));
			} catch {
				throw new Error('事件回放包含无效 JSON。');
			}
			if (
				typeof event !== 'object' ||
				event === null ||
				(event as Event).projectId !== projectId ||
				!Number.isSafeInteger((event as Event).revision) ||
				typeof (event as Event).path !== 'string' ||
				!['write', 'delete'].includes((event as Event).kind)
			)
				throw new Error('事件回放格式无效。');
			events.push(event as Event);
			dataLines = [];
		};
		const consumeLine = (raw: string): void => {
			const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
			if (line === '') finishFrame();
			else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
		};
		const consume = (chunk: string, final = false): void => {
			buffered += chunk;
			const lines = buffered.split('\n');
			const tail = final ? lines.pop() : undefined;
			buffered = final ? '' : (lines.pop() ?? '');
			for (const raw of lines) consumeLine(raw);
			if (final) {
				if (tail) consumeLine(tail);
				finishFrame();
			}
		};
		while (true) {
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await reader.read();
			} catch (error) {
				if (controller.signal.aborted)
					throw new Error(
						controller.signal.reason === 'timeout'
							? 'EVENT_REPLAY_TIMEOUT'
							: 'EVENT_REPLAY_CANCELLED',
					);
				throw error;
			}
			const { done, value } = chunk;
			if (done) break;
			bytesRead += value.byteLength;
			if (bytesRead > MAX_REPLAY_BYTES) {
				await reader.cancel();
				throw new Error('事件历史超过 1 MiB；请联系管理员缩短回放范围。');
			}
			consume(decoder.decode(value, { stream: true }));
		}
		consume(decoder.decode(), true);
		return events;
	} finally {
		clearTimeout(timeout);
		options.signal?.removeEventListener('abort', abort);
		if (reader) {
			if (controller.signal.aborted) await reader.cancel().catch(() => undefined);
			reader.releaseLock();
		}
	}
}
