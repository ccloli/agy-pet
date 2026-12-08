import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  session,
  shell,
  Tray,
  type MenuItemConstructorOptions,
  type NativeImage,
} from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { getAppIconMeta } from '../core/app-icons.ts';
import { resolveLocale, t } from '../core/i18n.ts';
import { appendLog } from '../core/logger.ts';
import { buildElectronProxyConfig } from '../core/proxy-fetch.ts';
import type { AppIconId, DaemonSnapshot, Locale } from '../core/types.ts';
import {
  focusAntigravityWindow,
  startHostForegroundWatcher,
  type HostForegroundState,
  type HostForegroundWatcher,
} from '../daemon/window-focus.ts';
import type { BubbleDragState, BubbleMetrics, LayoutHint } from './preload.ts';

// Suppress Electron's blocking native Error MessageBox for non-fatal main-process exceptions;
// record full diagnostics to the plugin log file instead.
process.on('uncaughtException', (err) => {
  appendLog('electron', 'ERROR', `uncaughtException: ${err?.stack || err?.message || String(err)}`);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
  appendLog('electron', 'ERROR', `unhandledRejection: ${msg}`);
});

const DAEMON_URL = process.env.AGY_PET_DAEMON_URL?.trim() || '';
const DAEMON_TOKEN = process.env.AGY_PET_DAEMON_TOKEN?.trim() || '';
const PLUGIN_ROOT = process.env.AGY_PET_PLUGIN_ROOT?.trim() || resolve(__dirname, '..', '..');
const DATA_DIR = process.env.AGY_PET_DATA_DIR?.trim() || join(homedir(), '.agy-pet', 'data');

// Isolate Chromium userData & single-instance lock from generic `%APPDATA%\Electron`
app.setName('agy-pet');
if (process.platform === 'darwin') {
  // Keep floating pet as a lightweight menu-bar accessory on macOS (no generic Electron Dock icon,
  // and allows floating cleanly above full-screen Spaces).
  app.dock?.hide();
}
const userDataDir = join(DATA_DIR, 'electron-user-data');
mkdirSync(userDataDir, { recursive: true });
app.setPath('userData', userDataDir);

const LEGACY_BASE_WIN_W = 300;
const LEGACY_BASE_WIN_H = 380;
const BUBBLE_WIN_W = 324;
const BUBBLE_MIN_H = 140;
const BUBBLE_MAX_H = 500;
const BUBBLE_PAD_V = 52;

let petWin: BrowserWindow | null = null;
let bubbleWin: BrowserWindow | null = null;
let managerWin: BrowserWindow | null = null;
let tray: Tray | null = null;
let latestSnapshot: DaemonSnapshot | null = null;
let sseAbort: AbortController | null = null;
let cursorTimer: ReturnType<typeof setInterval> | null = null;
let hostFocusWatcher: HostForegroundWatcher | null = null;
let hostFocusStopTimer: ReturnType<typeof setTimeout> | null = null;
let latestHostFocus: HostForegroundState = { focused: false, title: '' };
let lastPostedFocusKey = '';
let lastLoggedHostTitle = '';
let isQuitting = false;
let isPetIgnoringMouse = true;
let isBubbleIgnoringMouse = true;
let lastDragActivityTs = 0;
let isApplyingPetBounds = false;
let isApplyingBubbleBounds = false;
let isDragging = false;
let dragStartTs = 0;
let dragWinOffsetX = 0;
let dragWinOffsetY = 0;
let dragWinWidth = 0;
let dragWinHeight = 0;
let lastDragWinX = Number.NaN;
let lastDragWinY = Number.NaN;
let bubbleReady = false;
let bubbleMetrics: BubbleMetrics = { visible: false, height: 0 };
let currentBubblePlacement: LayoutHint['bubblePlacement'] = 'top';
let currentBubbleHeight = 160;
let bubbleDragHidden = false;
let bubbleDragRevealTimer: ReturnType<typeof setTimeout> | null = null;
const DRAG_BUBBLE_FADE_OUT_WAIT_MS = 120;

function applyPetIgnoreMouse(ignore: boolean, syncRenderer = false): void {
  if (!petWin || petWin.isDestroyed()) return;
  if (isPetIgnoringMouse === ignore) return;
  isPetIgnoringMouse = ignore;
  if (ignore) {
    petWin.setIgnoreMouseEvents(true, { forward: true });
  } else {
    petWin.setIgnoreMouseEvents(false);
  }
  if (syncRenderer) {
    petWin.webContents.send('agy:ignore-mouse-sync', ignore);
  }
}

function applyBubbleIgnoreMouse(ignore: boolean, syncRenderer = false): void {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  if (isBubbleIgnoringMouse === ignore) return;
  isBubbleIgnoringMouse = ignore;
  if (ignore) {
    bubbleWin.setIgnoreMouseEvents(true, { forward: true });
  } else {
    bubbleWin.setIgnoreMouseEvents(false);
  }
  if (syncRenderer) {
    bubbleWin.webContents.send('agy:ignore-mouse-sync', ignore);
  }
}

function sendBubbleDragHidden(hidden: boolean, force = false): void {
  if (!force && bubbleDragHidden === hidden) return;
  bubbleDragHidden = hidden;
  if (bubbleWin && !bubbleWin.isDestroyed()) {
    bubbleWin.webContents.send('agy:bubble-drag-state', { hidden } satisfies BubbleDragState);
  }
}

function clearBubbleDragRevealTimer(): void {
  if (bubbleDragRevealTimer) {
    clearTimeout(bubbleDragRevealTimer);
    bubbleDragRevealTimer = null;
  }
}

function scheduleBubbleDragReveal(): void {
  clearBubbleDragRevealTimer();
  if (!bubbleDragHidden) {
    syncBubbleWindow({ forceLayout: true });
    return;
  }

  const run = (): void => {
    bubbleDragRevealTimer = null;
    if (isDragging) return;
    // Reposition bubble & update top/bottom layout while still at opacity: 0, then fade in cleanly
    syncBubbleWindow({ forceLayout: true });
    sendBubbleDragHidden(false);
  };

  const elapsed = Date.now() - dragStartTs;
  const waitMs =
    bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()
      ? Math.max(0, DRAG_BUBBLE_FADE_OUT_WAIT_MS - elapsed)
      : 0;

  if (waitMs > 0) {
    bubbleDragRevealTimer = setTimeout(run, waitMs);
  } else {
    run();
  }
}

function cancelActiveDrag(): void {
  const wasDragging = isDragging;
  isDragging = false;
  lastDragActivityTs = 0;
  if (wasDragging && petWin && !petWin.isDestroyed()) {
    petWin.webContents.send('agy:drag-cancel');
    scheduleBubbleDragReveal();
  }
}

function sendBubbleLayoutHint(placement: LayoutHint['bubblePlacement'], force = false): void {
  if (!force && placement === currentBubblePlacement) {
    return;
  }
  currentBubblePlacement = placement;
  if (bubbleWin && !bubbleWin.isDestroyed()) {
    bubbleWin.webContents.send('agy:layout-hint', {
      bubblePlacement: placement,
      petOffsetX: 0,
      bubbleOffsetX: 0,
    } satisfies LayoutHint);
  }
}

function setPetBoundsSafe(x: number, y: number, width: number, height: number): void {
  if (!petWin || petWin.isDestroyed()) return;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return;
  }
  const rx = Math.round(x);
  const ry = Math.round(y);
  const rw = Math.max(160, Math.round(width));
  const rh = Math.max(100, Math.round(height));
  const cur = petWin.getBounds();
  if (cur.x === rx && cur.y === ry && cur.width === rw && cur.height === rh) {
    return;
  }
  isApplyingPetBounds = true;
  try {
    // Always use setBounds with explicit width/height (never setPosition) to avoid
    // Electron's Windows fractional-DPI +1px window growth bug.
    petWin.setBounds({ x: rx, y: ry, width: rw, height: rh }, false);
  } catch (err) {
    appendLog(
      'electron',
      'WARN',
      `petWin.setBounds(${rx},${ry},${rw},${rh}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    isApplyingPetBounds = false;
  }
}

function setBubbleBoundsSafe(x: number, y: number, width: number, height: number): void {
  if (!bubbleWin || bubbleWin.isDestroyed()) return;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return;
  }
  const rx = Math.round(x);
  const ry = Math.round(y);
  const rw = Math.max(260, Math.round(width));
  const rh = Math.max(BUBBLE_MIN_H, Math.round(height));
  const cur = bubbleWin.getBounds();
  if (cur.x === rx && cur.y === ry && cur.width === rw && cur.height === rh) {
    return;
  }
  isApplyingBubbleBounds = true;
  try {
    bubbleWin.setBounds({ x: rx, y: ry, width: rw, height: rh }, false);
  } catch (err) {
    appendLog(
      'electron',
      'WARN',
      `bubbleWin.setBounds(${rx},${ry},${rw},${rh}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    isApplyingBubbleBounds = false;
  }
}

function hasInstalledPet(snap: DaemonSnapshot | null = latestSnapshot): boolean {
  return Boolean(snap && snap.pets.length > 0);
}

function petWindowDimensions(
  scale: number,
  isDsh: boolean,
  hasPet = true,
): { width: number; height: number } {
  if (!hasPet) {
    return { width: 248, height: 112 };
  }
  const s = Math.min(2, Math.max(0.5, scale || 1));
  return isDsh
    ? {
        width: Math.max(200, Math.round(306 * s)),
        height: Math.max(120, Math.round(192 * s)),
      }
    : {
        width: Math.max(168, Math.round(188 * s)),
        height: Math.max(120, Math.round(198 * s)),
      };
}

function distanceToRect(px: number, py: number, rect: Electron.Rectangle): number {
  const dx = px < rect.x ? rect.x - px : px > rect.x + rect.width ? px - (rect.x + rect.width) : 0;
  const dy =
    py < rect.y ? rect.y - py : py > rect.y + rect.height ? py - (rect.y + rect.height) : 0;
  return Math.hypot(dx, dy);
}

function pickNearestDisplay(px: number, py: number): Electron.Display {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  if (displays.length === 0) return primary;

  const exact = displays.find(
    (d) =>
      px >= d.bounds.x &&
      px < d.bounds.x + d.bounds.width &&
      py >= d.bounds.y &&
      py < d.bounds.y + d.bounds.height,
  );
  if (exact) return exact;

  let best = displays[0]!;
  let bestDist = distanceToRect(px, py, best.workArea);
  for (let i = 1; i < displays.length; i += 1) {
    const candidate = displays[i]!;
    const dist = distanceToRect(px, py, candidate.workArea);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

function isActiveDshPet(snap: DaemonSnapshot | null = latestSnapshot): boolean {
  const activeId = snap?.config.activePetId;
  const activePet = snap?.pets.find((p) => p.id === activeId);
  return activePet?.format === 'dsh-webm';
}

function getPetSafeBounds(
  scale: number,
  isDsh: boolean,
  hasPet = true,
): { halfW: number; topHalfH: number; bottomHalfH: number } {
  if (!hasPet) {
    return { halfW: 112, topHalfH: 38, bottomHalfH: 38 };
  }
  return {
    halfW: Math.round((isDsh ? 76 : 60) * scale) + 8,
    // Account for transparent top headroom inside spritesheets / 16:9 dsh-pet video frames
    // so the pet silhouette can sit flush against the top edge of the work area.
    topHalfH: Math.round((isDsh ? 70 : 78) * scale),
    bottomHalfH: Math.round((isDsh ? 84 : 88) * scale),
  };
}

function getPetCenterFromWindow(
  winX: number,
  winY: number,
  winW: number,
  winH: number,
): { cx: number; cy: number } {
  return {
    cx: winX + winW / 2,
    cy: winY + winH / 2,
  };
}

/**
 * Computes compact pet-only window bounds from the pet's visual center.
 * Because bubbles live in a decoupled window (`bubbleWin`), `petWin` never changes
 * height or internal offset when bubbles flip top/bottom — guaranteeing zero flash on release.
 */
function solvePetWindowBounds(
  desiredCx: number,
  desiredCy: number,
  width: number,
  height: number,
  scale: number,
  isDsh: boolean,
  hasPet: boolean,
  clampToWorkArea: boolean,
): { x: number; y: number; cx: number; cy: number } {
  if (!clampToWorkArea) {
    const rawWinX = Math.round(desiredCx - width / 2);
    const rawWinY = Math.round(desiredCy - height / 2);
    return {
      x: rawWinX,
      y: rawWinY,
      cx: rawWinX + width / 2,
      cy: rawWinY + height / 2,
    };
  }

  const target = pickNearestDisplay(desiredCx, desiredCy);
  const wa = target.workArea;
  const { halfW, topHalfH, bottomHalfH } = getPetSafeBounds(scale, isDsh, hasPet);

  const cx = Math.min(Math.max(desiredCx, wa.x + halfW), wa.x + wa.width - halfW);
  const cy = Math.min(Math.max(desiredCy, wa.y + topHalfH), wa.y + wa.height - bottomHalfH);

  const rawWinX = Math.round(cx - width / 2);
  let winY = Math.round(cy - height / 2);
  if (process.platform === 'darwin') {
    // macOS menu bar clamps negative top overhang aggressively; stay gently tucked right under it
    winY = Math.max(winY, wa.y - 12);
  }

  return {
    x: rawWinX,
    y: winY,
    cx: rawWinX + width / 2,
    cy: winY + height / 2,
  };
}

function solveInitialPetLayout(
  savedPos: {
    x: number;
    y: number;
    anchor?: 'center';
    petOffsetX?: number;
    bubblePlacement?: 'top' | 'bottom';
  } | null,
  width: number,
  height: number,
  scale: number,
  isDsh: boolean,
  hasPet: boolean,
): { x: number; y: number; cx: number; cy: number } {
  const { halfW, bottomHalfH } = getPetSafeBounds(scale, isDsh, hasPet);
  if (!savedPos || !Number.isFinite(savedPos.x) || !Number.isFinite(savedPos.y)) {
    const wa = screen.getPrimaryDisplay().workArea;
    const defaultCx = wa.x + wa.width - halfW - 4;
    const defaultCy = wa.y + wa.height - bottomHalfH - 4;
    return solvePetWindowBounds(defaultCx, defaultCy, width, height, scale, isDsh, hasPet, true);
  }

  if (savedPos.anchor === 'center') {
    return solvePetWindowBounds(savedPos.x, savedPos.y, width, height, scale, isDsh, hasPet, true);
  }

  // Seamless migration from legacy single-window saved coordinates (300x380 top-left)
  const s = Math.min(2, Math.max(0.5, scale || 1));
  const legacyW = Math.max(280, Math.round(LEGACY_BASE_WIN_W * Math.max(0.95, s)));
  const legacyH = Math.max(340, Math.round(LEGACY_BASE_WIN_H * Math.max(0.9, s)));
  const legacyOffsetX =
    typeof savedPos.petOffsetX === 'number' && Number.isFinite(savedPos.petOffsetX)
      ? savedPos.petOffsetX
      : 0;
  const legacyHalfPetH = Math.round((isDsh ? 88 : 91) * s);
  const desiredCx = savedPos.x + legacyW / 2 + legacyOffsetX;
  const desiredCy =
    savedPos.bubblePlacement === 'bottom'
      ? savedPos.y + 4 + legacyHalfPetH
      : savedPos.y + legacyH - 10 - legacyHalfPetH;
  return solvePetWindowBounds(desiredCx, desiredCy, width, height, scale, isDsh, hasPet, true);
}

function computeBubbleLayout(): {
  bubbleX: number;
  bubbleY: number;
  bubbleW: number;
  bubbleH: number;
  placement: LayoutHint['bubblePlacement'];
} | null {
  if (!petWin || petWin.isDestroyed()) return null;
  const scale = latestSnapshot?.config.scale ?? 1;
  const isDsh = isActiveDshPet();
  const hasPet = hasInstalledPet();
  const petBounds = petWin.getBounds();
  const { cx, cy } = getPetCenterFromWindow(
    petBounds.x,
    petBounds.y,
    petBounds.width,
    petBounds.height,
  );
  const target = pickNearestDisplay(cx, cy);
  const wa = target.workArea;
  const { topHalfH, bottomHalfH } = getPetSafeBounds(scale, isDsh, hasPet);

  const bubbleW = BUBBLE_WIN_W;
  const bubbleH = Math.max(
    BUBBLE_MIN_H,
    Math.min(BUBBLE_MAX_H, Math.ceil(bubbleMetrics.height) + BUBBLE_PAD_V),
  );

  const spaceAbove = cy - topHalfH - wa.y;
  const spaceBelow = wa.y + wa.height - (cy + bottomHalfH);
  // Visible headroom needed above the pet excludes the transparent bottom shadow bleed (~20px)
  const neededAbove = Math.max(96, bubbleH - 20);
  const placement: LayoutHint['bubblePlacement'] =
    spaceAbove >= neededAbove ? 'top' : spaceBelow > spaceAbove ? 'bottom' : 'top';

  const bubbleX =
    bubbleW >= wa.width
      ? wa.x
      : Math.round(Math.min(Math.max(cx - bubbleW / 2, wa.x), wa.x + wa.width - bubbleW));
  // Offset by transparent shadow padding (26px bottom in top mode, 20px top in bottom mode)
  // so the visible bubble card sits ~6px from the pet while its full soft drop-shadow never clips
  const rawBubbleY =
    placement === 'bottom'
      ? Math.round(cy + bottomHalfH - 14)
      : Math.round(cy - topHalfH - bubbleH + 20);
  const bubbleY =
    bubbleH >= wa.height
      ? wa.y
      : Math.round(Math.min(Math.max(rawBubbleY, wa.y), wa.y + wa.height - bubbleH));

  return { bubbleX, bubbleY, bubbleW, bubbleH, placement };
}

function syncBubbleWindow(options: { forceLayout?: boolean } = {}): void {
  if (!bubbleWin || bubbleWin.isDestroyed() || !petWin || petWin.isDestroyed()) return;

  // Let bubble renderer drive showBubble fade-out via bubbleMetrics.visible, while config.visible
  // immediately hides both windows together when the user hides the entire pet.
  const shouldShow = Boolean(
    latestSnapshot?.config.visible !== false && bubbleMetrics.visible && bubbleReady,
  );

  if (!shouldShow) {
    clearBubbleDragRevealTimer();
    if (bubbleWin.isVisible()) {
      bubbleWin.hide();
    }
    applyBubbleIgnoreMouse(true, true);
    if (!isDragging) {
      sendBubbleDragHidden(false);
    }
    // Keep top/bottom placement fresh while idle so the next bubble enters from the right side
    if (options.forceLayout) {
      const idleLayout = computeBubbleLayout();
      if (idleLayout) {
        sendBubbleLayoutHint(idleLayout.placement, true);
      }
    }
    return;
  }

  // Never move or show bubbleWin while dragging or waiting for drag fade-out to settle;
  // keeping the OS window alive at opacity: 0 avoids Windows DWM showInactive() flash.
  if (isDragging || bubbleDragRevealTimer !== null) {
    applyBubbleIgnoreMouse(true, true);
    return;
  }

  const layout = computeBubbleLayout();
  if (!layout) return;
  currentBubbleHeight = layout.bubbleH;

  sendBubbleLayoutHint(layout.placement, Boolean(options.forceLayout));
  setBubbleBoundsSafe(layout.bubbleX, layout.bubbleY, layout.bubbleW, layout.bubbleH);

  if (!bubbleWin.isVisible()) {
    bubbleWin.showInactive();
  }
}

async function daemonRequest<T>(path: string, init: RequestInit = {}): Promise<T | null> {
  if (!DAEMON_URL || !DAEMON_TOKEN) return null;
  try {
    const headers = new Headers(init.headers);
    headers.set('x-agy-pet-token', DAEMON_TOKEN);
    if (init.body && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const resp = await fetch(`${DAEMON_URL}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

function getCurrentLocale(): Locale {
  return resolveLocale(latestSnapshot?.config.language, app.getLocale());
}

function buildMenuTemplate(): MenuItemConstructorOptions[] {
  const cfg = latestSnapshot?.config;
  const pets = latestSnapshot?.pets ?? [];
  const activeId = cfg?.activePetId ?? '';
  const locale = getCurrentLocale();

  const petSubmenu: MenuItemConstructorOptions[] =
    pets.length > 0
      ? pets.map((pet) => ({
          label: `${pet.name} (${pet.format})`,
          type: 'radio',
          checked: pet.id === activeId,
          click: () => {
            void daemonRequest('/api/pets/select', {
              method: 'POST',
              body: JSON.stringify({ petId: pet.id }),
            });
          },
        }))
      : [{ label: t(locale, 'menu.noPets'), enabled: false }];

  const scales = [0.75, 1, 1.25, 1.5];

  return [
    {
      label: cfg?.visible === false ? t(locale, 'menu.showPet') : t(locale, 'menu.hidePet'),
      click: () => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ visible: cfg?.visible === false }),
        });
      },
    },
    {
      label: t(locale, 'menu.switchPet'),
      submenu: petSubmenu,
    },
    {
      label: t(locale, 'menu.scale'),
      submenu: scales.map((s) => ({
        label: `${Math.round(s * 100)}%`,
        type: 'radio' as const,
        checked: Math.abs((cfg?.scale ?? 1) - s) < 0.05,
        click: () => {
          void daemonRequest('/api/config', {
            method: 'PATCH',
            body: JSON.stringify({ scale: s }),
          });
        },
      })),
    },
    { type: 'separator' },
    {
      label: t(locale, 'menu.alwaysOnTop'),
      type: 'checkbox',
      checked: cfg?.alwaysOnTop ?? true,
      click: (item) => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ alwaysOnTop: item.checked }),
        });
      },
    },
    {
      label: t(locale, 'menu.lockPosition'),
      type: 'checkbox',
      checked: cfg?.lockPosition ?? false,
      click: (item) => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ lockPosition: item.checked }),
        });
      },
    },
    {
      label: t(locale, 'menu.showBubble'),
      type: 'checkbox',
      checked: cfg?.showBubble ?? true,
      click: (item) => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ showBubble: item.checked }),
        });
      },
    },
    {
      label: t(locale, 'menu.showTray'),
      type: 'checkbox',
      checked: cfg?.showTrayIcon ?? true,
      click: (item) => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ showTrayIcon: item.checked }),
        });
      },
    },
    {
      label: t(locale, 'menu.dshRandom'),
      type: 'checkbox',
      checked: cfg?.dshRandomAnimations ?? true,
      click: (item) => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ dshRandomAnimations: item.checked }),
        });
      },
    },
    {
      label: t(locale, 'menu.autoHideDone'),
      type: 'checkbox',
      checked: cfg?.autoHideDoneBubble ?? false,
      click: (item) => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ autoHideDoneBubble: item.checked }),
        });
      },
    },
    {
      label: t(locale, 'menu.cursorLook'),
      type: 'checkbox',
      checked: cfg?.cursorLook ?? true,
      click: (item) => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ cursorLook: item.checked }),
        });
      },
    },
    { type: 'separator' },
    {
      label: t(locale, 'menu.focusHost'),
      click: () => {
        void focusAntigravityWindow();
      },
    },
    {
      label: t(locale, 'menu.openManager'),
      click: () => openManagerWindow(),
    },
    {
      label: t(locale, 'menu.openPetsDir'),
      click: () => {
        const dir = latestSnapshot?.petsDir;
        if (dir) {
          mkdirSync(dir, { recursive: true });
          void shell.openPath(dir);
        }
      },
    },
    { type: 'separator' },
    {
      label: t(locale, 'menu.quit'),
      click: () => {
        isQuitting = true;
        void daemonRequest('/api/shutdown', { method: 'POST' }).finally(() => {
          app.quit();
        });
      },
    },
  ];
}

function refreshTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
}

function syncTrayIcon(show: boolean): void {
  if (show) {
    if (!tray || tray.isDestroyed()) {
      createTrayIcon();
    } else {
      refreshTrayMenu();
    }
  } else if (tray) {
    if (!tray.isDestroyed()) tray.destroy();
    tray = null;
  }
}

function computeDoneSessionsSignature(snap: DaemonSnapshot | null): string {
  if (!snap) return '';
  return snap.display.sessions
    .filter((s) => s.state === 'done')
    .map((s) => `${s.conversationId}:${s.title}:${s.workspaceName}`)
    .sort()
    .join('|');
}

function stopHostFocusWatcher(): void {
  if (hostFocusStopTimer) {
    clearTimeout(hostFocusStopTimer);
    hostFocusStopTimer = null;
  }
  if (hostFocusWatcher) {
    hostFocusWatcher.stop();
    hostFocusWatcher = null;
  }
  latestHostFocus = { focused: false, title: '' };
  lastPostedFocusKey = '';
}

function maybeReportHostFocus(snap: DaemonSnapshot | null): void {
  if (!snap?.config.dismissDoneOnHostFocus) return;
  if (!latestHostFocus.focused || !latestHostFocus.title) return;
  const doneSig = computeDoneSessionsSignature(snap);
  if (!doneSig) return;
  const postKey = `${latestHostFocus.title}||${doneSig}`;
  if (postKey === lastPostedFocusKey) return;
  lastPostedFocusKey = postKey;
  void daemonRequest('/api/host-focus', {
    method: 'POST',
    body: JSON.stringify({ focused: true, title: latestHostFocus.title }),
  });
}

function syncHostFocusWatcher(snap: DaemonSnapshot | null): void {
  const enabled = Boolean(snap?.config.dismissDoneOnHostFocus);
  const hasDone = Boolean(computeDoneSessionsSignature(snap));

  if (!enabled) {
    stopHostFocusWatcher();
    return;
  }

  if (!hasDone) {
    lastPostedFocusKey = '';
    if (hostFocusWatcher && !hostFocusStopTimer) {
      hostFocusStopTimer = setTimeout(() => {
        hostFocusStopTimer = null;
        if (!computeDoneSessionsSignature(latestSnapshot)) {
          stopHostFocusWatcher();
        }
      }, 15_000);
    }
    return;
  }

  if (hostFocusStopTimer) {
    clearTimeout(hostFocusStopTimer);
    hostFocusStopTimer = null;
  }

  if (!hostFocusWatcher) {
    hostFocusWatcher = startHostForegroundWatcher({
      pollMs: 600,
      onChange: (state) => {
        latestHostFocus = state;
        if (!state.focused) {
          lastPostedFocusKey = '';
          return;
        }
        if (state.title && state.title !== lastLoggedHostTitle) {
          lastLoggedHostTitle = state.title;
          appendLog('electron', 'INFO', `Host foreground title: ${state.title}`);
        }
        maybeReportHostFocus(latestSnapshot);
      },
      onError: (msg) => {
        appendLog('electron', 'WARN', `Host foreground watcher error: ${msg}`);
      },
    });
  } else {
    maybeReportHostFocus(snap);
  }
}

function applySnapshotToWindows(snap: DaemonSnapshot): void {
  const prevScale = latestSnapshot?.config.scale;
  const prevAlwaysOnTop = latestSnapshot?.config.alwaysOnTop;
  const prevAppIcon = latestSnapshot?.config.appIcon;
  const prevIsDsh = isActiveDshPet(latestSnapshot);
  const prevHasPet = hasInstalledPet(latestSnapshot);
  latestSnapshot = snap;
  syncTrayIcon(snap.config.showTrayIcon ?? true);
  if (prevAppIcon !== undefined && prevAppIcon !== snap.config.appIcon) {
    applyAppIconToChrome(snap.config.appIcon);
  }
  syncHostFocusWatcher(snap);
  if (managerWin && !managerWin.isDestroyed()) {
    managerWin.setTitle(t(getCurrentLocale(), 'app.managerTitle'));
  }

  if (!petWin || petWin.isDestroyed()) return;

  const topLevel = process.platform === 'darwin' ? 'floating' : 'screen-saver';
  if (prevAlwaysOnTop !== snap.config.alwaysOnTop) {
    petWin.setAlwaysOnTop(snap.config.alwaysOnTop, topLevel);
    if (bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.setAlwaysOnTop(snap.config.alwaysOnTop, topLevel);
    }
  }
  if (snap.config.visible) {
    if (!petWin.isVisible()) petWin.showInactive();
  } else if (petWin.isVisible()) {
    petWin.hide();
  }

  const nextIsDsh = isActiveDshPet(snap);
  const nextHasPet = hasInstalledPet(snap);
  const scaleChanged = prevScale !== undefined && Math.abs(prevScale - snap.config.scale) > 0.01;
  const shapeChanged =
    prevScale !== undefined && (prevIsDsh !== nextIsDsh || prevHasPet !== nextHasPet);

  if (scaleChanged || shapeChanged) {
    const bounds = petWin.getBounds();
    const petCenter = getPetCenterFromWindow(bounds.x, bounds.y, bounds.width, bounds.height);
    const { width, height } = petWindowDimensions(snap.config.scale, nextIsDsh, nextHasPet);
    const solved = solvePetWindowBounds(
      petCenter.cx,
      petCenter.cy,
      width,
      height,
      snap.config.scale,
      nextIsDsh,
      nextHasPet,
      true,
    );
    setPetBoundsSafe(solved.x, solved.y, width, height);
  }

  syncBubbleWindow();
}

function startDaemonSseLoop(): void {
  if (!DAEMON_URL || !DAEMON_TOKEN) return;

  const connect = async (): Promise<void> => {
    while (!isQuitting) {
      sseAbort = new AbortController();
      try {
        const resp = await fetch(`${DAEMON_URL}/api/events`, {
          headers: { 'x-agy-pet-token': DAEMON_TOKEN },
          signal: sseAbort.signal,
        });
        if (!resp.ok || !resp.body) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let eventName = 'message';
        let dataLines: string[] = [];

        while (!isQuitting) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (line === '') {
              if (dataLines.length > 0) {
                const raw = dataLines.join('\n');
                try {
                  const parsed = JSON.parse(raw) as unknown;
                  if (eventName === 'snapshot') {
                    applySnapshotToWindows(parsed as DaemonSnapshot);
                  } else if (
                    eventName === 'action' &&
                    (parsed as { type?: string }).type === 'open-manager'
                  ) {
                    openManagerWindow();
                  }
                } catch {
                  // ignore malformed event
                }
              }
              eventName = 'message';
              dataLines = [];
              continue;
            }
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
        }
      } catch {
        // retry after short backoff
      }
      if (!isQuitting) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  };

  void connect();
}

function createPetWindow(initial: DaemonSnapshot | null): void {
  const scale = initial?.config.scale ?? 1;
  const isDsh = isActiveDshPet(initial);
  const hasPet = hasInstalledPet(initial);
  const { width, height } = petWindowDimensions(scale, isDsh, hasPet);
  const pos = solveInitialPetLayout(
    initial?.config.position ?? null,
    width,
    height,
    scale,
    isDsh,
    hasPet,
  );

  petWin = new BrowserWindow({
    x: pos.x,
    y: pos.y,
    width,
    height,
    useContentSize: true,
    icon: loadAppIcon(),
    transparent: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: initial?.config.alwaysOnTop ?? true,
    focusable: true,
    show: false,
    webPreferences: {
      preload: resolve(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (initial?.config.alwaysOnTop !== false) {
    petWin.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver');
  }
  if (process.platform !== 'win32') {
    petWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  petWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  petWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    appendLog('electron', 'ERROR', `petWin did-fail-load (${code}): ${desc} [${url}]`);
  });
  petWin.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) appendLog('electron:pet', level >= 3 ? 'ERROR' : 'WARN', msg);
  });

  petWin.once('ready-to-show', () => {
    if (!petWin || petWin.isDestroyed()) return;
    isPetIgnoringMouse = true;
    petWin.setIgnoreMouseEvents(true, { forward: true });
    if (latestSnapshot?.config.visible !== false) {
      petWin.showInactive();
    }
    syncBubbleWindow();
  });

  // Prevent Windows mixed-DPI WM_DPICHANGED from silently inflating the transparent window size
  petWin.on('resize', () => {
    if (isApplyingPetBounds || !petWin || petWin.isDestroyed()) return;
    const expected = petWindowDimensions(
      latestSnapshot?.config.scale ?? 1,
      isActiveDshPet(),
      hasInstalledPet(),
    );
    const cur = petWin.getBounds();
    if (Math.abs(cur.width - expected.width) > 1 || Math.abs(cur.height - expected.height) > 1) {
      queueMicrotask(() => {
        if (!petWin || petWin.isDestroyed()) return;
        const latest = petWin.getBounds();
        setPetBoundsSafe(latest.x, latest.y, expected.width, expected.height);
      });
    }
  });

  petWin.on('blur', () => {
    cancelActiveDrag();
    if (process.platform === 'win32' && petWin && !petWin.isDestroyed()) {
      petWin.setBackgroundColor('#00000000');
    }
  });

  petWin.on('hide', () => {
    cancelActiveDrag();
  });

  petWin.on('closed', () => {
    petWin = null;
    if (bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.destroy();
      bubbleWin = null;
    }
  });

  if (DAEMON_URL) {
    void petWin.loadURL(`${DAEMON_URL}/ui/pet.html`);
  } else {
    void petWin.loadFile(resolve(__dirname, '..', 'renderer', 'pet.html'));
  }
}

function createBubbleWindow(initial: DaemonSnapshot | null): void {
  bubbleReady = false;
  bubbleWin = new BrowserWindow({
    width: BUBBLE_WIN_W,
    height: currentBubbleHeight,
    useContentSize: true,
    transparent: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: initial?.config.alwaysOnTop ?? true,
    focusable: true,
    show: false,
    webPreferences: {
      preload: resolve(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (initial?.config.alwaysOnTop !== false) {
    bubbleWin.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver');
  }
  if (process.platform !== 'win32') {
    bubbleWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  bubbleWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  bubbleWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    appendLog('electron', 'ERROR', `bubbleWin did-fail-load (${code}): ${desc} [${url}]`);
  });
  bubbleWin.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) appendLog('electron:bubble', level >= 3 ? 'ERROR' : 'WARN', msg);
  });

  bubbleWin.once('ready-to-show', () => {
    if (!bubbleWin || bubbleWin.isDestroyed()) return;
    bubbleReady = true;
    isBubbleIgnoringMouse = true;
    bubbleWin.setIgnoreMouseEvents(true, { forward: true });
    if (bubbleDragHidden) {
      sendBubbleDragHidden(true, true);
    }
    syncBubbleWindow({ forceLayout: true });
  });

  bubbleWin.on('resize', () => {
    if (isApplyingBubbleBounds || !bubbleWin || bubbleWin.isDestroyed()) return;
    const cur = bubbleWin.getBounds();
    if (Math.abs(cur.width - BUBBLE_WIN_W) > 1 || Math.abs(cur.height - currentBubbleHeight) > 1) {
      queueMicrotask(() => {
        if (!bubbleWin || bubbleWin.isDestroyed()) return;
        const latest = bubbleWin.getBounds();
        setBubbleBoundsSafe(latest.x, latest.y, BUBBLE_WIN_W, currentBubbleHeight);
      });
    }
  });

  bubbleWin.on('blur', () => {
    if (process.platform === 'win32' && bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.setBackgroundColor('#00000000');
    }
  });

  bubbleWin.on('closed', () => {
    bubbleWin = null;
    bubbleReady = false;
  });

  if (DAEMON_URL) {
    void bubbleWin.loadURL(`${DAEMON_URL}/ui/bubble.html`);
  } else {
    void bubbleWin.loadFile(resolve(__dirname, '..', 'renderer', 'bubble.html'));
  }
}

function loadAppIcon(
  size?: number,
  iconId: AppIconId | undefined = latestSnapshot?.config.appIcon,
): NativeImage {
  const meta = getAppIconMeta(iconId);
  const candidates = [
    join(PLUGIN_ROOT, meta.windowIconRel),
    join(PLUGIN_ROOT, meta.trayIconRel),
    join(PLUGIN_ROOT, 'assets', 'icon.png'),
    join(PLUGIN_ROOT, 'assets', 'tray-icon.png'),
    join(PLUGIN_ROOT, 'assets', 'logo.svg'),
  ];
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    const img = nativeImage.createFromPath(filePath);
    if (!img.isEmpty()) {
      return size ? img.resize({ width: size, height: size, quality: 'best' }) : img;
    }
  }
  return nativeImage.createEmpty();
}

function loadTrayIconImage(
  iconId: AppIconId | undefined = latestSnapshot?.config.appIcon,
): NativeImage {
  const meta = getAppIconMeta(iconId);
  const trayPath = join(PLUGIN_ROOT, meta.trayIconRel);
  let icon = existsSync(trayPath) ? nativeImage.createFromPath(trayPath) : loadAppIcon(32, iconId);
  if (icon.isEmpty()) {
    icon = loadAppIcon(32, iconId);
  }
  if (!icon.isEmpty() && process.platform === 'darwin') {
    icon = icon.resize({ width: 18, height: 18, quality: 'best' });
  }
  return icon;
}

function applyAppIconToChrome(iconId: AppIconId): void {
  if (tray && !tray.isDestroyed()) {
    const trayImg = loadTrayIconImage(iconId);
    if (!trayImg.isEmpty()) {
      tray.setImage(trayImg);
    }
  }
  if (process.platform !== 'darwin') {
    const winImg = loadAppIcon(undefined, iconId);
    if (!winImg.isEmpty()) {
      if (managerWin && !managerWin.isDestroyed()) {
        managerWin.setIcon(winImg);
      }
      if (petWin && !petWin.isDestroyed()) {
        petWin.setIcon(winImg);
      }
    }
  }
}

function openManagerWindow(): void {
  if (managerWin && !managerWin.isDestroyed()) {
    if (managerWin.isMinimized()) managerWin.restore();
    if (process.platform === 'darwin') {
      app.focus({ steal: true });
    }
    managerWin.show();
    managerWin.focus();
    return;
  }

  const appIcon = loadAppIcon();
  managerWin = new BrowserWindow({
    width: 900,
    height: 660,
    minWidth: 700,
    minHeight: 520,
    title: t(getCurrentLocale(), 'app.managerTitle'),
    icon: appIcon.isEmpty() ? undefined : appIcon,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f172a' : '#f8fafc',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: resolve(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.platform !== 'darwin') {
    managerWin.removeMenu();
  }

  managerWin.once('ready-to-show', () => {
    if (managerWin && !managerWin.isDestroyed()) {
      if (process.platform === 'darwin') {
        app.focus({ steal: true });
      }
      managerWin.show();
      managerWin.focus();
    }
  });

  managerWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  managerWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    appendLog('electron', 'ERROR', `managerWin did-fail-load (${code}): ${desc} [${url}]`);
  });
  managerWin.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) appendLog('electron:manager', level >= 3 ? 'ERROR' : 'WARN', msg);
  });
  managerWin.on('closed', () => {
    managerWin = null;
  });

  if (DAEMON_URL) {
    void managerWin.loadURL(`${DAEMON_URL}/ui/manager.html`);
  } else {
    void managerWin.loadFile(resolve(__dirname, '..', 'renderer', 'manager.html'));
  }
}

function createTrayIcon(): void {
  const icon = loadTrayIconImage();
  tray = new Tray(icon);
  tray.setToolTip('Agy Pet');
  refreshTrayMenu();
  tray.on('double-click', () => openManagerWindow());
}

function startCursorTracking(): void {
  cursorTimer = setInterval(() => {
    if (isDragging) return;
    const ptCheck = screen.getCursorScreenPoint();

    // Safety net: restore click-through on bubbleWin if pointer leaves its bounds quickly
    if (!isBubbleIgnoringMouse && bubbleWin && !bubbleWin.isDestroyed() && bubbleWin.isVisible()) {
      const b = bubbleWin.getBounds();
      const insideBubble =
        ptCheck.x >= b.x &&
        ptCheck.x <= b.x + b.width &&
        ptCheck.y >= b.y &&
        ptCheck.y <= b.y + b.height;
      if (!insideBubble) {
        applyBubbleIgnoreMouse(true, true);
      }
    }

    if (!petWin || petWin.isDestroyed() || !petWin.isVisible()) return;

    const bounds = petWin.getBounds();

    // Safety net: restore transparent click-through if pointer leaves window bounds quickly
    if (!isPetIgnoringMouse && Date.now() - lastDragActivityTs > 250) {
      const insideBounds =
        ptCheck.x >= bounds.x &&
        ptCheck.x <= bounds.x + bounds.width &&
        ptCheck.y >= bounds.y &&
        ptCheck.y <= bounds.y + bounds.height;
      if (!insideBounds) {
        applyPetIgnoreMouse(true, true);
      }
    }

    const activeId = latestSnapshot?.config.activePetId;
    const activePet = latestSnapshot?.pets.find((p) => p.id === activeId);
    if (activePet?.format !== 'codex-v2') return;

    const petCenter = getPetCenterFromWindow(bounds.x, bounds.y, bounds.width, bounds.height);
    const petCx = petCenter.cx;
    const petCy = petCenter.cy;

    // Priority 1: Computer Use virtual pointer coordinates (independent of user-cursor toggle)
    const virtualTarget = latestSnapshot?.display.lookTarget;
    if (virtualTarget && Date.now() < virtualTarget.until) {
      const dx = virtualTarget.x - petCx;
      const dy = virtualTarget.y - petCy;
      petWin.webContents.send('agy:cursor-update', {
        angleRad: Math.atan2(dy, dx),
        distance: Math.hypot(dx, dy),
        insideWindow: false,
        source: 'virtual',
      });
      return;
    }

    // Priority 2: Optional user mouse look-tracking (enabled by default, configurable)
    if (latestSnapshot?.config.cursorLook === false) return;

    const pt = screen.getCursorScreenPoint();
    const dx = pt.x - petCx;
    const dy = pt.y - petCy;
    const distance = Math.hypot(dx, dy);
    const angleRad = Math.atan2(dy, dx);
    const insideWindow =
      pt.x >= bounds.x &&
      pt.x <= bounds.x + bounds.width &&
      pt.y >= bounds.y &&
      pt.y <= bounds.y + bounds.height;

    petWin.webContents.send('agy:cursor-update', {
      angleRad,
      distance,
      insideWindow,
      source: 'user',
    });
  }, 70);
}

function registerIpcHandlers(): void {
  ipcMain.handle('agy:get-connection', () => ({
    daemonUrl: DAEMON_URL,
    daemonToken: DAEMON_TOKEN,
    platform: process.platform,
  }));

  const commitPosition = async (): Promise<{ x: number; y: number } | null> => {
    if (!petWin || petWin.isDestroyed()) return null;
    const wasDragging = isDragging;
    isDragging = false;
    lastDragActivityTs = 0;
    const scale = latestSnapshot?.config.scale ?? 1;
    const isDsh = isActiveDshPet();
    const hasPet = hasInstalledPet();
    const { width, height } = petWindowDimensions(scale, isDsh, hasPet);
    const bounds = petWin.getBounds();
    const petCenter = getPetCenterFromWindow(bounds.x, bounds.y, width, height);
    const solved = solvePetWindowBounds(
      petCenter.cx,
      petCenter.cy,
      width,
      height,
      scale,
      isDsh,
      hasPet,
      true,
    );
    setPetBoundsSafe(solved.x, solved.y, width, height);
    if (wasDragging) {
      scheduleBubbleDragReveal();
    } else {
      syncBubbleWindow({ forceLayout: true });
    }
    const savedPos = {
      x: Math.round(solved.cx),
      y: Math.round(solved.cy),
      anchor: 'center' as const,
    };
    await daemonRequest('/api/config', {
      method: 'PATCH',
      body: JSON.stringify({ position: savedPos }),
    });
    return savedPos;
  };

  ipcMain.on('agy:drag-start', () => {
    if (!petWin || petWin.isDestroyed()) return;
    if (latestSnapshot?.config.lockPosition) return;
    clearBubbleDragRevealTimer();
    const cursor = screen.getCursorScreenPoint();
    const scale = latestSnapshot?.config.scale ?? 1;
    const { width, height } = petWindowDimensions(scale, isActiveDshPet(), hasInstalledPet());
    const bounds = petWin.getBounds();
    dragWinWidth = width;
    dragWinHeight = height;
    dragWinOffsetX = cursor.x - bounds.x;
    dragWinOffsetY = cursor.y - bounds.y;
    lastDragWinX = bounds.x;
    lastDragWinY = bounds.y;
    isDragging = true;
    dragStartTs = Date.now();
    lastDragActivityTs = dragStartTs;
    // Fade bubble out inside the live transparent window instead of calling bubbleWin.hide()
    // so dragging stays single-window smooth and release never triggers a Windows DWM flash.
    applyBubbleIgnoreMouse(true, true);
    sendBubbleDragHidden(true);
  });

  ipcMain.on('agy:drag-move', () => {
    if (!petWin || petWin.isDestroyed() || !isDragging) return;
    if (latestSnapshot?.config.lockPosition) return;
    lastDragActivityTs = Date.now();
    const cursor = screen.getCursorScreenPoint();
    const nextX = Math.round(cursor.x - dragWinOffsetX);
    const nextY = Math.round(cursor.y - dragWinOffsetY);
    if (nextX === lastDragWinX && nextY === lastDragWinY) return;
    lastDragWinX = nextX;
    lastDragWinY = nextY;
    isApplyingPetBounds = true;
    try {
      // Explicit width/height prevents Windows fractional-DPI window inflation & cursor drift
      petWin.setBounds({ x: nextX, y: nextY, width: dragWinWidth, height: dragWinHeight }, false);
    } finally {
      isApplyingPetBounds = false;
    }
  });

  ipcMain.handle('agy:drag-end', () => commitPosition());

  ipcMain.on('agy:pet-move-by', (_event, delta: { dx?: number; dy?: number } | null) => {
    if (!petWin || petWin.isDestroyed()) return;
    if (latestSnapshot?.config.lockPosition) return;
    const dx = delta?.dx;
    const dy = delta?.dy;
    if (
      typeof dx !== 'number' ||
      typeof dy !== 'number' ||
      !Number.isFinite(dx) ||
      !Number.isFinite(dy)
    ) {
      return;
    }
    lastDragActivityTs = Date.now();
    const scale = latestSnapshot?.config.scale ?? 1;
    const isDsh = isActiveDshPet();
    const hasPet = hasInstalledPet();
    const { width, height } = petWindowDimensions(scale, isDsh, hasPet);
    const bounds = petWin.getBounds();
    const petCenter = getPetCenterFromWindow(bounds.x, bounds.y, width, height);
    const solved = solvePetWindowBounds(
      petCenter.cx + dx,
      petCenter.cy + dy,
      width,
      height,
      scale,
      isDsh,
      hasPet,
      false,
    );
    setPetBoundsSafe(solved.x, solved.y, width, height);
    syncBubbleWindow();
  });

  ipcMain.handle('agy:pet-commit-position', () => commitPosition());

  ipcMain.on('agy:show-context-menu', () => {
    if (!petWin || petWin.isDestroyed()) return;
    Menu.buildFromTemplate(buildMenuTemplate()).popup({ window: petWin });
  });

  ipcMain.on('agy:set-ignore-mouse', (event, ignore: boolean) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin && bubbleWin && senderWin === bubbleWin) {
      applyBubbleIgnoreMouse(Boolean(ignore));
    } else {
      applyPetIgnoreMouse(Boolean(ignore));
    }
  });

  ipcMain.on('agy:bubble-metrics', (_event, raw: BubbleMetrics | null) => {
    if (!raw || typeof raw.visible !== 'boolean' || typeof raw.height !== 'number') return;
    bubbleMetrics = {
      visible: raw.visible,
      height: Number.isFinite(raw.height) ? Math.max(0, raw.height) : 0,
    };
    syncBubbleWindow();
  });

  ipcMain.handle('agy:focus-host', async () => {
    const res = await focusAntigravityWindow();
    appendLog('electron', res.ok ? 'INFO' : 'WARN', `focusHost: ok=${res.ok} (${res.message})`);
    return res;
  });

  ipcMain.on('agy:open-manager', () => {
    openManagerWindow();
  });

  ipcMain.handle('agy:open-pets-folder', async () => {
    const dir = latestSnapshot?.petsDir;
    if (!dir) return false;
    mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
    return true;
  });

  ipcMain.handle('agy:pick-import-path', async (_event, mode: 'folder' | 'file') => {
    const owner = managerWin && !managerWin.isDestroyed() ? managerWin : undefined;
    const locale = getCurrentLocale();
    const options: Electron.OpenDialogOptions =
      mode === 'folder'
        ? {
            title: t(locale, 'picker.folderTitle'),
            properties: ['openDirectory'],
          }
        : {
            title: t(locale, 'picker.fileTitle'),
            properties: ['openFile'],
            filters: [{ name: t(locale, 'picker.filterName'), extensions: ['zip', 'webp', 'png'] }],
          };
    const res = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0] ?? null;
  });
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (petWin && !petWin.isDestroyed()) {
      petWin.showInactive();
    }
  });

  app.on('window-all-closed', () => {
    // Keep alive in system tray on both Windows and macOS until explicit Quit
  });

  app.on('before-quit', () => {
    isQuitting = true;
    sseAbort?.abort();
    if (cursorTimer) clearInterval(cursorTimer);
    clearBubbleDragRevealTimer();
    stopHostFocusWatcher();
    if (bubbleWin && !bubbleWin.isDestroyed()) {
      bubbleWin.destroy();
      bubbleWin = null;
    }
  });

  void app.whenReady().then(async () => {
    appendLog('electron', 'INFO', `Electron ready (daemonUrl=${DAEMON_URL || 'none'})`);
    const envProxy = buildElectronProxyConfig();
    if (envProxy) {
      await session.defaultSession
        .setProxy(envProxy)
        .then(() => {
          appendLog('electron', 'INFO', `Applied env proxy rules: ${envProxy.proxyRules}`);
        })
        .catch((err) => {
          appendLog(
            'electron',
            'WARN',
            `Failed to apply env proxy rules: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
    registerIpcHandlers();
    latestSnapshot = await daemonRequest<DaemonSnapshot>('/api/snapshot');
    createPetWindow(latestSnapshot);
    createBubbleWindow(latestSnapshot);
    syncTrayIcon(latestSnapshot?.config.showTrayIcon ?? true);
    syncHostFocusWatcher(latestSnapshot);
    startDaemonSseLoop();
    startCursorTracking();
  });
}
