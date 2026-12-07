import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, normalize, resolve } from 'node:path';
import { unzipSync } from 'fflate';
import { readImageDimensions } from './image-meta.ts';
import { parseJsonc } from './jsonc.ts';
import { codexPetsDir, dshPetDir, isInsideDir, managedPetsDir } from './paths.ts';
import type {
  AppConfig,
  CodexPetMeta,
  DshAnimationCategory,
  DshPetMeta,
  PetRecord,
  PetSource,
} from './types.ts';

const MAX_ZIP_UNCOMPRESSED_BYTES = 150 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1000;

export function sanitizeSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  return cleaned || `pet-${Date.now()}`;
}

function uniqueSlug(petsRoot: string, base: string): string {
  const slug = sanitizeSlug(base);
  if (!existsSync(join(petsRoot, slug))) return slug;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${slug}-${i}`;
    if (!existsSync(join(petsRoot, candidate))) return candidate;
  }
  return `${slug}-${Date.now()}`;
}

interface RawCodexManifest {
  id?: unknown;
  displayName?: unknown;
  name?: unknown;
  description?: unknown;
  spriteVersionNumber?: unknown;
  spritesheetPath?: unknown;
}

export function loadCodexPetDir(dirPath: string, source: PetSource): PetRecord | null {
  const absDir = resolve(dirPath);
  const manifestFile = join(absDir, 'pet.json');
  let manifest: RawCodexManifest = {};
  if (existsSync(manifestFile)) {
    try {
      manifest = parseJsonc<RawCodexManifest>(readFileSync(manifestFile, 'utf8'));
    } catch {
      return null;
    }
  }

  const candidateFiles = [
    typeof manifest.spritesheetPath === 'string' ? manifest.spritesheetPath.trim() : '',
    'spritesheet.webp',
    'spritesheet.png',
  ].filter(Boolean);

  let spritesheetFile: string | null = null;
  let spritesheetAbs: string | null = null;
  for (const rel of candidateFiles) {
    const candidate = resolve(absDir, rel);
    if (!isInsideDir(absDir, candidate)) continue;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      spritesheetFile = rel.replace(/\\/g, '/');
      spritesheetAbs = candidate;
      break;
    }
  }

  if (!spritesheetFile || !spritesheetAbs) return null;

  const dims = readImageDimensions(spritesheetAbs);
  if (!dims) return null;

  const declaredVersion =
    manifest.spriteVersionNumber === 2 ? 2 : manifest.spriteVersionNumber === 1 ? 1 : null;
  const inferredRows = Math.round(dims.height / 208);
  const version: 1 | 2 = declaredVersion ?? (inferredRows >= 11 ? 2 : 1);
  const rows = version === 2 ? 11 : 9;
  const columns = 8;

  const slug = sanitizeSlug(
    typeof manifest.id === 'string' && manifest.id.trim() !== '' ? manifest.id : basename(absDir),
  );
  const name =
    (typeof manifest.displayName === 'string' && manifest.displayName.trim()) ||
    (typeof manifest.name === 'string' && manifest.name.trim()) ||
    basename(absDir);
  const description = typeof manifest.description === 'string' ? manifest.description.trim() : '';

  const codex: CodexPetMeta = {
    spritesheetFile,
    version,
    columns,
    rows,
    cellWidth: Math.max(1, Math.floor(dims.width / columns)),
    cellHeight: Math.max(1, Math.floor(dims.height / rows)),
    imageWidth: dims.width,
    imageHeight: dims.height,
  };

  return {
    id: `${source}:${slug}`,
    slug,
    name,
    description,
    format: version === 2 ? 'codex-v2' : 'codex-v1',
    source,
    rootDir: absDir,
    removable: source === 'managed',
    codex,
  };
}

interface RawDshConfig {
  pets?: Array<{ id?: unknown; name?: unknown }>;
  animations?: {
    idle?: unknown;
    clicks?: unknown;
    drag?: unknown;
    categories?: unknown;
    events?: {
      workStatus?: unknown;
    };
  };
  animationWeights?: {
    idle?: unknown;
  };
}

function asStringArray(value: unknown): string[] {
  if (typeof value === 'string' && value.trim() !== '') return [value.trim()];
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
    .map((v) => v.trim());
}

function parseDshWorkStatus(raw: unknown): Array<string[]> {
  if (!Array.isArray(raw)) return [[], [], [], [], [], []];
  const slots: Array<string[]> = [];
  for (let i = 0; i < 6; i += 1) {
    slots.push(asStringArray(raw[i]));
  }
  return slots;
}

function parseDshCategories(
  raw: unknown,
  availableStems: ReadonlySet<string>,
): DshAnimationCategory[] {
  if (!Array.isArray(raw)) return [];
  const categories: DshAnimationCategory[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as {
      id?: unknown;
      weight?: unknown;
      actions?: unknown;
      noMirror?: unknown;
    };
    const id = typeof obj.id === 'string' && obj.id.trim() !== '' ? obj.id.trim() : '动作';
    const weight =
      typeof obj.weight === 'number' && Number.isFinite(obj.weight) && obj.weight > 0
        ? obj.weight
        : 0;
    const actions = asStringArray(obj.actions).filter((name) => availableStems.has(name));
    if (weight > 0 && actions.length > 0) {
      categories.push({
        id,
        weight,
        actions,
        ...(obj.noMirror === true ? { noMirror: true } : {}),
      });
    }
  }
  return categories;
}

function collectAvailableVideoStems(dirs: string[]): Set<string> {
  const stems = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) {
        if (/\.(webm|mov)$/i.test(f)) {
          stems.add(f.replace(/\.(webm|mov)$/i, ''));
        }
      }
    } catch {
      // ignore unreadable dir
    }
  }
  return stems;
}

function buildDshRecord(params: {
  configPath: string;
  rootDir: string;
  animationDirs: string[];
  slug: string;
  fallbackName: string;
  source: PetSource;
  avatarFile?: string;
}): PetRecord | null {
  const existingAnimDirs = params.animationDirs
    .map((d) => resolve(d))
    .filter((d) => existsSync(d) && statSync(d).isDirectory());
  if (existingAnimDirs.length === 0) return null;

  const availableStems = collectAvailableVideoStems(existingAnimDirs);
  if (availableStems.size === 0) return null;

  let rawCfg: RawDshConfig;
  try {
    rawCfg = parseJsonc<RawDshConfig>(readFileSync(params.configPath, 'utf8'));
  } catch {
    return null;
  }

  const filterExisting = (names: string[]): string[] => names.filter((n) => availableStems.has(n));

  const idle = filterExisting(asStringArray(rawCfg.animations?.idle));
  const clicks = filterExisting(asStringArray(rawCfg.animations?.clicks));
  const drag = filterExisting(asStringArray(rawCfg.animations?.drag));
  const workStatus = parseDshWorkStatus(rawCfg.animations?.events?.workStatus).map(filterExisting);
  const categories = parseDshCategories(rawCfg.animations?.categories, availableStems);
  const rawIdleWeight = rawCfg.animationWeights?.idle;
  const idleWeight =
    typeof rawIdleWeight === 'number' && Number.isFinite(rawIdleWeight) && rawIdleWeight > 0
      ? rawIdleWeight
      : 20;

  // Fallback: if config has no matching idle files on disk, use the first available video
  const resolvedIdle = [...idle];
  if (resolvedIdle.length === 0) {
    const firstStem = availableStems.values().next().value;
    if (firstStem) resolvedIdle.push(firstStem);
  }
  if (resolvedIdle.length === 0) return null;

  const firstPetName =
    Array.isArray(rawCfg.pets) &&
    rawCfg.pets.length > 0 &&
    typeof rawCfg.pets[0]?.name === 'string' &&
    rawCfg.pets[0].name.trim() !== ''
      ? rawCfg.pets[0].name.trim()
      : '';

  const slug = sanitizeSlug(params.slug);
  const dsh: DshPetMeta = {
    animationDirs: existingAnimDirs,
    idle: resolvedIdle,
    clicks,
    drag,
    workStatus,
    categories,
    idleWeight,
    avatarFile: params.avatarFile,
  };

  return {
    id: `${params.source}:dsh-${slug}`,
    slug: `dsh-${slug}`,
    name: firstPetName || params.fallbackName,
    description: 'dsh-pet WebM animation pack',
    format: 'dsh-webm',
    source: params.source,
    rootDir: resolve(params.rootDir),
    removable: params.source === 'managed',
    dsh,
  };
}

/**
 * Discovers one or more dsh-pet packs from a directory.
 * Handles:
 *  - `$DSH_HOME/dsh-pet/` (main-config.jsonc + main-animation/ + pet/*-config.json)
 *  - `dsh-pet` package directory (`assets/config.jsonc` + `assets/webm/`)
 *  - Standalone imported dsh-pet pack directory (`*-config.json(c)` or `config.json(c)` + webm dir)
 */
export function discoverDshPetsInDir(dirPath: string, source: PetSource): PetRecord[] {
  const absDir = resolve(dirPath);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return [];

  const results: PetRecord[] = [];
  const baseName = basename(absDir);

  // Shape A: dsh-pet package root (assets/config.jsonc or nested dsh-pet/assets/config.jsonc)
  for (const relAssets of ['assets', join('dsh-pet', 'assets')]) {
    const pkgConfig = join(absDir, relAssets, 'config.jsonc');
    if (!existsSync(pkgConfig)) continue;
    const avatarRel = ['logo.png', 'avatar.webp', 'avatar.png', 'main-character.png']
      .map((f) => join(relAssets, f))
      .find((rel) => existsSync(join(absDir, rel)));
    const rec = buildDshRecord({
      configPath: pkgConfig,
      rootDir: absDir,
      animationDirs: [join(absDir, relAssets, 'webm'), join(absDir, relAssets, 'mov')],
      slug: baseName,
      fallbackName: baseName === 'dsh-pet' ? 'DSH Pet' : baseName,
      source,
      avatarFile: avatarRel ? avatarRel.replace(/\\/g, '/') : undefined,
    });
    if (rec) {
      results.push(rec);
      break;
    }
  }

  // Shape B: $DSH_HOME/dsh-pet user root (main-config.jsonc + pet/*-config.json)
  const mainConfig = join(absDir, 'main-config.jsonc');
  if (existsSync(mainConfig)) {
    const rec = buildDshRecord({
      configPath: mainConfig,
      rootDir: absDir,
      animationDirs: [
        join(absDir, 'main-animation', 'webm'),
        join(absDir, 'main-animation', 'mov'),
        join(absDir, 'main-animation'),
      ],
      slug: 'main',
      fallbackName: 'DSH Main Pet',
      source,
    });
    if (rec) results.push(rec);
  }

  const petSubDir = join(absDir, 'pet');
  if (existsSync(petSubDir) && statSync(petSubDir).isDirectory()) {
    for (const file of readdirSync(petSubDir)) {
      const m = file.match(/^(.+)-config\.jsonc?$/i);
      if (!m) continue;
      const prefix = m[1]!;
      const animDir = join(petSubDir, `${prefix}-animation`);
      const avatarExt = ['.png', '.webp', '.jpg', '.jpeg', '.svg'].find((e) =>
        existsSync(join(petSubDir, `${prefix}-avatar${e}`)),
      );
      const rec = buildDshRecord({
        configPath: join(petSubDir, file),
        rootDir: absDir,
        animationDirs: [animDir, join(animDir, 'webm'), join(animDir, 'mov')],
        slug: prefix,
        fallbackName: prefix,
        source,
        avatarFile: avatarExt ? `pet/${prefix}-avatar${avatarExt}` : undefined,
      });
      if (rec) results.push(rec);
    }
  }

  // Shape C: Flat single dsh-pet pack directory (config.jsonc or <name>-config.json + webm/ or *-animation/ or flat *.webm)
  if (results.length === 0) {
    const entries = readdirSync(absDir);
    const configFile = entries.find((f) => /^(?:.*-)?config\.jsonc?$/i.test(f));
    if (configFile) {
      const animDirs: string[] = [
        join(absDir, 'webm'),
        join(absDir, 'mov'),
        join(absDir, 'animation'),
      ];
      for (const entry of entries) {
        if (/-animation$/i.test(entry)) {
          animDirs.push(join(absDir, entry));
          animDirs.push(join(absDir, entry, 'webm'));
        }
      }
      animDirs.push(absDir);
      const avatar = entries.find((f) =>
        /^(?:logo|avatar|.*-avatar)\.(png|webp|jpg|jpeg|svg)$/i.test(f),
      );
      const rec = buildDshRecord({
        configPath: join(absDir, configFile),
        rootDir: absDir,
        animationDirs: animDirs,
        slug: baseName,
        fallbackName: baseName,
        source,
        avatarFile: avatar,
      });
      if (rec) results.push(rec);
    }
  }

  return results;
}

function scanSubdirectories(parentDir: string, source: PetSource): PetRecord[] {
  if (!existsSync(parentDir) || !statSync(parentDir).isDirectory()) return [];
  const pets: PetRecord[] = [];
  for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = join(parentDir, entry.name);
    const codex = loadCodexPetDir(full, source);
    if (codex) {
      pets.push(codex);
      continue;
    }
    const dshList = discoverDshPetsInDir(full, source);
    pets.push(...dshList);
  }
  return pets;
}

export interface DiscoverPetsOptions {
  pluginRoot: string;
  dataDir: string;
  config: AppConfig;
  env?: NodeJS.ProcessEnv;
}

export function discoverAllPets(options: DiscoverPetsOptions): PetRecord[] {
  const { pluginRoot, dataDir, config, env = process.env } = options;
  const seen = new Set<string>();
  const pets: PetRecord[] = [];

  const pushUnique = (list: PetRecord[]): void => {
    for (const pet of list) {
      if (seen.has(pet.id)) continue;
      seen.add(pet.id);
      pets.push(pet);
    }
  };

  // 1. Optional built-in pets (if present under assets/default-pet or assets/pets/*)
  const defaultPetDir = join(pluginRoot, 'assets', 'default-pet');
  if (existsSync(defaultPetDir)) {
    const builtIn = loadCodexPetDir(defaultPetDir, 'builtin');
    if (builtIn) pushUnique([builtIn]);
  }
  pushUnique(scanSubdirectories(join(pluginRoot, 'assets', 'pets'), 'builtin'));

  // 2. Managed internal plugin repository (${PLUGIN_DATA}/pets/*)
  pushUnique(scanSubdirectories(managedPetsDir(dataDir), 'managed'));

  // 3. Optional read-only Codex Pets directory (~/.codex/pets/*)
  if (config.discoverCodexDir) {
    pushUnique(scanSubdirectories(codexPetsDir(env), 'codex-dir'));
  }

  // 4. Optional read-only dsh-pet directories (~/.dsh/dsh-pet + customDshPaths)
  if (config.discoverDshDir) {
    pushUnique(discoverDshPetsInDir(dshPetDir(env), 'dsh-dir'));
    for (const custom of config.customDshPaths) {
      pushUnique(discoverDshPetsInDir(custom, 'dsh-dir'));
    }
  }

  return pets;
}

export function resolveActivePet(pets: PetRecord[], activePetId: string): PetRecord | null {
  if (pets.length === 0) return null;
  if (activePetId) {
    const exact = pets.find((p) => p.id === activePetId || p.slug === activePetId);
    if (exact) return exact;
  }
  return pets[0] ?? null;
}

/**
 * Safely resolves an asset file requested by the renderer for a given pet.
 */
export function resolvePetAssetFile(pet: PetRecord, requestedPath: string): string | null {
  const cleanRel = requestedPath.replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('\0')) return null;

  if (pet.codex) {
    const candidate = resolve(pet.rootDir, cleanRel);
    if (!isInsideDir(pet.rootDir, candidate)) return null;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    return null;
  }

  if (pet.dsh) {
    // Allow avatar path relative to rootDir
    if (pet.dsh.avatarFile && cleanRel === pet.dsh.avatarFile.replace(/\\/g, '/')) {
      const candidate = resolve(pet.rootDir, cleanRel);
      if (isInsideDir(pet.rootDir, candidate) && existsSync(candidate)) return candidate;
    }

    // Animation file lookup across animationDirs (supports anim/<name>.webm or <name>.webm)
    const animName = cleanRel.replace(/^anim\//, '');
    const ext = extname(animName).toLowerCase();
    if (ext !== '.webm' && ext !== '.mov') return null;
    const stem = animName.slice(0, -ext.length);
    const tryExts = ext === '.mov' ? ['.mov', '.webm'] : ['.webm', '.mov'];

    for (const tryExt of tryExts) {
      for (const dir of pet.dsh.animationDirs) {
        const candidate = resolve(dir, `${stem}${tryExt}`);
        if (!isInsideDir(dir, candidate)) continue;
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return candidate;
        }
      }
    }
  }

  return null;
}

function importSingleSpritesheet(
  petsRoot: string,
  filePath: string,
  preferredName?: string,
): PetRecord {
  const dims = readImageDimensions(filePath);
  if (!dims) {
    throw new Error('图片格式无效，请提供合法的 PNG 或 WebP 精灵图');
  }
  const version: 1 | 2 = Math.round(dims.height / 208) >= 11 ? 2 : 1;
  const stem = preferredName || basename(filePath, extname(filePath));
  const slug = uniqueSlug(petsRoot, stem);
  const destDir = join(petsRoot, slug);
  mkdirSync(destDir, { recursive: true });
  const targetImage = `spritesheet.${dims.format}`;
  cpSync(filePath, join(destDir, targetImage));
  writeFileSync(
    join(destDir, 'pet.json'),
    JSON.stringify(
      {
        id: slug,
        displayName: stem,
        description: `Imported Codex v${version} spritesheet`,
        spriteVersionNumber: version,
        spritesheetPath: targetImage,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  const loaded = loadCodexPetDir(destDir, 'managed');
  if (!loaded) {
    rmSync(destDir, { recursive: true, force: true });
    throw new Error('导入精灵图后校验失败');
  }
  return loaded;
}

function importZipArchive(petsRoot: string, zipPath: string): PetRecord {
  const raw = readFileSync(zipPath);
  const files = unzipSync(new Uint8Array(raw));
  const entries = Object.entries(files).filter(([name]) => !name.endsWith('/'));
  if (entries.length === 0) throw new Error('压缩包为空');
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`压缩包文件数量超过上限 (${MAX_ZIP_ENTRIES})`);
  }

  let totalBytes = 0;
  for (const [name, data] of entries) {
    totalBytes += data.byteLength;
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('压缩包解压后体积超过 150 MiB 上限');
    }
    const normalized = normalize(name).replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      normalized.startsWith('..') ||
      normalized.includes('/../') ||
      /^[a-zA-Z]:/.test(normalized)
    ) {
      throw new Error(`压缩包包含非法路径: ${name}`);
    }
  }

  // Strip a single common top-level directory if every file shares it
  const splitPaths = entries.map(([name]) => name.replace(/\\/g, '/').split('/').filter(Boolean));
  const firstSeg = splitPaths[0]?.[0];
  const hasSingleRoot =
    Boolean(firstSeg) && splitPaths.every((parts) => parts.length > 1 && parts[0] === firstSeg);

  const baseName = hasSingleRoot ? firstSeg! : basename(zipPath, extname(zipPath));
  const slug = uniqueSlug(petsRoot, baseName);
  const destDir = join(petsRoot, slug);
  mkdirSync(destDir, { recursive: true });

  try {
    for (let i = 0; i < entries.length; i += 1) {
      const parts = hasSingleRoot ? splitPaths[i]!.slice(1) : splitPaths[i]!;
      if (parts.length === 0) continue;
      const outPath = resolve(destDir, ...parts);
      if (!isInsideDir(destDir, outPath)) {
        throw new Error('检测到越界路径，已中止解压');
      }
      mkdirSync(resolve(outPath, '..'), { recursive: true });
      writeFileSync(outPath, entries[i]![1]);
    }

    const codex = loadCodexPetDir(destDir, 'managed');
    if (codex) return codex;
    const dsh = discoverDshPetsInDir(destDir, 'managed');
    if (dsh.length > 0) return dsh[0]!;
    throw new Error('压缩包中未识别到有效的 Codex Pets 或 dsh-pet 素材结构');
  } catch (err) {
    rmSync(destDir, { recursive: true, force: true });
    throw err;
  }
}

export function importPetFromPath(dataDir: string, inputPath: string): PetRecord {
  const absInput = resolve(inputPath);
  if (!existsSync(absInput)) {
    throw new Error(`路径不存在: ${absInput}`);
  }
  const petsRoot = managedPetsDir(dataDir);
  mkdirSync(petsRoot, { recursive: true });

  const stat = statSync(absInput);
  if (stat.isFile()) {
    const ext = extname(absInput).toLowerCase();
    if (ext === '.zip') {
      return importZipArchive(petsRoot, absInput);
    }
    if (ext === '.webp' || ext === '.png') {
      return importSingleSpritesheet(petsRoot, absInput);
    }
    throw new Error(`不支持的文件类型: ${ext}（支持文件夹、.zip、.webp、.png）`);
  }

  if (stat.isDirectory()) {
    // Verify before copying
    const previewCodex = loadCodexPetDir(absInput, 'managed');
    const previewDsh = previewCodex ? [] : discoverDshPetsInDir(absInput, 'managed');
    if (!previewCodex && previewDsh.length === 0) {
      throw new Error(
        '该文件夹未包含合法的 Codex Pets（pet.json + spritesheet.webp/png）或 dsh-pet（config.jsonc + *.webm）素材',
      );
    }

    const preferredName = previewCodex?.slug ?? basename(absInput);
    const slug = uniqueSlug(petsRoot, preferredName);
    const destDir = join(petsRoot, slug);
    cpSync(absInput, destDir, { recursive: true });

    const loadedCodex = loadCodexPetDir(destDir, 'managed');
    if (loadedCodex) return loadedCodex;
    const loadedDsh = discoverDshPetsInDir(destDir, 'managed');
    if (loadedDsh.length > 0) return loadedDsh[0]!;

    rmSync(destDir, { recursive: true, force: true });
    throw new Error('导入后校验失败');
  }

  throw new Error('不支持的路径类型');
}

export function deleteManagedPet(dataDir: string, pet: PetRecord): boolean {
  if (!pet.removable || pet.source !== 'managed') {
    throw new Error('只允许删除插件自有目录中的宠物，外部目录为只读');
  }
  const petsRoot = managedPetsDir(dataDir);
  if (!isInsideDir(petsRoot, pet.rootDir)) {
    throw new Error('目标路径不在插件托管目录内，已拒绝删除');
  }
  if (!existsSync(pet.rootDir)) return false;
  rmSync(pet.rootDir, { recursive: true, force: true });
  return true;
}
