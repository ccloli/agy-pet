import type { AppIconId } from './types.ts';

export interface AppIconMeta {
  id: AppIconId;
  /** Path relative to plugin root written to `plugin.json`'s `logo` field */
  pluginLogoRel: string;
  /** Path relative to `dist/renderer/` for Manager UI `<img>` and `<link rel="icon">` */
  rendererSrc: string;
  /** MIME type for `<link rel="icon">` */
  mimeType: 'image/png' | 'image/svg+xml';
  /** Path relative to plugin root for Electron window/taskbar icon (PNG) */
  windowIconRel: string;
  /** Path relative to plugin root for Electron system tray icon (64px PNG) */
  trayIconRel: string;
  /** Whether the icon artwork derives from @ZipZipPipe's Gemini character design */
  usesGeminiDesign: boolean;
}

export const DEFAULT_APP_ICON: AppIconId = 'hug-float';

export const APP_ICON_LIST: readonly AppIconMeta[] = [
  {
    id: 'hug-float',
    pluginLogoRel: 'assets/icons/hug-float.png',
    rendererSrc: './icons/hug-float.png',
    mimeType: 'image/png',
    windowIconRel: 'assets/icons/hug-float.png',
    trayIconRel: 'assets/icons/hug-float-tray.png',
    usesGeminiDesign: true,
  },
  {
    id: 'peek-arch',
    pluginLogoRel: 'assets/icons/peek-arch.png',
    rendererSrc: './icons/peek-arch.png',
    mimeType: 'image/png',
    windowIconRel: 'assets/icons/peek-arch.png',
    trayIconRel: 'assets/icons/peek-arch-tray.png',
    usesGeminiDesign: true,
  },
  {
    id: 'cosmic-squircle',
    pluginLogoRel: 'assets/icons/cosmic-squircle.png',
    rendererSrc: './icons/cosmic-squircle.png',
    mimeType: 'image/png',
    windowIconRel: 'assets/icons/cosmic-squircle.png',
    trayIconRel: 'assets/icons/cosmic-squircle-tray.png',
    usesGeminiDesign: true,
  },
  {
    id: 'classic-svg',
    pluginLogoRel: 'assets/logo.svg',
    rendererSrc: './logo.svg',
    mimeType: 'image/svg+xml',
    windowIconRel: 'assets/icon.png',
    trayIconRel: 'assets/tray-icon.png',
    usesGeminiDesign: false,
  },
] as const;

const APP_ICON_MAP = new Map<AppIconId, AppIconMeta>(APP_ICON_LIST.map((item) => [item.id, item]));

export function isAppIconId(value: unknown): value is AppIconId {
  return typeof value === 'string' && APP_ICON_MAP.has(value as AppIconId);
}

export function getAppIconMeta(id: unknown): AppIconMeta {
  if (isAppIconId(id)) {
    return APP_ICON_MAP.get(id)!;
  }
  return APP_ICON_MAP.get(DEFAULT_APP_ICON)!;
}
