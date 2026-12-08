import { appendLog } from '../core/logger.ts';
import type { LiveConversationSummary } from '../core/state-machine.ts';
import { fetchConversationsViaBridge, fetchConversationTitleViaBridge } from './reply-client.ts';

interface GetConversationResponse {
  id?: string;
  metadata?: {
    parentConversationId?: string;
    rootConversationId?: string;
  };
  annotations?: { title?: string };
  state?: { summary?: string };
  conversation?: {
    id?: string;
    metadata?: {
      parentConversationId?: string;
      rootConversationId?: string;
    };
    annotations?: { title?: string };
    state?: { summary?: string };
  };
}

interface CacheItem {
  title: string;
  authoritative: boolean;
  isSubagent: boolean;
  fetchedAt: number;
}

const AUTHORITATIVE_TTL_MS = 30_000;
const FALLBACK_TTL_MS = 5_000;

function cleanTitle(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned.length > 120 ? `${cleaned.slice(0, 119)}…` : cleaned;
}

export class ConversationTitleResolver {
  private readonly cache = new Map<string, CacheItem>();
  private readonly inflight = new Set<string>();
  private readonly env: NodeJS.ProcessEnv;
  private lsAddress = '';
  private csrfToken = '';
  private loggedNoCreds = false;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.updateCredentials(env.ANTIGRAVITY_LS_ADDRESS, env.ANTIGRAVITY_CSRF_TOKEN);
  }

  updateCredentials(lsAddress?: string, csrfToken?: string): void {
    if (typeof lsAddress === 'string' && lsAddress.trim() !== '') {
      this.lsAddress = lsAddress.trim();
    }
    if (typeof csrfToken === 'string' && csrfToken.trim() !== '') {
      this.csrfToken = csrfToken.trim();
    }
  }

  getCached(conversationId: string): { title: string; authoritative: boolean } | null {
    const item = this.cache.get(conversationId);
    if (!item?.title) return null;
    return { title: item.title, authoritative: item.authoritative };
  }

  isKnownSubagent(conversationId: string): boolean {
    return this.cache.get(conversationId)?.isSubagent === true;
  }

  private async fetchDirect(
    conversationId: string,
  ): Promise<{ title: string; authoritative: boolean; isSubagent: boolean } | null> {
    if (!this.lsAddress || !this.csrfToken) return null;
    const url = `http://${this.lsAddress}/product.v1.ConversationService/GetConversation`;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'connect-protocol-version': '1',
          'x-antigravity-csrf-token': this.csrfToken,
        },
        body: JSON.stringify({ conversationId }),
        signal: AbortSignal.timeout(1_200),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as GetConversationResponse;
      const conv = data.conversation ?? data;
      const parentId = (conv.metadata?.parentConversationId ?? '').trim();
      const rootId = (conv.metadata?.rootConversationId ?? '').trim();
      const isSubagent = Boolean(parentId || (rootId && rootId !== conversationId));
      const annotationsTitle = (conv.annotations?.title ?? '').trim();
      const summary = (conv.state?.summary ?? '').trim();
      const title = cleanTitle(annotationsTitle || summary);
      if (!title && !isSubagent) return null;
      return { title, authoritative: annotationsTitle.length > 0, isSubagent };
    } catch {
      return null;
    }
  }

  private async listConversationsDirect(): Promise<LiveConversationSummary[] | null> {
    if (!this.lsAddress || !this.csrfToken) return null;
    const url = `http://${this.lsAddress}/product.v1.ConversationService/ListConversations`;
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'connect-protocol-version': '1',
          'x-antigravity-csrf-token': this.csrfToken,
        },
        body: JSON.stringify({ pageSize: 20, includeArchived: false }),
        signal: AbortSignal.timeout(1_500),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as {
        conversations?: Array<{
          id?: string;
          metadata?: { parentConversationId?: string; rootConversationId?: string };
          annotations?: { title?: string };
          state?: { summary?: string; runState?: string; updateTime?: string };
        }>;
      };
      const rawList = Array.isArray(data.conversations) ? data.conversations : [];
      const out: LiveConversationSummary[] = [];
      for (const conv of rawList) {
        const id = (conv.id ?? '').trim();
        if (!id) continue;
        const parentId = (conv.metadata?.parentConversationId ?? '').trim();
        const rootId = (conv.metadata?.rootConversationId ?? '').trim();
        const isSubagent = Boolean(parentId || (rootId && rootId !== id));
        const annotationsTitle = (conv.annotations?.title ?? '').trim();
        const summary = (conv.state?.summary ?? '').trim();
        const parsedTime =
          typeof conv.state?.updateTime === 'string'
            ? Date.parse(conv.state.updateTime)
            : Number.NaN;
        out.push({
          id,
          title: cleanTitle(annotationsTitle || summary),
          authoritative: annotationsTitle.length > 0,
          runState: (conv.state?.runState ?? '').trim() || 'RUN_STATE_IDLE',
          ...(Number.isFinite(parsedTime) ? { updatedAt: parsedTime } : {}),
          isSubagent,
        });
      }
      return out;
    } catch {
      return null;
    }
  }

  /**
   * Lists recent interactive conversations with their current `runState` via Antigravity's
   * official `ConversationService/ListConversations` API (direct or via reply-bridge).
   */
  async listConversations(): Promise<LiveConversationSummary[] | null> {
    const direct = await this.listConversationsDirect();
    if (direct) return direct;
    return fetchConversationsViaBridge(this.env);
  }

  /**
   * Triggers a non-blocking lookup of the conversation's sidebar title & subagent metadata via
   * Antigravity's ConversationService/GetConversation API (directly or through reply-bridge).
   */
  resolveAsync(
    conversationId: string,
    onResolved: (title: string, authoritative: boolean) => void,
    onSubagent?: () => void,
  ): void {
    if (!conversationId || conversationId === 'default') return;

    const existing = this.cache.get(conversationId);
    if (existing) {
      if (existing.isSubagent) {
        onSubagent?.();
        return;
      }
      const ttl = existing.authoritative ? AUTHORITATIVE_TTL_MS : FALLBACK_TTL_MS;
      if (Date.now() - existing.fetchedAt < ttl) {
        return;
      }
    }
    if (this.inflight.has(conversationId)) return;
    this.inflight.add(conversationId);

    void (async () => {
      let resolved = await this.fetchDirect(conversationId);
      let source = 'direct';
      if (!resolved) {
        resolved = await fetchConversationTitleViaBridge(conversationId, this.env);
        source = 'reply-bridge';
      }
      if (!resolved) {
        if (!this.loggedNoCreds && !this.lsAddress) {
          this.loggedNoCreds = true;
          appendLog(
            'title',
            'INFO',
            `Title lookup unavailable for ${conversationId} (directLs=false, bridgeUnavailableOrNoLs)`,
            this.env,
          );
        }
        return;
      }

      if (resolved.isSubagent) {
        this.cache.set(conversationId, {
          title: '',
          authoritative: true,
          isSubagent: true,
          fetchedAt: Date.now(),
        });
        appendLog(
          'title',
          'INFO',
          `Detected subagent conversation via ${source}; suppressing bubble: ${conversationId}`,
          this.env,
        );
        onSubagent?.();
        return;
      }

      const title = cleanTitle(resolved.title);
      if (!title) return;
      const prev = this.cache.get(conversationId);
      // Do not downgrade an authoritative title back to a non-authoritative summary
      if (prev?.authoritative && !resolved.authoritative) {
        return;
      }
      this.cache.set(conversationId, {
        title,
        authoritative: resolved.authoritative,
        isSubagent: false,
        fetchedAt: Date.now(),
      });
      if (!prev || prev.title !== title || prev.authoritative !== resolved.authoritative) {
        appendLog(
          'title',
          'INFO',
          `Resolved title via ${source} (authoritative=${resolved.authoritative}): ${title}`,
          this.env,
        );
        onResolved(title, resolved.authoritative);
      }
    })().finally(() => {
      this.inflight.delete(conversationId);
    });
  }
}
