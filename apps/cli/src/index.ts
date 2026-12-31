#!/usr/bin/env node

import { cli } from './commands.js';
try {
	console.log(JSON.stringify(await cli(process.argv.slice(2)), null, 2));
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
