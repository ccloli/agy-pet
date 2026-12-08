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
import { resolveLocale, t } from '../core/i18n.ts';
import { appendLog } from '../core/logger.ts';
import { buildElectronProxyConfig } from '../core/proxy-fetch.ts';
import type { DaemonSnapshot, Locale } from '../core/types.ts';
import {
  focusAntigravityWindow,
  startHostForegroundWatcher,
  type HostForegroundState,
  type HostForegroundWatcher,
} from '../daemon/window-focus.ts';
import type { LayoutHint } from './preload.ts';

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

const BASE_WIN_W = 300;
const BASE_WIN_H = 380;
const EXTRA_STACK_ROW_H = 34;

let petWin: BrowserWindow | null = null;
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
let currentExtraStackHeight = 0;
let isIgnoringMouse = true;
let lastDragActivityTs = 0;
let isApplyingBounds = false;
let isDragging = false;
let dragPetOffsetX = 0;
let dragPetOffsetY = 0;
let currentLayoutHint: LayoutHint = { bubblePlacement: 'top', petOffsetX: 0, bubbleOffsetX: 0 };

function applyIgnoreMouse(ignore: boolean, syncRenderer = false): void {
  if (!petWin || petWin.isDestroyed()) return;
  if (isIgnoringMouse === ignore) return;
  isIgnoringMouse = ignore;
  if (ignore) {
    petWin.setIgnoreMouseEvents(true, { forward: true });
  } else {
    petWin.setIgnoreMouseEvents(false);
  }
  if (syncRenderer) {
    petWin.webContents.send('agy:ignore-mouse-sync', ignore);
  }
}

function cancelActiveDrag(): void {
  const wasDragging = isDragging;
  isDragging = false;
  lastDragActivityTs = 0;
  if (wasDragging && petWin && !petWin.isDestroyed()) {
    petWin.webContents.send('agy:drag-cancel');
  }
}

function sendLayoutHint(hint: LayoutHint, force = false): void {
  if (
    !force &&
    hint.bubblePlacement === currentLayoutHint.bubblePlacement &&
    hint.petOffsetX === currentLayoutHint.petOffsetX &&
    hint.bubbleOffsetX === currentLayoutHint.bubbleOffsetX
  ) {
    return;
  }
  currentLayoutHint = hint;
  if (petWin && !petWin.isDestroyed()) {
    petWin.webContents.send('agy:layout-hint', hint);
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
  const rw = Math.max(240, Math.round(width));
  const rh = Math.max(280, Math.round(height));
  isApplyingBounds = true;
  try {
    petWin.setBounds({ x: rx, y: ry, width: rw, height: rh }, false);
  } catch (err) {
    appendLog(
      'electron',
      'WARN',
      `setBounds(${rx},${ry},${rw},${rh}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    isApplyingBounds = false;
  }
}

function computeExtraStackHeight(snap: DaemonSnapshot | null): number {
  if (!snap?.config.showBubble) return 0;
  const visibleCount = snap.display.sessions.filter(
    (s) => Boolean(s.title || s.detail) && (s.state !== 'idle' || s.waving),
  ).length;
  return visibleCount > 1 ? Math.min(visibleCount - 1, 4) * EXTRA_STACK_ROW_H : 0;
}

function petWindowDimensions(scale: number, extraHeight = 0): { width: number; height: number } {
  const s = Math.min(2, Math.max(0.5, scale || 1));
  return {
    width: Math.max(280, Math.round(BASE_WIN_W * Math.max(0.95, s))),
    height: Math.max(340, Math.round(BASE_WIN_H * Math.max(0.9, s))) + extraHeight,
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

function getPetStageHalfHeight(scale: number, isDsh: boolean): number {
  return Math.round((isDsh ? 88 : 91) * scale);
}

function getPetSafeBounds(
  scale: number,
  isDsh: boolean,
): { halfW: number; topHalfH: number; bottomHalfH: number } {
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
  scale: number,
  isDsh: boolean,
  hint: LayoutHint,
): { cx: number; cy: number } {
  const halfPetH = getPetStageHalfHeight(scale, isDsh);
  return {
    cx: winX + winW / 2 + hint.petOffsetX,
    cy: hint.bubblePlacement === 'bottom' ? winY + 4 + halfPetH : winY + winH - 10 - halfPetH,
  };
}

/**
 * Computes window bounds + inner pet/bubble offsets from the pet's visual center.
 * Safe zone is tightly fitted to the pet's silhouette so it can park flush against
 * any screen edge (including the top edge, flipping bubbles underneath automatically).
 * Passing `lockBubblePlacement` keeps placement stable while actively dragging so the
 * window never jumps mid-drag when crossing monitor midpoints.
 */
function solvePetLayout(
  desiredCx: number,
  desiredCy: number,
  width: number,
  height: number,
  scale: number,
  isDsh: boolean,
  clampToWorkArea: boolean,
  lockBubblePlacement?: LayoutHint['bubblePlacement'],
): { x: number; y: number; layout: LayoutHint } {
  const target = pickNearestDisplay(desiredCx, desiredCy);
  const wa = target.workArea;
  const { halfW, topHalfH, bottomHalfH } = getPetSafeBounds(scale, isDsh);
  const halfPetH = getPetStageHalfHeight(scale, isDsh);

  const cx = clampToWorkArea
    ? Math.min(Math.max(desiredCx, wa.x + halfW), wa.x + wa.width - halfW)
    : desiredCx;
  const cy = clampToWorkArea
    ? Math.min(Math.max(desiredCy, wa.y + topHalfH), wa.y + wa.height - bottomHalfH)
    : desiredCy;

  // Auto-flip bubbles below the pet when in the upper half without enough headroom above
  const spaceAbove = cy - topHalfH - wa.y;
  const spaceBelow = wa.y + wa.height - (cy + bottomHalfH);
  const neededHeadroom = Math.max(120, height - halfPetH * 2 - 12);
  const bubblePlacement: LayoutHint['bubblePlacement'] =
    lockBubblePlacement ??
    (spaceAbove < neededHeadroom && spaceBelow > spaceAbove ? 'bottom' : 'top');

  const maxPetShift = Math.max(0, Math.floor(width / 2 - halfW));
  const clampedWinX =
    width >= wa.width
      ? wa.x
      : Math.round(Math.min(Math.max(cx - width / 2, wa.x), wa.x + wa.width - width));
  const rawShift = Math.round(cx - (clampedWinX + width / 2));
  const petOffsetX = Math.min(Math.max(rawShift, -maxPetShift), maxPetShift);
  const winX = clampToWorkArea ? clampedWinX : Math.round(cx - width / 2 - petOffsetX);

  const rawWinY =
    bubblePlacement === 'bottom'
      ? Math.round(cy - 4 - halfPetH)
      : Math.round(cy + 10 + halfPetH - height);
  const maxTopOverhang =
    bubblePlacement === 'bottom'
      ? Math.max(
          0,
          Math.min(halfPetH + 4 - topHalfH, process.platform === 'darwin' ? 18 : halfPetH),
        )
      : 0;
  const minWinY = wa.y - maxTopOverhang;
  const maxWinY = wa.y + wa.height - height;
  const winY = clampToWorkArea
    ? height >= wa.height
      ? minWinY
      : Math.round(Math.min(Math.max(rawWinY, minWinY), maxWinY))
    : rawWinY;

  const bubbleMaxOffset = Math.max(0, Math.floor((width - 20 - 276) / 2));
  const bubbleOffsetX = Math.round(
    Math.min(Math.max(petOffsetX, -bubbleMaxOffset), bubbleMaxOffset),
  );

  return {
    x: winX,
    y: winY,
    layout: { bubblePlacement, petOffsetX, bubbleOffsetX },
  };
}

function solveInitialLayout(
  savedPos: {
    x: number;
    y: number;
    petOffsetX?: number;
    bubblePlacement?: 'top' | 'bottom';
  } | null,
  width: number,
  height: number,
  scale: number,
  isDsh: boolean,
): { x: number; y: number; layout: LayoutHint } {
  const { halfW, bottomHalfH } = getPetSafeBounds(scale, isDsh);
  if (!savedPos || !Number.isFinite(savedPos.x) || !Number.isFinite(savedPos.y)) {
    const wa = screen.getPrimaryDisplay().workArea;
    const defaultCx = wa.x + wa.width - halfW - 4;
    const defaultCy = wa.y + wa.height - bottomHalfH - 4;
    return solvePetLayout(defaultCx, defaultCy, width, height, scale, isDsh, true);
  }

  const savedOffsetX =
    typeof savedPos.petOffsetX === 'number' && Number.isFinite(savedPos.petOffsetX)
      ? savedPos.petOffsetX
      : 0;
  const halfPetH = getPetStageHalfHeight(scale, isDsh);
  const baseH = height - currentExtraStackHeight;
  const desiredCx = savedPos.x + width / 2 + savedOffsetX;
  const desiredCy =
    savedPos.bubblePlacement === 'bottom'
      ? savedPos.y + 4 + halfPetH
      : savedPos.y + baseH - 10 - halfPetH;
  return solvePetLayout(desiredCx, desiredCy, width, height, scale, isDsh, true);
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
  latestSnapshot = snap;
  syncTrayIcon(snap.config.showTrayIcon ?? true);
  syncHostFocusWatcher(snap);
  if (managerWin && !managerWin.isDestroyed()) {
    managerWin.setTitle(t(getCurrentLocale(), 'app.managerTitle'));
  }

  if (!petWin || petWin.isDestroyed()) return;

  if (prevAlwaysOnTop !== snap.config.alwaysOnTop) {
    petWin.setAlwaysOnTop(
      snap.config.alwaysOnTop,
      process.platform === 'darwin' ? 'floating' : 'screen-saver',
    );
  }
  if (snap.config.visible) {
    if (!petWin.isVisible()) petWin.showInactive();
  } else if (petWin.isVisible()) {
    petWin.hide();
  }

  const nextExtraHeight = computeExtraStackHeight(snap);
  const scaleChanged = prevScale !== undefined && Math.abs(prevScale - snap.config.scale) > 0.01;
  const stackHeightChanged = nextExtraHeight !== currentExtraStackHeight;

  if (scaleChanged || stackHeightChanged) {
    const oldScale = prevScale ?? snap.config.scale;
    const prevDim = petWindowDimensions(oldScale, currentExtraStackHeight);
    const bounds = petWin.getBounds();
    const petCenter = getPetCenterFromWindow(
      bounds.x,
      bounds.y,
      prevDim.width,
      prevDim.height,
      oldScale,
      isActiveDshPet(snap),
      currentLayoutHint,
    );
    currentExtraStackHeight = nextExtraHeight;
    const { width, height } = petWindowDimensions(snap.config.scale, nextExtraHeight);
    const solved = solvePetLayout(
      petCenter.cx,
      petCenter.cy,
      width,
      height,
      snap.config.scale,
      isActiveDshPet(snap),
      true,
    );
    setPetBoundsSafe(solved.x, solved.y, width, height);
    sendLayoutHint(solved.layout);
  }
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
  currentExtraStackHeight = computeExtraStackHeight(initial);
  const { width, height } = petWindowDimensions(scale, currentExtraStackHeight);
  const pos = solveInitialLayout(
    initial?.config.position ?? null,
    width,
    height,
    scale,
    isActiveDshPet(initial),
  );
  currentLayoutHint = pos.layout;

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
    isIgnoringMouse = true;
    petWin.setIgnoreMouseEvents(true, { forward: true });
    sendLayoutHint(currentLayoutHint, true);
    if (latestSnapshot?.config.visible !== false) {
      petWin.showInactive();
    }
  });

  // Prevent Windows mixed-DPI WM_DPICHANGED from silently inflating the transparent window size
  petWin.on('resize', () => {
    if (isApplyingBounds || !petWin || petWin.isDestroyed()) return;
    const expected = petWindowDimensions(
      latestSnapshot?.config.scale ?? 1,
      currentExtraStackHeight,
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
  });

  if (DAEMON_URL) {
    void petWin.loadURL(`${DAEMON_URL}/ui/pet.html`);
  } else {
    void petWin.loadFile(resolve(__dirname, '..', 'renderer', 'pet.html'));
  }
}

function loadAppIcon(size?: number): NativeImage {
  const candidates = [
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
  const trayPath = join(PLUGIN_ROOT, 'assets', 'tray-icon.png');
  let icon = existsSync(trayPath) ? nativeImage.createFromPath(trayPath) : loadAppIcon(32);
  if (!icon.isEmpty() && process.platform === 'darwin') {
    icon = icon.resize({ width: 18, height: 18, quality: 'best' });
  }
  tray = new Tray(icon);
  tray.setToolTip('Agy Pet');
  refreshTrayMenu();
  tray.on('double-click', () => openManagerWindow());
}

function startCursorTracking(): void {
  cursorTimer = setInterval(() => {
    if (!petWin || petWin.isDestroyed() || !petWin.isVisible()) return;

    const bounds = petWin.getBounds();

    // Safety net: restore transparent click-through if pointer leaves window bounds quickly
    if (!isIgnoringMouse && Date.now() - lastDragActivityTs > 250) {
      const ptCheck = screen.getCursorScreenPoint();
      const insideBounds =
        ptCheck.x >= bounds.x &&
        ptCheck.x <= bounds.x + bounds.width &&
        ptCheck.y >= bounds.y &&
        ptCheck.y <= bounds.y + bounds.height;
      if (!insideBounds) {
        applyIgnoreMouse(true, true);
      }
    }

    const activeId = latestSnapshot?.config.activePetId;
    const activePet = latestSnapshot?.pets.find((p) => p.id === activeId);
    if (activePet?.format !== 'codex-v2') return;

    const scale = latestSnapshot?.config.scale ?? 1;
    // Pet center accounts for both vertical bubble placement and horizontal corner shift
    const petCenter = getPetCenterFromWindow(
      bounds.x,
      bounds.y,
      bounds.width,
      bounds.height,
      scale,
      false,
      currentLayoutHint,
    );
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
    isDragging = false;
    lastDragActivityTs = 0;
    const scale = latestSnapshot?.config.scale ?? 1;
    const { width, height } = petWindowDimensions(scale, currentExtraStackHeight);
    const bounds = petWin.getBounds();
    const isDsh = isActiveDshPet();
    const petCenter = getPetCenterFromWindow(
      bounds.x,
      bounds.y,
      width,
      height,
      scale,
      isDsh,
      currentLayoutHint,
    );
    const solved = solvePetLayout(petCenter.cx, petCenter.cy, width, height, scale, isDsh, true);
    sendLayoutHint(solved.layout);
    setPetBoundsSafe(solved.x, solved.y, width, height);
    // Normalize saved y to base window height so multi-session headroom never drifts saved position
    const savedY =
      solved.layout.bubblePlacement === 'bottom' ? solved.y : solved.y + currentExtraStackHeight;
    const savedPos = {
      x: solved.x,
      y: savedY,
      ...(solved.layout.petOffsetX !== 0 ? { petOffsetX: solved.layout.petOffsetX } : {}),
      bubblePlacement: solved.layout.bubblePlacement,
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
    const cursor = screen.getCursorScreenPoint();
    const scale = latestSnapshot?.config.scale ?? 1;
    const { width, height } = petWindowDimensions(scale, currentExtraStackHeight);
    const bounds = petWin.getBounds();
    const petCenter = getPetCenterFromWindow(
      bounds.x,
      bounds.y,
      width,
      height,
      scale,
      isActiveDshPet(),
      currentLayoutHint,
    );
    dragPetOffsetX = cursor.x - petCenter.cx;
    dragPetOffsetY = cursor.y - petCenter.cy;
    isDragging = true;
    lastDragActivityTs = Date.now();
  });

  ipcMain.on('agy:drag-move', () => {
    if (!petWin || petWin.isDestroyed() || !isDragging) return;
    if (latestSnapshot?.config.lockPosition) return;
    lastDragActivityTs = Date.now();
    const cursor = screen.getCursorScreenPoint();
    const scale = latestSnapshot?.config.scale ?? 1;
    const { width, height } = petWindowDimensions(scale, currentExtraStackHeight);
    const desiredCx = cursor.x - dragPetOffsetX;
    const desiredCy = cursor.y - dragPetOffsetY;
    const solved = solvePetLayout(
      desiredCx,
      desiredCy,
      width,
      height,
      scale,
      isActiveDshPet(),
      false,
      currentLayoutHint.bubblePlacement,
    );
    setPetBoundsSafe(solved.x, solved.y, width, height);
    sendLayoutHint(solved.layout);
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
    const { width, height } = petWindowDimensions(scale, currentExtraStackHeight);
    const bounds = petWin.getBounds();
    const petCenter = getPetCenterFromWindow(
      bounds.x,
      bounds.y,
      width,
      height,
      scale,
      isActiveDshPet(),
      currentLayoutHint,
    );
    const solved = solvePetLayout(
      petCenter.cx + dx,
      petCenter.cy + dy,
      width,
      height,
      scale,
      isActiveDshPet(),
      false,
      currentLayoutHint.bubblePlacement,
    );
    setPetBoundsSafe(solved.x, solved.y, width, height);
    sendLayoutHint(solved.layout);
  });

  ipcMain.handle('agy:pet-commit-position', () => commitPosition());

  ipcMain.on('agy:show-context-menu', () => {
    if (!petWin || petWin.isDestroyed()) return;
    Menu.buildFromTemplate(buildMenuTemplate()).popup({ window: petWin });
  });

  ipcMain.on('agy:set-ignore-mouse', (_event, ignore: boolean) => {
    applyIgnoreMouse(Boolean(ignore));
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
    stopHostFocusWatcher();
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
    syncTrayIcon(latestSnapshot?.config.showTrayIcon ?? true);
    syncHostFocusWatcher(latestSnapshot);
    startDaemonSseLoop();
    startCursorTracking();
  });
}
