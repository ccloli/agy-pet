import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decideDshTransition,
  pickDshAnimFromPool,
  pickDshIdleNext,
  shouldRotateDshClip,
  type DshPlaybackContext,
} from './dsh-playback.ts';
import type { DshPetMeta, SessionBubbleItem } from './types.ts';

const OFFICIAL_LIKE_DSH: DshPetMeta = {
  animationDirs: ['assets/anim'],
  idle: ['待机', '待机2'],
  clicks: ['点击-挥手'],
  drag: ['拖拽-晃动'],
  workStatus: [
    ['工作状态-思考冒泡'], // 0 thinking
    ['工作状态-忙碌点按', '写代码'], // 1 working
    ['工作状态-清点归档'], // 2 review
    ['工作状态-原地踱步张望'], // 3 waiting
    ['工作状态-雀跃庆祝'], // 4 done
    ['工作状态-垂头叹气冒汗'], // 5 error
  ],
  categories: [
    { id: '小动作', weight: 40, actions: ['超大伸懒腰', '悠闲哼歌'] },
    { id: '吃喝', weight: 40, actions: ['吃Token', '涮火锅'] },
  ],
  idleWeight: 20,
};

function makeSession(conversationId: string, state: SessionBubbleItem['state']): SessionBubbleItem {
  return {
    conversationId,
    state,
    waving: false,
    title: 'Test Session',
    detail: 'Working…',
    workspaceName: 'agy-pet',
    needsWindowFocus: false,
    canReply: state === 'done',
    updatedAt: Date.now(),
  };
}

function makeCtx(overrides: Partial<DshPlaybackContext> = {}): DshPlaybackContext {
  return {
    petId: 'dsh:maid',
    dsh: OFFICIAL_LIKE_DSH,
    petChanged: false,
    dragActive: false,
    randomAnimations: true,
    oneShotReason: null,
    doneConvId: null,
    currentState: 'thinking',
    frontPetId: 'dsh:maid',
    frontAnim: '工作状态-思考冒泡',
    pendingPetId: '',
    pendingAnim: '',
    nextState: 'thinking',
    nextConversationId: 'conv-1',
    sessions: [makeSession('conv-1', 'thinking')],
    ...overrides,
  };
}

test('decideDshTransition: ignores bubble text/title refreshes when state is unchanged', () => {
  const decision = decideDshTransition(
    makeCtx({ currentState: 'thinking', nextState: 'thinking' }),
  );
  assert.deepEqual(decision, { kind: 'noop' });
});

test('decideDshTransition: defers intra-turn active sub-state change instead of cutting mid-clip', () => {
  const toReview = decideDshTransition(
    makeCtx({
      currentState: 'thinking',
      frontAnim: '工作状态-思考冒泡',
      nextState: 'review',
      sessions: [makeSession('conv-1', 'review')],
    }),
  );
  assert.deepEqual(toReview, {
    kind: 'defer-until-end',
    nextState: 'review',
    cancelPending: false,
  });

  // When rapid PostInvocation bounces back to thinking, keep current front clip looping seamlessly
  const backToThinking = decideDshTransition(
    makeCtx({
      currentState: 'review',
      frontAnim: '工作状态-思考冒泡',
      nextState: 'thinking',
      sessions: [makeSession('conv-1', 'thinking')],
    }),
  );
  assert.deepEqual(backToThinking, {
    kind: 'keep-looping',
    nextState: 'thinking',
    cancelPending: false,
  });
});

test('decideDshTransition: keeps pending active clip loading when sub-state shifts before loadeddata', () => {
  const decision = decideDshTransition(
    makeCtx({
      currentState: 'thinking',
      frontAnim: '待机',
      pendingPetId: 'dsh:maid',
      pendingAnim: '工作状态-思考冒泡',
      nextState: 'working',
      sessions: [makeSession('conv-1', 'working')],
    }),
  );
  assert.deepEqual(decision, {
    kind: 'keep-pending',
    nextState: 'working',
  });
});

test('decideDshTransition: cancels stale pending load when bouncing back to front clip', () => {
  const decision = decideDshTransition(
    makeCtx({
      currentState: 'review',
      frontAnim: '工作状态-思考冒泡',
      pendingPetId: 'dsh:maid',
      pendingAnim: '工作状态-清点归档',
      nextState: 'thinking',
      sessions: [makeSession('conv-1', 'thinking')],
    }),
  );
  assert.deepEqual(decision, {
    kind: 'keep-looping',
    nextState: 'thinking',
    cancelPending: true,
  });
});

test('decideDshTransition: triggers immediate play-now on major phase transitions', () => {
  assert.deepEqual(
    decideDshTransition(
      makeCtx({ currentState: 'idle', frontAnim: '待机', nextState: 'thinking' }),
    ),
    {
      kind: 'play-now',
      nextState: 'thinking',
      once: false,
      oneShotReason: null,
      doneConvId: null,
    },
  );

  assert.deepEqual(
    decideDshTransition(makeCtx({ currentState: 'thinking', nextState: 'waiting' })),
    {
      kind: 'play-now',
      nextState: 'waiting',
      once: false,
      oneShotReason: null,
      doneConvId: null,
    },
  );

  assert.deepEqual(
    decideDshTransition(
      makeCtx({
        currentState: 'working',
        frontAnim: '工作状态-忙碌点按',
        nextState: 'done',
        nextConversationId: 'conv-42',
      }),
    ),
    {
      kind: 'play-now',
      nextState: 'done',
      once: true,
      oneShotReason: 'done',
      doneConvId: 'conv-42',
    },
  );

  assert.deepEqual(decideDshTransition(makeCtx({ currentState: 'working', nextState: 'idle' })), {
    kind: 'play-now',
    nextState: 'idle',
    once: false,
    oneShotReason: null,
    doneConvId: null,
  });
});

test('decideDshTransition: protects done celebration across doneAnimUntil idle tick and multi-session background work, but interrupts on new turn', () => {
  // doneAnimUntil expires -> state ticks to idle while celebration plays: do NOT cut off
  assert.deepEqual(
    decideDshTransition(
      makeCtx({
        oneShotReason: 'done',
        doneConvId: 'conv-1',
        currentState: 'done',
        frontAnim: '工作状态-雀跃庆祝',
        nextState: 'idle',
        sessions: [makeSession('conv-1', 'done')],
      }),
    ),
    { kind: 'noop' },
  );

  // Multi-session: conv-1 is still 'done' while conv-2 was already 'thinking': let celebration finish
  assert.deepEqual(
    decideDshTransition(
      makeCtx({
        oneShotReason: 'done',
        doneConvId: 'conv-1',
        currentState: 'done',
        frontAnim: '工作状态-雀跃庆祝',
        nextState: 'thinking',
        nextConversationId: 'conv-2',
        sessions: [makeSession('conv-1', 'done'), makeSession('conv-2', 'thinking')],
      }),
    ),
    { kind: 'noop' },
  );

  // Same conversation starts a new turn: interrupt celebration immediately
  assert.deepEqual(
    decideDshTransition(
      makeCtx({
        oneShotReason: 'done',
        doneConvId: 'conv-1',
        currentState: 'done',
        frontAnim: '工作状态-雀跃庆祝',
        nextState: 'thinking',
        nextConversationId: 'conv-1',
        sessions: [makeSession('conv-1', 'thinking')],
      }),
    ),
    {
      kind: 'play-now',
      nextState: 'thinking',
      once: false,
      oneShotReason: null,
      doneConvId: null,
    },
  );
});

test('decideDshTransition: never restarts fallback idle clip on minimalist pack without workStatus', () => {
  const minimalDsh: DshPetMeta = {
    animationDirs: ['assets/anim'],
    idle: ['idle_01'],
    clicks: [],
    drag: [],
    workStatus: [[], [], [], [], [], []],
  };

  for (const nextState of ['thinking', 'working', 'review', 'waiting', 'done', 'error'] as const) {
    const decision = decideDshTransition(
      makeCtx({
        dsh: minimalDsh,
        currentState: 'idle',
        frontAnim: 'idle_01',
        nextState,
      }),
    );
    assert.deepEqual(decision, {
      kind: 'keep-looping',
      nextState,
      cancelPending: false,
    });
  }
});

test('pickDshAnimFromPool & shouldRotateDshClip: strictly pick first and disable rotation when randomAnimations is false', () => {
  const pool = ['工作状态-忙碌点按', '写代码', '轻快记录'];
  assert.equal(pickDshAnimFromPool(pool, false, '工作状态-忙碌点按'), '工作状态-忙碌点按');
  assert.equal(
    pickDshAnimFromPool(pool, true, '工作状态-忙碌点按', () => 0),
    '写代码',
  );

  assert.equal(shouldRotateDshClip(OFFICIAL_LIKE_DSH, 'idle', false), false);
  assert.equal(shouldRotateDshClip(OFFICIAL_LIKE_DSH, 'working', false), false);
  assert.equal(shouldRotateDshClip(OFFICIAL_LIKE_DSH, 'idle', true), true);
  assert.equal(shouldRotateDshClip(OFFICIAL_LIKE_DSH, 'working', true), true);
  assert.equal(shouldRotateDshClip(OFFICIAL_LIKE_DSH, 'thinking', true), false);
});

test('pickDshIdleNext: rolls weighted categories when enabled, always returns to idle after category, and locks to idle[0] when disabled', () => {
  // Disabled -> always idle[0]
  assert.deepEqual(
    pickDshIdleNext(OFFICIAL_LIKE_DSH, {
      randomAnimations: false,
      lastAnim: '待机',
      lastWasCategory: false,
      rand: () => 0.99,
    }),
    { anim: '待机', isCategory: false },
  );

  // Enabled, roll in [0, 20) out of 100 -> stays in idle (avoiding lastAnim)
  assert.deepEqual(
    pickDshIdleNext(OFFICIAL_LIKE_DSH, {
      randomAnimations: true,
      lastAnim: '待机',
      lastWasCategory: false,
      rand: () => 0.1,
    }),
    { anim: '待机2', isCategory: false },
  );

  // Enabled, roll in [20, 60) -> category 0 ('小动作')
  const cat1 = pickDshIdleNext(OFFICIAL_LIKE_DSH, {
    randomAnimations: true,
    lastAnim: '待机',
    lastWasCategory: false,
    rand: () => 0.3,
  });
  assert.equal(cat1?.isCategory, true);
  assert.ok(cat1 && ['超大伸懒腰', '悠闲哼歌'].includes(cat1.anim));

  // Enabled, after category finishes -> guaranteed return to calm idle
  const backIdle = pickDshIdleNext(OFFICIAL_LIKE_DSH, {
    randomAnimations: true,
    lastAnim: '吃Token',
    lastWasCategory: true,
    rand: () => 0.9,
  });
  assert.equal(backIdle?.isCategory, false);
  assert.ok(backIdle && ['待机', '待机2'].includes(backIdle.anim));
});

test('decideDshTransition: settles immediately back to index 0 when randomAnimations is toggled off mid-category or secondary clip', () => {
  // Playing a category clip while idle, user disables randomAnimations -> immediately play idle[0]
  assert.deepEqual(
    decideDshTransition(
      makeCtx({
        randomAnimations: false,
        currentState: 'idle',
        frontAnim: '吃Token',
        nextState: 'idle',
      }),
    ),
    {
      kind: 'play-now',
      nextState: 'idle',
      once: false,
      oneShotReason: null,
      doneConvId: null,
    },
  );

  // Already playing idle[0] when randomAnimations is false -> noop
  assert.deepEqual(
    decideDshTransition(
      makeCtx({
        randomAnimations: false,
        currentState: 'idle',
        frontAnim: '待机',
        nextState: 'idle',
      }),
    ),
    { kind: 'noop' },
  );

  // Playing secondary working clip ('写代码') when randomAnimations is disabled -> immediately play workStatus[1][0]
  assert.deepEqual(
    decideDshTransition(
      makeCtx({
        randomAnimations: false,
        currentState: 'working',
        frontAnim: '写代码',
        nextState: 'working',
      }),
    ),
    {
      kind: 'play-now',
      nextState: 'working',
      once: false,
      oneShotReason: null,
      doneConvId: null,
    },
  );
});
