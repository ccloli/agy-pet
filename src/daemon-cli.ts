import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultDataDir } from './core/paths.ts';
import { spawnElectronPet } from './daemon/launcher.ts';
import { startDaemonServer } from './daemon/server.ts';

function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--data-dir' && argv[i + 1]) {
      return resolve(argv[i + 1]!);
    }
    if (arg.startsWith('--data-dir=')) {
      return resolve(arg.slice('--data-dir='.length));
    }
  }
  return defaultDataDir();
}

async function main(): Promise<void> {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = process.env.PLUGIN_ROOT?.trim()
    ? resolve(process.env.PLUGIN_ROOT.trim())
    : resolve(__dirname, '..');
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const noUi = process.argv.includes('--no-ui') || process.env.AGY_PET_NO_UI === '1';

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
