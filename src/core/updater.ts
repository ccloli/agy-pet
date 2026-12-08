import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { unzipSync } from 'fflate';
import { isInsideDir } from './paths.ts';
import { formatNetworkError, proxyAwareFetch } from './proxy-fetch.ts';

export const DEFAULT_UPDATE_REPO = 'ccloli/agy-pet';

const MAX_UPDATE_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_UPDATE_UNCOMPRESSED_BYTES = 120 * 1024 * 1024;
const MAX_UPDATE_ENTRIES = 2000;

const ALLOWED_TOP_LEVEL_FILES = new Set([
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'README.md',
  'README.zh-CN.md',
  'LICENSE',
]);
const ALLOWED_TOP_LEVEL_DIRS = new Set(['assets', 'dist', 'skills', 'sidecars']);

export interface UpdateCheckResult {
  repo: string;
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  canSelfUpdate: boolean;
  releaseName: string;
  releaseUrl: string;
  publishedAt: string;
  assetName: string;
  assetUrl: string;
  assetSize: number;
}

export interface UpdateApplyResult {
  ok: true;
  previousVersion: string;
  updatedVersion: string;
  needsReload: boolean;
}

interface RawGithubAsset {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
}

interface RawGithubRelease {
  tag_name?: unknown;
  name?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  assets?: RawGithubAsset[];
}

export function readInstalledPluginVersion(pluginRoot: string): string {
  const manifestPath = resolve(pluginRoot, 'plugin.json');
  if (!existsSync(manifestPath)) return '0.1.0';
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim() !== '') {
      return parsed.version.trim().replace(/^v/i, '');
    }
  } catch {
    // ignore malformed manifest
  }
  return '0.1.0';
}

function parseSemver(raw: string): { core: [number, number, number]; pre: string } | null {
  const clean = raw.trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ?? '',
  };
}

/**
 * Returns >0 if `a > b`, <0 if `a < b`, 0 if equal.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a.trim().localeCompare(b.trim());
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! !== pb.core[i]!) {
      return pa.core[i]! - pb.core[i]!;
    }
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

export function isAllowedReleaseDownloadUrl(
  rawUrl: string,
  repo: string = DEFAULT_UPDATE_REPO,
): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const repoLower = repo.toLowerCase();
  if (host === 'github.com') {
    return u.pathname.toLowerCase().startsWith(`/${repoLower}/releases/`);
  }
  if (host === 'api.github.com') {
    return u.pathname.toLowerCase().startsWith(`/repos/${repoLower}/releases/`);
  }
  return (
    host === 'objects.githubusercontent.com' ||
    host === 'release-assets.githubusercontent.com' ||
    host === 'github-releases.githubusercontent.com'
  );
}

export async function checkLatestRelease(options: {
  pluginRoot: string;
  repo?: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}): Promise<UpdateCheckResult> {
  const repo = options.repo ?? DEFAULT_UPDATE_REPO;
  const fetchImpl = options.fetchImpl ?? proxyAwareFetch;
  const currentVersion = readInstalledPluginVersion(options.pluginRoot);
  const canSelfUpdate = !existsSync(resolve(options.pluginRoot, '.git'));
  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;

  let resp: Response;
  try {
    resp = await fetchImpl(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `agy-pet/${currentVersion}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`无法连接 GitHub Releases：${formatNetworkError(err)}`);
  }

  if (resp.status === 404) {
    throw new Error('GitHub 仓库尚无公开 Release（请确认仓库已公开且已发布 Release）');
  }
  if (!resp.ok) {
    throw new Error(`检查更新失败（HTTP ${resp.status}）`);
  }

  const data = (await resp.json()) as RawGithubRelease;
  const tagName = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
  const latestVersion = tagName.replace(/^v/i, '') || currentVersion;
  const releaseName =
    typeof data.name === 'string' && data.name.trim() ? data.name.trim() : tagName || latestVersion;
  const releaseUrl =
    typeof data.html_url === 'string' && data.html_url.startsWith('https://')
      ? data.html_url
      : `https://github.com/${repo}/releases/latest`;
  const publishedAt = typeof data.published_at === 'string' ? data.published_at : '';

  const assets = Array.isArray(data.assets) ? data.assets : [];
  const exactAsset = assets.find(
    (a) => typeof a.name === 'string' && a.name.toLowerCase() === 'agy-pet.zip',
  );
  const fallbackZip = assets.find(
    (a) =>
      typeof a.name === 'string' &&
      /^agy-pet(?:-[^.]+)?\.zip$/i.test(a.name) &&
      typeof a.browser_download_url === 'string',
  );
  const picked = exactAsset ?? fallbackZip;

  const assetName =
    typeof picked?.name === 'string' && picked.name.trim() ? picked.name.trim() : 'agy-pet.zip';
  const assetUrl =
    typeof picked?.browser_download_url === 'string' && picked.browser_download_url.trim()
      ? picked.browser_download_url.trim()
      : `https://github.com/${repo}/releases/latest/download/agy-pet.zip`;
  const assetSize =
    typeof picked?.size === 'number' && Number.isFinite(picked.size) ? picked.size : 0;

  return {
    repo,
    currentVersion,
    latestVersion,
    hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
    canSelfUpdate,
    releaseName,
    releaseUrl,
    publishedAt,
    assetName,
    assetUrl,
    assetSize,
  };
}

export async function applyReleaseUpdate(options: {
  pluginRoot: string;
  downloadUrl?: string;
  repo?: string;
  fetchImpl?: typeof fetch;
  afterExtract?: () => void;
}): Promise<UpdateApplyResult> {
  const repo = options.repo ?? DEFAULT_UPDATE_REPO;
  const fetchImpl = options.fetchImpl ?? proxyAwareFetch;
  const pluginRoot = resolve(options.pluginRoot);

  if (existsSync(resolve(pluginRoot, '.git'))) {
    throw new Error('当前运行在 Git 开发仓库中，请直接使用 git pull 更新代码');
  }

  const downloadUrl =
    options.downloadUrl?.trim() ||
    `https://github.com/${repo}/releases/latest/download/agy-pet.zip`;
  if (!isAllowedReleaseDownloadUrl(downloadUrl, repo)) {
    throw new Error('已拒绝非受信任的更新下载地址');
  }

  const previousVersion = readInstalledPluginVersion(pluginRoot);

  let resp: Response;
  try {
    resp = await fetchImpl(downloadUrl, {
      headers: {
        Accept: 'application/octet-stream, application/zip, */*',
        'User-Agent': `agy-pet/${previousVersion}`,
      },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new Error(`下载更新包失败：${formatNetworkError(err)}`);
  }

  if (!resp.ok) {
    throw new Error(`下载更新包失败（HTTP ${resp.status}）`);
  }

  const zipBuf = new Uint8Array(await resp.arrayBuffer());
  if (zipBuf.byteLength === 0) {
    throw new Error('下载的更新压缩包为空');
  }
  if (zipBuf.byteLength > MAX_UPDATE_ZIP_BYTES) {
    throw new Error('更新压缩包体积超过 50 MiB 上限');
  }

  const files = unzipSync(zipBuf);
  const entries = Object.entries(files).filter(([name]) => !name.endsWith('/'));
  if (entries.length === 0) {
    throw new Error('更新压缩包内无有效文件');
  }
  if (entries.length > MAX_UPDATE_ENTRIES) {
    throw new Error(`更新压缩包文件数量超过上限 (${MAX_UPDATE_ENTRIES})`);
  }

  let totalBytes = 0;
  for (const [name, data] of entries) {
    totalBytes += data.byteLength;
    if (totalBytes > MAX_UPDATE_UNCOMPRESSED_BYTES) {
      throw new Error('更新压缩包解压后体积超过安全上限');
    }
    const normalized = normalize(name).replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      normalized.startsWith('..') ||
      normalized.includes('/../') ||
      /^[a-zA-Z]:/.test(normalized)
    ) {
      throw new Error(`更新压缩包包含非法路径: ${name}`);
    }
  }

  const splitPaths = entries.map(([name]) => name.replace(/\\/g, '/').split('/').filter(Boolean));
  const firstSeg = splitPaths[0]?.[0];
  const hasSingleRoot =
    Boolean(firstSeg) && splitPaths.every((parts) => parts.length > 1 && parts[0] === firstSeg);

  const stageDir = resolve(pluginRoot, `.update-staging-${process.pid}-${Date.now()}`);
  mkdirSync(stageDir, { recursive: true });

  try {
    for (let i = 0; i < entries.length; i += 1) {
      const parts = hasSingleRoot ? splitPaths[i]!.slice(1) : splitPaths[i]!;
      if (parts.length === 0) continue;
      const top = parts[0]!;
      const isAllowedFile = parts.length === 1 && ALLOWED_TOP_LEVEL_FILES.has(top);
      const isAllowedDir = parts.length > 1 && ALLOWED_TOP_LEVEL_DIRS.has(top);
      if (!isAllowedFile && !isAllowedDir) continue;

      const outPath = resolve(stageDir, ...parts);
      if (!isInsideDir(stageDir, outPath)) {
        throw new Error('检测到越界解压路径，已中止更新');
      }
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, entries[i]![1]);
    }

    const stagedManifest = join(stageDir, 'plugin.json');
    const stagedMcp = join(stageDir, 'dist', 'mcp-server.mjs');
    if (!existsSync(stagedManifest) || !existsSync(stagedMcp)) {
      throw new Error('更新压缩包缺少有效的 plugin.json 或 dist/mcp-server.mjs');
    }

    const updatedVersion = readInstalledPluginVersion(stageDir);

    // Copy staged runtime directories and top-level files into pluginRoot
    for (const dirName of ALLOWED_TOP_LEVEL_DIRS) {
      const srcDir = join(stageDir, dirName);
      if (!existsSync(srcDir)) continue;
      const dstDir = join(pluginRoot, dirName);
      if (!isInsideDir(pluginRoot, dstDir)) continue;
      cpSync(srcDir, dstDir, { recursive: true, force: true });
    }
    for (const fileName of ALLOWED_TOP_LEVEL_FILES) {
      const srcFile = join(stageDir, fileName);
      if (!existsSync(srcFile)) continue;
      const dstFile = join(pluginRoot, fileName);
      if (!isInsideDir(pluginRoot, dstFile)) continue;
      cpSync(srcFile, dstFile, { force: true });
    }

    options.afterExtract?.();

    return {
      ok: true,
      previousVersion,
      updatedVersion,
      needsReload: true,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}
