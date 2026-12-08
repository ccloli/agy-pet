import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseImageDimensions } from './image-meta.ts';
import { managedPetsDir } from './paths.ts';
import { loadCodexPetDir, sanitizeSlug } from './pet-registry.ts';
import { formatNetworkError, proxyAwareFetch } from './proxy-fetch.ts';
import type { GalleryEntry, GallerySortMode, GallerySourceId, PetRecord } from './types.ts';

interface RawAwesomePetItem {
  id?: string;
  slug?: string;
  name?: string;
  displayName?: string;
  localized_names?: { zh?: string; en?: string };
  description?: string;
  author?: string | { name?: string };
  spriteVersionNumber?: number;
  version?: number;
  petJsonUrl?: string;
  spritesheetUrl?: string;
  previewUrl?: string;
  path?: string;
}

interface AwesomeStatRecord {
  installs?: number;
  likes?: number;
  installs7d?: number;
  likes7d?: number;
  trendingScore?: number;
  dailyRank?: number;
  updatedAt?: number;
}

interface RawCodexPetsNetItem {
  id?: string;
  displayName?: string;
  description?: string;
  spriteVersionNumber?: number;
  ownerHandle?: string;
  ownerName?: string;
  uploadedAt?: string;
  viewCount?: number;
  downloadCount?: number;
  likeCount?: number;
  spritesheetUrl?: string;
  posterUrl?: string;
  previewUrl?: string;
}

interface RawCodexPetsNetResponse {
  pets?: RawCodexPetsNetItem[];
  page?: number;
  pageSize?: number;
  total?: number;
  totalPages?: number;
}

export interface GallerySourceMeta {
  id: GallerySourceId;
  name: string;
  homepageUrl: string;
  attribution: string;
}

export const GALLERY_SOURCES: Record<GallerySourceId, GallerySourceMeta> = {
  codexpet: {
    id: 'codexpet',
    name: 'codexpet.top (awesome-codex-pet)',
    homepageUrl: 'https://codexpet.top',
    attribution: 'github.com/legeling/awesome-codex-pet · codexpet.top',
  },
  'codex-pets': {
    id: 'codex-pets',
    name: 'codex-pets.net',
    homepageUrl: 'https://codex-pets.net',
    attribution: 'codex-pets.net (/api/pets)',
  },
};

export interface GalleryCatalogResult {
  items: GalleryEntry[];
  total: number;
  source: GallerySourceId;
  sort: GallerySortMode;
  sourceInfo: GallerySourceMeta;
}

const DEFAULT_RAW_BASE = 'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main';
const FALLBACK_GALLERY_URLS = [
  'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json',
  'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pets.json',
];
const CODEXPET_STATS_URL = 'https://codexpet.top/stats.json';
const CODEX_PETS_NET_API = 'https://codex-pets.net/api/pets';

let statsCache: { fetchedAt: number; map: Record<string, AwesomeStatRecord> } | null = null;
const STATS_CACHE_TTL_MS = 5 * 60_000;

function deriveRawBase(indexUrl: string): string {
  const idx = indexUrl.lastIndexOf('/');
  return idx > 0 ? indexUrl.slice(0, idx) : DEFAULT_RAW_BASE;
}

async function fetchCodexPetStats(
  fetchImpl: typeof fetch,
): Promise<Record<string, AwesomeStatRecord>> {
  const now = Date.now();
  if (statsCache && now - statsCache.fetchedAt < STATS_CACHE_TTL_MS) {
    return statsCache.map;
  }
  try {
    const resp = await fetchImpl(CODEXPET_STATS_URL, {
      headers: { Accept: 'application/json', 'User-Agent': 'agy-pet/0.1' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return statsCache?.map ?? {};
    const parsed = (await resp.json()) as { pets?: Record<string, AwesomeStatRecord> };
    const map = parsed && typeof parsed.pets === 'object' && parsed.pets ? parsed.pets : {};
    statsCache = { fetchedAt: now, map };
    return map;
  } catch {
    return statsCache?.map ?? {};
  }
}

function normalizeAwesomeItem(
  item: RawAwesomePetItem,
  rawBase: string,
  installedSlugs: Set<string>,
  stat?: AwesomeStatRecord,
): { entry: GalleryEntry; trendingScore: number } | null {
  const id = (item.id || item.slug || '').trim();
  if (!id) return null;

  const folder = (item.path || `pets/${id}`).replace(/^\/+|\/+$/g, '');
  const petJsonUrl = item.petJsonUrl || `${rawBase}/${folder}/pet.json`;
  const spritesheetUrl = item.spritesheetUrl || `${rawBase}/${folder}/spritesheet.webp`;
  const previewUrl = item.previewUrl || spritesheetUrl;

  const author =
    typeof item.author === 'string'
      ? item.author
      : typeof item.author?.name === 'string'
        ? item.author.name
        : id.includes('--')
          ? id.split('--')[1] || 'community'
          : 'community';

  const name = (item.displayName || item.name || id).trim();
  const localizedName = item.localized_names?.zh?.trim() || undefined;
  const version: 1 | 2 = item.spriteVersionNumber === 2 || item.version === 2 ? 2 : 1;

  const installs = typeof stat?.installs === 'number' ? stat.installs : undefined;
  const likes = typeof stat?.likes === 'number' ? stat.likes : undefined;
  const updatedAt = typeof stat?.updatedAt === 'number' ? stat.updatedAt : undefined;
  const trendingScore = typeof stat?.trendingScore === 'number' ? stat.trendingScore : 0;

  return {
    entry: {
      id,
      name,
      localizedName,
      description: (item.description || '').trim(),
      author,
      version,
      petJsonUrl,
      spritesheetUrl,
      previewUrl,
      source: 'codexpet',
      ...(likes !== undefined ? { likes } : {}),
      ...(installs !== undefined ? { installs } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      installed: installedSlugs.has(sanitizeSlug(id)),
    },
    trendingScore,
  };
}

function normalizeCodexPetsNetItem(
  item: RawCodexPetsNetItem,
  installedSlugs: Set<string>,
): GalleryEntry | null {
  const id = (item.id || '').trim();
  const spritesheetUrl = (item.spritesheetUrl || '').trim();
  if (!id || !/^https?:\/\//i.test(spritesheetUrl)) return null;

  const posterUrl =
    typeof item.posterUrl === 'string' && /^https?:\/\//i.test(item.posterUrl.trim())
      ? item.posterUrl.trim()
      : undefined;
  const previewUrl =
    typeof item.previewUrl === 'string' && /^https?:\/\//i.test(item.previewUrl.trim())
      ? item.previewUrl.trim()
      : posterUrl || spritesheetUrl;
  const parsedTime = typeof item.uploadedAt === 'string' ? Date.parse(item.uploadedAt) : Number.NaN;
  const updatedAt = Number.isFinite(parsedTime) ? parsedTime : undefined;

  return {
    id,
    name: (item.displayName || id).trim(),
    description: (item.description || '').trim(),
    author: (item.ownerHandle || item.ownerName || 'community').trim(),
    version: item.spriteVersionNumber === 2 ? 2 : 1,
    petJsonUrl: '',
    spritesheetUrl,
    previewUrl,
    ...(posterUrl ? { posterUrl } : {}),
    source: 'codex-pets',
    ...(typeof item.likeCount === 'number' ? { likes: item.likeCount } : {}),
    ...(typeof item.downloadCount === 'number' ? { installs: item.downloadCount } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    installed: installedSlugs.has(sanitizeSlug(id)),
  };
}

function sortByName(a: GalleryEntry, b: GalleryEntry): number {
  const na = (a.localizedName || a.name).toLowerCase();
  const nb = (b.localizedName || b.name).toLowerCase();
  return na.localeCompare(nb);
}

async function fetchAwesomeCodexCatalog(
  indexUrl: string,
  installedPets: PetRecord[],
  query: string,
  sort: GallerySortMode,
  fetchImpl: typeof fetch,
): Promise<GalleryCatalogResult> {
  if (!/^https?:\/\//i.test(indexUrl)) {
    throw new Error('画廊索引地址必须使用 http/https');
  }
  const isOfficialAwesome =
    indexUrl.includes('awesome-codex-pet') || indexUrl.includes('codexpet.top');
  const candidates = [indexUrl];
  for (const fb of FALLBACK_GALLERY_URLS) {
    if (!candidates.includes(fb) && (isOfficialAwesome || fb === indexUrl)) {
      candidates.push(fb);
    }
  }

  const statsPromise = isOfficialAwesome
    ? fetchCodexPetStats(fetchImpl)
    : Promise.resolve<Record<string, AwesomeStatRecord>>({});

  let resp: Response | null = null;
  let resolvedUrl = indexUrl;
  let lastError: unknown = null;
  for (const url of candidates) {
    try {
      const attempt = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'agy-pet/0.1' },
        signal: AbortSignal.timeout(15_000),
      });
      if (attempt.ok) {
        resp = attempt;
        resolvedUrl = url;
        break;
      }
      lastError = new Error(`HTTP ${attempt.status}`);
    } catch (err) {
      lastError = err;
    }
  }
  if (!resp) {
    throw new Error(`拉取画廊索引失败 (${formatNetworkError(lastError)})`);
  }

  const [payload, statsMap] = await Promise.all([
    resp.json() as Promise<RawAwesomePetItem[] | { pets?: RawAwesomePetItem[] }>,
    statsPromise,
  ]);
  const list = Array.isArray(payload) ? payload : Array.isArray(payload.pets) ? payload.pets : [];

  const rawBase = deriveRawBase(resolvedUrl);
  const installedSlugs = new Set(installedPets.map((p) => p.slug));
  const q = query.trim().toLowerCase();

  const decorated: Array<{ entry: GalleryEntry; trendingScore: number; rawIndex: number }> = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]!;
    const rawId = (item.id || item.slug || '').trim();
    const norm = normalizeAwesomeItem(item, rawBase, installedSlugs, statsMap[rawId]);
    if (!norm) continue;
    if (q) {
      const hay =
        `${norm.entry.id} ${norm.entry.name} ${norm.entry.localizedName ?? ''} ${norm.entry.author} ${norm.entry.description}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    decorated.push({ ...norm, rawIndex: i });
  }

  if (sort === 'popular') {
    decorated.sort((a, b) => {
      if (b.trendingScore !== a.trendingScore) return b.trendingScore - a.trendingScore;
      const instDiff = (b.entry.installs ?? 0) - (a.entry.installs ?? 0);
      if (instDiff !== 0) return instDiff;
      const likeDiff = (b.entry.likes ?? 0) - (a.entry.likes ?? 0);
      if (likeDiff !== 0) return likeDiff;
      return a.rawIndex - b.rawIndex;
    });
  } else if (sort === 'newest') {
    decorated.sort((a, b) => {
      const timeDiff = (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return b.rawIndex - a.rawIndex;
    });
  } else {
    decorated.sort((a, b) => sortByName(a.entry, b.entry));
  }

  return {
    items: decorated.map((d) => d.entry),
    total: decorated.length,
    source: 'codexpet',
    sort,
    sourceInfo: GALLERY_SOURCES.codexpet,
  };
}

async function fetchCodexPetsNetCatalog(
  installedPets: PetRecord[],
  query: string,
  sort: GallerySortMode,
  fetchImpl: typeof fetch,
): Promise<GalleryCatalogResult> {
  const buildPageUrl = (page: number): string => {
    const params = new URLSearchParams();
    params.set('page', String(page));
    if (sort === 'popular') {
      params.set('sort', 'popular');
    }
    const q = query.trim();
    if (q) {
      params.set('q', q);
    }
    return `${CODEX_PETS_NET_API}?${params.toString()}`;
  };

  const fetchPage = async (page: number): Promise<RawCodexPetsNetResponse> => {
    const resp = await fetchImpl(buildPageUrl(page), {
      headers: { Accept: 'application/json', 'User-Agent': 'agy-pet/0.1' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as RawCodexPetsNetResponse;
  };

  let page1: RawCodexPetsNetResponse;
  try {
    page1 = await fetchPage(1);
  } catch (err) {
    throw new Error(`拉取 codex-pets.net 失败 (${formatNetworkError(err)})`);
  }

  const rawItems: RawCodexPetsNetItem[] = Array.isArray(page1.pets) ? [...page1.pets] : [];
  const total = typeof page1.total === 'number' ? page1.total : rawItems.length;
  const totalPages = typeof page1.totalPages === 'number' ? page1.totalPages : 1;

  // Fetch page 2 (up to 60 cards total) when available for a richer gallery grid
  if (totalPages >= 2 && rawItems.length >= 25) {
    try {
      const page2 = await fetchPage(2);
      if (Array.isArray(page2.pets)) {
        rawItems.push(...page2.pets);
      }
    } catch {
      // Keep page 1 items if page 2 fails transiently
    }
  }

  const installedSlugs = new Set(installedPets.map((p) => p.slug));
  const seen = new Set<string>();
  const entries: GalleryEntry[] = [];
  for (const raw of rawItems) {
    const norm = normalizeCodexPetsNetItem(raw, installedSlugs);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    entries.push(norm);
  }

  if (sort === 'name') {
    entries.sort(sortByName);
  }

  return {
    items: entries,
    total,
    source: 'codex-pets',
    sort,
    sourceInfo: GALLERY_SOURCES['codex-pets'],
  };
}

export async function fetchGalleryCatalog(options: {
  source: GallerySourceId;
  sort: GallerySortMode;
  indexUrl: string;
  installedPets: PetRecord[];
  query?: string;
  fetchImpl?: typeof fetch;
}): Promise<GalleryCatalogResult> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => proxyAwareFetch(input, init));
  const query = options.query ?? '';
  if (options.source === 'codex-pets') {
    return fetchCodexPetsNetCatalog(options.installedPets, query, options.sort, fetchImpl);
  }
  return fetchAwesomeCodexCatalog(
    options.indexUrl,
    options.installedPets,
    query,
    options.sort,
    fetchImpl,
  );
}

export async function fetchGalleryIndex(
  indexUrl: string,
  installedPets: PetRecord[],
  query = '',
  fetchImpl: typeof fetch = (input, init) => proxyAwareFetch(input, init),
  sort: GallerySortMode = 'popular',
): Promise<GalleryEntry[]> {
  const result = await fetchAwesomeCodexCatalog(indexUrl, installedPets, query, sort, fetchImpl);
  return result.items;
}

export async function installGalleryPet(
  dataDir: string,
  entry: Pick<
    GalleryEntry,
    'id' | 'name' | 'description' | 'version' | 'petJsonUrl' | 'spritesheetUrl'
  >,
  fetchImpl: typeof fetch = (input, init) => proxyAwareFetch(input, init),
): Promise<PetRecord> {
  if (!/^https?:\/\//i.test(entry.spritesheetUrl)) {
    throw new Error('无效的精灵图下载地址');
  }

  const petsRoot = managedPetsDir(dataDir);
  mkdirSync(petsRoot, { recursive: true });

  const slug = sanitizeSlug(entry.id);
  const destDir = join(petsRoot, slug);
  if (existsSync(destDir)) {
    rmSync(destDir, { recursive: true, force: true });
  }
  mkdirSync(destDir, { recursive: true });

  try {
    const sheetResp = await fetchImpl(entry.spritesheetUrl, {
      headers: { 'User-Agent': 'agy-pet/0.1' },
      signal: AbortSignal.timeout(25_000),
    });
    if (!sheetResp.ok) {
      throw new Error(`下载精灵图失败 (HTTP ${sheetResp.status})`);
    }
    const sheetBytes = new Uint8Array(await sheetResp.arrayBuffer());
    const dims = parseImageDimensions(sheetBytes);
    if (!dims) {
      throw new Error('下载的文件不是合法的 WebP/PNG 图像');
    }
    const sheetFile = `spritesheet.${dims.format}`;
    writeFileSync(join(destDir, sheetFile), sheetBytes);

    let manifestData: Record<string, unknown> = {
      id: slug,
      displayName: entry.name,
      description: entry.description,
      spriteVersionNumber: entry.version,
      spritesheetPath: sheetFile,
    };

    if (/^https?:\/\//i.test(entry.petJsonUrl)) {
      try {
        const metaResp = await fetchImpl(entry.petJsonUrl, {
          headers: { Accept: 'application/json', 'User-Agent': 'agy-pet/0.1' },
          signal: AbortSignal.timeout(10_000),
        });
        if (metaResp.ok) {
          const remoteMeta = (await metaResp.json()) as Record<string, unknown>;
          manifestData = {
            ...manifestData,
            ...remoteMeta,
            id: slug,
            spritesheetPath: sheetFile,
          };
        }
      } catch {
        // Fallback to synthesized manifest when remote pet.json is unavailable
      }
    }

    writeFileSync(join(destDir, 'pet.json'), JSON.stringify(manifestData, null, 2) + '\n', 'utf8');

    const loaded = loadCodexPetDir(destDir, 'managed');
    if (!loaded) {
      throw new Error('安装后宠物清单校验失败');
    }
    return loaded;
  } catch (err) {
    rmSync(destDir, { recursive: true, force: true });
    throw err;
  }
}
