import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, resolve } from 'node:path';
import { getAppIconMeta } from '../core/app-icons.ts';
import { loadConfig, saveConfig } from '../core/config.ts';
import { fetchGalleryCatalog, installGalleryPet } from '../core/gallery.ts';
import { resolveLocale, t } from '../core/i18n.ts';
import { appendLog } from '../core/logger.ts';
import {
  managedPetsDir,
  readJsonIfExists,
  runtimeInfoPath,
  sessionStatePath,
  writePrivateJson,
} from '../core/paths.ts';
import {
  deleteManagedPet,
  discoverAllPets,
  importPetFromPath,
  resolveActivePet,
  resolvePetAssetFile,
} from '../core/pet-registry.ts';
import { SessionStateStore } from '../core/state-machine.ts';
import {
  applyReleaseUpdate,
  checkLatestRelease,
  readInstalledPluginVersion,
} from '../core/updater.ts';
import type {
  AppConfig,
  AppIconId,
  DaemonSnapshot,
  GalleryEntry,
  GallerySortMode,
  GallerySourceId,
  HookPayload,
  PetRecord,
  RuntimeInfo,
} from '../core/types.ts';
import { ConversationTitleResolver } from './conversation-title.ts';
import { probeReplyBridge, sendReplyViaBridge } from './reply-client.ts';
import { focusAntigravityWindow } from './window-focus.ts';

const MAX_BODY_BYTES = 256 * 1024;

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.json': 'application/json; charset=utf-8',
};

const ALLOWED_UI_FILES = new Set([
  'pet.html',
  'pet.css',
  'pet.js',
  'pet.js.map',
  'bubble.html',
  'bubble.js',
  'bubble.js.map',
  'manager.html',
  'manager.css',
  'manager.js',
  'manager.js.map',
  'logo.svg',
  'icons/hug-float.png',
  'icons/peek-arch.png',
  'icons/cosmic-squircle.png',
]);

/**
 * Keeps the installed plugin's `plugin.json` `logo` field synced with the user's chosen app icon
 * so Antigravity's Plugins Manager reflects the same icon. Skips git working trees so local dev
 * never dirties tracked repository files.
 */
export function syncPluginManifestLogo(pluginRoot: string, iconId: AppIconId): boolean {
  if (!pluginRoot || existsSync(resolve(pluginRoot, '.git'))) {
    return false;
  }
  const manifestPath = resolve(pluginRoot, 'plugin.json');
  if (!existsSync(manifestPath)) {
    return false;
  }
  const meta = getAppIconMeta(iconId);
  const logoAbs = resolve(pluginRoot, meta.pluginLogoRel);
  if (!existsSync(logoAbs)) {
    return false;
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    if (parsed.logo === meta.pluginLogoRel) {
      return false;
    }
    parsed.logo = meta.pluginLogoRel;
    const tmpPath = `${manifestPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
    try {
      renameSync(tmpPath, manifestPath);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup error
      }
      throw err;
    }
    return true;
  } catch {
    return false;
  }
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(payload);
}

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(text) as T);
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.once('error', reject);
  });
}

function serveFileWithRange(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  const stat = statSync(filePath);
  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_MAP[ext] ?? 'application/octet-stream';
  const rangeHeader = req.headers.range;

  if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
    const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
    const start = startStr ? Number.parseInt(startStr, 10) : 0;
    const end = endStr ? Math.min(Number.parseInt(endStr, 10), stat.size - 1) : stat.size - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${stat.size}`,
      'content-length': end - start + 1,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'content-length': stat.size,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  createReadStream(filePath).pipe(res);
}

export interface DaemonServerOptions {
  pluginRoot: string;
  dataDir: string;
  port?: number;
  writeRuntimeFile?: boolean;
  env?: NodeJS.ProcessEnv;
  onShutdownRequest?: () => void;
}

export interface DaemonHandle {
  port: number;
  token: string;
  baseUrl: string;
  getSnapshot(): DaemonSnapshot;
  broadcastAction(action: { type: string; payload?: unknown }): void;
  close(): Promise<void>;
}

export async function startDaemonServer(options: DaemonServerOptions): Promise<DaemonHandle> {
  const env = options.env ?? process.env;
  const token = randomBytes(32).toString('base64url');
  const tokenBuf = Buffer.from(token);

  let config: AppConfig = loadConfig(options.dataDir);
  syncPluginManifestLogo(options.pluginRoot, config.appIcon);
  const currentLocale = () => resolveLocale(config.language);
  const store = new SessionStateStore({
    bubbleDurationMs: config.bubbleDurationMs,
    autoHideDoneBubble: config.autoHideDoneBubble,
    locale: currentLocale(),
  });
  const stateFile = sessionStatePath(env);
  if (options.writeRuntimeFile !== false) {
    const restored = store.restoreSnapshot(readJsonIfExists(stateFile));
    if (restored) {
      appendLog(
        'daemon',
        'INFO',
        `Restored ${store.getDisplayState().activeSessionCount} active session(s) across reload`,
        env,
      );
    }
  }
  const titleResolver = new ConversationTitleResolver(env);
  let pets: PetRecord[] = discoverAllPets({
    pluginRoot: options.pluginRoot,
    dataDir: options.dataDir,
    config,
    env,
  });
  // Normalize activePetId to first available pet if unset or stale
  const initialActive = resolveActivePet(pets, config.activePetId);
  if (initialActive && initialActive.id !== config.activePetId) {
    config = saveConfig(options.dataDir, { activePetId: initialActive.id });
  }

  let replyBridgeAvailable = (await probeReplyBridge(env)) !== null;
  let snapshotVersion = 1;
  const sseClients = new Set<ServerResponse>();

  const buildSnapshot = (): DaemonSnapshot => ({
    version: snapshotVersion,
    pluginVersion: readInstalledPluginVersion(options.pluginRoot),
    display: store.getDisplayState(),
    config,
    pets,
    replyBridgeAvailable,
    dataDir: options.dataDir,
    petsDir: managedPetsDir(options.dataDir),
  });

  const emitSse = (eventName: string, data: unknown): void => {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      client.write(chunk);
    }
  };

  let persistStateTimer: ReturnType<typeof setTimeout> | null = null;
  const persistSessionStateNow = (): void => {
    if (options.writeRuntimeFile === false) return;
    if (persistStateTimer) {
      clearTimeout(persistStateTimer);
      persistStateTimer = null;
    }
    try {
      writePrivateJson(stateFile, store.exportSnapshot());
    } catch {
      // ignore transient filesystem write error
    }
  };
  const schedulePersistSessionState = (): void => {
    if (options.writeRuntimeFile === false || persistStateTimer) return;
    persistStateTimer = setTimeout(() => {
      persistStateTimer = null;
      persistSessionStateNow();
    }, 250);
    persistStateTimer.unref();
  };

  const broadcastSnapshot = (): void => {
    snapshotVersion += 1;
    schedulePersistSessionState();
    emitSse('snapshot', buildSnapshot());
  };

  let syncingLiveConvs = false;
  const syncLiveConversationsFromHost = (): void => {
    if (syncingLiveConvs) return;
    syncingLiveConvs = true;
    void titleResolver
      .listConversations()
      .then((list) => {
        if (!list) return;
        const changed = store.syncLiveConversations(list);
        if (changed) {
          appendLog(
            'daemon',
            'INFO',
            `Reconciled live conversations from Antigravity (${list.filter((c) => c.runState === 'RUN_STATE_RUNNING' && !c.isSubagent).length} running)`,
            env,
          );
          broadcastSnapshot();
        }
      })
      .catch(() => {
        // ignore startup lookup failure
      })
      .finally(() => {
        syncingLiveConvs = false;
      });
  };

  const rescanPets = (): PetRecord[] => {
    pets = discoverAllPets({
      pluginRoot: options.pluginRoot,
      dataDir: options.dataDir,
      config,
      env,
    });
    const active = resolveActivePet(pets, config.activePetId);
    const nextActiveId = active?.id ?? '';
    if (nextActiveId !== config.activePetId) {
      config = saveConfig(options.dataDir, { activePetId: nextActiveId });
    }
    return pets;
  };

  const checkToken = (req: IncomingMessage, url: URL): boolean => {
    const headerVal = req.headers['x-agy-pet-token'];
    const supplied =
      typeof headerVal === 'string' ? headerVal : (url.searchParams.get('token') ?? '');
    if (supplied.length !== token.length) return false;
    return timingSafeEqual(Buffer.from(supplied), tokenBuf);
  };

  const server: Server = createServer(async (req, res) => {
    const localPort = req.socket.localPort;
    const host = req.headers.host;
    if (!localPort || (host !== `127.0.0.1:${localPort}` && host !== `localhost:${localPort}`)) {
      sendJson(res, 403, { ok: false, error: 'Loopback host only' });
      return;
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      appendLog('daemon', 'WARN', `Rejected cross-site request: ${req.method} ${req.url}`, env);
      sendJson(res, 403, { ok: false, error: 'Cross-site requests rejected' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${localPort}`);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    // Public loopback health probe
    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, pid: process.pid, port: localPort });
      return;
    }

    // Same-origin static renderer UI (allowlisted files only, no private data)
    if (pathname.startsWith('/ui/') && method === 'GET') {
      const fileName = pathname.slice('/ui/'.length);
      if (!ALLOWED_UI_FILES.has(fileName)) {
        sendJson(res, 404, { ok: false, error: 'UI file not found' });
        return;
      }
      const uiFile = resolve(options.pluginRoot, 'dist', 'renderer', fileName);
      if (!existsSync(uiFile)) {
        sendJson(res, 404, { ok: false, error: 'UI bundle not built' });
        return;
      }
      const ext = extname(fileName).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME_MAP[ext] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'cross-origin-resource-policy': 'same-origin',
      });
      createReadStream(uiFile).pipe(res);
      return;
    }

    // All other routes require the per-instance token
    if (!checkToken(req, url)) {
      sendJson(res, 403, { ok: false, error: 'Unauthorized' });
      return;
    }

    try {
      // Static pet asset serving (with Range support for <video>)
      if (pathname.startsWith('/assets/pet/') && method === 'GET') {
        const rest = pathname.slice('/assets/pet/'.length);
        const slash = rest.indexOf('/');
        if (slash <= 0) {
          sendJson(res, 400, { ok: false, error: 'Invalid asset URL' });
          return;
        }
        const petId = decodeURIComponent(rest.slice(0, slash));
        const relPath = decodeURIComponent(rest.slice(slash + 1));
        const pet = pets.find((p) => p.id === petId);
        if (!pet) {
          sendJson(res, 404, { ok: false, error: 'Pet not found' });
          return;
        }
        const file = resolvePetAssetFile(pet, relPath);
        if (!file) {
          sendJson(res, 404, { ok: false, error: 'Asset not found' });
          return;
        }
        serveFileWithRange(req, res, file);
        return;
      }

      if (pathname === '/api/snapshot' && method === 'GET') {
        sendJson(res, 200, buildSnapshot());
        return;
      }

      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-content-type-options': 'nosniff',
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify(buildSnapshot())}\n\n`);
        sseClients.add(res);
        req.once('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (pathname === '/api/hook' && method === 'POST') {
        const lsAddr = req.headers['x-agy-ls-address'];
        const csrf = req.headers['x-agy-csrf-token'];
        titleResolver.updateCredentials(
          typeof lsAddr === 'string' ? lsAddr : undefined,
          typeof csrf === 'string' ? csrf : undefined,
        );
        const payload = await readJsonBody<HookPayload>(req);
        const convId = payload.conversationId?.trim();
        if (convId && convId !== 'default') {
          if (titleResolver.isKnownSubagent(convId)) {
            if (store.ignoreConversation(convId)) broadcastSnapshot();
            sendJson(res, 200, { ok: true, changed: false, ignored: true });
            return;
          }
          const cached = titleResolver.getCached(convId);
          if (cached) store.setConversationTitle(convId, cached.title, cached.authoritative);
        }
        const changed = store.applyHook(payload);
        if (changed) broadcastSnapshot();
        if (convId && convId !== 'default' && !store.isConversationIgnored(convId)) {
          titleResolver.resolveAsync(
            convId,
            (title, authoritative) => {
              if (store.isConversationIgnored(convId)) return;
              if (store.setConversationTitle(convId, title, authoritative)) {
                broadcastSnapshot();
              }
            },
            () => {
              if (store.ignoreConversation(convId)) {
                broadcastSnapshot();
              }
            },
          );
        }
        sendJson(res, 200, { ok: true, changed });
        return;
      }

      if (pathname === '/api/dismiss' && method === 'POST') {
        const body = await readJsonBody<{ conversationId?: string }>(req);
        if (store.dismissBubble(body.conversationId)) {
          broadcastSnapshot();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/pets' && method === 'GET') {
        sendJson(res, 200, { ok: true, pets, activePetId: config.activePetId });
        return;
      }

      if (pathname === '/api/pets/rescan' && method === 'POST') {
        rescanPets();
        broadcastSnapshot();
        sendJson(res, 200, { ok: true, pets });
        return;
      }

      if (pathname === '/api/pets/select' && method === 'POST') {
        const body = await readJsonBody<{ petId?: string }>(req);
        const id = (body.petId ?? '').trim();
        const found = pets.find((p) => p.id === id || p.slug === id);
        if (!found) {
          sendJson(res, 404, { ok: false, error: t(currentLocale(), 'err.petNotFound', { id }) });
          return;
        }
        config = saveConfig(options.dataDir, { activePetId: found.id });
        broadcastSnapshot();
        sendJson(res, 200, { ok: true, pet: found });
        return;
      }

      if (pathname === '/api/pets/import' && method === 'POST') {
        const body = await readJsonBody<{ path?: string; activate?: boolean }>(req);
        if (!body.path || typeof body.path !== 'string') {
          sendJson(res, 400, { ok: false, error: t(currentLocale(), 'err.missingImportPath') });
          return;
        }
        const imported = importPetFromPath(options.dataDir, body.path);
        rescanPets();
        if (body.activate !== false) {
          config = saveConfig(options.dataDir, { activePetId: imported.id });
        }
        broadcastSnapshot();
        sendJson(res, 200, { ok: true, pet: imported });
        return;
      }

      if (pathname.startsWith('/api/pets/') && method === 'DELETE') {
        const petId = decodeURIComponent(pathname.slice('/api/pets/'.length));
        const target = pets.find((p) => p.id === petId);
        if (!target) {
          sendJson(res, 404, { ok: false, error: t(currentLocale(), 'err.petMissing') });
          return;
        }
        deleteManagedPet(options.dataDir, target);
        rescanPets();
        broadcastSnapshot();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/gallery' && method === 'GET') {
        if (!config.galleryEnabled) {
          sendJson(res, 403, { ok: false, error: t(currentLocale(), 'err.galleryDisabled') });
          return;
        }
        const query = url.searchParams.get('q') ?? '';
        const sourceParam = url.searchParams.get('source');
        const sortParam = url.searchParams.get('sort');
        const source: GallerySourceId =
          sourceParam === 'codexpet' || sourceParam === 'codex-pets'
            ? sourceParam
            : config.gallerySource;
        const sort: GallerySortMode =
          sortParam === 'popular' || sortParam === 'newest' || sortParam === 'name'
            ? sortParam
            : config.gallerySort;
        const catalog = await fetchGalleryCatalog({
          source,
          sort,
          indexUrl: config.galleryIndexUrl,
          installedPets: pets,
          query,
        });
        sendJson(res, 200, { ok: true, ...catalog });
        return;
      }

      if (pathname === '/api/gallery/install' && method === 'POST') {
        if (!config.galleryEnabled) {
          sendJson(res, 403, { ok: false, error: t(currentLocale(), 'err.galleryDisabled') });
          return;
        }
        const body = await readJsonBody<{ entry?: GalleryEntry; activate?: boolean }>(req);
        if (!body.entry || !body.entry.id || !body.entry.spritesheetUrl) {
          sendJson(res, 400, { ok: false, error: '缺少画廊宠物信息' });
          return;
        }
        const installed = await installGalleryPet(options.dataDir, body.entry);
        rescanPets();
        if (body.activate !== false) {
          config = saveConfig(options.dataDir, { activePetId: installed.id });
        }
        broadcastSnapshot();
        sendJson(res, 200, { ok: true, pet: installed });
        return;
      }

      if (pathname === '/api/config' && method === 'GET') {
        sendJson(res, 200, { ok: true, config });
        return;
      }

      if (pathname === '/api/config' && method === 'PATCH') {
        const patch = await readJsonBody<Partial<AppConfig>>(req);
        const prevAppIcon = config.appIcon;
        const discoveryChanged =
          patch.discoverCodexDir !== undefined ||
          patch.discoverDshDir !== undefined ||
          patch.customDshPaths !== undefined;
        config = saveConfig(options.dataDir, patch);
        if (config.appIcon !== prevAppIcon) {
          syncPluginManifestLogo(options.pluginRoot, config.appIcon);
        }
        store.setBubbleDurationMs(config.bubbleDurationMs);
        store.setAutoHideDoneBubble(config.autoHideDoneBubble);
        store.setLocale(currentLocale());
        if (discoveryChanged) rescanPets();
        broadcastSnapshot();
        sendJson(res, 200, { ok: true, config });
        return;
      }

      if (pathname === '/api/focus-host' && method === 'POST') {
        const result = await focusAntigravityWindow();
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/host-focus' && method === 'POST') {
        const body = await readJsonBody<{ focused?: boolean; title?: string }>(req);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        let dismissed: string[] = [];
        if (body.focused && title && config.dismissDoneOnHostFocus) {
          dismissed = store.dismissDoneByHostTitle(title);
          if (dismissed.length > 0) {
            appendLog(
              'focus',
              'INFO',
              `Auto-dismissed ${dismissed.length} done bubble(s) matching host window title: ${title}`,
              env,
            );
            broadcastSnapshot();
          }
        }
        sendJson(res, 200, { ok: true, dismissed });
        return;
      }

      if (pathname === '/api/reply' && method === 'POST') {
        const body = await readJsonBody<{ conversationId?: string; text?: string }>(req);
        const text = (body.text ?? '').trim();
        const convId = (body.conversationId ?? store.getDisplayState().conversationId ?? '').trim();
        if (!text) {
          sendJson(res, 400, { ok: false, error: t(currentLocale(), 'err.emptyReply') });
          return;
        }
        if (!convId || convId === 'default') {
          sendJson(res, 400, { ok: false, error: t(currentLocale(), 'err.noConversationId') });
          return;
        }
        const result = await sendReplyViaBridge(convId, text, env, currentLocale());
        if (result.ok) {
          store.markReplied(convId, text);
          broadcastSnapshot();
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/update/check' && method === 'GET') {
        const result = await checkLatestRelease({
          pluginRoot: options.pluginRoot,
          env,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (pathname === '/api/update/apply' && method === 'POST') {
        const body = await readJsonBody<{ assetUrl?: string }>(req);
        const result = await applyReleaseUpdate({
          pluginRoot: options.pluginRoot,
          downloadUrl: typeof body.assetUrl === 'string' ? body.assetUrl : undefined,
          afterExtract: () => {
            syncPluginManifestLogo(options.pluginRoot, config.appIcon);
          },
        });
        appendLog(
          'daemon',
          'INFO',
          `Applied plugin update v${result.previousVersion} -> v${result.updatedVersion}`,
          env,
        );
        broadcastSnapshot();
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/ui/open-manager' && method === 'POST') {
        emitSse('action', { type: 'open-manager' });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/shutdown' && method === 'POST') {
        sendJson(res, 200, { ok: true });
        queueMicrotask(() => options.onShutdownRequest?.());
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal error';
      appendLog('daemon', 'ERROR', `${method} ${pathname} failed: ${msg}`, env);
      if (msg === 'INVALID_JSON') {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      } else if (msg === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { ok: false, error: 'Request body too large' });
      } else {
        sendJson(res, 400, { ok: false, error: msg });
      }
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  appendLog(
    'daemon',
    'INFO',
    `Listening on http://127.0.0.1:${port} (pluginRoot=${options.pluginRoot}, dataDir=${options.dataDir})`,
    env,
  );

  const rtFile = runtimeInfoPath(env);
  if (options.writeRuntimeFile !== false) {
    const info: RuntimeInfo = {
      pid: process.pid,
      port,
      token,
      dataDir: options.dataDir,
      pluginRoot: options.pluginRoot,
      startedAt: new Date().toISOString(),
    };
    writePrivateJson(rtFile, info);
  }

  // Reconcile with live running conversations on startup (handles fresh enable or reload gaps)
  syncLiveConversationsFromHost();

  // Periodic timer: prune expired terminal states & poll reply-bridge availability every 5s
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    const dirty = store.prune();
    if (ticks % 5 === 0) {
      void probeReplyBridge(env).then((bridge) => {
        const nextAvail = bridge !== null;
        if (nextAvail !== replyBridgeAvailable) {
          const justConnected = !replyBridgeAvailable && nextAvail;
          replyBridgeAvailable = nextAvail;
          broadcastSnapshot();
          if (justConnected) {
            syncLiveConversationsFromHost();
          }
        }
      });
    }
    if (dirty) broadcastSnapshot();
  }, 1_000);
  timer.unref();

  let closed = false;
  return {
    port,
    token,
    baseUrl: `http://127.0.0.1:${port}`,
    getSnapshot: buildSnapshot,
    broadcastAction(action) {
      emitSse('action', action);
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      persistSessionStateNow();
      for (const client of sseClients) {
        client.end();
      }
      sseClients.clear();
      if (options.writeRuntimeFile !== false) {
        const current = readJsonIfExists<RuntimeInfo>(rtFile);
        if (current?.pid === process.pid && current.token === token) {
          try {
            unlinkSync(rtFile);
          } catch {
            // ignore
          }
        }
      }
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
