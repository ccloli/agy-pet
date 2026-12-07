import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseImageDimensions } from './image-meta.ts';
import { managedPetsDir } from './paths.ts';
import { loadCodexPetDir, sanitizeSlug } from './pet-registry.ts';
import type { GalleryEntry, PetRecord } from './types.ts';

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

const DEFAULT_RAW_BASE = 'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main';
const FALLBACK_GALLERY_URLS = [
  'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json',
  'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pets.json',
];

function deriveRawBase(indexUrl: string): string {
  const idx = indexUrl.lastIndexOf('/');
  return idx > 0 ? indexUrl.slice(0, idx) : DEFAULT_RAW_BASE;
}

function normalizeGalleryItem(
  item: RawAwesomePetItem,
  rawBase: string,
  installedSlugs: Set<string>,
): GalleryEntry | null {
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

  return {
    id,
    name,
    localizedName,
    description: (item.description || '').trim(),
    author,
    version,
    petJsonUrl,
    spritesheetUrl,
    previewUrl,
    installed: installedSlugs.has(sanitizeSlug(id)),
  };
}

export async function fetchGalleryIndex(
  indexUrl: string,
  installedPets: PetRecord[],
  query = '',
  fetchImpl: typeof fetch = fetch,
): Promise<GalleryEntry[]> {
  if (!/^https?:\/\//i.test(indexUrl)) {
    throw new Error('画廊索引地址必须使用 http/https');
  }
  const candidates = [indexUrl];
  for (const fb of FALLBACK_GALLERY_URLS) {
    if (!candidates.includes(fb) && (indexUrl.includes('awesome-codex-pet') || fb === indexUrl)) {
      candidates.push(fb);
    }
  }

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
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`拉取画廊索引失败 (${detail})`);
  }
  const payload = (await resp.json()) as RawAwesomePetItem[] | { pets?: RawAwesomePetItem[] };
  const list = Array.isArray(payload) ? payload : Array.isArray(payload.pets) ? payload.pets : [];

  const rawBase = deriveRawBase(resolvedUrl);
  const installedSlugs = new Set(installedPets.map((p) => p.slug));
  const q = query.trim().toLowerCase();

  const entries: GalleryEntry[] = [];
  for (const item of list) {
    const normalized = normalizeGalleryItem(item, rawBase, installedSlugs);
    if (!normalized) continue;
    if (q) {
      const hay =
        `${normalized.id} ${normalized.name} ${normalized.localizedName ?? ''} ${normalized.author} ${normalized.description}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    entries.push(normalized);
  }
  return entries;
}

export async function installGalleryPet(
  dataDir: string,
  entry: Pick<
    GalleryEntry,
    'id' | 'name' | 'description' | 'version' | 'petJsonUrl' | 'spritesheetUrl'
  >,
  fetchImpl: typeof fetch = fetch,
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
