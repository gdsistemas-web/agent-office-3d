import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { DEFAULT_PORT, effectivePort, readConfig } from './scripts/lib/paths.mjs';

/**
 * Port of the local service the dev server proxies /api and /ws to:
 * $AGENT_OFFICE_PORT, else the port in the Agent Office config.json, else 4317.
 * Read-only: never creates the config (works on a fresh clone).
 */
export function servicePortForDev(): number {
  try {
    return effectivePort(readConfig());
  } catch {
    return DEFAULT_PORT;
  }
}

// Two build targets:
//  - default ("local"): served by the local Agent Office service at http://127.0.0.1:4317/
//  - "pages": static demo-only build for GitHub Pages at /agent-office-3d/
export default defineConfig(({ command, mode }) => {
  const isPages = mode === 'pages';
  // Only the dev server needs the service port; builds (incl. pages) never read the config.
  const servicePort = command === 'serve' && !isPages ? servicePortForDev() : DEFAULT_PORT;
  return {
    base: isPages ? '/agent-office-3d/' : '/',
    plugins: [react(), tailwindcss()],
    define: {
      __DEPLOY_TARGET__: JSON.stringify(isPages ? 'pages' : 'local'),
      // Deploy interno: a raiz abre direto o escritório ao vivo (sem a landing pública).
      __OFFICE_ONLY__: JSON.stringify(process.env.AGENT_OFFICE_OFFICE_ONLY === '1'),
      __APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? '0.1.0'),
    },
    build: {
      outDir: isPages ? 'dist-pages' : 'dist',
      emptyOutDir: true,
      chunkSizeWarningLimit: 1600,
      sourcemap: false,
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      proxy: {
        '/api': `http://127.0.0.1:${servicePort}`,
        '/ws': { target: `ws://127.0.0.1:${servicePort}`, ws: true },
      },
    },
    preview: { host: '127.0.0.1' },
  };
});
