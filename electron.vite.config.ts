import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';

/**
 * In dev server mode (`apply: 'serve'`), strip the static `<meta>` CSP tag so Electron Main's
 * dev-origin HTTP CSP header governs Vite HMR without Chromium intersecting it with `connect-src 'none'`.
 * Production builds (`pnpm build`) never run this plugin, preserving the strict `<meta>` CSP in `out/renderer/index.html`.
 */
function stripDevMetaCspPlugin(): Plugin {
  return {
    name: 'meetmind-strip-dev-meta-csp',
    apply: 'serve',
    transformIndexHtml(html: string): string {
      return html.replace(
        /\s*<meta\b[^>]*\bhttp-equiv\s*=\s*["']Content-Security-Policy["'][^>]*\/?>/gi,
        '',
      );
    },
  };
}

export default defineConfig({
  main: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
      },
    },
    build: {
      externalizeDeps: true,
      rollupOptions: {
        external: ['better-sqlite3', 'sherpa-onnx-node'],
        input: {
          index: resolve('src/main/index.ts'),
          'workers/asr-worker': resolve('src/main/workers/asr-worker.ts'),
        },
      },
    },
  },
  preload: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
      },
    },
    build: {
      // Sandboxed preload scripts (`sandbox: true`) cannot execute ESM `.mjs` files or
      // require arbitrary node_modules; always bundle as standalone CommonJS `.cjs`.
      externalizeDeps: false,
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
          chunkFileNames: 'chunks/[name]-[hash].cjs',
        },
      },
    },
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
      },
    },
    plugins: [react(), stripDevMetaCspPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
        },
      },
    },
  },
});
