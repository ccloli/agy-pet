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
  'ELECTRON_MODE="ask"',
  '',
  'for arg in "$@"; do',
  '  case "${arg}" in',
  '    -y|--yes|--install-electron)',
  '      ELECTRON_MODE="install"',
  '      ;;',
  '    --skip-electron)',
  '      ELECTRON_MODE="skip"',
  '      ;;',
  '    -h|--help)',
  '      echo "Usage: ./install.sh [--yes | --install-electron | --skip-electron]"',
  '      exit 0',
  '      ;;',
  '    *)',
  '      echo "[agy-pet] Unknown option: ${arg}" >&2',
  '      echo "Usage: ./install.sh [--yes | --install-electron | --skip-electron]" >&2',
  '      exit 1',
  '      ;;',
  '  esac',
  'done',
  '',
  'if ! command -v node >/dev/null 2>&1; then',
  '  echo "[agy-pet] Error: Node.js (>= 22.12.0) is required, but \'node\' was not found in PATH." >&2',
  '  exit 1',
  'fi',
  '',
  'NODE_VER="$(node -v)"',
  'if ! node -e "const [a,b]=process.versions.node.split(\'.\').map(Number); if (a<22 || (a===22 && b<12)) process.exit(1);" 2>/dev/null; then',
  '  echo "[agy-pet] Warning: Node.js >= 22.12.0 is recommended (detected ${NODE_VER})." >&2',
  'fi',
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
  'DAEMON_CLI="${TARGET_DIR}/dist/daemon-cli.mjs"',
  'ELECTRON_BIN="$(PLUGIN_ROOT="${TARGET_DIR}" node "${DAEMON_CLI}" --check-electron 2>/dev/null || true)"',
  'if [ -n "${ELECTRON_BIN}" ]; then',
  '  echo "[agy-pet] Found Electron runtime: ${ELECTRON_BIN}"',
  'else',
  '  SHOULD_INSTALL="no"',
  '  if [ "${ELECTRON_MODE}" = "install" ]; then',
  '    SHOULD_INSTALL="yes"',
  '  elif [ "${ELECTRON_MODE}" = "skip" ]; then',
  '    SHOULD_INSTALL="no"',
  '  elif [ -t 0 ] && [ -t 1 ]; then',
  '    echo ""',
  '    echo "[agy-pet] No local Electron runtime was detected (~/.agy-pet/electron or ~/.dsh/electron)."',
  '    echo "[agy-pet] Pre-installing Electron avoids a blank delay on first launch while it downloads in the background."',
  '    printf "[agy-pet] Download and install Electron now (official GitHub release, auto-fallback to npmmirror)? [Y/n] "',
  '    read -r REPLY || REPLY=""',
  '    case "${REPLY}" in',
  '      ""|[yY]|[yY][eE][sS])',
  '        SHOULD_INSTALL="yes"',
  '        ;;',
  '      *)',
  '        SHOULD_INSTALL="no"',
  '        ;;',
  '    esac',
  '  else',
  '    echo "[agy-pet] No local Electron runtime detected (non-interactive shell; skipping prompt)."',
  '    echo "[agy-pet] Tip: run \'./install.sh --yes\' or \'node \\"${DAEMON_CLI}\\" --ensure-electron\' to pre-install."',
  '  fi',
  '',
  '  if [ "${SHOULD_INSTALL}" = "yes" ]; then',
  '    echo "[agy-pet] Installing Electron runtime..."',
  '    if PLUGIN_ROOT="${TARGET_DIR}" node "${DAEMON_CLI}" --ensure-electron; then',
  '      echo "[agy-pet] Electron runtime installed successfully."',
  '    else',
  '      echo "[agy-pet] Warning: Electron pre-install did not complete. The plugin is installed and will retry on first launch (you can also set AGY_PET_ELECTRON_MIRROR)." >&2',
  '    fi',
  '  elif [ "${ELECTRON_MODE}" = "skip" ] || { [ -t 0 ] && [ -t 1 ]; }; then',
  '    echo "[agy-pet] Skipped Electron pre-install. First launch will auto-download Electron (GitHub official release -> npmmirror fallback)."',
  '  fi',
  'fi',
  '',
  'echo ""',
  'echo "[agy-pet] Installed successfully!"',
  'echo "[agy-pet] Next: open Antigravity -> Plugins -> enable or reload \'Agy Pet\'."',
  '',
].join('\n');

const INSTALL_PS1 = [
  '[CmdletBinding()]',
  'param(',
  '  [switch]$Yes,',
  '  [switch]$InstallElectron,',
  '  [switch]$SkipElectron',
  ')',
  '',
  "$ErrorActionPreference = 'Stop'",
  '',
  '$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path',
  "$TargetDir = Join-Path $HOME '.gemini\\config\\plugins\\agy-pet'",
  '',
  'if (-not (Get-Command node -ErrorAction SilentlyContinue)) {',
  '  Write-Error "[agy-pet] Error: Node.js (>= 22.12.0) is required, but \'node\' was not found in PATH."',
  '  exit 1',
  '}',
  '',
  '$NodeVer = (& node -v).Trim()',
  "if ($NodeVer -match '^v(\\d+)\\.(\\d+)') {",
  '  $nodeMajor = [int]$Matches[1]',
  '  $nodeMinor = [int]$Matches[2]',
  '  if ($nodeMajor -lt 22 -or ($nodeMajor -eq 22 -and $nodeMinor -lt 12)) {',
  '    Write-Warning "[agy-pet] Node.js >= 22.12.0 is recommended (detected $NodeVer)."',
  '  }',
  '}',
  'Write-Host "[agy-pet] Installing plugin -> $TargetDir (Node $NodeVer)"',
  '',
  'New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null',
  "$Items = @('plugin.json', 'hooks.json', 'mcp_config.json', 'README.md', 'LICENSE', 'assets', 'dist', 'skills', 'sidecars')",
  'foreach ($item in $Items) {',
  '  $src = Join-Path $ScriptDir $item',
  '  if (Test-Path -LiteralPath $src) {',
  '    $dst = Join-Path $TargetDir $item',
  '    if (Test-Path -LiteralPath $dst) {',
  '      Remove-Item -LiteralPath $dst -Recurse -Force',
  '    }',
  '    Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force',
  '  }',
  '}',
  '',
  "$DaemonCli = Join-Path $TargetDir 'dist\\daemon-cli.mjs'",
  '$prevPluginRoot = $env:PLUGIN_ROOT',
  '$env:PLUGIN_ROOT = $TargetDir',
  '',
  'try {',
  '  $prevEap = $ErrorActionPreference',
  "  $ErrorActionPreference = 'Continue'",
  '  try {',
  '    $checkOut = & node $DaemonCli --check-electron 2>$null',
  '    $checkExit = $LASTEXITCODE',
  '  } finally {',
  '    $ErrorActionPreference = $prevEap',
  '  }',
  '  $electronBin = ($checkOut | Select-Object -First 1)',
  '',
  '  if ($checkExit -eq 0 -and -not [string]::IsNullOrWhiteSpace($electronBin)) {',
  '    Write-Host "[agy-pet] Found Electron runtime: $($electronBin.Trim())"',
  '  } else {',
  '    $isInteractive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected',
  '    $shouldInstall = $false',
  '',
  '    if ($Yes -or $InstallElectron) {',
  '      $shouldInstall = $true',
  '    } elseif ($SkipElectron) {',
  '      $shouldInstall = $false',
  '    } elseif ($isInteractive) {',
  '      Write-Host ""',
  '      Write-Host "[agy-pet] No local Electron runtime was detected (~/.agy-pet/electron or ~/.dsh/electron)."',
  '      Write-Host "[agy-pet] Pre-installing Electron avoids a blank delay on first launch while it downloads in the background."',
  '      $reply = Read-Host "[agy-pet] Download and install Electron now (official GitHub release, auto-fallback to npmmirror)? [Y/n]"',
  "      if ([string]::IsNullOrWhiteSpace($reply) -or $reply.Trim() -match '^(y|yes)$') {",
  '        $shouldInstall = $true',
  '      }',
  '    } else {',
  '      Write-Host "[agy-pet] No local Electron runtime detected (non-interactive shell; skipping prompt)."',
  '      Write-Host "[agy-pet] Tip: run \'.\\install.ps1 -Yes\' or \'node `"$DaemonCli`" --ensure-electron\' to pre-install."',
  '    }',
  '',
  '    if ($shouldInstall) {',
  '      Write-Host "[agy-pet] Installing Electron runtime..."',
  '      $prevEap = $ErrorActionPreference',
  "      $ErrorActionPreference = 'Continue'",
  '      try {',
  '        & node $DaemonCli --ensure-electron',
  '        $installExit = $LASTEXITCODE',
  '      } finally {',
  '        $ErrorActionPreference = $prevEap',
  '      }',
  '      if ($installExit -eq 0) {',
  '        Write-Host "[agy-pet] Electron runtime installed successfully."',
  '      } else {',
  '        Write-Warning "[agy-pet] Electron pre-install did not complete. The plugin is installed and will retry on first launch (you can also set AGY_PET_ELECTRON_MIRROR)."',
  '      }',
  '    } elseif ($SkipElectron -or $isInteractive) {',
  '      Write-Host "[agy-pet] Skipped Electron pre-install. First launch will auto-download Electron (GitHub official release -> npmmirror fallback)."',
  '    }',
  '  }',
  '} finally {',
  '  if ($null -eq $prevPluginRoot) {',
  '    Remove-Item Env:PLUGIN_ROOT -ErrorAction SilentlyContinue',
  '  } else {',
  '    $env:PLUGIN_ROOT = $prevPluginRoot',
  '  }',
  '}',
  '',
  'Write-Host ""',
  'Write-Host "[agy-pet] Installed successfully!"',
  'Write-Host "[agy-pet] Next: open Antigravity -> Plugins -> enable or reload \'Agy Pet\'."',
  '',
].join('\r\n');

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
addFile('agy-pet/install.ps1', Buffer.from(INSTALL_PS1, 'utf8'), false);

mkdirSync(RELEASE_DIR, { recursive: true });
const outPath = join(RELEASE_DIR, `agy-pet-v${version}.zip`);
const archive = zipSync(entries);
writeFileSync(outPath, archive);

const fileCount = Object.keys(entries).length;
const sizeKb = (archive.byteLength / 1024).toFixed(1);
console.log(`Packaged ${fileCount} files (${sizeKb} KiB) -> ${outPath}`);
