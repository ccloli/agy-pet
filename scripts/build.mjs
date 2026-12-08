import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DIST = resolve(ROOT, 'dist');

rmSync(DIST, { recursive: true, force: true });
mkdirSync(resolve(DIST, 'electron'), { recursive: true });
mkdirSync(resolve(DIST, 'renderer'), { recursive: true });

const commonNode = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  logLevel: 'info',
};

// 1. Ultra-lightweight hook reporter (zero npm deps, instant startup)
await build({
  ...commonNode,
  entryPoints: [resolve(ROOT, 'src/hook-reporter.ts')],
  outfile: resolve(DIST, 'hook-reporter.mjs'),
  format: 'esm',
});

// 2. Optional Antigravity Sidecar reply bridge
await build({
  ...commonNode,
  entryPoints: [resolve(ROOT, 'src/reply-bridge.ts')],
  outfile: resolve(DIST, 'reply-bridge.mjs'),
  format: 'esm',
});

// 3. Antigravity MCP server (bundles MCP SDK + zod + core + daemon launcher)
await build({
  ...commonNode,
  entryPoints: [resolve(ROOT, 'src/mcp-server.ts')],
  outfile: resolve(DIST, 'mcp-server.mjs'),
  format: 'esm',
  external: ['electron'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});

// 4. Standalone daemon CLI (for dev / manual launch / daemon supervision)
await build({
  ...commonNode,
  entryPoints: [resolve(ROOT, 'src/daemon-cli.ts')],
  outfile: resolve(DIST, 'daemon-cli.mjs'),
  format: 'esm',
  external: ['electron'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});

// 5. Electron main & preload (CJS for maximum Electron compatibility)
await build({
  ...commonNode,
  entryPoints: [resolve(ROOT, 'src/electron/main.ts')],
  outfile: resolve(DIST, 'electron/main.cjs'),
  format: 'cjs',
  external: ['electron'],
});

await build({
  ...commonNode,
  entryPoints: [resolve(ROOT, 'src/electron/preload.ts')],
  outfile: resolve(DIST, 'electron/preload.cjs'),
  format: 'cjs',
  external: ['electron'],
});

// 6. Browser renderer bundles (pet overlay + manager window)
await build({
  bundle: true,
  platform: 'browser',
  target: 'chrome130',
  format: 'iife',
  sourcemap: true,
  logLevel: 'info',
  entryPoints: {
    pet: resolve(ROOT, 'src/renderer/pet.ts'),
    bubble: resolve(ROOT, 'src/renderer/bubble.ts'),
    manager: resolve(ROOT, 'src/renderer/manager.ts'),
  },
  outdir: resolve(DIST, 'renderer'),
});

// Copy static HTML, CSS & brand icons for renderer windows
for (const file of ['pet.html', 'bubble.html', 'pet.css', 'manager.html', 'manager.css']) {
  cpSync(resolve(ROOT, 'src/renderer', file), resolve(DIST, 'renderer', file));
}
cpSync(resolve(ROOT, 'assets/logo.svg'), resolve(DIST, 'renderer/logo.svg'));
cpSync(resolve(ROOT, 'assets/icons'), resolve(DIST, 'renderer/icons'), {
  recursive: true,
  force: true,
});

console.log('Build complete -> dist/');
