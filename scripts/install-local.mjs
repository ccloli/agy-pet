import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const PLUGIN_DST = process.env.AGY_PET_INSTALL_DIR?.trim()
  ? resolve(process.env.AGY_PET_INSTALL_DIR.trim())
  : join(homedir(), '.gemini', 'config', 'plugins', 'agy-pet');
const ELECTRON_SRC = join(ROOT, 'node_modules', 'electron', 'dist');
const AGY_PET_HOME = process.env.AGY_PET_HOME?.trim()
  ? resolve(process.env.AGY_PET_HOME.trim())
  : join(homedir(), '.agy-pet');
const ELECTRON_CACHE = join(AGY_PET_HOME, 'electron');

const RUNTIME_FILES = ['plugin.json', 'hooks.json', 'mcp_config.json', 'README.md', 'LICENSE'];
const RUNTIME_DIRS = ['assets', 'dist', 'skills', 'sidecars'];

const args = new Set(process.argv.slice(2));
const forceInstallElectron = args.has('--yes') || args.has('-y') || args.has('--install-electron');
const skipElectron = args.has('--skip-electron');

if (!existsSync(join(ROOT, 'dist', 'mcp-server.mjs'))) {
  console.error('dist/ not found. Run `npm run build` first.');
  process.exit(1);
}

mkdirSync(PLUGIN_DST, { recursive: true });
for (const file of RUNTIME_FILES) {
  const srcFile = join(ROOT, file);
  if (existsSync(srcFile)) {
    cpSync(srcFile, join(PLUGIN_DST, file), { force: true });
  }
}
for (const dir of RUNTIME_DIRS) {
  const dstDir = join(PLUGIN_DST, dir);
  cpSync(join(ROOT, dir), dstDir, { recursive: true, force: true });
}

const electronExeRel =
  process.platform === 'win32'
    ? 'electron.exe'
    : process.platform === 'darwin'
      ? join('Electron.app', 'Contents', 'MacOS', 'Electron')
      : 'electron';

if (existsSync(join(ELECTRON_SRC, electronExeRel))) {
  const srcVer = existsSync(join(ELECTRON_SRC, 'version'))
    ? readFileSync(join(ELECTRON_SRC, 'version'), 'utf8').trim()
    : '';
  const dstVer = existsSync(join(ELECTRON_CACHE, 'version'))
    ? readFileSync(join(ELECTRON_CACHE, 'version'), 'utf8').trim()
    : '';
  const needsSync =
    !existsSync(join(ELECTRON_CACHE, electronExeRel)) || (srcVer !== '' && srcVer !== dstVer);
  if (needsSync) {
    rmSync(ELECTRON_CACHE, { recursive: true, force: true });
    mkdirSync(ELECTRON_CACHE, { recursive: true });
    cpSync(ELECTRON_SRC, ELECTRON_CACHE, { recursive: true, force: true });
    console.log(`Synced Electron v${srcVer || 'unknown'} binary cache -> ${ELECTRON_CACHE}`);
  }
}

const daemonCli = join(PLUGIN_DST, 'dist', 'daemon-cli.mjs');
const cliEnv = { ...process.env, PLUGIN_ROOT: PLUGIN_DST };
const checkRes = spawnSync(process.execPath, [daemonCli, '--check-electron'], {
  env: cliEnv,
  encoding: 'utf8',
});

if (checkRes.status === 0 && checkRes.stdout.trim()) {
  console.log(`Found Electron runtime: ${checkRes.stdout.trim()}`);
} else {
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let shouldInstall = false;

  if (forceInstallElectron) {
    shouldInstall = true;
  } else if (skipElectron) {
    shouldInstall = false;
  } else if (isInteractive) {
    console.log('');
    console.log('No local Electron runtime was detected (~/.agy-pet/electron or ~/.dsh/electron).');
    console.log(
      'Pre-installing Electron avoids a blank delay on first launch while it downloads in the background.',
    );
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (
        await rl.question(
          'Download and install Electron now (official GitHub release, auto-fallback to npmmirror)? [Y/n] ',
        )
      ).trim();
      shouldInstall = answer === '' || /^(y|yes)$/i.test(answer);
    } finally {
      rl.close();
    }
  } else {
    console.log('No local Electron runtime detected (non-interactive shell; skipping prompt).');
    console.log(
      `Tip: run \`node scripts/install-local.mjs --yes\` or \`node "${daemonCli}" --ensure-electron\` to pre-install.`,
    );
  }

  if (shouldInstall) {
    console.log('Installing Electron runtime...');
    const installRes = spawnSync(process.execPath, [daemonCli, '--ensure-electron'], {
      env: cliEnv,
      stdio: 'inherit',
    });
    if (installRes.status === 0) {
      console.log('Electron runtime installed successfully.');
    } else {
      console.warn(
        'Warning: Electron pre-install did not complete. The plugin is installed and will retry on first launch (you can also set AGY_PET_ELECTRON_MIRROR).',
      );
    }
  } else if (skipElectron || isInteractive) {
    console.log(
      'Skipped Electron pre-install. First launch will auto-download Electron (GitHub official release -> npmmirror fallback).',
    );
  }
}

console.log(`Installed agy-pet plugin -> ${PLUGIN_DST}`);
