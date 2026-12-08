import type { ChildProcess } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { appendLog, logFilePath } from './core/logger.ts';
import { defaultDataDir } from './core/paths.ts';
import type { DaemonSnapshot, GalleryEntry, PetRecord } from './core/types.ts';
import { probeRunningDaemon, spawnElectronPet } from './daemon/launcher.ts';
import { startDaemonServer, type DaemonHandle } from './daemon/server.ts';

function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--data-dir' && argv[i + 1]) return resolve(argv[i + 1]!);
    if (arg.startsWith('--data-dir=')) return resolve(arg.slice('--data-dir='.length));
  }
  return defaultDataDir();
}

interface DaemonConnection {
  baseUrl: string;
  token: string;
  ownedDaemon: DaemonHandle | null;
  getOwnedUi(): ChildProcess | null;
}

async function ensureDaemonConnection(
  pluginRoot: string,
  dataDir: string,
  onShutdownRequest: () => void,
): Promise<DaemonConnection> {
  const existing = await probeRunningDaemon();
  if (existing) {
    return {
      baseUrl: `http://127.0.0.1:${existing.port}`,
      token: existing.token,
      ownedDaemon: null,
      getOwnedUi: () => null,
    };
  }

  let uiChild: ChildProcess | null = null;
  const daemon = await startDaemonServer({ pluginRoot, dataDir, onShutdownRequest });
  // Launch Electron floating pet in the background so MCP stdio initialize never blocks
  void spawnElectronPet({
    pluginRoot,
    daemonUrl: daemon.baseUrl,
    daemonToken: daemon.token,
    dataDir,
    detached: false,
    onLog: (msg) => {
      appendLog('mcp', 'INFO', msg);
      console.error(`[agy-pet] ${msg}`);
    },
  })
    .then((child) => {
      uiChild = child;
    })
    .catch((err) => {
      console.error('[agy-pet] electron launch error:', err);
    });

  return {
    baseUrl: daemon.baseUrl,
    token: daemon.token,
    ownedDaemon: daemon,
    getOwnedUi: () => uiChild,
  };
}

async function daemonFetch<T>(
  conn: DaemonConnection,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('x-agy-pet-token', conn.token);
  if (init.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const resp = await fetch(`${conn.baseUrl}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(25_000),
  });
  const data = (await resp.json()) as T & { ok?: boolean; error?: string };
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `Daemon request failed (${resp.status})`);
  }
  return data;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

async function main(): Promise<void> {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = process.env.PLUGIN_ROOT?.trim()
    ? resolve(process.env.PLUGIN_ROOT.trim())
    : resolve(__dirname, '..');
  const dataDir = parseDataDirArg(process.argv.slice(2));

  let shutdownHandler: () => void = () => {};
  const conn = await ensureDaemonConnection(pluginRoot, dataDir, () => shutdownHandler());

  const server = new McpServer({
    name: 'agy-pet',
    version: '0.1.0',
  });

  server.tool(
    'get_pet_status',
    'Get the current desktop pet status, active pet info, and optional reply-bridge state.',
    {},
    async () => {
      const snap = await daemonFetch<DaemonSnapshot>(conn, '/api/snapshot');
      const active = snap.pets.find((p) => p.id === snap.config.activePetId);
      const lines = [
        `Active pet: ${active ? `${active.name} (${active.id}, ${active.format})` : 'none installed'}`,
        `Agent state: ${snap.display.state}${snap.display.title ? ` — ${snap.display.title}` : ''}`,
        snap.display.detail ? `Detail: ${snap.display.detail}` : null,
        `Visible: ${snap.config.visible} | Scale: ${snap.config.scale}x | Bubble: ${snap.config.showBubble}`,
        `Reply bridge sidecar: ${snap.replyBridgeAvailable ? 'connected' : 'not enabled'}`,
        `Managed pets dir: ${snap.petsDir}`,
        `Log file: ${logFilePath()}`,
      ].filter(Boolean);
      return textResult(lines.join('\n'));
    },
  );

  server.tool(
    'list_pets',
    'List all available pets discovered from the plugin repository, ~/.codex/pets, and dsh-pet packs.',
    {},
    async () => {
      const data = await daemonFetch<{ pets: PetRecord[]; activePetId: string }>(conn, '/api/pets');
      if (data.pets.length === 0) {
        return textResult(
          'No pets are installed yet. Use open_pet_manager, import_pet, or search_gallery_pets to add your first pet.',
        );
      }
      const lines = data.pets.map((p) => {
        const marker = p.id === data.activePetId ? '* ' : '  ';
        return `${marker}${p.name} [${p.id}] (${p.format}, source: ${p.source})`;
      });
      return textResult(lines.join('\n'));
    },
  );

  server.tool(
    'switch_pet',
    'Switch the active desktop pet by pet ID, slug, or display name.',
    { query: z.string().min(1).describe('Pet ID, slug, or partial display name') },
    async ({ query }) => {
      const { pets } = await daemonFetch<{ pets: PetRecord[] }>(conn, '/api/pets');
      const q = query.trim().toLowerCase();
      const match =
        pets.find((p) => p.id.toLowerCase() === q || p.slug.toLowerCase() === q) ||
        pets.find((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q));
      if (!match) {
        return textResult(`No pet matched "${query}". Run list_pets to see available pets.`);
      }
      await daemonFetch(conn, '/api/pets/select', {
        method: 'POST',
        body: JSON.stringify({ petId: match.id }),
      });
      return textResult(`Switched active pet to ${match.name} (${match.id}).`);
    },
  );

  server.tool(
    'toggle_pet_visibility',
    'Show or hide the floating desktop pet window.',
    { visible: z.boolean().optional().describe('Explicit visibility; omit to toggle') },
    async ({ visible }) => {
      const snap = await daemonFetch<DaemonSnapshot>(conn, '/api/snapshot');
      const next = visible ?? !snap.config.visible;
      await daemonFetch(conn, '/api/config', {
        method: 'PATCH',
        body: JSON.stringify({ visible: next }),
      });
      return textResult(next ? 'Desktop pet is now visible.' : 'Desktop pet is now hidden.');
    },
  );

  server.tool(
    'open_pet_manager',
    'Open the desktop Pet Manager window to browse, import, install, or configure pets.',
    {},
    async () => {
      await daemonFetch(conn, '/api/ui/open-manager', { method: 'POST' });
      return textResult('Requested the desktop Pet Manager window to open.');
    },
  );

  server.tool(
    'import_pet',
    'Import a local Codex Pets folder/zip/spritesheet or dsh-pet asset pack into the managed plugin library.',
    {
      path: z
        .string()
        .min(1)
        .describe('Absolute path to a pet directory, .zip archive, or .webp/.png spritesheet'),
      activate: z
        .boolean()
        .optional()
        .default(true)
        .describe('Immediately switch to the imported pet'),
    },
    async ({ path, activate }) => {
      const res = await daemonFetch<{ pet: PetRecord }>(conn, '/api/pets/import', {
        method: 'POST',
        body: JSON.stringify({ path, activate }),
      });
      return textResult(
        `Imported pet "${res.pet.name}" (${res.pet.id}, ${res.pet.format}) into the managed library.`,
      );
    },
  );

  server.tool(
    'search_gallery_pets',
    'Search the online community Codex Pets gallery (no Codex installation required).',
    {
      query: z
        .string()
        .optional()
        .default('')
        .describe('Optional search keyword (name, author, or id)'),
      source: z
        .enum(['codexpet', 'codex-pets'])
        .optional()
        .describe('Optional gallery source override (codexpet or codex-pets)'),
      sort: z
        .enum(['popular', 'newest', 'name'])
        .optional()
        .describe('Optional sort mode (popular, newest, or name)'),
      limit: z.number().int().min(1).max(30).optional().default(12),
    },
    async ({ query, source, sort, limit }) => {
      const params = new URLSearchParams({ q: query });
      if (source) params.set('source', source);
      if (sort) params.set('sort', sort);
      const data = await daemonFetch<{ items: GalleryEntry[] }>(
        conn,
        `/api/gallery?${params.toString()}`,
      );
      const sliced = data.items.slice(0, limit);
      if (sliced.length === 0) {
        return textResult(`No gallery pets found matching "${query}".`);
      }
      const lines = sliced.map(
        (item) =>
          `- ${item.localizedName ? `${item.localizedName} / ` : ''}${item.name} (${item.id}, v${item.version}, by ${item.author})${item.installed ? ' [installed]' : ''}`,
      );
      return textResult(
        `Found ${data.items.length} gallery pet(s) (showing ${sliced.length}):\n${lines.join('\n')}`,
      );
    },
  );

  server.tool(
    'install_gallery_pet',
    'Download and install a community Codex Pet by its gallery ID into the managed plugin library.',
    {
      id: z.string().min(1).describe('Gallery pet ID from search_gallery_pets'),
      activate: z.boolean().optional().default(true),
    },
    async ({ id, activate }) => {
      const data = await daemonFetch<{ items: GalleryEntry[] }>(
        conn,
        `/api/gallery?q=${encodeURIComponent(id)}`,
      );
      const entry = data.items.find((i) => i.id.toLowerCase() === id.trim().toLowerCase());
      if (!entry) {
        return textResult(`Gallery pet "${id}" was not found.`);
      }
      const res = await daemonFetch<{ pet: PetRecord }>(conn, '/api/gallery/install', {
        method: 'POST',
        body: JSON.stringify({ entry, activate }),
      });
      return textResult(
        `Installed community pet "${res.pet.name}" (${res.pet.id}, ${res.pet.format}).`,
      );
    },
  );

  server.tool(
    'update_pet_settings',
    'Update desktop pet display preferences (appIcon, language, scale, opacity, alwaysOnTop, lockPosition, showTrayIcon, showBubble, autoHideDoneBubble, dismissDoneOnHostFocus, cursorLook, dshRandomAnimations, bubbleDurationMs, galleryEnabled, gallerySource, gallerySort).',
    {
      appIcon: z.enum(['hug-float', 'peek-arch', 'cosmic-squircle', 'classic-svg']).optional(),
      language: z.enum(['auto', 'zh-CN', 'zh-TW', 'en', 'ja']).optional(),
      scale: z.number().min(0.5).max(2.0).optional(),
      opacity: z.number().min(0.3).max(1.0).optional(),
      alwaysOnTop: z.boolean().optional(),
      lockPosition: z.boolean().optional(),
      showTrayIcon: z.boolean().optional(),
      showBubble: z.boolean().optional(),
      autoHideDoneBubble: z.boolean().optional(),
      dismissDoneOnHostFocus: z.boolean().optional(),
      cursorLook: z.boolean().optional(),
      dshRandomAnimations: z.boolean().optional(),
      bubbleDurationMs: z.number().int().min(3000).max(60000).optional(),
      galleryEnabled: z.boolean().optional(),
      gallerySource: z.enum(['codexpet', 'codex-pets']).optional(),
      gallerySort: z.enum(['popular', 'newest', 'name']).optional(),
    },
    async (patch) => {
      const res = await daemonFetch<{ config: DaemonSnapshot['config'] }>(conn, '/api/config', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      return textResult(`Updated settings: ${JSON.stringify(res.config)}`);
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  let cleaningUp = false;
  const cleanup = async (): Promise<void> => {
    if (cleaningUp) return;
    cleaningUp = true;
    const ui = conn.getOwnedUi();
    if (ui && !ui.killed) {
      ui.kill();
    }
    if (conn.ownedDaemon) {
      await conn.ownedDaemon.close();
    }
    process.exit(0);
  };
  shutdownHandler = () => {
    void cleanup();
  };
  process.once('SIGINT', () => void cleanup());
  process.once('SIGTERM', () => void cleanup());
  process.stdin.once('end', () => void cleanup());
  process.stdin.once('close', () => void cleanup());
}

void main().catch((err) => {
  console.error('[agy-pet mcp] fatal:', err);
  process.exit(1);
});
