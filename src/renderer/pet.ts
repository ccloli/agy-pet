import './bridge-types.ts';
import {
  ACTIVE_WORK_STATES,
  decideDshTransition,
  getDshPoolForState,
  hasDedicatedDshPool,
  pickDshAnimFromPool,
  pickDshIdleNext,
  shouldRotateDshClip,
  type DshOneShotReason,
} from '../core/dsh-playback.ts';
import { resolveLocale, t, type MessageKey } from '../core/i18n.ts';
import type {
  DaemonSnapshot,
  Locale,
  PetRecord,
  PetState,
  SessionBubbleItem,
} from '../core/types.ts';
import type { CursorVector } from '../electron/preload.ts';

const shellEl = document.getElementById('pet-shell') as HTMLElement;
const bubbleStackEl = document.getElementById('bubble-stack') as HTMLElement;

const stageEl = document.getElementById('pet-stage') as HTMLElement;
const canvasEl = document.getElementById('pet-canvas') as HTMLCanvasElement;
const ctx = canvasEl.getContext('2d', { willReadFrequently: true })!;
const videoStackEl = document.getElementById('pet-video-stack') as HTMLElement;
const videoAEl = document.getElementById('pet-video-a') as HTMLVideoElement;
const videoBEl = document.getElementById('pet-video-b') as HTMLVideoElement;
const emptyBadgeEl = document.getElementById('empty-badge') as HTMLElement;

// Tiny offscreen canvas used for pixel-accurate alpha hit-testing on <video> pets
const videoHitCanvas = document.createElement('canvas');
videoHitCanvas.width = 7;
videoHitCanvas.height = 7;
const videoHitCtx = videoHitCanvas.getContext('2d', { willReadFrequently: true });

let lastIgnoreMouse: boolean | null = null;
let lastMouseClientX = -1;
let lastMouseClientY = -1;

let daemonUrl = '';
let daemonToken = '';
let platform: NodeJS.Platform = 'win32';
let snapshot: DaemonSnapshot | null = null;
let currentPet: PetRecord | null = null;
let currentLocale: Locale = resolveLocale('auto', navigator.language);

function tr(key: MessageKey, vars?: Record<string, string | number>): string {
  return t(currentLocale, key, vars);
}

function applyPetTranslations(locale: Locale): void {
  currentLocale = locale;
  document.documentElement.lang = locale;
  bubbleStackEl.setAttribute('aria-label', tr('pet.bubbleStackAria'));
  stageEl.setAttribute('aria-label', tr('pet.stageAria'));
  const emptySub = emptyBadgeEl.querySelector('.empty-sub');
  if (emptySub) emptySub.textContent = tr('pet.emptySub');
}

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

// Multi-session bubble stack interactive state
const bubbleCards = new Map<string, BubbleCardRefs>();
let stackHovered = false;
let userPinnedConvId: string | null = null;
let replyOpenConvId: string | null = null;
let syncingStack = false;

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
let frontVideoToken = 0;
let frontVideoPetId = '';
let frontVideoAnim = '';
let frontVideoWasCategory = false;
let pendingVideoPetId = '';
let pendingVideoAnim = '';
let currentDshState: PetState | null = null;
let dshOneShotReason: DshOneShotReason | null = null;
let dshDoneConvId: string | null = null;
let dshDragActive = false;
let videoPlayToken = 0;
let outgoingPauseTimer: ReturnType<typeof setTimeout> | null = null;
const VIDEO_CROSSFADE_MS = 220;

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

function isCanvasOpaqueAt(clientX: number, clientY: number): boolean {
  if (canvasEl.hidden || canvasEl.width === 0 || canvasEl.height === 0) return false;
  const rect = canvasEl.getBoundingClientRect();
  if (!pointInRect(clientX, clientY, rect)) return false;

  const px = Math.floor(((clientX - rect.left) / rect.width) * canvasEl.width);
  const py = Math.floor(((clientY - rect.top) / rect.height) * canvasEl.height);
  const radius = 3;
  const sx = Math.max(0, px - radius);
  const sy = Math.max(0, py - radius);
  const sw = Math.min(canvasEl.width - sx, radius * 2 + 1);
  const sh = Math.min(canvasEl.height - sy, radius * 2 + 1);
  if (sw <= 0 || sh <= 0) return false;

  try {
    const data = ctx.getImageData(sx, sy, sw, sh).data;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 20) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function isVideoOpaqueAt(clientX: number, clientY: number): boolean {
  if (videoStackEl.hidden) return false;
  const rect = videoStackEl.getBoundingClientRect();
  if (!pointInRect(clientX, clientY, rect)) return false;

  const video = activeVideoSlot === 0 ? videoAEl : videoBEl;
  if (!videoHitCtx || video.videoWidth === 0 || video.videoHeight === 0 || video.readyState < 2) {
    return true;
  }

  // Compute object-fit: contain box inside videoStackEl
  const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const drawnW = video.videoWidth * scale;
  const drawnH = video.videoHeight * scale;
  const offsetX = rect.left + (rect.width - drawnW) / 2;
  const offsetY = rect.top + (rect.height - drawnH) / 2;
  if (
    clientX < offsetX ||
    clientX > offsetX + drawnW ||
    clientY < offsetY ||
    clientY > offsetY + drawnH
  ) {
    return false;
  }

  const vx = Math.floor(((clientX - offsetX) / drawnW) * video.videoWidth);
  const vy = Math.floor(((clientY - offsetY) / drawnH) * video.videoHeight);
  const radius = 3;
  const sx = Math.max(0, vx - radius);
  const sy = Math.max(0, vy - radius);
  const sw = Math.min(video.videoWidth - sx, radius * 2 + 1);
  const sh = Math.min(video.videoHeight - sy, radius * 2 + 1);
  if (sw <= 0 || sh <= 0) return false;

  try {
    videoHitCtx.clearRect(0, 0, videoHitCanvas.width, videoHitCanvas.height);
    videoHitCtx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
    const data = videoHitCtx.getImageData(0, 0, sw, sh).data;
    for (let i = 3; i < data.length; i += 4) {
      if ((data[i] ?? 0) > 20) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function isPointInteractive(clientX: number, clientY: number): boolean {
  if (isPointerDown) return true;
  if (
    performance.now() < clickHoldUntil &&
    pointInRect(clientX, clientY, stageEl.getBoundingClientRect(), 4)
  ) {
    return true;
  }
  if (!bubbleStackEl.hidden) {
    for (const refs of bubbleCards.values()) {
      if (pointInRect(clientX, clientY, refs.detailsEl.getBoundingClientRect(), 2)) {
        return true;
      }
    }
  }
  if (
    !emptyBadgeEl.hidden &&
    pointInRect(clientX, clientY, emptyBadgeEl.getBoundingClientRect(), 2)
  ) {
    return true;
  }
  if (isCanvasOpaqueAt(clientX, clientY)) return true;
  if (isVideoOpaqueAt(clientX, clientY)) return true;
  return false;
}

function setMouseIgnore(ignore: boolean): void {
  if (lastIgnoreMouse === ignore) return;
  lastIgnoreMouse = ignore;
  window.agyPetBridge.setIgnoreMouseEvents(ignore);
}

function refreshMousePassThrough(): void {
  if (isPointerDown) {
    setMouseIgnore(false);
    return;
  }
  if (lastMouseClientX < 0 || lastMouseClientY < 0) {
    setMouseIgnore(true);
    return;
  }
  setMouseIgnore(!isPointInteractive(lastMouseClientX, lastMouseClientY));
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

function getDshRandomAnimations(): boolean {
  return snapshot?.config.dshRandomAnimations ?? true;
}

function getFrontVideoEl(): HTMLVideoElement {
  return activeVideoSlot === 0 ? videoAEl : videoBEl;
}

function getBackVideoEl(): HTMLVideoElement {
  return activeVideoSlot === 0 ? videoBEl : videoAEl;
}

function cancelPendingDshLoad(): void {
  if (!pendingVideoAnim && !pendingVideoPetId) return;
  videoPlayToken += 1;
  pendingVideoPetId = '';
  pendingVideoAnim = '';
  const backEl = getBackVideoEl();
  backEl.onended = null;
  backEl.onerror = null;
}

function resetDshVideoState(): void {
  videoPlayToken += 1;
  if (outgoingPauseTimer) {
    clearTimeout(outgoingPauseTimer);
    outgoingPauseTimer = null;
  }
  videoAEl.onended = null;
  videoAEl.onerror = null;
  videoBEl.onended = null;
  videoBEl.onerror = null;
  videoAEl.pause();
  videoBEl.pause();
  frontVideoToken = 0;
  frontVideoPetId = '';
  frontVideoAnim = '';
  frontVideoWasCategory = false;
  pendingVideoPetId = '';
  pendingVideoAnim = '';
  currentDshState = null;
  dshDragActive = false;
  dshOneShotReason = null;
  dshDoneConvId = null;
}

function pickDshAnimForState(pet: PetRecord, state: PetState, avoidAnim?: string): string | null {
  if (!pet.dsh) return null;
  const pool = getDshPoolForState(pet.dsh, state);
  return pickDshAnimFromPool(pool, getDshRandomAnimations(), avoidAnim);
}

function playDshForState(pet: PetRecord, state: PetState, conversationId: string | null): void {
  if (!pet.dsh) return;
  currentDshState = state;
  const targetAnim = pickDshAnimForState(pet, state, frontVideoAnim || pendingVideoAnim);
  if (!targetAnim) return;
  const isTerminal = (state === 'done' || state === 'error') && hasDedicatedDshPool(pet.dsh, state);
  playDshVideo(
    pet,
    targetAnim,
    isTerminal,
    isTerminal ? state : null,
    isTerminal && state === 'done' ? conversationId : null,
    false,
  );
}

function syncFrontLoopOrRotation(frontEl: HTMLVideoElement, token: number): void {
  if (dshDragActive || dshOneShotReason !== null) return;
  if (!currentPet?.dsh || currentDshState === null) return;
  const randomAnimations = getDshRandomAnimations();
  const activeDeferred =
    ACTIVE_WORK_STATES.has(currentDshState) &&
    !getDshPoolForState(currentPet.dsh, currentDshState).includes(frontVideoAnim);
  if (activeDeferred || shouldRotateDshClip(currentPet.dsh, currentDshState, randomAnimations)) {
    if (frontEl.ended) {
      queueClipEndTransition(frontEl, token);
      frontEl.onended?.(new Event('ended'));
    } else {
      queueClipEndTransition(frontEl, token);
    }
  } else {
    frontEl.loop = true;
    frontEl.onended = null;
  }
}

function queueClipEndTransition(frontEl: HTMLVideoElement, token: number): void {
  frontEl.loop = false;
  frontEl.onended = () => {
    if (token !== frontVideoToken || !frontEl.classList.contains('is-front')) return;
    if (pendingVideoAnim) return;
    if (!currentPet?.dsh || dshDragActive) return;

    const randomAnimations = getDshRandomAnimations();
    const latestState = snapshot?.display.state ?? 'idle';

    if (latestState === 'idle') {
      currentDshState = 'idle';
      const nextIdle = pickDshIdleNext(currentPet.dsh, {
        randomAnimations,
        lastAnim: frontVideoAnim,
        lastWasCategory: frontVideoWasCategory,
      });
      if (!nextIdle) return;
      if (frontVideoPetId === currentPet.id && nextIdle.anim === frontVideoAnim) {
        frontVideoWasCategory = nextIdle.isCategory;
        if (shouldRotateDshClip(currentPet.dsh, 'idle', randomAnimations)) {
          queueClipEndTransition(frontEl, token);
        } else {
          frontEl.loop = true;
          frontEl.onended = null;
        }
        void frontEl.play().catch(() => {});
        return;
      }
      playDshVideo(currentPet, nextIdle.anim, false, null, null, nextIdle.isCategory);
      return;
    }

    const pool = getDshPoolForState(currentPet.dsh, latestState);
    const isTerminal =
      (latestState === 'done' || latestState === 'error') &&
      hasDedicatedDshPool(currentPet.dsh, latestState);
    const targetAnim = pickDshAnimFromPool(
      pool,
      randomAnimations,
      randomAnimations ? frontVideoAnim : undefined,
    );
    if (!targetAnim) return;

    if (!isTerminal && frontVideoPetId === currentPet.id && targetAnim === frontVideoAnim) {
      currentDshState = latestState;
      frontVideoWasCategory = false;
      if (shouldRotateDshClip(currentPet.dsh, latestState, randomAnimations)) {
        queueClipEndTransition(frontEl, token);
      } else {
        frontEl.loop = true;
        frontEl.onended = null;
      }
      void frontEl.play().catch(() => {});
      return;
    }

    currentDshState = latestState;
    playDshVideo(
      currentPet,
      targetAnim,
      isTerminal,
      isTerminal ? latestState : null,
      isTerminal && latestState === 'done' ? (snapshot?.display.conversationId ?? null) : null,
      false,
    );
  };
}

function playDshVideo(
  pet: PetRecord,
  animName: string,
  once: boolean,
  oneShotReason: DshOneShotReason | null = null,
  doneConvId: string | null = null,
  isCategory = false,
): void {
  if (!animName) return;

  // Already visible on front buffer with the same looping clip: keep playing seamlessly
  if (!once && frontVideoPetId === pet.id && animName === frontVideoAnim) {
    cancelPendingDshLoad();
    dshOneShotReason = null;
    dshDoneConvId = null;
    frontVideoWasCategory = isCategory;
    const frontEl = getFrontVideoEl();
    syncFrontLoopOrRotation(frontEl, frontVideoToken);
    if (frontEl.paused || frontEl.ended) {
      void frontEl.play().catch(() => {});
    }
    return;
  }

  // Already loading the exact same looping clip on the back buffer
  if (!once && pendingVideoPetId === pet.id && animName === pendingVideoAnim) {
    return;
  }

  const token = ++videoPlayToken;
  pendingVideoPetId = pet.id;
  pendingVideoAnim = animName;
  dshOneShotReason = once ? oneShotReason : null;
  dshDoneConvId = once && oneShotReason === 'done' ? doneConvId : null;

  const nextSlot: 0 | 1 = activeVideoSlot === 0 ? 1 : 0;
  const nextEl = nextSlot === 0 ? videoAEl : videoBEl;
  const oldEl = activeVideoSlot === 0 ? videoAEl : videoBEl;

  const preferredExt = platform === 'darwin' ? '.mov' : '.webm';
  nextEl.onended = null;
  nextEl.src = assetUrl(pet.id, `anim/${animName}${preferredExt}`);
  nextEl.loop = !once;
  nextEl.muted = true;
  nextEl.playsInline = true;

  nextEl.onerror = () => {
    if (token !== videoPlayToken) return;
    pendingVideoPetId = '';
    pendingVideoAnim = '';
    if (once) {
      dshOneShotReason = null;
      dshDoneConvId = null;
    }
    const fallbackIdle = pet.dsh?.idle[0];
    if (fallbackIdle && fallbackIdle !== animName) {
      playDshVideo(pet, fallbackIdle, false, null, null, false);
    }
  };

  const onReady = (): void => {
    if (token !== videoPlayToken) return;
    if (outgoingPauseTimer) {
      clearTimeout(outgoingPauseTimer);
      outgoingPauseTimer = null;
    }

    // Clear stale handlers on outgoing buffer immediately so it cannot hijack state while fading out
    oldEl.onended = null;
    oldEl.onerror = null;

    const finishSwap = (): void => {
      if (token !== videoPlayToken) return;
      frontVideoToken = token;
      frontVideoPetId = pet.id;
      frontVideoAnim = animName;
      frontVideoWasCategory = isCategory;
      pendingVideoPetId = '';
      pendingVideoAnim = '';

      nextEl.classList.add('is-front');
      oldEl.classList.remove('is-front');
      activeVideoSlot = nextSlot;

      if (once) {
        nextEl.loop = false;
        nextEl.onended = () => {
          if (token !== frontVideoToken || !nextEl.classList.contains('is-front')) return;
          if (pendingVideoAnim) return;
          dshOneShotReason = null;
          dshDoneConvId = null;
          currentDshState = null;
          if (currentPet?.dsh && !dshDragActive) {
            const latestState = snapshot?.display.state ?? 'idle';
            const randomAnimations = getDshRandomAnimations();
            const rawPool = getDshPoolForState(currentPet.dsh, latestState);
            const effectivePool = !randomAnimations && rawPool.length > 0 ? [rawPool[0]!] : rawPool;
            const isTerminal =
              (latestState === 'done' || latestState === 'error') &&
              hasDedicatedDshPool(currentPet.dsh, latestState);
            if (
              !isTerminal &&
              frontVideoPetId === currentPet.id &&
              effectivePool.includes(frontVideoAnim)
            ) {
              currentDshState = latestState;
              frontVideoWasCategory = false;
              syncFrontLoopOrRotation(nextEl, token);
              void nextEl.play().catch(() => {});
              return;
            }
            playDshForState(currentPet, latestState, snapshot?.display.conversationId ?? null);
          }
        };
      } else if (dshDragActive) {
        nextEl.loop = true;
        nextEl.onended = null;
      } else if (currentPet?.id === pet.id && currentPet.dsh && currentDshState) {
        syncFrontLoopOrRotation(nextEl, token);
      } else {
        nextEl.loop = true;
        nextEl.onended = null;
      }

      refreshMousePassThrough();
      // Keep outgoing clip alive during the 200ms crossfade so it fades smoothly without freezing
      outgoingPauseTimer = setTimeout(() => {
        outgoingPauseTimer = null;
        if (!oldEl.classList.contains('is-front')) {
          oldEl.pause();
        }
      }, VIDEO_CROSSFADE_MS);
    };

    void nextEl
      .play()
      .then(() => finishSwap())
      .catch(() => finishSwap());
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
    resetDshVideoState();
    emptyBadgeEl.hidden = false;
    emptyBadgeEl.dataset.state = snap.display.state;
    return;
  }

  emptyBadgeEl.hidden = true;

  if (nextPet.codex) {
    videoStackEl.hidden = true;
    resetDshVideoState();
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
      cancelPendingDshLoad();
      currentDshState = null;
      dshOneShotReason = null;
      dshDoneConvId = null;
      dshDragActive = false;
    }

    const randomAnimations = snap.config.dshRandomAnimations;
    const decision = decideDshTransition({
      petId: nextPet.id,
      dsh: nextPet.dsh,
      petChanged,
      dragActive: dshDragActive,
      randomAnimations,
      oneShotReason: dshOneShotReason,
      doneConvId: dshDoneConvId,
      currentState: currentDshState,
      frontPetId: frontVideoPetId,
      frontAnim: frontVideoAnim,
      pendingPetId: pendingVideoPetId,
      pendingAnim: pendingVideoAnim,
      nextState: snap.display.state,
      nextConversationId: snap.display.conversationId,
      sessions: snap.display.sessions,
    });

    if (decision.kind === 'noop') {
      // Keep playback uninterrupted, while applying any live dshRandomAnimations toggle cleanly at cycle end
      if (
        !dshDragActive &&
        dshOneShotReason === null &&
        !pendingVideoAnim &&
        frontVideoPetId === nextPet.id &&
        frontVideoAnim
      ) {
        syncFrontLoopOrRotation(getFrontVideoEl(), frontVideoToken);
      }
    } else if (decision.kind === 'keep-looping') {
      currentDshState = decision.nextState;
      if (decision.cancelPending) cancelPendingDshLoad();
      const frontEl = getFrontVideoEl();
      syncFrontLoopOrRotation(frontEl, frontVideoToken);
      if (frontEl.paused || frontEl.ended) {
        void frontEl.play().catch(() => {});
      }
    } else if (decision.kind === 'keep-pending') {
      currentDshState = decision.nextState;
    } else if (decision.kind === 'defer-until-end') {
      currentDshState = decision.nextState;
      if (decision.cancelPending) cancelPendingDshLoad();
      const frontEl = getFrontVideoEl();
      if (frontEl.ended) {
        playDshForState(nextPet, decision.nextState, snap.display.conversationId);
      } else {
        queueClipEndTransition(frontEl, frontVideoToken);
      }
    } else if (decision.kind === 'play-now') {
      currentDshState = decision.nextState;
      const avoid = petChanged ? undefined : frontVideoAnim || pendingVideoAnim;
      const targetAnim = pickDshAnimForState(nextPet, decision.nextState, avoid);
      if (targetAnim) {
        playDshVideo(
          nextPet,
          targetAnim,
          decision.once,
          decision.oneShotReason,
          decision.doneConvId,
          false,
        );
      }
    }
  }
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
    // Clicking an expanded completed bubble counts as user confirmation and hides it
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
    }
  };

  // Clicking an already-open card header focuses Antigravity instead of collapsing all cards;
  // clicking a collapsed card header natively expands it via exclusive <details name>.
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
      // Ensure at least one remaining card stays expanded
      const remaining = [...bubbleCards.values()];
      if (!remaining.some((c) => c.detailsEl.open)) {
        const last = remaining[remaining.length - 1];
        if (last) last.detailsEl.open = true;
      }
    }
    void postApi('/api/dismiss', { conversationId: convId });
    refreshMousePassThrough();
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
      }
    } catch {
      replyErrorEl.textContent = tr('pet.replyBridgeError');
      replyErrorEl.hidden = false;
    } finally {
      replyInputEl.disabled = false;
    }
  });

  return refs;
}

const seenDoneUpdatedAt = new Map<string, number>();
const doneGlowTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function triggerDoneGlow(el: HTMLElement): void {
  const prevTimer = doneGlowTimers.get(el);
  if (prevTimer) clearTimeout(prevTimer);
  el.classList.remove('is-just-done');
  // Force reflow so re-triggering on a second completion in the same conversation restarts cleanly
  void el.offsetWidth;
  el.classList.add('is-just-done');
  const timer = setTimeout(() => {
    el.classList.remove('is-just-done');
    doneGlowTimers.delete(el);
  }, 2100);
  doneGlowTimers.set(el, timer);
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
  const incoming = config.showBubble
    ? display.sessions.filter(
        (s) => Boolean(s.title || s.detail) && (s.state !== 'idle' || s.waving),
      )
    : [];

  // Build effective session list, keeping actively-replied or hovered cards alive until mouse leaves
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
    return;
  }

  if (userPinnedConvId && !effective.some((s) => s.conversationId === userPinnedConvId)) {
    userPinnedConvId = null;
  }

  const desiredOpenId = replyOpenConvId ?? userPinnedConvId ?? effective[0]?.conversationId ?? null;

  // Render lowest-priority sessions stacked on top, highest-priority session at bottom right above pet
  const visualOrder = [...effective].reverse();
  const keepIds = new Set(visualOrder.map((s) => s.conversationId));

  syncingStack = true;
  try {
    // Remove expired cards (unless hovering and user is inspecting them)
    for (const [id, refs] of bubbleCards) {
      if (!keepIds.has(id)) {
        refs.detailsEl.remove();
        bubbleCards.delete(id);
      }
    }

    // Create missing cards and update all in-place
    for (const item of visualOrder) {
      let refs = bubbleCards.get(item.conversationId);
      if (!refs) {
        refs = createBubbleCard(item);
        bubbleCards.set(item.conversationId, refs);
        bubbleStackEl.appendChild(refs.detailsEl);
      }
      updateBubbleCard(refs, item, item.conversationId === desiredOpenId);
    }

    // Reorder DOM nodes only when no reply input is open so typing focus is never disrupted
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
  }
}

function applySnapshot(next: DaemonSnapshot): void {
  snapshot = next;
  applyPetTranslations(resolveLocale(next.config.language, navigator.language));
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
const DOUBLE_TAP_WINDOW_MS = 400;
const DOUBLE_TAP_MAX_DIST_PX = 14;
let dragStartX = 0;
let dragStartY = 0;
let lastScreenX = 0;
let lastScreenY = 0;
let isPointerDown = false;
let activePointerId: number | null = null;
let didDrag = false;
let dragDirection: 'left' | 'right' | null = null;
let dragAccumDx = 0;
let lastDragMoveTs = 0;
let clickHoldUntil = 0;
let lastTapTs = 0;
let lastTapScreenX = 0;
let lastTapScreenY = 0;
let lastDoubleClickTs = 0;

function triggerStageDoubleClick(): void {
  const now = performance.now();
  if (now - lastDoubleClickTs < DOUBLE_TAP_WINDOW_MS) return;
  lastDoubleClickTs = now;
  lastTapTs = 0;
  clickHoldUntil = 0;
  if (!currentPet) {
    window.agyPetBridge.openManager();
    return;
  }
  focusAntigravityHost();
}

stageEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  lastMouseClientX = e.clientX;
  lastMouseClientY = e.clientY;
  isPointerDown = true;
  activePointerId = e.pointerId;
  didDrag = false;
  dragDirection = null;
  dragAccumDx = 0;
  lastDragMoveTs = 0;
  dragStartX = e.screenX;
  dragStartY = e.screenY;
  lastScreenX = e.screenX;
  lastScreenY = e.screenY;
  setMouseIgnore(false);
});

stageEl.addEventListener('pointermove', (e) => {
  if (!isPointerDown) return;
  // If left mouse button was released outside our window (e.g. screenshot overlay stole pointerup),
  // release the drag immediately so the pet never stays stuck to the cursor.
  if ((e.buttons & 1) === 0) {
    finishDrag();
    return;
  }
  if (snapshot?.config.lockPosition) return;
  const totalDist = Math.hypot(e.screenX - dragStartX, e.screenY - dragStartY);
  if (!didDrag) {
    if (totalDist < 5) return;
    didDrag = true;
    lastTapTs = 0;
    clickHoldUntil = 0;
    try {
      stageEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore if pointer is no longer active
    }
    window.agyPetBridge.startPetDrag();
  }
  stageEl.classList.add('dragging');
  if (currentPet?.dsh && !dshDragActive && currentPet.dsh.drag.length > 0) {
    dshDragActive = true;
    dshOneShotReason = null;
    dshDoneConvId = null;
    const dragClip = pickDshAnimFromPool(currentPet.dsh.drag, getDshRandomAnimations());
    if (dragClip) playDshVideo(currentPet, dragClip, false);
  }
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
    window.agyPetBridge.updatePetDrag();
  }
});

const finishDrag = (): void => {
  if (!isPointerDown) return;
  isPointerDown = false;
  if (activePointerId !== null) {
    try {
      if (stageEl.hasPointerCapture(activePointerId)) {
        stageEl.releasePointerCapture(activePointerId);
      }
    } catch {
      // ignore release race
    }
    activePointerId = null;
  }
  dragDirection = null;
  dragAccumDx = 0;
  lastDragMoveTs = 0;
  stageEl.classList.remove('dragging');
  if (dshDragActive) {
    dshDragActive = false;
    currentDshState = null;
    if (currentPet?.dsh) {
      const nextState = snapshot?.display.state ?? 'idle';
      playDshForState(currentPet, nextState, snapshot?.display.conversationId ?? null);
    }
  }
  if (didDrag) {
    void window.agyPetBridge.endPetDrag();
  }
  refreshMousePassThrough();
};

stageEl.addEventListener('pointerup', (e) => {
  if (e.button !== 0) return;
  lastMouseClientX = e.clientX;
  lastMouseClientY = e.clientY;
  const wasDrag = didDrag;
  if (!wasDrag) {
    // Keep pet clickable across double-click window even if a click animation shifts silhouette pixels
    clickHoldUntil = performance.now() + DOUBLE_TAP_WINDOW_MS + 60;
  }
  finishDrag();
  if (wasDrag) return;

  if (!currentPet) {
    window.agyPetBridge.openManager();
    return;
  }

  const now = performance.now();
  const isDoubleTap =
    lastTapTs > 0 &&
    now - lastTapTs <= DOUBLE_TAP_WINDOW_MS &&
    Math.hypot(e.screenX - lastTapScreenX, e.screenY - lastTapScreenY) <= DOUBLE_TAP_MAX_DIST_PX;

  if (isDoubleTap) {
    triggerStageDoubleClick();
    return;
  }

  lastTapTs = now;
  lastTapScreenX = e.screenX;
  lastTapScreenY = e.screenY;

  // Friendly click reaction
  if (currentPet.codex) {
    clickWaveUntil = now + 1400;
  } else if (currentPet.dsh && currentPet.dsh.clicks.length > 0) {
    const clip = pickDshAnimFromPool(
      currentPet.dsh.clicks,
      getDshRandomAnimations(),
      frontVideoAnim || pendingVideoAnim,
    );
    if (clip) playDshVideo(currentPet, clip, true, 'click');
  }
});

stageEl.addEventListener('pointercancel', finishDrag);
stageEl.addEventListener('lostpointercapture', finishDrag);
window.addEventListener('pointerup', finishDrag);
window.addEventListener('blur', () => {
  lastIgnoreMouse = null;
  finishDrag();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    lastIgnoreMouse = null;
    finishDrag();
  }
});

stageEl.addEventListener('dblclick', () => {
  triggerStageDoubleClick();
});

window.addEventListener(
  'mousemove',
  (e) => {
    // Also detect stale drags if mouse moves over window without left button pressed
    if (isPointerDown && (e.buttons & 1) === 0) {
      finishDrag();
    }
    lastMouseClientX = e.clientX;
    lastMouseClientY = e.clientY;
    refreshMousePassThrough();
  },
  { passive: true },
);

document.addEventListener('mouseleave', () => {
  lastMouseClientX = -1;
  lastMouseClientY = -1;
  if (!isPointerDown) {
    lastIgnoreMouse = null;
    setMouseIgnore(true);
  }
});

stageEl.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  window.agyPetBridge.showContextMenu();
});

bubbleStackEl.addEventListener('pointerenter', () => {
  stackHovered = true;
});

bubbleStackEl.addEventListener('pointerleave', () => {
  stackHovered = false;
  if (!replyOpenConvId && snapshot) {
    syncBubble(snapshot);
  }
});

function animationLoop(ts: number): void {
  renderCodexFrame(ts);
  requestAnimationFrame(animationLoop);
}

async function boot(): Promise<void> {
  applyPetTranslations(currentLocale);
  const conn = await window.agyPetBridge.getConnection();
  daemonUrl = conn.daemonUrl;
  daemonToken = conn.daemonToken;
  platform = conn.platform;

  window.agyPetBridge.onCursorUpdate((vec) => {
    lastCursor = vec;
    lastCursorTs = performance.now();
  });

  window.agyPetBridge.onLayoutHint((hint) => {
    shellEl.dataset.bubblePlacement = hint.bubblePlacement;
    shellEl.style.setProperty('--pet-offset-x', `${Math.round(hint.petOffsetX)}px`);
    shellEl.style.setProperty('--bubble-offset-x', `${Math.round(hint.bubbleOffsetX)}px`);
    refreshMousePassThrough();
  });

  window.agyPetBridge.onDragCancel(() => {
    lastIgnoreMouse = null;
    finishDrag();
  });

  window.agyPetBridge.onIgnoreMouseSync((ignore) => {
    lastIgnoreMouse = ignore;
  });

  if (daemonUrl && daemonToken) {
    connectSse();
  }
  requestAnimationFrame(animationLoop);
}

void boot();
