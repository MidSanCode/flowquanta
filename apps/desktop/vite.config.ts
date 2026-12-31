import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';

export default defineConfig({
	plugins: [react()],
	resolve: {
		alias: {
			'@flowquanta/editor': fileURLToPath(new URL('../../packages/editor/src/index.ts', import.meta.url)),
		},
	},
	clearScreen: false,
	server: { strictPort: true },
	build: {
		rollupOptions: {
			output: {
				manualChunks(id) {
					if (id.includes('node_modules/monaco-editor') || id.includes('node_modules/@monaco-editor/react')) return 'monaco-vendor';
					if (id.includes('node_modules/@xyflow') || id.includes('node_modules/dagre')) return 'flow-vendor';
					if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')) return 'react-vendor';
					if (id.includes('node_modules/@tauri-apps/')) return 'tauri-vendor';
				}
			},
		},
	},
});
