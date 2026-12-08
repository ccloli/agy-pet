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
import type { DaemonSnapshot, Locale, PetRecord, PetState } from '../core/types.ts';
import type { CursorVector } from '../electron/preload.ts';

const shellEl = document.getElementById('pet-shell') as HTMLElement;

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
  stageEl.setAttribute('aria-label', tr('pet.stageAria'));
  const emptySub = emptyBadgeEl.querySelector('.empty-sub');
  if (emptySub) emptySub.textContent = tr('pet.emptySub');
}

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
let cancelPendingVideoFrame: (() => void) | null = null;
const VIDEO_OUTGOING_FADE_MS = 70;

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
  if (cancelPendingVideoFrame) {
    cancelPendingVideoFrame();
    cancelPendingVideoFrame = null;
  }
  if (!pendingVideoAnim && !pendingVideoPetId) return;
  videoPlayToken += 1;
  pendingVideoPetId = '';
  pendingVideoAnim = '';
  const backEl = getBackVideoEl();
  backEl.onended = null;
  backEl.onerror = null;
  backEl.classList.remove('is-preloading', 'is-leaving');
  backEl.pause();
}

function settleInFlightTransition(): void {
  if (outgoingPauseTimer) {
    clearTimeout(outgoingPauseTimer);
    outgoingPauseTimer = null;
  }
  const frontEl = getFrontVideoEl();
  const backEl = getBackVideoEl();
  if (frontVideoAnim) {
    frontEl.classList.remove('is-preloading', 'is-leaving');
    frontEl.classList.add('is-front', 'is-instant');
    void frontEl.offsetWidth;
  }
  backEl.classList.remove('is-front', 'is-preloading', 'is-leaving', 'is-instant');
  backEl.pause();
}

function waitForDecodedVideoFrame(video: HTMLVideoElement, cb: () => void): () => void {
  let finished = false;
  let rvfcId: number | null = null;
  let rafId: number | null = null;
  const cleanupHandles = (): void => {
    clearTimeout(fallbackTimer);
    if (rvfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
      try {
        video.cancelVideoFrameCallback(rvfcId);
      } catch {
        // ignore cancel race
      }
      rvfcId = null;
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
  const finish = (): void => {
    if (finished) return;
    finished = true;
    cleanupHandles();
    cb();
  };
  const fallbackTimer = setTimeout(finish, 140);
  if (typeof video.requestVideoFrameCallback === 'function') {
    rvfcId = video.requestVideoFrameCallback(() => {
      rvfcId = null;
      // Wait one compositor rAF after rVFC while at opacity 0.002 so the YUVA GPU layer is uploaded
      rafId = requestAnimationFrame(() => {
        rafId = null;
        finish();
      });
    });
  } else {
    rafId = requestAnimationFrame(() => {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        finish();
      });
    });
  }
  return () => {
    if (finished) return;
    finished = true;
    cleanupHandles();
  };
}

function resetDshVideoState(): void {
  videoPlayToken += 1;
  if (cancelPendingVideoFrame) {
    cancelPendingVideoFrame();
    cancelPendingVideoFrame = null;
  }
  if (outgoingPauseTimer) {
    clearTimeout(outgoingPauseTimer);
    outgoingPauseTimer = null;
  }
  videoAEl.onended = null;
  videoAEl.onerror = null;
  videoBEl.onended = null;
  videoBEl.onerror = null;
  videoAEl.classList.remove('is-front', 'is-preloading', 'is-leaving', 'is-instant');
  videoBEl.classList.remove('is-front', 'is-preloading', 'is-leaving', 'is-instant');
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
  if (cancelPendingVideoFrame) {
    cancelPendingVideoFrame();
    cancelPendingVideoFrame = null;
  }
  // Lock current front clip at 100% solid opacity before reusing back buffer
  settleInFlightTransition();

  pendingVideoPetId = pet.id;
  pendingVideoAnim = animName;
  dshOneShotReason = once ? oneShotReason : null;
  dshDoneConvId = once && oneShotReason === 'done' ? doneConvId : null;

  const nextSlot: 0 | 1 = activeVideoSlot === 0 ? 1 : 0;
  const nextEl = nextSlot === 0 ? videoAEl : videoBEl;
  const oldEl = activeVideoSlot === 0 ? videoAEl : videoBEl;

  const preferredExt = platform === 'darwin' ? '.mov' : '.webm';
  nextEl.onended = null;
  nextEl.classList.remove('is-front', 'is-leaving', 'is-instant');
  // Keep opacity at 0.002 during preload so Chromium actively uploads frame 0 to GPU
  nextEl.classList.add('is-preloading');
  nextEl.src = assetUrl(pet.id, `anim/${animName}${preferredExt}`);
  nextEl.loop = !once;
  nextEl.muted = true;
  nextEl.playsInline = true;

  nextEl.onerror = () => {
    if (token !== videoPlayToken) return;
    pendingVideoPetId = '';
    pendingVideoAnim = '';
    nextEl.classList.remove('is-preloading');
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

    // Clear stale handlers on outgoing buffer immediately so it cannot hijack state
    oldEl.onended = null;
    oldEl.onerror = null;

    const finishSwap = (): void => {
      if (token !== videoPlayToken) return;
      cancelPendingVideoFrame = null;
      const hadFront = Boolean(frontVideoAnim);
      frontVideoToken = token;
      frontVideoPetId = pet.id;
      frontVideoAnim = animName;
      frontVideoWasCategory = isCategory;
      pendingVideoPetId = '';
      pendingVideoAnim = '';

      if (hadFront) {
        // Asymmetric transition: outgoing clip drops rapidly (~55ms) to avoid double-image overlap,
        // while incoming clip glides up along a fast logarithmic ease-out curve (110ms).
        oldEl.classList.remove('is-front', 'is-preloading', 'is-instant');
        oldEl.classList.add('is-leaving');
        nextEl.classList.remove('is-preloading', 'is-leaving', 'is-instant');
        nextEl.classList.add('is-front');
      } else {
        oldEl.classList.remove('is-front', 'is-preloading', 'is-leaving', 'is-instant');
        nextEl.classList.remove('is-preloading', 'is-leaving');
        nextEl.classList.add('is-front', 'is-instant');
      }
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
      if (hadFront) {
        outgoingPauseTimer = setTimeout(() => {
          outgoingPauseTimer = null;
          if (!oldEl.classList.contains('is-front')) {
            oldEl.classList.remove('is-leaving', 'is-preloading', 'is-instant');
            oldEl.pause();
          }
        }, VIDEO_OUTGOING_FADE_MS);
      }
    };

    const scheduleSwapAfterDecode = (): void => {
      if (token !== videoPlayToken) return;
      cancelPendingVideoFrame = waitForDecodedVideoFrame(nextEl, finishSwap);
    };

    void nextEl
      .play()
      .then(() => scheduleSwapAfterDecode())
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

function applySnapshot(next: DaemonSnapshot): void {
  snapshot = next;
  applyPetTranslations(resolveLocale(next.config.language, navigator.language));
  syncPetAsset(next);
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
let dragMoveRafId: number | null = null;
let hitTestRafId: number | null = null;

function scheduleDragMoveIpc(): void {
  if (dragMoveRafId !== null) return;
  dragMoveRafId = requestAnimationFrame(() => {
    dragMoveRafId = null;
    if (isPointerDown && didDrag) {
      window.agyPetBridge.updatePetDrag();
    }
  });
}

function scheduleMousePassThrough(): void {
  if (isPointerDown) {
    setMouseIgnore(false);
    return;
  }
  if (hitTestRafId !== null) return;
  hitTestRafId = requestAnimationFrame(() => {
    hitTestRafId = null;
    refreshMousePassThrough();
  });
}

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
    stageEl.classList.add('dragging');
  }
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
    scheduleDragMoveIpc();
  }
});

const finishDrag = (): void => {
  if (!isPointerDown) return;
  isPointerDown = false;
  if (dragMoveRafId !== null) {
    cancelAnimationFrame(dragMoveRafId);
    dragMoveRafId = null;
    if (didDrag) {
      window.agyPetBridge.updatePetDrag();
    }
  }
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
      const statePool = getDshPoolForState(currentPet.dsh, nextState);
      if (frontVideoPetId === currentPet.id && statePool.includes(frontVideoAnim)) {
        // Short drag ended before the drag clip even swapped to front: keep current clip seamlessly
        cancelPendingDshLoad();
        currentDshState = nextState;
        syncFrontLoopOrRotation(getFrontVideoEl(), frontVideoToken);
      } else {
        playDshForState(currentPet, nextState, snapshot?.display.conversationId ?? null);
      }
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
    scheduleMousePassThrough();
  },
  { passive: true },
);

document.addEventListener('mouseleave', () => {
  if (hitTestRafId !== null) {
    cancelAnimationFrame(hitTestRafId);
    hitTestRafId = null;
  }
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
