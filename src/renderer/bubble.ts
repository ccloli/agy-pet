import './bridge-types.ts';
import { resolveLocale, t, type MessageKey } from '../core/i18n.ts';
import type { DaemonSnapshot, Locale, SessionBubbleItem } from '../core/types.ts';

const shellEl = document.getElementById('bubble-shell') as HTMLElement;
const bubbleStackEl = document.getElementById('bubble-stack') as HTMLElement;

let daemonUrl = '';
let daemonToken = '';
let snapshot: DaemonSnapshot | null = null;
let currentLocale: Locale = resolveLocale('auto', navigator.language);

let lastIgnoreMouse: boolean | null = null;
let lastMouseClientX = -1;
let lastMouseClientY = -1;
let lastReportedVisible: boolean | null = null;
let lastReportedHeight = -1;

interface BubbleCardRefs {
  conversationId: string;
  detailsEl: HTMLDetailsElement;
  summaryEl: HTMLElement;
  titleEl: HTMLElement;
  closeBtn: HTMLButtonElement;
  detailEl: HTMLParagraphElement;
  replyTriggerBtn: HTMLButtonElement;
  replyFormEl: HTMLFormElement;
  replyInputEl: HTMLInputElement;
  replyErrorEl: HTMLParagraphElement;
  lastItem: SessionBubbleItem;
}

const bubbleCards = new Map<string, BubbleCardRefs>();
const seenDoneUpdatedAt = new Map<string, number>();
const doneGlowTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

let stackHovered = false;
let userPinnedConvId: string | null = null;
let replyOpenConvId: string | null = null;
let syncingStack = false;

function tr(key: MessageKey, vars?: Record<string, string | number>): string {
  return t(currentLocale, key, vars);
}

function applyTranslations(locale: Locale): void {
  currentLocale = locale;
  document.documentElement.lang = locale;
  bubbleStackEl.setAttribute('aria-label', tr('pet.bubbleStackAria'));
}

function apiHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-agy-pet-token': daemonToken,
  };
}

async function postApi(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const resp = await fetch(`${daemonUrl}${path}`, {
    method: 'POST',
    headers: apiHeaders(),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return (await resp.json()) as Record<string, unknown>;
}

function focusAntigravityHost(): void {
  void window.agyPetBridge.focusHost().catch(() => {
    void postApi('/api/focus-host');
  });
}

function pointInRect(x: number, y: number, rect: DOMRect, pad = 0): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    x >= rect.left - pad &&
    x <= rect.right + pad &&
    y >= rect.top - pad &&
    y <= rect.bottom + pad
  );
}

function isPointOnBubble(clientX: number, clientY: number): boolean {
  if (bubbleStackEl.hidden) return false;
  for (const refs of bubbleCards.values()) {
    if (pointInRect(clientX, clientY, refs.detailsEl.getBoundingClientRect(), 2)) {
      return true;
    }
  }
  return false;
}

function setMouseIgnore(ignore: boolean): void {
  if (lastIgnoreMouse === ignore) return;
  lastIgnoreMouse = ignore;
  window.agyPetBridge.setIgnoreMouseEvents(ignore);
}

function refreshMousePassThrough(): void {
  if (lastMouseClientX < 0 || lastMouseClientY < 0) {
    setMouseIgnore(true);
    return;
  }
  setMouseIgnore(!isPointOnBubble(lastMouseClientX, lastMouseClientY));
}

function reportMetrics(force = false): void {
  const visible = !bubbleStackEl.hidden && bubbleCards.size > 0;
  const height = visible
    ? Math.ceil(Math.max(bubbleStackEl.scrollHeight, bubbleStackEl.getBoundingClientRect().height))
    : 0;
  if (!force && visible === lastReportedVisible && Math.abs(height - lastReportedHeight) < 2) {
    return;
  }
  lastReportedVisible = visible;
  lastReportedHeight = height;
  window.agyPetBridge.reportBubbleMetrics({ visible, height });
}

function closeReplyForCard(convId: string): void {
  const refs = bubbleCards.get(convId);
  if (replyOpenConvId === convId) {
    replyOpenConvId = null;
  }
  if (!refs) return;
  refs.replyFormEl.hidden = true;
  refs.replyErrorEl.hidden = true;
  refs.replyErrorEl.textContent = '';
  const canShowReply =
    refs.lastItem.canReply && Boolean(refs.conversationId) && refs.conversationId !== 'default';
  refs.replyTriggerBtn.hidden = !canShowReply;
  reportMetrics();
}

function triggerDoneGlow(el: HTMLElement): void {
  const prevTimer = doneGlowTimers.get(el);
  if (prevTimer) clearTimeout(prevTimer);
  el.classList.remove('is-just-done');
  void el.offsetWidth;
  el.classList.add('is-just-done');
  const timer = setTimeout(() => {
    el.classList.remove('is-just-done');
    doneGlowTimers.delete(el);
  }, 2100);
  doneGlowTimers.set(el, timer);
}

function createBubbleCard(item: SessionBubbleItem): BubbleCardRefs {
  const convId = item.conversationId;
  const detailsEl = document.createElement('details');
  detailsEl.className = 'bubble-card';
  detailsEl.name = 'pet-bubble-stack';
  detailsEl.dataset.convId = convId;

  const summaryEl = document.createElement('summary');
  summaryEl.className = 'bubble-header';

  const statusDot = document.createElement('span');
  statusDot.className = 'status-dot';
  statusDot.setAttribute('aria-hidden', 'true');

  const titleEl = document.createElement('span');
  titleEl.className = 'bubble-title';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'bubble-close';
  closeBtn.setAttribute('aria-label', tr('pet.closeBubbleAria'));
  closeBtn.title = tr('pet.closeBubbleTitle');
  closeBtn.textContent = '×';

  summaryEl.append(statusDot, titleEl, closeBtn);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'bubble-body';

  const detailEl = document.createElement('p');
  detailEl.className = 'bubble-detail';
  detailEl.title = tr('pet.clickToFocus');

  const replyTriggerBtn = document.createElement('button');
  replyTriggerBtn.type = 'button';
  replyTriggerBtn.className = 'reply-overlay-btn';
  replyTriggerBtn.hidden = true;
  replyTriggerBtn.textContent = tr('pet.replyBtn');

  const replyFormEl = document.createElement('form');
  replyFormEl.className = 'reply-form';
  replyFormEl.hidden = true;

  const replyInputEl = document.createElement('input');
  replyInputEl.type = 'text';
  replyInputEl.className = 'reply-input';
  replyInputEl.placeholder = tr('pet.replyPlaceholder');
  replyInputEl.autocomplete = 'off';
  replyInputEl.setAttribute('aria-label', tr('pet.replyInputAria'));
  replyFormEl.appendChild(replyInputEl);

  const replyErrorEl = document.createElement('p');
  replyErrorEl.className = 'reply-error';
  replyErrorEl.hidden = true;

  bodyEl.append(detailEl, replyTriggerBtn, replyFormEl, replyErrorEl);
  detailsEl.append(summaryEl, bodyEl);

  const refs: BubbleCardRefs = {
    conversationId: convId,
    detailsEl,
    summaryEl,
    titleEl,
    closeBtn,
    detailEl,
    replyTriggerBtn,
    replyFormEl,
    replyInputEl,
    replyErrorEl,
    lastItem: item,
  };

  const confirmAndFocus = (): void => {
    focusAntigravityHost();
    if (refs.lastItem.state === 'done' && replyOpenConvId !== convId) {
      if (userPinnedConvId === convId) userPinnedConvId = null;
      detailsEl.remove();
      bubbleCards.delete(convId);
      if (bubbleCards.size === 0) {
        stackHovered = false;
        bubbleStackEl.hidden = true;
      } else {
        const remaining = [...bubbleCards.values()];
        if (!remaining.some((c) => c.detailsEl.open)) {
          const last = remaining[remaining.length - 1];
          if (last) last.detailsEl.open = true;
        }
      }
      void postApi('/api/dismiss', { conversationId: convId });
      refreshMousePassThrough();
      reportMetrics();
    }
  };

  summaryEl.addEventListener('click', (e) => {
    if (e.target === closeBtn || closeBtn.contains(e.target as Node)) return;
    if (detailsEl.open) {
      e.preventDefault();
      confirmAndFocus();
    } else {
      userPinnedConvId = convId;
      if (replyOpenConvId && replyOpenConvId !== convId) {
        closeReplyForCard(replyOpenConvId);
      }
    }
  });

  detailsEl.addEventListener('toggle', () => {
    summaryEl.title = detailsEl.open ? tr('pet.clickToFocus') : tr('pet.clickToExpand');
    if (!syncingStack && detailsEl.open) {
      userPinnedConvId = convId;
      if (replyOpenConvId && replyOpenConvId !== convId) {
        closeReplyForCard(replyOpenConvId);
      }
    }
    reportMetrics();
  });

  detailEl.addEventListener('click', () => {
    confirmAndFocus();
  });

  closeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (replyOpenConvId === convId) replyOpenConvId = null;
    if (userPinnedConvId === convId) userPinnedConvId = null;
    detailsEl.remove();
    bubbleCards.delete(convId);
    if (bubbleCards.size === 0) {
      stackHovered = false;
      bubbleStackEl.hidden = true;
    } else {
      const remaining = [...bubbleCards.values()];
      if (!remaining.some((c) => c.detailsEl.open)) {
        const last = remaining[remaining.length - 1];
        if (last) last.detailsEl.open = true;
      }
    }
    void postApi('/api/dismiss', { conversationId: convId });
    refreshMousePassThrough();
    reportMetrics();
  });

  replyTriggerBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (replyOpenConvId && replyOpenConvId !== convId) {
      closeReplyForCard(replyOpenConvId);
    }
    replyOpenConvId = convId;
    userPinnedConvId = convId;
    detailsEl.open = true;
    replyTriggerBtn.hidden = true;
    replyFormEl.hidden = false;
    replyErrorEl.hidden = true;
    replyErrorEl.textContent = '';
    replyInputEl.focus();
    reportMetrics();
  });

  replyInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeReplyForCard(convId);
      if (snapshot) syncBubble(snapshot);
    }
  });

  replyFormEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = replyInputEl.value.trim();
    if (!text) return;
    replyInputEl.disabled = true;
    replyErrorEl.hidden = true;
    try {
      const res = await postApi('/api/reply', {
        conversationId: convId,
        text,
      });
      if (res.ok) {
        replyInputEl.value = '';
        closeReplyForCard(convId);
        if (snapshot) syncBubble(snapshot);
      } else {
        replyErrorEl.textContent =
          typeof res.error === 'string' ? res.error : tr('pet.replyFailed');
        replyErrorEl.hidden = false;
        reportMetrics();
      }
    } catch {
      replyErrorEl.textContent = tr('pet.replyBridgeError');
      replyErrorEl.hidden = false;
      reportMetrics();
    } finally {
      replyInputEl.disabled = false;
    }
  });

  return refs;
}

function updateBubbleCard(refs: BubbleCardRefs, item: SessionBubbleItem, isOpen: boolean): void {
  const prevState = refs.lastItem.state;
  refs.lastItem = item;
  refs.detailsEl.dataset.state = item.state;

  if (item.state === 'done') {
    const prevSeen = seenDoneUpdatedAt.get(item.conversationId);
    const isFreshCompletion = prevState !== 'done' || prevSeen !== item.updatedAt;
    seenDoneUpdatedAt.set(item.conversationId, item.updatedAt);
    if (isFreshCompletion && Date.now() - item.updatedAt < 8_000) {
      triggerDoneGlow(refs.detailsEl);
    }
  } else {
    seenDoneUpdatedAt.delete(item.conversationId);
    const prevTimer = doneGlowTimers.get(refs.detailsEl);
    if (prevTimer) {
      clearTimeout(prevTimer);
      doneGlowTimers.delete(refs.detailsEl);
    }
    refs.detailsEl.classList.remove('is-just-done');
  }

  const resolvedTitle = item.title || tr('pet.defaultConvTitle');
  refs.titleEl.textContent = resolvedTitle;
  refs.titleEl.title = resolvedTitle;
  refs.detailEl.textContent = item.detail;
  refs.detailEl.title = tr('pet.clickToFocus');
  refs.closeBtn.setAttribute('aria-label', tr('pet.closeBubbleAria'));
  refs.closeBtn.title = tr('pet.closeBubbleTitle');
  refs.replyTriggerBtn.textContent = tr('pet.replyBtn');
  refs.replyInputEl.placeholder = tr('pet.replyPlaceholder');
  refs.replyInputEl.setAttribute('aria-label', tr('pet.replyInputAria'));

  if (refs.detailsEl.open !== isOpen) {
    refs.detailsEl.open = isOpen;
  }
  refs.summaryEl.title = refs.detailsEl.open ? tr('pet.clickToFocus') : tr('pet.clickToExpand');

  const isReplyingHere = replyOpenConvId === refs.conversationId;
  const canShowReply =
    item.canReply && Boolean(refs.conversationId) && refs.conversationId !== 'default';

  if (isReplyingHere) {
    refs.replyTriggerBtn.hidden = true;
    refs.replyFormEl.hidden = false;
  } else {
    refs.replyFormEl.hidden = true;
    refs.replyTriggerBtn.hidden = !canShowReply;
    if (!canShowReply) {
      refs.replyErrorEl.hidden = true;
      refs.replyErrorEl.textContent = '';
    }
  }
}

function syncBubble(snap: DaemonSnapshot): void {
  const { display, config } = snap;
  shellEl.style.opacity = String(config.opacity);

  const incoming = config.showBubble
    ? display.sessions.filter(
        (s) => Boolean(s.title || s.detail) && (s.state !== 'idle' || s.waving),
      )
    : [];

  const effective: SessionBubbleItem[] = [...incoming];
  if (replyOpenConvId && !effective.some((s) => s.conversationId === replyOpenConvId)) {
    const pinned = bubbleCards.get(replyOpenConvId);
    if (pinned) effective.unshift(pinned.lastItem);
  }
  if (stackHovered && config.showBubble) {
    for (const [id, refs] of bubbleCards) {
      if (!effective.some((s) => s.conversationId === id)) {
        effective.push(refs.lastItem);
      }
    }
  }

  if (effective.length === 0) {
    replyOpenConvId = null;
    userPinnedConvId = null;
    bubbleCards.clear();
    bubbleStackEl.replaceChildren();
    bubbleStackEl.hidden = true;
    refreshMousePassThrough();
    reportMetrics();
    return;
  }

  if (userPinnedConvId && !effective.some((s) => s.conversationId === userPinnedConvId)) {
    userPinnedConvId = null;
  }

  const desiredOpenId = replyOpenConvId ?? userPinnedConvId ?? effective[0]?.conversationId ?? null;
  const visualOrder = [...effective].reverse();
  const keepIds = new Set(visualOrder.map((s) => s.conversationId));

  syncingStack = true;
  try {
    for (const [id, refs] of bubbleCards) {
      if (!keepIds.has(id)) {
        refs.detailsEl.remove();
        bubbleCards.delete(id);
      }
    }

    for (const item of visualOrder) {
      let refs = bubbleCards.get(item.conversationId);
      if (!refs) {
        refs = createBubbleCard(item);
        bubbleCards.set(item.conversationId, refs);
        bubbleStackEl.appendChild(refs.detailsEl);
      }
      updateBubbleCard(refs, item, item.conversationId === desiredOpenId);
    }

    if (!replyOpenConvId) {
      for (let i = 0; i < visualOrder.length; i += 1) {
        const expected = bubbleCards.get(visualOrder[i]!.conversationId)?.detailsEl;
        if (expected && bubbleStackEl.children[i] !== expected) {
          bubbleStackEl.insertBefore(expected, bubbleStackEl.children[i] ?? null);
        }
      }
    }
    bubbleStackEl.hidden = false;
  } finally {
    syncingStack = false;
    refreshMousePassThrough();
    reportMetrics();
  }
}

function applySnapshot(next: DaemonSnapshot): void {
  snapshot = next;
  applyTranslations(resolveLocale(next.config.language, navigator.language));
  syncBubble(next);
}

function connectSse(): void {
  const url = `${daemonUrl}/api/events?token=${encodeURIComponent(daemonToken)}`;
  const es = new EventSource(url);
  es.addEventListener('snapshot', (event) => {
    try {
      applySnapshot(JSON.parse((event as MessageEvent<string>).data) as DaemonSnapshot);
    } catch {
      // ignore parse failure
    }
  });
  es.onerror = () => {
    es.close();
    setTimeout(connectSse, 1500);
  };
}

bubbleStackEl.addEventListener('pointerenter', () => {
  stackHovered = true;
});

bubbleStackEl.addEventListener('pointerleave', () => {
  stackHovered = false;
  if (!replyOpenConvId && snapshot) {
    syncBubble(snapshot);
  }
});

window.addEventListener(
  'mousemove',
  (e) => {
    lastMouseClientX = e.clientX;
    lastMouseClientY = e.clientY;
    refreshMousePassThrough();
  },
  { passive: true },
);

document.addEventListener('mouseleave', () => {
  lastMouseClientX = -1;
  lastMouseClientY = -1;
  lastIgnoreMouse = null;
  setMouseIgnore(true);
});

window.addEventListener('blur', () => {
  lastIgnoreMouse = null;
});

const resizeObserver = new ResizeObserver(() => {
  reportMetrics();
});
resizeObserver.observe(bubbleStackEl);

async function boot(): Promise<void> {
  applyTranslations(currentLocale);
  const conn = await window.agyPetBridge.getConnection();
  daemonUrl = conn.daemonUrl;
  daemonToken = conn.daemonToken;

  window.agyPetBridge.onLayoutHint((hint) => {
    shellEl.dataset.bubblePlacement = hint.bubblePlacement;
    refreshMousePassThrough();
    reportMetrics();
  });

  window.agyPetBridge.onIgnoreMouseSync((ignore) => {
    lastIgnoreMouse = ignore;
  });

  reportMetrics(true);
  if (daemonUrl && daemonToken) {
    connectSse();
  }
}

void boot();
