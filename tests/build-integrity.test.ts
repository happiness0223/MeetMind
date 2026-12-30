import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..');

function checkJsBundleSyntax(rel: string): void {
  const abs = resolve(REPO_ROOT, rel);
  expect(existsSync(abs), `expected built bundle to exist: ${rel}`).toBe(true);
  const res = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
  expect(res.status, `${rel} syntax error: ${res.stderr}`).toBe(0);
}

describe('Main-process ESM bundle integrity', () => {
  it('avoids top-level `require` redeclarations in main/worker sources that collide with electron-vite ESM shims', () => {
    const guardedSources = [
      'src/main/asr/model-downloader.ts',
      'src/main/workers/asr-worker.ts',
      'src/main/index.ts',
    ];
    for (const rel of guardedSources) {
      const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      expect(src).not.toMatch(/^\s*(?:const|let|var)\s+require\s*=/m);
    }
  });

  const mainBundleExists = existsSync(resolve(REPO_ROOT, 'out/main/index.js'));
  const workerBundleExists = existsSync(resolve(REPO_ROOT, 'out/main/workers/asr-worker.js'));
  const preloadBundleExists = existsSync(resolve(REPO_ROOT, 'out/preload/index.cjs'));
  const chunksDir = resolve(REPO_ROOT, 'out/main/chunks');
  const chunkFiles = existsSync(chunksDir)
    ? readdirSync(chunksDir).filter((name) => name.endsWith('.js'))
    : [];

  it.skipIf(!mainBundleExists)('passes `node --check` on out/main/index.js', () => {
    checkJsBundleSyntax('out/main/index.js');
  });

  it.skipIf(!workerBundleExists)('passes `node --check` on out/main/workers/asr-worker.js', () => {
    checkJsBundleSyntax('out/main/workers/asr-worker.js');
  });

  it.skipIf(!preloadBundleExists)('passes `node --check` on out/preload/index.cjs', () => {
    checkJsBundleSyntax('out/preload/index.cjs');
  });

  it.skipIf(chunkFiles.length === 0)(
    'passes `node --check` on all out/main/chunks/*.js bundles',
    () => {
      for (const file of chunkFiles) {
        checkJsBundleSyntax(`out/main/chunks/${file}`);
      }
    },
  );
});
