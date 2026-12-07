import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const RELEASE_DIR = join(ROOT, 'release');

const RUNTIME_FILES = ['plugin.json', 'hooks.json', 'mcp_config.json', 'README.md', 'LICENSE'];
const RUNTIME_DIRS = ['assets', 'dist', 'skills', 'sidecars'];
const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

const UNIX_FILE_ATTRS = (0o100644 << 16) >>> 0;
const UNIX_EXEC_ATTRS = (0o100755 << 16) >>> 0;

const INSTALL_SH = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  '',
  'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
  'TARGET_DIR="${HOME}/.gemini/config/plugins/agy-pet"',
  '',
  'if ! command -v node >/dev/null 2>&1; then',
  '  echo "[agy-pet] Error: Node.js (>= 22.12.0) is required, but \'node\' was not found in PATH." >&2',
  '  exit 1',
  'fi',
  '',
  'NODE_VER="$(node -v)"',
  'echo "[agy-pet] Installing plugin -> ${TARGET_DIR} (Node ${NODE_VER})"',
  '',
  'mkdir -p "${TARGET_DIR}"',
  'for item in plugin.json hooks.json mcp_config.json README.md LICENSE assets dist skills sidecars; do',
  '  if [ -e "${SCRIPT_DIR}/${item}" ]; then',
  '    rm -rf "${TARGET_DIR:?}/${item}"',
  '    cp -R "${SCRIPT_DIR}/${item}" "${TARGET_DIR}/${item}"',
  '  fi',
  'done',
  '',
  'if [ "$(uname -s)" = "Darwin" ] && command -v xattr >/dev/null 2>&1; then',
  '  xattr -dr com.apple.quarantine "${TARGET_DIR}" 2>/dev/null || true',
  'fi',
  '',
  'echo "[agy-pet] Installed successfully!"',
  'echo "[agy-pet] Next: open Antigravity -> Plugins -> enable or reload \'Agy Pet\'."',
  'echo "[agy-pet] First launch will auto-download Electron into ~/.agy-pet/electron (or reuse ~/.dsh/electron)."',
  '',
].join('\n');

if (!existsSync(join(ROOT, 'dist', 'mcp-server.mjs'))) {
  console.error('dist/ not found. Run `npm run build` first.');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
const version = typeof manifest.version === 'string' ? manifest.version.trim() : '0.1.0';
const entries = {};

function addFile(zipPath, buf, executable = false) {
  const normalized = zipPath.replace(/\\/g, '/');
  entries[normalized] = [
    new Uint8Array(buf),
    {
      level: 9,
      os: 3,
      attrs: executable ? UNIX_EXEC_ATTRS : UNIX_FILE_ATTRS,
    },
  ];
}

function walkDir(absDir, relBase) {
  for (const item of readdirSync(absDir, { withFileTypes: true })) {
    if (IGNORED_NAMES.has(item.name)) continue;
    const full = join(absDir, item.name);
    if (item.isDirectory()) {
      walkDir(full, relBase);
      continue;
    }
    if (!item.isFile()) continue;
    if (relBase === 'dist' && item.name.endsWith('.map')) continue;
    const rel = relative(ROOT, full).replace(/\\/g, '/');
    addFile(`agy-pet/${rel}`, readFileSync(full));
  }
}

for (const file of RUNTIME_FILES) {
  const full = join(ROOT, file);
  if (existsSync(full) && statSync(full).isFile()) {
    addFile(`agy-pet/${file}`, readFileSync(full));
  }
}

for (const dir of RUNTIME_DIRS) {
  const full = join(ROOT, dir);
  if (existsSync(full) && statSync(full).isDirectory()) {
    walkDir(full, dir);
  }
}

addFile('agy-pet/install.sh', Buffer.from(INSTALL_SH, 'utf8'), true);

mkdirSync(RELEASE_DIR, { recursive: true });
const outPath = join(RELEASE_DIR, `agy-pet-v${version}.zip`);
const archive = zipSync(entries);
writeFileSync(outPath, archive);

const fileCount = Object.keys(entries).length;
const sizeKb = (archive.byteLength / 1024).toFixed(1);
console.log(`Packaged ${fileCount} files (${sizeKb} KiB) -> ${outPath}`);
