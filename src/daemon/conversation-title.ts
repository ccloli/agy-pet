interface GetConversationResponse {
  annotations?: { title?: string };
  state?: { summary?: string };
  conversation?: {
    annotations?: { title?: string };
    state?: { summary?: string };
  };
}

interface CacheItem {
  title: string;
  fetchedAt: number;
}

const CACHE_TTL_MS = 30_000;

export class ConversationTitleResolver {
  private readonly cache = new Map<string, CacheItem>();
  private readonly inflight = new Set<string>();
  private lsAddress = '';
  private csrfToken = '';

  constructor(env: NodeJS.ProcessEnv = process.env) {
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

  getCached(conversationId: string): string | null {
    const item = this.cache.get(conversationId);
    return item?.title || null;
  }

  /**
   * Triggers a non-blocking lookup of the conversation's sidebar title via Antigravity's
   * documented ConversationService/GetConversation API. Invokes `onResolved` when a title is found.
   */
  resolveAsync(conversationId: string, onResolved: (title: string) => void): void {
    if (!conversationId || conversationId === 'default') return;
    if (!this.lsAddress || !this.csrfToken) return;

    const existing = this.cache.get(conversationId);
    if (existing && Date.now() - existing.fetchedAt < CACHE_TTL_MS) {
      return;
    }
    if (this.inflight.has(conversationId)) return;
    this.inflight.add(conversationId);

    const url = `http://${this.lsAddress}/product.v1.ConversationService/GetConversation`;
    void fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-antigravity-csrf-token': this.csrfToken,
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(800),
    })
      .then(async (resp) => {
        if (!resp.ok) return;
        const data = (await resp.json()) as GetConversationResponse;
        const conv = data.conversation ?? data;
        const rawTitle = (conv.annotations?.title || conv.state?.summary || '').trim();
        if (!rawTitle) return;
        const cleaned = rawTitle.replace(/\s+/g, ' ').trim();
        const title = cleaned.length > 48 ? `${cleaned.slice(0, 47)}…` : cleaned;
        const prev = this.cache.get(conversationId)?.title;
        this.cache.set(conversationId, { title, fetchedAt: Date.now() });
        if (title !== prev) {
          onResolved(title);
        }
      })
      .catch(() => {
        // Ignore transient lookup errors; state machine keeps prompt-based fallback title
      })
      .finally(() => {
        this.inflight.delete(conversationId);
      });
  }
}
