import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { agyPetHomeDir, dshHomeDir } from '../core/paths.ts';

const DEFAULT_ELECTRON_VERSION = '35.1.5';
const DEFAULT_MIRROR = 'https://npmmirror.com/mirrors/electron/';

function electronRelPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return 'electron.exe';
  if (platform === 'darwin') return join('Electron.app', 'Contents', 'MacOS', 'Electron');
  return 'electron';
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function electronCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(agyPetHomeDir(env), 'electron');
}

/**
 * Resolves an Electron binary in priority order:
 *   1. AGY_PET_ELECTRON_PATH env override
 *   2. Local node_modules/electron/dist relative to pluginRoot
 *   3. ~/.agy-pet/electron cached runtime
 *   4. Existing ~/.dsh/electron cached runtime (reuses dsh-pet's Electron if already downloaded)
 */
export function resolveElectronBinary(
  pluginRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const rel = electronRelPath();
  const candidates: Array<string | undefined> = [
    env.AGY_PET_ELECTRON_PATH?.trim(),
    resolve(pluginRoot, 'node_modules', 'electron', 'dist', rel),
    join(electronCacheDir(env), rel),
    join(dshHomeDir(env), 'electron', rel),
  ];

  for (const candidate of candidates) {
    if (candidate && isNonEmptyFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Ensures an Electron executable exists, optionally downloading it into ~/.agy-pet/electron.
 */
export async function ensureElectronBinary(
  pluginRoot: string,
  options: {
    allowDownload?: boolean;
    env?: NodeJS.ProcessEnv;
    onLog?: (msg: string) => void;
  } = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const existing = resolveElectronBinary(pluginRoot, env);
  if (existing) return existing;
  if (options.allowDownload === false) return null;

  const targetDir = electronCacheDir(env);
  const targetExe = join(targetDir, electronRelPath());
  const version = env.AGY_PET_ELECTRON_VERSION?.trim() || DEFAULT_ELECTRON_VERSION;
  const mirror =
    env.AGY_PET_ELECTRON_MIRROR?.trim() || env.ELECTRON_MIRROR?.trim() || DEFAULT_MIRROR;

  options.onLog?.(`Downloading Electron v${version} to ${targetDir}...`);

  try {
    mkdirSync(targetDir, { recursive: true });
    const { downloadArtifact } = await import('@electron/get');
    const zipPath = await downloadArtifact({
      version: `v${version}`,
      artifactName: 'electron',
      mirrorOptions: { mirror: mirror.replace(/\/$/, '') + '/' },
      downloadOptions: { quiet: true },
    });
    const { default: extractZip } = await import('extract-zip');
    await extractZip(zipPath, { dir: targetDir });
    if (existsSync(targetExe) && isNonEmptyFile(targetExe)) {
      options.onLog?.(`Electron v${version} ready at ${targetExe}`);
      return targetExe;
    }
    return null;
  } catch (err) {
    options.onLog?.(
      `Electron download failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
