import './bridge-types.ts';
import type { DaemonSnapshot, PetRecord, PetState } from '../core/types.ts';
import type { CursorVector } from '../electron/preload.ts';

const shellEl = document.getElementById('pet-shell') as HTMLElement;
const bubbleEl = document.getElementById('bubble') as HTMLElement;
const bubbleHeaderEl = document.getElementById('bubble-clickable') as HTMLElement;
const bubbleTitleEl = document.getElementById('bubble-title') as HTMLElement;
const bubbleDetailEl = document.getElementById('bubble-detail') as HTMLElement;
const bubbleCloseEl = document.getElementById('bubble-close') as HTMLButtonElement;
const replyTriggerEl = document.getElementById('reply-trigger') as HTMLButtonElement;
const replyFormEl = document.getElementById('reply-form') as HTMLFormElement;
const replyInputEl = document.getElementById('reply-input') as HTMLInputElement;
const replyErrorEl = document.getElementById('reply-error') as HTMLElement;

const stageEl = document.getElementById('pet-stage') as HTMLElement;
const canvasEl = document.getElementById('pet-canvas') as HTMLCanvasElement;
const ctx = canvasEl.getContext('2d')!;
const videoStackEl = document.getElementById('pet-video-stack') as HTMLElement;
const videoAEl = document.getElementById('pet-video-a') as HTMLVideoElement;
const videoBEl = document.getElementById('pet-video-b') as HTMLVideoElement;
const emptyBadgeEl = document.getElementById('empty-badge') as HTMLElement;

let daemonUrl = '';
let daemonToken = '';
let platform: NodeJS.Platform = 'win32';
let snapshot: DaemonSnapshot | null = null;
let currentPet: PetRecord | null = null;

// Bubble interactive reply state
let replyOpen = false;
let bubbleHovered = false;
let replyConversationId: string | null = null;

// Codex spritesheet animation state
let spriteImg: HTMLImageElement | null = null;
let loadedSpriteKey = '';
let spriteRowFrames: number[][] = [];
let lastActiveRow = -1;
let frameIndex = 0;
let lastFrameTs = 0;
let clickWaveUntil = 0;
let lastCursor: CursorVector | null = null;
let lastCursorTs = 0;

// dsh-pet double-buffered video state
let activeVideoSlot: 0 | 1 = 0;
let currentVideoAnim = '';
let dshOneShotActive = false;

const CODEX_ROW_RUN_RIGHT = 1;
const CODEX_ROW_RUN_LEFT = 2;
const DRAG_RUN_HOLD_MS = 220;
const DRAG_FLIP_THRESHOLD_PX = 4;

const CODEX_ROW_BY_STATE: Record<PetState, number> = {
  idle: 0,
  thinking: 7,
  working: 7,
  review: 8,
  waiting: 6,
  done: 4,
  error: 5,
};

const DSH_SLOT_BY_STATE: Record<Exclude<PetState, 'idle'>, number> = {
  thinking: 0,
  working: 1,
  review: 2,
  waiting: 3,
  done: 4,
  error: 5,
};

function apiHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-agy-pet-token': daemonToken,
  };
}

function assetUrl(petId: string, relPath: string): string {
  const encodedId = encodeURIComponent(petId);
  const encodedRel = relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${daemonUrl}/assets/pet/${encodedId}/${encodedRel}?token=${encodeURIComponent(daemonToken)}`;
}

async function postApi(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const resp = await fetch(`${daemonUrl}${path}`, {
    method: 'POST',
    headers: apiHeaders(),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return (await resp.json()) as Record<string, unknown>;
}

function computeCodexLookCell(angleRad: number): { row: number; col: number } {
  // 16 clockwise sectors across rows 9 (0..7) and 10 (8..15), starting from top (-PI/2)
  const normalized = (angleRad + Math.PI / 2 + Math.PI * 2) % (Math.PI * 2);
  const sector = Math.round((normalized / (Math.PI * 2)) * 16) % 16;
  return {
    row: sector < 8 ? 9 : 10,
    col: sector % 8,
  };
}

/**
 * Scans each row of a loaded Codex spritesheet once to find non-empty cells,
 * preventing transparent blank gaps on rows that contain fewer than 8 frames.
 */
function detectPopulatedRowFrames(
  img: HTMLImageElement,
  columns: number,
  rows: number,
  cellWidth: number,
  cellHeight: number,
): number[][] {
  const result: number[][] = [];
  const probe = document.createElement('canvas');
  probe.width = cellWidth;
  probe.height = cellHeight;
  const pctx = probe.getContext('2d', { willReadFrequently: true });
  if (!pctx) {
    for (let r = 0; r < rows; r += 1) {
      result.push(Array.from({ length: columns }, (_, c) => c));
    }
    return result;
  }

  for (let r = 0; r < rows; r += 1) {
    const populated: number[] = [];
    for (let c = 0; c < columns; c += 1) {
      pctx.clearRect(0, 0, cellWidth, cellHeight);
      pctx.drawImage(
        img,
        c * cellWidth,
        r * cellHeight,
        cellWidth,
        cellHeight,
        0,
        0,
        cellWidth,
        cellHeight,
      );
      const data = pctx.getImageData(0, 0, cellWidth, cellHeight).data;
      let nonTransparent = 0;
      // Stride 16 bytes (every 4th pixel) for sub-5ms scan across full atlas
      for (let i = 3; i < data.length; i += 16) {
        if ((data[i] ?? 0) > 16) {
          nonTransparent += 1;
          if (nonTransparent >= 32) break;
        }
      }
      if (nonTransparent >= 32) {
        populated.push(c);
      }
    }
    result.push(populated);
  }
  return result;
}

function renderCodexFrame(ts: number): void {
  if (!currentPet?.codex || !spriteImg || !spriteImg.complete || spriteImg.naturalWidth === 0) {
    return;
  }
  const meta = currentPet.codex;
  const state: PetState = snapshot?.display.state ?? 'idle';
  const isWaving = Boolean(snapshot?.display.waving) || ts < clickWaveUntil;
  const isActivelyDragging = isPointerDown && didDrag && ts - lastDragMoveTs < DRAG_RUN_HOLD_MS;

  let row = isWaving ? 3 : CODEX_ROW_BY_STATE[state];
  let lookCol: number | null = null;

  if (isActivelyDragging) {
    // Drag locomotion: play Run Left (row 2) or Run / Run Right (row 1) based on horizontal delta
    row = dragDirection === 'left' ? CODEX_ROW_RUN_LEFT : CODEX_ROW_RUN_RIGHT;
  } else if (meta.version === 2 && !isWaving && lastCursor && ts - lastCursorTs < 1500) {
    const canVirtualLook = lastCursor.source === 'virtual' && lastCursor.distance > 20;
    const canUserLook =
      lastCursor.source === 'user' &&
      (snapshot?.config.cursorLook ?? true) &&
      state === 'idle' &&
      lastCursor.distance > 28 &&
      lastCursor.distance < 480;

    if (canVirtualLook || canUserLook) {
      const look = computeCodexLookCell(lastCursor.angleRad);
      const lookRowFrames = spriteRowFrames[look.row];
      if (!lookRowFrames || lookRowFrames.includes(look.col)) {
        row = look.row;
        lookCol = look.col;
      }
    }
  }

  let col: number;
  if (lookCol !== null) {
    col = lookCol;
  } else {
    let activeCols = spriteRowFrames[row];
    if (!activeCols || activeCols.length === 0) {
      // Fallback to idle row (0) if target state row has no frames
      row = 0;
      activeCols = spriteRowFrames[0];
    }
    const cols =
      activeCols && activeCols.length > 0
        ? activeCols
        : Array.from({ length: meta.columns }, (_, i) => i);

    if (row !== lastActiveRow) {
      lastActiveRow = row;
      frameIndex = 0;
      lastFrameTs = ts;
    } else {
      const fpsInterval = isActivelyDragging
        ? 85
        : state === 'working' || state === 'done'
          ? 105
          : 135;
      if (ts - lastFrameTs >= fpsInterval) {
        frameIndex = (frameIndex + 1) % cols.length;
        lastFrameTs = ts;
      }
    }
    col = cols[frameIndex % cols.length] ?? 0;
  }

  if (canvasEl.width !== meta.cellWidth || canvasEl.height !== meta.cellHeight) {
    canvasEl.width = meta.cellWidth;
    canvasEl.height = meta.cellHeight;
  }
  ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
  ctx.drawImage(
    spriteImg,
    col * meta.cellWidth,
    row * meta.cellHeight,
    meta.cellWidth,
    meta.cellHeight,
    0,
    0,
    canvasEl.width,
    canvasEl.height,
  );
}

function pickRandom<T>(items: T[], avoid?: T): T | null {
  if (items.length === 0) return null;
  if (items.length === 1) return items[0] ?? null;
  const filtered = avoid !== undefined ? items.filter((i) => i !== avoid) : items;
  const pool = filtered.length > 0 ? filtered : items;
  return pool[Math.floor(Math.random() * pool.length)] ?? null;
}

function pickDshAnimForState(pet: PetRecord, state: PetState): string | null {
  const dsh = pet.dsh;
  if (!dsh) return null;
  if (state !== 'idle') {
    const slotIdx = DSH_SLOT_BY_STATE[state];
    const pool = dsh.workStatus[slotIdx] ?? [];
    if (pool.length > 0) return pickRandom(pool, currentVideoAnim);
  }
  return pickRandom(dsh.idle, currentVideoAnim);
}

function playDshVideo(pet: PetRecord, animName: string, once: boolean): void {
  if (!animName) return;
  if (animName === currentVideoAnim && !once) return;

  currentVideoAnim = animName;
  dshOneShotActive = once;
  const nextSlot: 0 | 1 = activeVideoSlot === 0 ? 1 : 0;
  const nextEl = nextSlot === 0 ? videoAEl : videoBEl;
  const oldEl = activeVideoSlot === 0 ? videoAEl : videoBEl;

  const preferredExt = platform === 'darwin' ? '.mov' : '.webm';
  nextEl.src = assetUrl(pet.id, `anim/${animName}${preferredExt}`);
  nextEl.loop = !once;
  nextEl.muted = true;
  nextEl.playsInline = true;

  nextEl.onended = once
    ? () => {
        dshOneShotActive = false;
        currentVideoAnim = '';
        if (currentPet?.dsh) {
          const next = pickDshAnimForState(currentPet, snapshot?.display.state ?? 'idle');
          if (next) playDshVideo(currentPet, next, false);
        }
      }
    : null;

  const onReady = (): void => {
    nextEl.removeEventListener('loadeddata', onReady);
    nextEl.classList.add('is-front');
    oldEl.classList.remove('is-front');
    oldEl.pause();
    activeVideoSlot = nextSlot;
    void nextEl.play().catch(() => {});
  };

  nextEl.addEventListener('loadeddata', onReady, { once: true });
  nextEl.load();
}

function syncPetAsset(snap: DaemonSnapshot): void {
  const nextPet = snap.pets.find((p) => p.id === snap.config.activePetId) ?? snap.pets[0] ?? null;
  const petChanged = nextPet?.id !== currentPet?.id;
  currentPet = nextPet;

  document.documentElement.style.setProperty('--pet-scale', String(snap.config.scale));
  shellEl.style.opacity = String(snap.config.opacity);

  if (!nextPet) {
    canvasEl.hidden = true;
    videoStackEl.hidden = true;
    emptyBadgeEl.hidden = false;
    emptyBadgeEl.dataset.state = snap.display.state;
    return;
  }

  emptyBadgeEl.hidden = true;

  if (nextPet.codex) {
    videoStackEl.hidden = true;
    videoAEl.pause();
    videoBEl.pause();
    canvasEl.hidden = false;

    const key = `${nextPet.id}:${nextPet.codex.spritesheetFile}`;
    if (key !== loadedSpriteKey) {
      loadedSpriteKey = key;
      spriteRowFrames = [];
      lastActiveRow = -1;
      frameIndex = 0;
      const meta = nextPet.codex;
      const img = new Image();
      img.onload = () => {
        if (loadedSpriteKey !== key) return;
        spriteRowFrames = detectPopulatedRowFrames(
          img,
          meta.columns,
          meta.rows,
          meta.cellWidth,
          meta.cellHeight,
        );
      };
      img.src = assetUrl(nextPet.id, meta.spritesheetFile);
      spriteImg = img;
    }
    return;
  }

  if (nextPet.dsh) {
    canvasEl.hidden = true;
    videoStackEl.hidden = false;
    if (petChanged) {
      currentVideoAnim = '';
      dshOneShotActive = false;
    }
    if (!dshOneShotActive) {
      const targetAnim = pickDshAnimForState(nextPet, snap.display.state);
      if (targetAnim) {
        const isTerminal = snap.display.state === 'done' || snap.display.state === 'error';
        playDshVideo(nextPet, targetAnim, isTerminal);
      }
    }
  }
}

function syncBubble(snap: DaemonSnapshot): void {
  const { display, config } = snap;
  const hasMessage = Boolean(display.title || display.detail);
  const daemonWantsBubble =
    config.showBubble && hasMessage && (display.state !== 'idle' || display.waving);

  // Keep bubble pinned while user is actively hovering or composing a reply
  if (!daemonWantsBubble && (replyOpen || (bubbleHovered && !bubbleEl.hidden))) {
    return;
  }

  bubbleEl.dataset.state = display.state;
  bubbleEl.hidden = !daemonWantsBubble;
  if (!daemonWantsBubble) {
    replyOpen = false;
    replyConversationId = null;
    replyTriggerEl.hidden = true;
    replyFormEl.hidden = true;
    replyErrorEl.hidden = true;
    replyErrorEl.textContent = '';
    return;
  }

  const resolvedTitle = display.title || '对话';
  bubbleTitleEl.textContent = resolvedTitle;
  bubbleTitleEl.title = resolvedTitle;
  bubbleDetailEl.textContent = display.detail;

  const canShowReply =
    display.canReply && Boolean(display.conversationId) && display.conversationId !== 'default';

  if (canShowReply) {
    replyConversationId = display.conversationId;
  } else if (!replyOpen) {
    replyConversationId = null;
  }

  if (replyOpen && replyConversationId) {
    replyTriggerEl.hidden = true;
    replyFormEl.hidden = false;
  } else {
    replyFormEl.hidden = true;
    replyTriggerEl.hidden = !canShowReply;
    if (!canShowReply) {
      replyErrorEl.hidden = true;
      replyErrorEl.textContent = '';
    }
  }
}

function applySnapshot(next: DaemonSnapshot): void {
  snapshot = next;
  syncPetAsset(next);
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

// Drag & click handling on pet stage
let dragStartX = 0;
let dragStartY = 0;
let lastScreenX = 0;
let lastScreenY = 0;
let isPointerDown = false;
let didDrag = false;
let dragDirection: 'left' | 'right' | null = null;
let dragAccumDx = 0;
let lastDragMoveTs = 0;

stageEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  isPointerDown = true;
  didDrag = false;
  dragDirection = null;
  dragAccumDx = 0;
  lastDragMoveTs = 0;
  dragStartX = e.screenX;
  dragStartY = e.screenY;
  lastScreenX = e.screenX;
  lastScreenY = e.screenY;
  stageEl.setPointerCapture(e.pointerId);
});

stageEl.addEventListener('pointermove', (e) => {
  if (!isPointerDown) return;
  if (snapshot?.config.lockPosition) return;
  const totalDist = Math.hypot(e.screenX - dragStartX, e.screenY - dragStartY);
  if (!didDrag && totalDist < 5) return;
  didDrag = true;
  stageEl.classList.add('dragging');
  const dx = e.screenX - lastScreenX;
  const dy = e.screenY - lastScreenY;
  lastScreenX = e.screenX;
  lastScreenY = e.screenY;
  if (dx !== 0 || dy !== 0) {
    lastDragMoveTs = performance.now();
    if (dx > 0) {
      if (dragDirection === null || dragDirection === 'right') {
        dragDirection = 'right';
        dragAccumDx = 0;
      } else {
        dragAccumDx += dx;
        if (dragAccumDx >= DRAG_FLIP_THRESHOLD_PX) {
          dragDirection = 'right';
          dragAccumDx = 0;
        }
      }
    } else if (dx < 0) {
      if (dragDirection === null || dragDirection === 'left') {
        dragDirection = 'left';
        dragAccumDx = 0;
      } else {
        dragAccumDx += dx;
        if (dragAccumDx <= -DRAG_FLIP_THRESHOLD_PX) {
          dragDirection = 'left';
          dragAccumDx = 0;
        }
      }
    }
    window.agyPetBridge.movePetBy(dx, dy);
  }
});

const finishDrag = (): void => {
  if (!isPointerDown) return;
  isPointerDown = false;
  dragDirection = null;
  dragAccumDx = 0;
  lastDragMoveTs = 0;
  stageEl.classList.remove('dragging');
  if (didDrag) {
    void window.agyPetBridge.commitPetPosition();
  }
};

stageEl.addEventListener('pointerup', () => {
  const wasDrag = didDrag;
  finishDrag();
  if (wasDrag) return;

  if (!currentPet) {
    window.agyPetBridge.openManager();
    return;
  }

  // Friendly click reaction
  if (currentPet.codex) {
    clickWaveUntil = performance.now() + 1400;
  } else if (currentPet.dsh && currentPet.dsh.clicks.length > 0) {
    const clip = pickRandom(currentPet.dsh.clicks, currentVideoAnim);
    if (clip) playDshVideo(currentPet, clip, true);
  }
});

stageEl.addEventListener('pointercancel', finishDrag);

stageEl.addEventListener('dblclick', () => {
  if (!currentPet) {
    window.agyPetBridge.openManager();
    return;
  }
  void postApi('/api/focus-host');
});

stageEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  window.agyPetBridge.showContextMenu();
});

bubbleHeaderEl.addEventListener('click', (e) => {
  if (e.target === bubbleCloseEl) return;
  void postApi('/api/focus-host');
});

bubbleDetailEl.addEventListener('click', () => {
  void postApi('/api/focus-host');
});

bubbleEl.addEventListener('pointerenter', () => {
  bubbleHovered = true;
});

bubbleEl.addEventListener('pointerleave', () => {
  bubbleHovered = false;
  if (!replyOpen && snapshot) {
    syncBubble(snapshot);
  }
});

bubbleCloseEl.addEventListener('click', (e) => {
  e.stopPropagation();
  replyOpen = false;
  bubbleHovered = false;
  replyFormEl.hidden = true;
  replyTriggerEl.hidden = true;
  bubbleEl.hidden = true;
  void postApi('/api/dismiss', { conversationId: snapshot?.display.conversationId });
});

replyTriggerEl.addEventListener('click', (e) => {
  e.stopPropagation();
  replyOpen = true;
  replyTriggerEl.hidden = true;
  replyFormEl.hidden = false;
  replyErrorEl.hidden = true;
  replyErrorEl.textContent = '';
  replyInputEl.focus();
});

replyInputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    replyOpen = false;
    replyFormEl.hidden = true;
    replyErrorEl.hidden = true;
    replyErrorEl.textContent = '';
    if (snapshot) syncBubble(snapshot);
  }
});

replyFormEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = replyInputEl.value.trim();
  if (!text) return;
  const targetConvId = replyConversationId || snapshot?.display.conversationId;
  replyInputEl.disabled = true;
  replyErrorEl.hidden = true;
  try {
    const res = await postApi('/api/reply', {
      conversationId: targetConvId,
      text,
    });
    if (res.ok) {
      replyInputEl.value = '';
      replyOpen = false;
      replyFormEl.hidden = true;
      if (snapshot) syncBubble(snapshot);
    } else {
      replyErrorEl.textContent = typeof res.error === 'string' ? res.error : '发送失败';
      replyErrorEl.hidden = false;
    }
  } catch {
    replyErrorEl.textContent = '发送失败，请检查 reply-bridge 状态';
    replyErrorEl.hidden = false;
  } finally {
    replyInputEl.disabled = false;
  }
});

function animationLoop(ts: number): void {
  renderCodexFrame(ts);
  requestAnimationFrame(animationLoop);
}

async function boot(): Promise<void> {
  const conn = await window.agyPetBridge.getConnection();
  daemonUrl = conn.daemonUrl;
  daemonToken = conn.daemonToken;
  platform = conn.platform;

  window.agyPetBridge.onCursorUpdate((vec) => {
    lastCursor = vec;
    lastCursorTs = performance.now();
  });

  if (daemonUrl && daemonToken) {
    connectSse();
  }
  requestAnimationFrame(animationLoop);
}

void boot();
