import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PLUGIN_DST = join(homedir(), '.gemini', 'config', 'plugins', 'agy-pet');
const ELECTRON_SRC = join(ROOT, 'node_modules', 'electron', 'dist');
const ELECTRON_CACHE = join(homedir(), '.agy-pet', 'electron');

const RUNTIME_FILES = ['plugin.json', 'hooks.json', 'mcp_config.json', 'README.md'];
const RUNTIME_DIRS = ['assets', 'dist', 'skills', 'sidecars'];

if (!existsSync(join(ROOT, 'dist', 'mcp-server.mjs'))) {
  console.error('dist/ not found. Run `npm run build` first.');
  process.exit(1);
}

mkdirSync(PLUGIN_DST, { recursive: true });
for (const file of RUNTIME_FILES) {
  cpSync(join(ROOT, file), join(PLUGIN_DST, file), { force: true });
}
for (const dir of RUNTIME_DIRS) {
  const dstDir = join(PLUGIN_DST, dir);
  rmSync(dstDir, { recursive: true, force: true });
  cpSync(join(ROOT, dir), dstDir, { recursive: true, force: true });
}

if (existsSync(ELECTRON_SRC)) {
  const exe = process.platform === 'win32' ? 'electron.exe' : 'electron';
  if (!existsSync(join(ELECTRON_CACHE, exe))) {
    mkdirSync(ELECTRON_CACHE, { recursive: true });
    cpSync(ELECTRON_SRC, ELECTRON_CACHE, { recursive: true, force: true });
    console.log(`Synced Electron binary cache -> ${ELECTRON_CACHE}`);
  }
}

console.log(`Installed agy-pet plugin -> ${PLUGIN_DST}`);
