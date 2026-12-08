import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDataDir } from './core/paths.ts';
import {
  ensureElectronBinary,
  resolveElectronBinary,
  type ElectronDownloadProgress,
} from './daemon/electron-runtime.ts';
import { spawnElectronPet } from './daemon/launcher.ts';
import { startDaemonServer } from './daemon/server.ts';

function parseFlagValue(argv: string[], flag: string): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === flag && argv[i + 1]) {
      return resolve(argv[i + 1]!);
    }
    if (arg.startsWith(`${flag}=`)) {
      return resolve(arg.slice(flag.length + 1));
    }
  }
  return null;
}

function parseDataDirArg(argv: string[]): string {
  return parseFlagValue(argv, '--data-dir') ?? defaultDataDir();
}

function formatMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

async function runEnsureElectronCommand(pluginRoot: string): Promise<void> {
  const existing = resolveElectronBinary(pluginRoot);
  if (existing) {
    console.error(`[agy-pet] Electron runtime ready: ${existing}`);
    process.exit(0);
  }

  const isTty = Boolean(process.stderr.isTTY);
  let hasProgressLine = false;
  let lastProgressAt = 0;
  let lastNonTtyBucket = -1;
  let lastUrl = '';

  const flushProgressLine = (): void => {
    if (isTty && hasProgressLine) {
      process.stderr.write('\n');
      hasProgressLine = false;
    }
  };

  const onLog = (msg: string): void => {
    flushProgressLine();
    console.error(`[agy-pet] ${msg}`);
  };

  const onProgress = (progress: ElectronDownloadProgress): void => {
    if (progress.url !== lastUrl) {
      lastUrl = progress.url;
      lastProgressAt = 0;
      lastNonTtyBucket = -1;
    }

    const done = progress.totalBytes > 0 && progress.receivedBytes >= progress.totalBytes;
    const now = Date.now();
    if (isTty) {
      if (!done && now - lastProgressAt < 150) return;
      lastProgressAt = now;
      const line =
        progress.totalBytes > 0
          ? `[agy-pet] Downloading Electron... ${Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))}% (${formatMegabytes(progress.receivedBytes)} / ${formatMegabytes(progress.totalBytes)} MB)`
          : `[agy-pet] Downloading Electron... ${formatMegabytes(progress.receivedBytes)} MB`;
      process.stderr.write(`\r${line}   `);
      hasProgressLine = true;
      return;
    }

    if (progress.totalBytes > 0) {
      const pct = Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100));
      const bucket = Math.floor(pct / 25);
      if (bucket > lastNonTtyBucket && bucket > 0) {
        lastNonTtyBucket = bucket;
        console.error(
          `[agy-pet] Downloading Electron... ${pct}% (${formatMegabytes(progress.receivedBytes)} / ${formatMegabytes(progress.totalBytes)} MB)`,
        );
      }
    }
  };

  const binPath = await ensureElectronBinary(pluginRoot, {
    allowDownload: true,
    onLog,
    onProgress,
  });
  flushProgressLine();

  if (!binPath) {
    process.exit(1);
  }
  process.exit(0);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const pluginRoot =
    parseFlagValue(argv, '--plugin-root') ??
    (process.env.PLUGIN_ROOT?.trim()
      ? resolve(process.env.PLUGIN_ROOT.trim())
      : resolve(__dirname, '..'));

  if (argv.includes('--check-electron')) {
    const existing = resolveElectronBinary(pluginRoot);
    if (existing) {
      process.stdout.write(`${existing}\n`);
      process.exit(0);
    }
    process.exit(1);
  }

  if (argv.includes('--ensure-electron')) {
    await runEnsureElectronCommand(pluginRoot);
    return;
  }

  const dataDir = parseDataDirArg(argv);
  const noUi = argv.includes('--no-ui') || process.env.AGY_PET_NO_UI === '1';

  let uiChild: Awaited<ReturnType<typeof spawnElectronPet>> = null;
  let closing = false;

  const daemon = await startDaemonServer({
    pluginRoot,
    dataDir,
    onShutdownRequest: () => {
      void shutdown();
    },
  });

  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    if (uiChild && !uiChild.killed) {
      uiChild.kill();
    }
    await daemon.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  console.error(`[agy-pet] daemon listening on ${daemon.baseUrl} (dataDir: ${dataDir})`);

  if (!noUi) {
    uiChild = await spawnElectronPet({
      pluginRoot,
      daemonUrl: daemon.baseUrl,
      daemonToken: daemon.token,
      dataDir,
      onLog: (msg) => console.error(`[agy-pet] ${msg}`),
    });
    uiChild?.on('exit', () => {
      uiChild = null;
      void shutdown();
    });
  }
}

void main().catch((err) => {
  console.error('[agy-pet] failed to start daemon:', err);
  process.exit(1);
});
