/**
 * Optional Antigravity App Sidecar: Agy Pet Reply Bridge.
 *
 * When enabled in Antigravity App settings, exposes a loopback-only authenticated
 * POST /send endpoint that forwards text replies to the active Antigravity conversation
 * via the Sidecar-provided `agentapi send-message <conversationId> <text>` CLI.
 */
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { readJsonIfExists, replyBridgeInfoPath, writePrivateJson } from './core/paths.ts';
import type { ReplyBridgeInfo } from './core/types.ts';

const execFileAsync = promisify(execFile);
const MAX_REPLY_CHARS = 4_000;
const MAX_BODY_BYTES = 32 * 1024;

interface RawConversationObj {
  id?: string;
  metadata?: {
    parentConversationId?: string;
    rootConversationId?: string;
  };
  annotations?: { title?: string };
  state?: { summary?: string; runState?: string; updateTime?: string };
}

interface GetConversationResponse extends RawConversationObj {
  conversation?: RawConversationObj;
}

interface ListConversationsResponse {
  conversations?: RawConversationObj[];
}

async function fetchConversationsList(): Promise<{
  ok: boolean;
  conversations?: Array<{
    id: string;
    title: string;
    authoritative: boolean;
    runState: string;
    updatedAt?: number;
    isSubagent: boolean;
  }>;
  error?: string;
  status?: number;
}> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      status: 503,
      error: 'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN unavailable in sidecar',
    };
  }
  try {
    const resp = await fetch(
      `http://${lsAddress}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'connect-protocol-version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify({ pageSize: 20, includeArchived: false }),
        signal: AbortSignal.timeout(1_500),
      },
    );
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `ListConversations HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as ListConversationsResponse;
    const rawList = Array.isArray(data.conversations) ? data.conversations : [];
    const conversations = rawList
      .map((conv) => {
        const id = (conv.id ?? '').trim();
        if (!id) return null;
        const parentId = (conv.metadata?.parentConversationId ?? '').trim();
        const rootId = (conv.metadata?.rootConversationId ?? '').trim();
        const isSubagent = Boolean(parentId || (rootId && rootId !== id));
        const annotationsTitle = (conv.annotations?.title ?? '').replace(/\s+/g, ' ').trim();
        const summary = (conv.state?.summary ?? '').replace(/\s+/g, ' ').trim();
        const parsedTime =
          typeof conv.state?.updateTime === 'string'
            ? Date.parse(conv.state.updateTime)
            : Number.NaN;
        return {
          id,
          title: annotationsTitle || summary,
          authoritative: annotationsTitle.length > 0,
          runState: (conv.state?.runState ?? '').trim() || 'RUN_STATE_IDLE',
          ...(Number.isFinite(parsedTime) ? { updatedAt: parsedTime } : {}),
          isSubagent,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    return { ok: true, conversations };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : 'ListConversations failed',
    };
  }
}

async function fetchConversationInfo(conversationId: string): Promise<{
  ok: boolean;
  title?: string;
  authoritative?: boolean;
  summary?: string;
  isSubagent?: boolean;
  parentConversationId?: string;
  error?: string;
  status?: number;
}> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      status: 503,
      error: 'ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN unavailable in sidecar',
    };
  }
  try {
    const resp = await fetch(`http://${lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(1_500),
    });
    if (!resp.ok) {
      return { ok: false, status: resp.status, error: `GetConversation HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as GetConversationResponse;
    const conv = data.conversation ?? data;
    const parentId = (conv.metadata?.parentConversationId ?? '').trim();
    const rootId = (conv.metadata?.rootConversationId ?? '').trim();
    const isSubagent = Boolean(parentId || (rootId && rootId !== conversationId));
    const annotationsTitle = (conv.annotations?.title ?? '').replace(/\s+/g, ' ').trim();
    const summary = (conv.state?.summary ?? '').replace(/\s+/g, ' ').trim();
    return {
      ok: true,
      title: annotationsTitle || summary,
      authoritative: annotationsTitle.length > 0,
      summary,
      isSubagent,
      ...(parentId ? { parentConversationId: parentId } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : 'GetConversation failed',
    };
  }
}

async function invokeAgentApiSendMessage(
  agentapiBin: string,
  conversationId: string,
  text: string,
): Promise<void> {
  // Safe execFile invocation — no shell string interpolation of user text.
  // Supports .mjs/.js override scripts via process.execPath (for tests).
  const isNodeScript = /\.(?:m?js)$/i.test(agentapiBin);
  if (isNodeScript) {
    await execFileAsync(
      process.execPath,
      [agentapiBin, 'send-message', '--as-user', conversationId, text],
      { timeout: 15_000, windowsHide: true },
    );
    return;
  }

  // On Windows, Antigravity ships `agentapi.bat` on PATH, which Node's execFile cannot launch directly.
  // Pass arguments purely via environment variables to avoid shell/quoting interpolation.
  if (process.platform === 'win32' && !/\.exe$/i.test(agentapiBin)) {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '& $env:AGY_AGENTAPI_BIN send-message --as-user $env:AGY_REPLY_CONV_ID $env:AGY_REPLY_TEXT',
      ],
      {
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          AGY_AGENTAPI_BIN: agentapiBin,
          AGY_REPLY_CONV_ID: conversationId,
          AGY_REPLY_TEXT: text,
        },
      },
    );
    return;
  }

  await execFileAsync(agentapiBin, ['send-message', '--as-user', conversationId, text], {
    timeout: 15_000,
    windowsHide: true,
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.once('error', reject);
  });
}

async function main(): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  const tokenBuf = Buffer.from(token);
  const agentapiBin = process.env.AGY_PET_AGENTAPI_BIN?.trim() || 'agentapi';

  const server = createServer(async (req, res) => {
    const localPort = req.socket.localPort;
    const host = req.headers.host;
    if (!localPort || (host !== `127.0.0.1:${localPort}` && host !== `localhost:${localPort}`)) {
      sendJson(res, 403, { ok: false, error: 'Loopback host only' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${localPort}`);
    const pathname = url.pathname;
    if (pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        hasLsCredentials: Boolean(
          process.env.ANTIGRAVITY_LS_ADDRESS?.trim() && process.env.ANTIGRAVITY_CSRF_TOKEN?.trim(),
        ),
      });
      return;
    }

    const supplied = req.headers['x-agy-pet-token'];
    if (
      typeof supplied !== 'string' ||
      supplied.length !== token.length ||
      !timingSafeEqual(Buffer.from(supplied), tokenBuf)
    ) {
      sendJson(res, 403, { ok: false, error: 'Unauthorized' });
      return;
    }

    if (pathname === '/conversation' && req.method === 'GET') {
      const conversationId = (url.searchParams.get('id') ?? '').trim();
      if (!conversationId || conversationId.length > 128) {
        sendJson(res, 400, { ok: false, error: 'Invalid conversationId' });
        return;
      }
      const info = await fetchConversationInfo(conversationId);
      sendJson(res, info.ok ? 200 : (info.status ?? 500), info);
      return;
    }

    if (pathname === '/conversations' && req.method === 'GET') {
      const list = await fetchConversationsList();
      sendJson(res, list.ok ? 200 : (list.status ?? 500), list);
      return;
    }

    if (pathname === '/shutdown' && req.method === 'POST') {
      sendJson(res, 200, { ok: true });
      queueMicrotask(() => cleanup());
      return;
    }

    if (pathname !== '/send' || req.method !== 'POST') {
      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }

    try {
      const body = await readJson(req);
      const conversationId =
        typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!conversationId || conversationId.length > 128) {
        sendJson(res, 400, { ok: false, error: 'Invalid conversationId' });
        return;
      }
      if (!text || text.length > MAX_REPLY_CHARS) {
        sendJson(res, 400, { ok: false, error: 'Invalid reply text' });
        return;
      }

      await invokeAgentApiSendMessage(agentapiBin, conversationId, text);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : 'agentapi send-message failed',
      });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  const infoPath = replyBridgeInfoPath();
  const info: ReplyBridgeInfo = {
    pid: process.pid,
    port,
    token,
    startedAt: new Date().toISOString(),
  };
  writePrivateJson(infoPath, info);
  console.error(
    `[agy-pet reply-bridge] listening on http://127.0.0.1:${port} (ls=${Boolean(process.env.ANTIGRAVITY_LS_ADDRESS?.trim())}, csrf=${Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN?.trim())})`,
  );

  const cleanup = (): void => {
    const current = readJsonIfExists<ReplyBridgeInfo>(infoPath);
    if (current?.pid === process.pid && current.token === token) {
      try {
        unlinkSync(infoPath);
      } catch {
        // ignore
      }
    }
    server.close(() => process.exit(0));
  };

  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

void main().catch((err) => {
  console.error('[agy-pet reply-bridge] fatal:', err);
  process.exit(1);
});
