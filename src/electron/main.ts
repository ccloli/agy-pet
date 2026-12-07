import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  shell,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { appendLog } from '../core/logger.ts';
import type { DaemonSnapshot } from '../core/types.ts';
import { focusAntigravityWindow } from '../daemon/window-focus.ts';

const DAEMON_URL = process.env.AGY_PET_DAEMON_URL?.trim() || '';
const DAEMON_TOKEN = process.env.AGY_PET_DAEMON_TOKEN?.trim() || '';
const PLUGIN_ROOT = process.env.AGY_PET_PLUGIN_ROOT?.trim() || resolve(__dirname, '..', '..');
const DATA_DIR = process.env.AGY_PET_DATA_DIR?.trim() || join(homedir(), '.agy-pet', 'data');

// Isolate Chromium userData & single-instance lock from generic `%APPDATA%\Electron`
app.setName('agy-pet');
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
let isQuitting = false;
let currentExtraStackHeight = 0;
let isIgnoringMouse = true;
let lastDragActivityTs = 0;

function applyIgnoreMouse(ignore: boolean): void {
  if (!petWin || petWin.isDestroyed()) return;
  if (isIgnoringMouse === ignore) return;
  isIgnoringMouse = ignore;
  if (ignore) {
    petWin.setIgnoreMouseEvents(true, { forward: true });
  } else {
    petWin.setIgnoreMouseEvents(false);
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

function clampWindowPosition(
  pos: { x: number; y: number } | null,
  width: number,
  height: number,
): { x: number; y: number } {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();

  if (!pos) {
    const wa = primary.workArea;
    return {
      x: Math.round(wa.x + wa.width - width - 24),
      y: Math.round(wa.y + wa.height - height - 24),
    };
  }

  // Pick display closest to saved center
  const cx = pos.x + width / 2;
  const cy = pos.y + height / 2;
  const target =
    displays.find(
      (d) =>
        cx >= d.workArea.x &&
        cx <= d.workArea.x + d.workArea.width &&
        cy >= d.workArea.y &&
        cy <= d.workArea.y + d.workArea.height,
    ) ?? primary;

  const wa = target.workArea;
  return {
    x: Math.round(
      Math.min(
        Math.max(pos.x, wa.x - Math.round(width * 0.25)),
        wa.x + wa.width - Math.round(width * 0.75),
      ),
    ),
    y: Math.round(Math.min(Math.max(pos.y, wa.y), wa.y + wa.height - Math.round(height * 0.65))),
  };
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

function buildMenuTemplate(): MenuItemConstructorOptions[] {
  const cfg = latestSnapshot?.config;
  const pets = latestSnapshot?.pets ?? [];
  const activeId = cfg?.activePetId ?? '';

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
      : [{ label: '暂无宠物（打开管理窗口导入）', enabled: false }];

  const scales = [0.75, 1, 1.25, 1.5];

  return [
    {
      label: cfg?.visible === false ? '显示桌宠' : '隐藏桌宠',
      click: () => {
        void daemonRequest('/api/config', {
          method: 'PATCH',
          body: JSON.stringify({ visible: cfg?.visible === false }),
        });
      },
    },
    {
      label: '切换宠物',
      submenu: petSubmenu,
    },
    {
      label: '缩放大小',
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
      label: '始终置顶',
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
      label: '锁定位置',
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
      label: '显示状态气泡',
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
      label: '跟随鼠标注视',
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
      label: '切回 Antigravity 窗口',
      click: () => {
        void focusAntigravityWindow();
      },
    },
    {
      label: '宠物管理与设置…',
      click: () => openManagerWindow(),
    },
    {
      label: '打开宠物存储目录',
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
      label: '退出 Agy Pet',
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
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
}

function applySnapshotToWindows(snap: DaemonSnapshot): void {
  const prevScale = latestSnapshot?.config.scale;
  const prevAlwaysOnTop = latestSnapshot?.config.alwaysOnTop;
  latestSnapshot = snap;
  refreshTrayMenu();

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
    currentExtraStackHeight = nextExtraHeight;
    const { width, height } = petWindowDimensions(snap.config.scale, nextExtraHeight);
    const bounds = petWin.getBounds();
    // Anchor bottom-center so pet stays grounded while resizing or stacking bubbles upward
    const nextX = Math.round(bounds.x + (bounds.width - width) / 2);
    const nextY = Math.round(bounds.y + (bounds.height - height));
    const clamped = clampWindowPosition({ x: nextX, y: nextY }, width, height);
    petWin.setBounds({ x: clamped.x, y: clamped.y, width, height }, false);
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
  const initialPos = initial?.config.position
    ? { x: initial.config.position.x, y: initial.config.position.y - currentExtraStackHeight }
    : null;
  const pos = clampWindowPosition(initialPos, width, height);

  petWin = new BrowserWindow({
    x: pos.x,
    y: pos.y,
    width,
    height,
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
    if (latestSnapshot?.config.visible !== false) {
      petWin.showInactive();
    }
  });

  petWin.on('blur', () => {
    if (process.platform === 'win32' && petWin && !petWin.isDestroyed()) {
      petWin.setBackgroundColor('#00000000');
    }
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

function openManagerWindow(): void {
  if (managerWin && !managerWin.isDestroyed()) {
    if (managerWin.isMinimized()) managerWin.restore();
    managerWin.show();
    managerWin.focus();
    return;
  }

  managerWin = new BrowserWindow({
    width: 880,
    height: 640,
    minWidth: 680,
    minHeight: 500,
    title: 'Agy Pet — 宠物管理与设置',
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolve(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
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
  const pngPath = join(PLUGIN_ROOT, 'assets', 'tray-icon.png');
  const svgPath = join(PLUGIN_ROOT, 'assets', 'logo.svg');
  const iconPath = existsSync(pngPath) ? pngPath : svgPath;
  let icon = existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath)
    : nativeImage.createEmpty();
  if (!icon.isEmpty()) {
    icon = icon.resize({ width: 16, height: 16 });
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
        applyIgnoreMouse(true);
      }
    }

    const activeId = latestSnapshot?.config.activePetId;
    const activePet = latestSnapshot?.pets.find((p) => p.id === activeId);
    if (activePet?.format !== 'codex-v2') return;

    const scale = latestSnapshot?.config.scale ?? 1;
    // Pet center sits near the lower half of the compact window
    const petCx = bounds.x + bounds.width / 2;
    const petCy = bounds.y + bounds.height - Math.round(96 * scale);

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

  ipcMain.on('agy:pet-move-by', (_event, delta: { dx: number; dy: number }) => {
    if (!petWin || petWin.isDestroyed()) return;
    if (latestSnapshot?.config.lockPosition) return;
    lastDragActivityTs = Date.now();
    const bounds = petWin.getBounds();
    const nx = Math.round(bounds.x + delta.dx);
    const ny = Math.round(bounds.y + delta.dy);
    petWin.setPosition(nx, ny, false);
  });

  ipcMain.handle('agy:pet-commit-position', async () => {
    if (!petWin || petWin.isDestroyed()) return null;
    lastDragActivityTs = 0;
    const bounds = petWin.getBounds();
    const clamped = clampWindowPosition({ x: bounds.x, y: bounds.y }, bounds.width, bounds.height);
    if (clamped.x !== bounds.x || clamped.y !== bounds.y) {
      petWin.setPosition(clamped.x, clamped.y, false);
    }
    // Normalize saved y to base window height so multi-session headroom never drifts saved position
    const savedPos = { x: clamped.x, y: clamped.y + currentExtraStackHeight };
    await daemonRequest('/api/config', {
      method: 'PATCH',
      body: JSON.stringify({ position: savedPos }),
    });
    return savedPos;
  });

  ipcMain.on('agy:show-context-menu', () => {
    if (!petWin || petWin.isDestroyed()) return;
    Menu.buildFromTemplate(buildMenuTemplate()).popup({ window: petWin });
  });

  ipcMain.on('agy:set-ignore-mouse', (_event, ignore: boolean) => {
    applyIgnoreMouse(Boolean(ignore));
  });

  ipcMain.handle('agy:focus-host', async () => focusAntigravityWindow());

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
    const options: Electron.OpenDialogOptions =
      mode === 'folder'
        ? {
            title: '选择 Codex Pets 或 dsh-pet 宠物文件夹',
            properties: ['openDirectory'],
          }
        : {
            title: '选择宠物压缩包 (.zip) 或精灵图 (.webp / .png)',
            properties: ['openFile'],
            filters: [{ name: 'Pet Packages & Spritesheets', extensions: ['zip', 'webp', 'png'] }],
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
  });

  void app.whenReady().then(async () => {
    appendLog('electron', 'INFO', `Electron ready (daemonUrl=${DAEMON_URL || 'none'})`);
    registerIpcHandlers();
    latestSnapshot = await daemonRequest<DaemonSnapshot>('/api/snapshot');
    createPetWindow(latestSnapshot);
    createTrayIcon();
    startDaemonSseLoop();
    startCursorTracking();
  });
}
