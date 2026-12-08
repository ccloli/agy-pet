import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startDaemonServer, syncPluginManifestLogo } from './server.ts';
import {
  buildElectronDownloadUrls,
  electronRelPath,
  electronZipFileName,
} from './electron-runtime.ts';

function makeMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('daemon enforces token auth, processes hooks, serves ranged assets, and updates config', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-daemon-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGY_PET_HOME: join(sandbox, 'home'),
    CODEX_HOME: join(sandbox, 'codex'),
    DSH_HOME: join(sandbox, 'dsh'),
  };

  // Seed one managed pet
  const petDir = join(sandbox, 'data', 'pets', 'mini-fox');
  mkdirSync(petDir, { recursive: true });
  writeFileSync(
    join(petDir, 'pet.json'),
    JSON.stringify({ id: 'mini-fox', displayName: 'Mini Fox', spriteVersionNumber: 1 }),
  );
  writeFileSync(join(petDir, 'spritesheet.png'), makeMinimalPng(1536, 1872));

  const daemon = await startDaemonServer({
    pluginRoot: join(sandbox, 'plugin'),
    dataDir: join(sandbox, 'data'),
    env,
  });

  try {
    // Health endpoint works without token
    const health = await fetch(`${daemon.baseUrl}/health`);
    assert.equal(health.status, 200);

    // Cross-site requests remain rejected
    const crossSite = await fetch(`${daemon.baseUrl}/api/snapshot`, {
      headers: {
        'x-agy-pet-token': daemon.token,
        'sec-fetch-site': 'cross-site',
      },
    });
    assert.equal(crossSite.status, 403);

    // Snapshot rejects missing token
    const unauth = await fetch(`${daemon.baseUrl}/api/snapshot`);
    assert.equal(unauth.status, 403);

    // Snapshot works with token
    const snapResp = await fetch(`${daemon.baseUrl}/api/snapshot`, {
      headers: { 'x-agy-pet-token': daemon.token },
    });
    assert.equal(snapResp.status, 200);
    const snap = (await snapResp.json()) as {
      pets: Array<{ id: string }>;
      display: { state: string };
    };
    assert.equal(snap.pets.length, 1);
    assert.equal(snap.pets[0]!.id, 'managed:mini-fox');
    assert.equal(snap.display.state, 'idle');

    // Asset streaming supports HTTP Range
    const assetUrl = `${daemon.baseUrl}/assets/pet/${encodeURIComponent('managed:mini-fox')}/spritesheet.png?token=${encodeURIComponent(daemon.token)}`;
    const ranged = await fetch(assetUrl, { headers: { Range: 'bytes=0-7' } });
    assert.equal(ranged.status, 206);
    assert.equal((await ranged.arrayBuffer()).byteLength, 8);

    // Hook ingestion transitions state
    const hookResp = await fetch(`${daemon.baseUrl}/api/hook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agy-pet-token': daemon.token,
      },
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      }),
    });
    assert.equal(hookResp.status, 200);
    assert.equal(daemon.getSnapshot().display.state, 'working');

    // Hook reporter CLI integrates via runtime.json and always prints {}
    const reporterScript = resolve('src/hook-reporter.ts');
    const child = execFile(process.execPath, ['--experimental-strip-types', reporterScript], {
      env,
    });
    child.stdin?.end(
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        terminationReason: 'NO_TOOL_CALL',
      }),
    );
    const stdout = await new Promise<string>((resOut, rejOut) => {
      let out = '';
      child.stdout?.on('data', (d) => (out += String(d)));
      child.once('error', rejOut);
      child.once('exit', () => resOut(out));
    });
    assert.equal(stdout.trim(), '{}');
    assert.equal(daemon.getSnapshot().display.state, 'done');

    // Config PATCH works
    const patchResp = await fetch(`${daemon.baseUrl}/api/config`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-agy-pet-token': daemon.token,
      },
      body: JSON.stringify({ scale: 1.25, showBubble: false }),
    });
    assert.equal(patchResp.status, 200);
    assert.equal(daemon.getSnapshot().config.scale, 1.25);
    assert.equal(daemon.getSnapshot().config.showBubble, false);
  } finally {
    await daemon.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('electron-runtime builds cross-platform binary paths and official-first mirror fallback URLs', () => {
  assert.equal(electronRelPath('win32'), 'electron.exe');
  assert.equal(electronRelPath('darwin'), join('Electron.app', 'Contents', 'MacOS', 'Electron'));
  assert.equal(electronRelPath('linux'), 'electron');

  assert.equal(
    electronZipFileName('v43.9.1', 'darwin', 'arm64'),
    'electron-v43.9.1-darwin-arm64.zip',
  );

  const defaultUrls = buildElectronDownloadUrls('43.9.1', {}, 'darwin', 'arm64');
  assert.deepEqual(defaultUrls, [
    'https://github.com/electron/electron/releases/download/v43.9.1/electron-v43.9.1-darwin-arm64.zip',
    'https://npmmirror.com/mirrors/electron/v43.9.1/electron-v43.9.1-darwin-arm64.zip',
  ]);

  const customUrls = buildElectronDownloadUrls(
    '43.9.1',
    { AGY_PET_ELECTRON_MIRROR: 'https://mirror.example.com/electron/' },
    'darwin',
    'x64',
  );
  assert.deepEqual(customUrls, [
    'https://mirror.example.com/electron/v43.9.1/electron-v43.9.1-darwin-x64.zip',
    'https://github.com/electron/electron/releases/download/v43.9.1/electron-v43.9.1-darwin-x64.zip',
    'https://npmmirror.com/mirrors/electron/v43.9.1/electron-v43.9.1-darwin-x64.zip',
  ]);

  const npmmirrorCustom = buildElectronDownloadUrls(
    '43.9.1',
    { ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/' },
    'win32',
    'x64',
  );
  assert.deepEqual(npmmirrorCustom, [
    'https://npmmirror.com/mirrors/electron/v43.9.1/electron-v43.9.1-win32-x64.zip',
    'https://github.com/electron/electron/releases/download/v43.9.1/electron-v43.9.1-win32-x64.zip',
  ]);
});

test('daemon-cli --check-electron detects missing and cached Electron binaries', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-electron-cli-'));
  const cliScript = resolve('src/daemon-cli.ts');
  const homeDir = join(sandbox, 'home');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGY_PET_HOME: homeDir,
    DSH_HOME: join(sandbox, 'dsh'),
    AGY_PET_ELECTRON_PATH: '',
  };

  const runCheck = () =>
    new Promise<{ code: number | null; stdout: string }>((resOut, rejOut) => {
      const child = execFile(
        process.execPath,
        [
          '--experimental-strip-types',
          cliScript,
          '--plugin-root',
          join(sandbox, 'plugin'),
          '--check-electron',
        ],
        { env },
      );
      let stdout = '';
      child.stdout?.on('data', (d) => (stdout += String(d)));
      child.once('error', rejOut);
      child.once('exit', (code) => resOut({ code, stdout: stdout.trim() }));
    });

  try {
    const missing = await runCheck();
    assert.equal(missing.code, 1);
    assert.equal(missing.stdout, '');

    const fakeBin = join(homeDir, 'electron', electronRelPath());
    mkdirSync(resolve(fakeBin, '..'), { recursive: true });
    writeFileSync(fakeBin, 'fake-electron-binary');

    const found = await runCheck();
    assert.equal(found.code, 0);
    assert.equal(found.stdout, fakeBin);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('syncPluginManifestLogo updates installed plugin.json logo and skips git repositories', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-manifest-logo-'));
  try {
    const installedDir = join(sandbox, 'installed');
    mkdirSync(join(installedDir, 'assets', 'icons'), { recursive: true });
    writeFileSync(join(installedDir, 'assets', 'logo.svg'), '<svg/>');
    writeFileSync(join(installedDir, 'assets', 'icons', 'peek-arch.png'), 'png');
    writeFileSync(
      join(installedDir, 'plugin.json'),
      JSON.stringify({ name: 'agy-pet', logo: 'assets/logo.svg' }, null, 2),
    );

    assert.equal(syncPluginManifestLogo(installedDir, 'peek-arch'), true);
    const updated = JSON.parse(readFileSync(join(installedDir, 'plugin.json'), 'utf8')) as {
      logo: string;
    };
    assert.equal(updated.logo, 'assets/icons/peek-arch.png');

    // No-op when already synced
    assert.equal(syncPluginManifestLogo(installedDir, 'peek-arch'), false);

    // Switches back to classic SVG cleanly
    assert.equal(syncPluginManifestLogo(installedDir, 'classic-svg'), true);
    const backToSvg = JSON.parse(readFileSync(join(installedDir, 'plugin.json'), 'utf8')) as {
      logo: string;
    };
    assert.equal(backToSvg.logo, 'assets/logo.svg');

    // Skips git working trees so dev mode never dirties tracked plugin.json
    mkdirSync(join(installedDir, '.git'), { recursive: true });
    assert.equal(syncPluginManifestLogo(installedDir, 'peek-arch'), false);
    const unchanged = JSON.parse(readFileSync(join(installedDir, 'plugin.json'), 'utf8')) as {
      logo: string;
    };
    assert.equal(unchanged.logo, 'assets/logo.svg');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('daemon persists active session state across restart/reload', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-reload-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGY_PET_HOME: join(sandbox, 'home'),
    CODEX_HOME: join(sandbox, 'codex'),
    DSH_HOME: join(sandbox, 'dsh'),
    ANTIGRAVITY_LS_ADDRESS: '',
    ANTIGRAVITY_CSRF_TOKEN: '',
  };

  const d1 = await startDaemonServer({
    pluginRoot: join(sandbox, 'plugin'),
    dataDir: join(sandbox, 'data'),
    env,
  });

  try {
    const hookResp = await fetch(`${d1.baseUrl}/api/hook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agy-pet-token': d1.token,
      },
      body: JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-reload-1',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm run build' } },
      }),
    });
    assert.equal(hookResp.status, 200);
    assert.equal(d1.getSnapshot().display.state, 'working');
  } finally {
    await d1.close();
  }

  // Start a fresh daemon instance pointing to the same AGY_PET_HOME (simulating plugin reload)
  const d2 = await startDaemonServer({
    pluginRoot: join(sandbox, 'plugin'),
    dataDir: join(sandbox, 'data'),
    env,
  });

  try {
    const snap = d2.getSnapshot();
    assert.equal(snap.display.state, 'working');
    assert.equal(snap.display.conversationId, 'conv-reload-1');
  } finally {
    await d2.close();
    rmSync(sandbox, { recursive: true, force: true });
  }
});
