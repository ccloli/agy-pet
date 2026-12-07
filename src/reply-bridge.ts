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

    const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${localPort}`).pathname;
    if (pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, pid: process.pid });
      return;
    }

    if (pathname !== '/send' || req.method !== 'POST') {
      sendJson(res, 404, { ok: false, error: 'Not found' });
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

      // Safe execFile invocation with argument array — no shell interpolation.
      // Supports .mjs/.js override scripts via process.execPath without needing .cmd wrappers on Windows.
      const isNodeScript = /\.(?:m?js)$/i.test(agentapiBin);
      const bin = isNodeScript ? process.execPath : agentapiBin;
      const args = isNodeScript
        ? [agentapiBin, 'send-message', conversationId, text]
        : ['send-message', conversationId, text];
      await execFileAsync(bin, args, {
        timeout: 15_000,
        windowsHide: true,
      });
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
  console.error(`[agy-pet reply-bridge] listening on http://127.0.0.1:${port}`);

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
