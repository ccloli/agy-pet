import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { readJsonIfExists, runtimeInfoPath } from '../core/paths.ts';
import type { RuntimeInfo } from '../core/types.ts';
import { ensureElectronBinary } from './electron-runtime.ts';

export async function probeRunningDaemon(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeInfo | null> {
  const info = readJsonIfExists<RuntimeInfo>(runtimeInfoPath(env));
  if (!info || typeof info.port !== 'number' || typeof info.token !== 'string') {
    return null;
  }
  try {
    const resp = await fetch(`http://127.0.0.1:${info.port}/health`, {
      signal: AbortSignal.timeout(500),
    });
    if (!resp.ok) return null;
    return info;
  } catch {
    return null;
  }
}

export interface SpawnElectronOptions {
  pluginRoot: string;
  daemonUrl: string;
  daemonToken: string;
  dataDir: string;
  allowDownload?: boolean;
  detached?: boolean;
  onLog?: (msg: string) => void;
}

export async function spawnElectronPet(
  options: SpawnElectronOptions,
): Promise<ChildProcess | null> {
  if (process.env.AGY_PET_NO_UI === '1') return null;

  const mainScript = resolve(options.pluginRoot, 'dist', 'electron', 'main.cjs');
  if (!existsSync(mainScript)) {
    options.onLog?.(`Electron entry missing: ${mainScript}. Run npm run build first.`);
    return null;
  }

  const electronBin = await ensureElectronBinary(options.pluginRoot, {
    allowDownload: options.allowDownload ?? true,
    onLog: options.onLog,
  });
  if (!electronBin) {
    options.onLog?.(
      'Electron binary not found. Set AGY_PET_ELECTRON_PATH or run npm install with ELECTRON_MIRROR.',
    );
    return null;
  }

  const child = spawn(electronBin, [mainScript], {
    cwd: options.pluginRoot,
    detached: options.detached ?? false,
    stdio: options.detached ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
    env: {
      ...process.env,
      AGY_PET_DAEMON_URL: options.daemonUrl,
      AGY_PET_DAEMON_TOKEN: options.daemonToken,
      AGY_PET_DATA_DIR: options.dataDir,
      AGY_PET_PLUGIN_ROOT: options.pluginRoot,
    },
  });

  if (options.detached) {
    child.unref();
  } else {
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = String(chunk).trim();
      if (text) options.onLog?.(`[electron] ${text}`);
    });
  }
  return child;
}
