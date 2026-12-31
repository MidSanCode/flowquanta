import { createServer } from 'node:http';
import { createPlatformHttpHandler } from './http.js';

const port = Number(process.env.PORT ?? '3000');
const host = process.env.HOST ?? '127.0.0.1';
if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
	throw new Error('PORT must be an integer between 0 and 65535');
}

const handler = createPlatformHttpHandler();
const server = createServer(handler);
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 100;
server.listen(port, host, () => {
	const address = server.address();
	if (address && typeof address !== 'string') console.log(`FlowQuanta server listening on http://${host}:${address.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.once(signal, () => {
		server.close((error) => {
			if (error) {
				console.error('Server shutdown failed');
				process.exitCode = 1;
			}
		});
	});
}
