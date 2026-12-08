import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_APP_ICON, isAppIconId } from './app-icons.ts';
import { isAppLanguage } from './i18n.ts';
import { parseJsonc } from './jsonc.ts';
import { writePrivateJson } from './paths.ts';
import type { AppConfig, GallerySortMode, GallerySourceId, WindowPosition } from './types.ts';

export const LEGACY_GALLERY_INDEX_URL =
  'https://raw.githubusercontent.com/legeling/awesome-codex-pet/main/pets.json';

export const DEFAULT_GALLERY_INDEX_URL =
  'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json';

export const DEFAULT_CONFIG: AppConfig = {
  activePetId: '',
  appIcon: DEFAULT_APP_ICON,
  language: 'auto',
  scale: 1,
  opacity: 1,
  alwaysOnTop: true,
  lockPosition: false,
  visible: true,
  showTrayIcon: true,
  showBubble: true,
  autoHideDoneBubble: false,
  dismissDoneOnHostFocus: true,
  cursorLook: true,
  dshRandomAnimations: true,
  bubbleDurationMs: 12_000,
  position: null,
  discoverCodexDir: true,
  discoverDshDir: true,
  customDshPaths: [],
  galleryEnabled: true,
  gallerySource: 'codexpet',
  gallerySort: 'newest',
  galleryIndexUrl: DEFAULT_GALLERY_INDEX_URL,
};

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function sanitizePosition(raw: unknown): WindowPosition | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as {
    x?: unknown;
    y?: unknown;
    anchor?: unknown;
    petOffsetX?: unknown;
    bubblePlacement?: unknown;
  };
  if (typeof obj.x !== 'number' || typeof obj.y !== 'number') return null;
  if (!Number.isFinite(obj.x) || !Number.isFinite(obj.y)) return null;
  const pos: WindowPosition = { x: Math.round(obj.x), y: Math.round(obj.y) };
  if (obj.anchor === 'center') {
    pos.anchor = 'center';
  }
  if (typeof obj.petOffsetX === 'number' && Number.isFinite(obj.petOffsetX)) {
    const clampedOffset = Math.round(clamp(obj.petOffsetX, -240, 240));
    if (clampedOffset !== 0) {
      pos.petOffsetX = clampedOffset;
    }
  }
  if (obj.bubblePlacement === 'top' || obj.bubblePlacement === 'bottom') {
    pos.bubblePlacement = obj.bubblePlacement;
  }
  return pos;
}

function sanitizeGallerySource(raw: unknown, fallback: GallerySourceId): GallerySourceId {
  return raw === 'codexpet' || raw === 'codex-pets' ? raw : fallback;
}

function sanitizeGallerySort(raw: unknown, fallback: GallerySortMode): GallerySortMode {
  return raw === 'popular' || raw === 'newest' || raw === 'name' ? raw : fallback;
}

export function sanitizeConfig(raw: unknown, base: AppConfig = DEFAULT_CONFIG): AppConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const scale =
    typeof input.scale === 'number' && Number.isFinite(input.scale)
      ? clamp(Number(input.scale.toFixed(2)), 0.5, 2.0)
      : base.scale;
  const opacity =
    typeof input.opacity === 'number' && Number.isFinite(input.opacity)
      ? clamp(Number(input.opacity.toFixed(2)), 0.3, 1.0)
      : base.opacity;
  const bubbleDurationMs =
    typeof input.bubbleDurationMs === 'number' && Number.isFinite(input.bubbleDurationMs)
      ? clamp(Math.round(input.bubbleDurationMs), 3_000, 60_000)
      : base.bubbleDurationMs;

  const customDshPaths = Array.isArray(input.customDshPaths)
    ? input.customDshPaths
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map((item) => item.trim())
    : base.customDshPaths;

  const rawGalleryUrl =
    typeof input.galleryIndexUrl === 'string' && /^https?:\/\//i.test(input.galleryIndexUrl.trim())
      ? input.galleryIndexUrl.trim()
      : base.galleryIndexUrl;
  const galleryIndexUrl =
    rawGalleryUrl === LEGACY_GALLERY_INDEX_URL ? DEFAULT_GALLERY_INDEX_URL : rawGalleryUrl;

  return {
    activePetId:
      typeof input.activePetId === 'string' && input.activePetId.trim() !== ''
        ? input.activePetId.trim()
        : base.activePetId,
    appIcon: isAppIconId(input.appIcon) ? input.appIcon : base.appIcon,
    language: isAppLanguage(input.language) ? input.language : base.language,
    scale,
    opacity,
    alwaysOnTop: typeof input.alwaysOnTop === 'boolean' ? input.alwaysOnTop : base.alwaysOnTop,
    lockPosition: typeof input.lockPosition === 'boolean' ? input.lockPosition : base.lockPosition,
    visible: typeof input.visible === 'boolean' ? input.visible : base.visible,
    showTrayIcon: typeof input.showTrayIcon === 'boolean' ? input.showTrayIcon : base.showTrayIcon,
    showBubble: typeof input.showBubble === 'boolean' ? input.showBubble : base.showBubble,
    autoHideDoneBubble:
      typeof input.autoHideDoneBubble === 'boolean'
        ? input.autoHideDoneBubble
        : base.autoHideDoneBubble,
    dismissDoneOnHostFocus:
      typeof input.dismissDoneOnHostFocus === 'boolean'
        ? input.dismissDoneOnHostFocus
        : base.dismissDoneOnHostFocus,
    cursorLook: typeof input.cursorLook === 'boolean' ? input.cursorLook : base.cursorLook,
    dshRandomAnimations:
      typeof input.dshRandomAnimations === 'boolean'
        ? input.dshRandomAnimations
        : base.dshRandomAnimations,
    bubbleDurationMs,
    position:
      input.position === null
        ? null
        : input.position !== undefined
          ? sanitizePosition(input.position)
          : base.position,
    discoverCodexDir:
      typeof input.discoverCodexDir === 'boolean' ? input.discoverCodexDir : base.discoverCodexDir,
    discoverDshDir:
      typeof input.discoverDshDir === 'boolean' ? input.discoverDshDir : base.discoverDshDir,
    customDshPaths,
    galleryEnabled:
      typeof input.galleryEnabled === 'boolean' ? input.galleryEnabled : base.galleryEnabled,
    gallerySource: sanitizeGallerySource(input.gallerySource, base.gallerySource),
    gallerySort: sanitizeGallerySort(input.gallerySort, base.gallerySort),
    galleryIndexUrl,
  };
}

export function configFilePath(dataDir: string): string {
  return join(dataDir, 'config.json');
}

export function loadConfig(dataDir: string): AppConfig {
  const file = configFilePath(dataDir);
  if (!existsSync(file)) return { ...DEFAULT_CONFIG };
  try {
    const raw = parseJsonc<Record<string, unknown>>(readFileSync(file, 'utf8'));
    return sanitizeConfig(raw, DEFAULT_CONFIG);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(dataDir: string, patch: Partial<AppConfig>): AppConfig {
  const current = loadConfig(dataDir);
  const next = sanitizeConfig({ ...current, ...patch }, current);
  writePrivateJson(configFilePath(dataDir), next);
  return next;
}
