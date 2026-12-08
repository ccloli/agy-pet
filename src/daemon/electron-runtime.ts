import { execFile } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import { agyPetHomeDir, dshHomeDir } from '../core/paths.ts';
import { formatNetworkError, proxyAwareFetch } from '../core/proxy-fetch.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_ELECTRON_VERSION = '43.9.1';
const GITHUB_BASE = 'https://github.com/electron/electron/releases/download';
const NPMMIRROR_BASE = 'https://npmmirror.com/mirrors/electron';

const CONNECT_TIMEOUT_MS = 15_000;
const STALL_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_TIMEOUT_MS = 300_000;

export interface ElectronDownloadProgress {
  url: string;
  receivedBytes: number;
  totalBytes: number;
}

let inFlightDownload: Promise<string | null> | null = null;

export function electronRelPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return 'electron.exe';
  if (platform === 'darwin') return join('Electron.app', 'Contents', 'MacOS', 'Electron');
  return 'electron';
}

export function electronZipFileName(
  version: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const cleanVer = version.trim().replace(/^v/i, '') || DEFAULT_ELECTRON_VERSION;
  return `electron-v${cleanVer}-${platform}-${arch}.zip`;
}

export function buildElectronDownloadUrls(
  version: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const cleanVer = version.trim().replace(/^v/i, '') || DEFAULT_ELECTRON_VERSION;
  const zipName = electronZipFileName(cleanVer, platform, arch);
  const customMirror = (env.AGY_PET_ELECTRON_MIRROR || env.ELECTRON_MIRROR || '')
    .trim()
    .replace(/\/+$/, '');

  const candidates: string[] = [];
  if (customMirror) {
    candidates.push(`${customMirror}/v${cleanVer}/${zipName}`);
  }
  candidates.push(`${GITHUB_BASE}/v${cleanVer}/${zipName}`);
  candidates.push(`${NPMMIRROR_BASE}/v${cleanVer}/${zipName}`);

  return [...new Set(candidates)];
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function isLikelyZipFile(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 1_000_000) return false;
    fd = openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = readSync(fd, header, 0, 4, 0);
    return (
      bytesRead === 4 &&
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      header[2] === 0x03 &&
      header[3] === 0x04
    );
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

async function downloadZipToFile(
  url: string,
  destPath: string,
  options: {
    env?: NodeJS.ProcessEnv;
    connectTimeoutMs?: number;
    stallTimeoutMs?: number;
    maxDownloadTimeoutMs?: number;
    onProgress?: (progress: ElectronDownloadProgress) => void;
  } = {},
): Promise<void> {
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const stallTimeoutMs = options.stallTimeoutMs ?? STALL_TIMEOUT_MS;
  const maxDownloadTimeoutMs = options.maxDownloadTimeoutMs ?? MAX_DOWNLOAD_TIMEOUT_MS;

  const controller = new AbortController();
  let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    controller.abort(
      new Error(`Connection timed out after ${Math.round(connectTimeoutMs / 1000)}s`),
    );
  }, connectTimeoutMs);
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;

  const clearAllTimers = (): void => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
  };

  const resetStallTimer = (): void => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      controller.abort(new Error(`Download stalled for ${Math.round(stallTimeoutMs / 1000)}s`));
    }, stallTimeoutMs);
  };

  try {
    const resp = await proxyAwareFetch(
      url,
      {
        redirect: 'follow',
        signal: controller.signal,
      },
      options.env,
    );
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }

    const totalBytes = Number(resp.headers.get('content-length')) || 0;
    let receivedBytes = 0;

    maxTimer = setTimeout(() => {
      controller.abort(
        new Error(`Download exceeded ${Math.round(maxDownloadTimeoutMs / 1000)}s timeout`),
      );
    }, maxDownloadTimeoutMs);
    resetStallTimer();
    options.onProgress?.({ url, receivedBytes: 0, totalBytes });

    const progressStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        resetStallTimer();
        options.onProgress?.({ url, receivedBytes, totalBytes });
        callback(null, chunk);
      },
    });

    const nodeStream = Readable.fromWeb(resp.body as unknown as NodeWebReadableStream<Uint8Array>);
    await pipeline(nodeStream, progressStream, createWriteStream(destPath));
    options.onProgress?.({ url, receivedBytes, totalBytes });

    if (!isLikelyZipFile(destPath)) {
      throw new Error('Downloaded file is not a valid Electron zip archive');
    }
  } catch (err) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error) {
      throw controller.signal.reason;
    }
    throw err;
  } finally {
    clearAllTimers();
  }
}

async function extractElectronZip(zipPath: string, targetDir: string): Promise<void> {
  mkdirSync(targetDir, { recursive: true });
  if (process.platform === 'win32') {
    try {
      await execFileAsync('tar', ['-xf', zipPath, '-C', targetDir], {
        timeout: 120_000,
        windowsHide: true,
      });
      return;
    } catch {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Expand-Archive -LiteralPath $env:AGY_ZIP -DestinationPath $env:AGY_DST -Force',
        ],
        {
          env: { ...process.env, AGY_ZIP: zipPath, AGY_DST: targetDir },
          timeout: 120_000,
          windowsHide: true,
        },
      );
      return;
    }
  }

  // Native unzip on macOS & Linux preserves .app bundle symlinks and +x permissions.
  await execFileAsync('unzip', ['-qo', zipPath, '-d', targetDir], {
    timeout: 120_000,
  });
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
 * Ensures an Electron executable exists, optionally downloading it into ~/.agy-pet/electron
 * with zero external runtime npm dependencies (works directly from standalone plugin bundles).
 */
export async function ensureElectronBinary(
  pluginRoot: string,
  options: {
    allowDownload?: boolean;
    env?: NodeJS.ProcessEnv;
    onLog?: (msg: string) => void;
    onProgress?: (progress: ElectronDownloadProgress) => void;
  } = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const existing = resolveElectronBinary(pluginRoot, env);
  if (existing) return existing;
  if (options.allowDownload === false) return null;

  if (inFlightDownload) {
    return inFlightDownload;
  }

  inFlightDownload = (async (): Promise<string | null> => {
    const homeDir = agyPetHomeDir(env);
    const targetDir = electronCacheDir(env);
    const targetExe = join(targetDir, electronRelPath());
    const version = (env.AGY_PET_ELECTRON_VERSION || DEFAULT_ELECTRON_VERSION)
      .trim()
      .replace(/^v/i, '');
    const urls = buildElectronDownloadUrls(version, env);

    const stamp = `${process.pid}-${Date.now()}`;
    const tmpZip = join(homeDir, `electron-${stamp}.zip`);
    const stagingDir = join(homeDir, `electron.staging-${stamp}`);

    mkdirSync(homeDir, { recursive: true });
    options.onLog?.(
      `Downloading Electron v${version} (${process.platform}-${process.arch}) to ${targetDir}...`,
    );

    try {
      let downloaded = false;
      let lastErr = '';
      for (const url of urls) {
        try {
          options.onLog?.(`Fetching Electron archive from ${url}`);
          await downloadZipToFile(url, tmpZip, { env, onProgress: options.onProgress });
          downloaded = true;
          break;
        } catch (err) {
          lastErr = formatNetworkError(err);
          options.onLog?.(`Mirror failed (${url}): ${lastErr}`);
          rmSync(tmpZip, { force: true });
        }
      }

      if (!downloaded) {
        options.onLog?.(`Electron download failed across all mirrors: ${lastErr}`);
        return null;
      }

      options.onLog?.('Extracting Electron archive...');
      await extractElectronZip(tmpZip, stagingDir);
      const stagedExe = join(stagingDir, electronRelPath());
      if (!existsSync(stagedExe) || !isNonEmptyFile(stagedExe)) {
        options.onLog?.(`Extracted Electron archive missing binary at ${stagedExe}`);
        return null;
      }

      rmSync(targetDir, { recursive: true, force: true });
      renameSync(stagingDir, targetDir);

      if (existsSync(targetExe) && isNonEmptyFile(targetExe)) {
        options.onLog?.(`Electron v${version} ready at ${targetExe}`);
        return targetExe;
      }
      return null;
    } catch (err) {
      options.onLog?.(`Electron setup failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    } finally {
      rmSync(tmpZip, { force: true });
      rmSync(stagingDir, { recursive: true, force: true });
    }
  })().finally(() => {
    inFlightDownload = null;
  });

  return inFlightDownload;
}
