import type { DshAnimationCategory, DshPetMeta, PetState, SessionBubbleItem } from './types.ts';

export type DshOneShotReason = 'click' | 'done' | 'error';

export const DSH_SLOT_BY_STATE: Record<Exclude<PetState, 'idle'>, number> = {
  thinking: 0,
  working: 1,
  review: 2,
  waiting: 3,
  done: 4,
  error: 5,
};

const ACTIVE_WORK_STATE_LIST: readonly Exclude<PetState, 'idle'>[] = [
  'thinking',
  'working',
  'review',
];

export const ACTIVE_WORK_STATES: ReadonlySet<PetState> = new Set<PetState>(ACTIVE_WORK_STATE_LIST);

export function hasDedicatedDshPool(dsh: DshPetMeta, state: PetState): boolean {
  if (state === 'idle') return dsh.idle.length > 0;
  return (dsh.workStatus[DSH_SLOT_BY_STATE[state]]?.length ?? 0) > 0;
}

export function getDshPoolForState(dsh: DshPetMeta, state: PetState): string[] {
  if (state !== 'idle') {
    const pool = dsh.workStatus[DSH_SLOT_BY_STATE[state]] ?? [];
    if (pool.length > 0) return pool;
  }
  return dsh.idle;
}

export function getValidDshCategories(dsh: DshPetMeta): DshAnimationCategory[] {
  return (dsh.categories ?? []).filter((c) => c.weight > 0 && c.actions.length > 0);
}

export function isDshActiveWorkAnim(dsh: DshPetMeta, animName: string): boolean {
  if (!animName) return false;
  for (const state of ACTIVE_WORK_STATE_LIST) {
    const pool = dsh.workStatus[DSH_SLOT_BY_STATE[state]] ?? [];
    if (pool.includes(animName)) return true;
  }
  return false;
}

export function pickDshAnimFromPool(
  pool: readonly string[],
  randomAnimations: boolean,
  avoidAnim?: string,
  rand: () => number = Math.random,
): string | null {
  if (pool.length === 0) return null;
  if (!randomAnimations || pool.length === 1) {
    return pool[0] ?? null;
  }
  const filtered = avoidAnim ? pool.filter((item) => item !== avoidAnim) : pool;
  const candidates = filtered.length > 0 ? filtered : pool;
  const idx = Math.min(candidates.length - 1, Math.floor(rand() * candidates.length));
  return candidates[idx] ?? candidates[0] ?? null;
}

export function shouldRotateDshClip(
  dsh: DshPetMeta,
  state: PetState,
  randomAnimations: boolean,
): boolean {
  if (!randomAnimations) return false;
  if (state === 'idle') {
    return dsh.idle.length > 1 || getValidDshCategories(dsh).length > 0;
  }
  if ((state === 'done' || state === 'error') && hasDedicatedDshPool(dsh, state)) {
    return false;
  }
  return getDshPoolForState(dsh, state).length > 1;
}

export function pickDshIdleNext(
  dsh: DshPetMeta,
  opts: {
    randomAnimations: boolean;
    lastAnim: string;
    lastWasCategory: boolean;
    rand?: () => number;
  },
): { anim: string; isCategory: boolean } | null {
  const rand = opts.rand ?? Math.random;
  if (dsh.idle.length === 0) return null;
  if (!opts.randomAnimations) {
    return { anim: dsh.idle[0]!, isCategory: false };
  }

  const categories = getValidDshCategories(dsh);
  // Always return to calm idle breath after any category performance
  if (opts.lastWasCategory || categories.length === 0) {
    const idleAnim = pickDshAnimFromPool(dsh.idle, true, opts.lastAnim, rand);
    return idleAnim ? { anim: idleAnim, isCategory: false } : null;
  }

  const idleWeight = Math.max(10, dsh.idleWeight ?? 20);
  const catWeightSum = categories.reduce((sum, c) => sum + c.weight, 0);
  const roll = rand() * (idleWeight + catWeightSum);

  if (roll < idleWeight) {
    const idleAnim = pickDshAnimFromPool(dsh.idle, true, opts.lastAnim, rand);
    return idleAnim ? { anim: idleAnim, isCategory: false } : null;
  }

  let cursor = roll - idleWeight;
  let pickedCategory = categories[categories.length - 1]!;
  for (const cat of categories) {
    if (cursor < cat.weight) {
      pickedCategory = cat;
      break;
    }
    cursor -= cat.weight;
  }

  const action = pickDshAnimFromPool(pickedCategory.actions, true, opts.lastAnim, rand);
  return action ? { anim: action, isCategory: true } : null;
}

export interface DshPlaybackContext {
  petId: string;
  dsh: DshPetMeta;
  petChanged: boolean;
  dragActive: boolean;
  randomAnimations: boolean;
  oneShotReason: DshOneShotReason | null;
  doneConvId: string | null;
  currentState: PetState | null;
  frontPetId: string;
  frontAnim: string;
  pendingPetId: string;
  pendingAnim: string;
  nextState: PetState;
  nextConversationId: string | null;
  sessions: readonly SessionBubbleItem[];
}

export type DshTransitionDecision =
  | { kind: 'noop' }
  | { kind: 'keep-looping'; nextState: PetState; cancelPending: boolean }
  | { kind: 'keep-pending'; nextState: PetState }
  | { kind: 'defer-until-end'; nextState: PetState; cancelPending: boolean }
  | {
      kind: 'play-now';
      nextState: PetState;
      once: boolean;
      oneShotReason: DshOneShotReason | null;
      doneConvId: string | null;
    };

/**
 * Decides how the dsh-pet video player should react to an incoming snapshot so
 * bubble text/title refreshes and rapid intra-turn tool sub-states never cut off
 * or restart an already-playing animation mid-clip.
 */
export function decideDshTransition(ctx: DshPlaybackContext): DshTransitionDecision {
  if (!ctx.petChanged && ctx.dragActive) {
    return { kind: 'noop' };
  }

  // Handle active one-shot playback (click / done / error)
  if (!ctx.petChanged && ctx.oneShotReason !== null) {
    if (ctx.oneShotReason === 'click' || ctx.oneShotReason === 'error') {
      return { kind: 'noop' };
    }
    // oneShotReason === 'done'
    if (ctx.nextState === 'idle' || ctx.nextState === 'done') {
      // Do not cut off celebration when doneAnimUntil ticks back to idle or on duplicate snapshots
      return { kind: 'noop' };
    }
    if (ACTIVE_WORK_STATES.has(ctx.nextState)) {
      // In multi-session mode, if the session that triggered done is still in 'done' state
      // (another background session was already active), let the celebration finish cleanly.
      // If that conversation started a new turn or was dismissed, interrupt immediately.
      const doneSessionStillDone =
        ctx.doneConvId !== null &&
        ctx.sessions.some((s) => s.conversationId === ctx.doneConvId && s.state === 'done');
      if (doneSessionStillDone) {
        return { kind: 'noop' };
      }
    }
    // Otherwise (urgent waiting/error, or new turn started): fall through to interrupt cleanly
  }

  const hasFront = !ctx.petChanged && ctx.frontPetId === ctx.petId && Boolean(ctx.frontAnim);
  const hasPending = !ctx.petChanged && ctx.pendingPetId === ctx.petId && Boolean(ctx.pendingAnim);

  const rawTargetPool = getDshPoolForState(ctx.dsh, ctx.nextState);
  // In deterministic (non-random) mode, each state strictly targets only the first clip in its pool
  const effectiveTargetPool =
    !ctx.randomAnimations && rawTargetPool.length > 0 ? [rawTargetPool[0]!] : rawTargetPool;
  const isDedicatedTerminal =
    (ctx.nextState === 'done' || ctx.nextState === 'error') &&
    hasDedicatedDshPool(ctx.dsh, ctx.nextState);

  // Exact same state (bubble text/title refresh only): never disturb current playback,
  // except when randomAnimations was just disabled while a category/secondary clip is playing.
  if (!ctx.petChanged && ctx.nextState === ctx.currentState && (hasFront || hasPending)) {
    const deterministicMismatch =
      !ctx.randomAnimations &&
      !isDedicatedTerminal &&
      effectiveTargetPool.length > 0 &&
      ((hasPending && !effectiveTargetPool.includes(ctx.pendingAnim)) ||
        (!hasPending && hasFront && !effectiveTargetPool.includes(ctx.frontAnim)));
    if (!deterministicMismatch) {
      return { kind: 'noop' };
    }
  }

  // Currently visible front clip already satisfies the target state's pool
  if (!isDedicatedTerminal && hasFront && effectiveTargetPool.includes(ctx.frontAnim)) {
    return { kind: 'keep-looping', nextState: ctx.nextState, cancelPending: hasPending };
  }

  // Already loading a clip that satisfies the target state's pool
  if (!isDedicatedTerminal && hasPending && effectiveTargetPool.includes(ctx.pendingAnim)) {
    return { kind: 'keep-pending', nextState: ctx.nextState };
  }

  // Intra-turn active sub-state transition (thinking <-> working <-> review):
  // let the current active animation finish its loop cycle naturally instead of cutting mid-clip.
  if (
    !ctx.petChanged &&
    ctx.currentState !== null &&
    ctx.currentState !== ctx.nextState &&
    ACTIVE_WORK_STATES.has(ctx.currentState) &&
    ACTIVE_WORK_STATES.has(ctx.nextState)
  ) {
    if (hasFront && isDshActiveWorkAnim(ctx.dsh, ctx.frontAnim)) {
      return { kind: 'defer-until-end', nextState: ctx.nextState, cancelPending: hasPending };
    }
    if (hasPending && isDshActiveWorkAnim(ctx.dsh, ctx.pendingAnim)) {
      return { kind: 'keep-pending', nextState: ctx.nextState };
    }
  }

  // Major phase transition (pet switch, idle <-> active, waiting, done, error)
  return {
    kind: 'play-now',
    nextState: ctx.nextState,
    once: isDedicatedTerminal,
    oneShotReason: isDedicatedTerminal ? (ctx.nextState as 'done' | 'error') : null,
    doneConvId: isDedicatedTerminal && ctx.nextState === 'done' ? ctx.nextConversationId : null,
  };
}
