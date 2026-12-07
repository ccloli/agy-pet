import { readJsonIfExists, replyBridgeInfoPath } from '../core/paths.ts';
import type { ReplyBridgeInfo } from '../core/types.ts';

export async function probeReplyBridge(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReplyBridgeInfo | null> {
  const info = readJsonIfExists<ReplyBridgeInfo>(replyBridgeInfoPath(env));
  if (!info || typeof info.port !== 'number' || typeof info.token !== 'string') {
    return null;
  }
  try {
    const resp = await fetch(`http://127.0.0.1:${info.port}/health`, {
      signal: AbortSignal.timeout(400),
    });
    if (!resp.ok) return null;
    return info;
  } catch {
    return null;
  }
}

export async function fetchConversationTitleViaBridge(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ title: string; authoritative: boolean; isSubagent: boolean } | null> {
  const info = readJsonIfExists<ReplyBridgeInfo>(replyBridgeInfoPath(env));
  if (!info || typeof info.port !== 'number' || typeof info.token !== 'string') {
    return null;
  }
  try {
    const resp = await fetch(
      `http://127.0.0.1:${info.port}/conversation?id=${encodeURIComponent(conversationId)}`,
      {
        headers: { 'x-agy-pet-token': info.token },
        signal: AbortSignal.timeout(1_200),
      },
    );
    if (!resp.ok) return null;
    const body = (await resp.json()) as {
      ok?: boolean;
      title?: string;
      authoritative?: boolean;
      isSubagent?: boolean;
    };
    const isSubagent = Boolean(body.isSubagent);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!body.ok || (!title && !isSubagent)) return null;
    return { title, authoritative: Boolean(body.authoritative), isSubagent };
  } catch {
    return null;
  }
}

export async function sendReplyViaBridge(
  conversationId: string,
  text: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; error?: string }> {
  const info = await probeReplyBridge(env);
  if (!info) {
    return {
      ok: false,
      error: '未检测到 reply-bridge Sidecar，请在 Antigravity 设置中启用 Agy Pet Reply Bridge',
    };
  }
  try {
    const resp = await fetch(`http://127.0.0.1:${info.port}/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-agy-pet-token': info.token,
      },
      body: JSON.stringify({ conversationId, text }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await resp.json()) as { ok?: boolean; error?: string };
    if (!resp.ok || !body.ok) {
      return { ok: false, error: body.error || `回复发送失败 (HTTP ${resp.status})` };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '无法连接 reply-bridge',
    };
  }
}
