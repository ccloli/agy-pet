import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { parseJsonc } from './jsonc.ts';
import { parseImageDimensions } from './image-meta.ts';
import { isAppLanguage, resolveLocale, SUPPORTED_LOCALES, t } from './i18n.ts';
import {
  DEFAULT_CONFIG,
  DEFAULT_GALLERY_INDEX_URL,
  LEGACY_GALLERY_INDEX_URL,
  loadConfig,
  sanitizeConfig,
  saveConfig,
} from './config.ts';
import {
  extractVirtualCursorTarget,
  isSubagentTranscript,
  matchDoneSessionsByHostTitle,
  readFirstUserPromptTitle,
  readLatestTranscriptSummary,
  SessionStateStore,
} from './state-machine.ts';
import { parseHostFocusLine } from '../daemon/window-focus.ts';
import {
  deleteManagedPet,
  discoverAllPets,
  importPetFromPath,
  resolvePetAssetFile,
} from './pet-registry.ts';
import { fetchGalleryCatalog, fetchGalleryIndex, installGalleryPet } from './gallery.ts';

function makeMinimalPng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeMinimalWebpVP8X(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

test('parseJsonc handles line comments, block comments, strings with slashes, and trailing commas', () => {
  const sample = `{
    // line comment
    "url": "https://example.com//keep/*this*/",
    /* multi-line
       block comment */
    "items": [1, 2, 3,],
  }`;
  const parsed = parseJsonc<{ url: string; items: number[] }>(sample);
  assert.equal(parsed.url, 'https://example.com//keep/*this*/');
  assert.deepEqual(parsed.items, [1, 2, 3]);
});

test('parseImageDimensions decodes PNG and WebP VP8X dimensions', () => {
  const png = parseImageDimensions(makeMinimalPng(1536, 1872));
  assert.deepEqual(png, { width: 1536, height: 1872, format: 'png' });

  const webp = parseImageDimensions(makeMinimalWebpVP8X(1536, 2288));
  assert.deepEqual(webp, { width: 1536, height: 2288, format: 'webp' });
});

test('config loads defaults and persists clamped updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pet-cfg-'));
  try {
    assert.deepEqual(loadConfig(dir), DEFAULT_CONFIG);
    const updated = saveConfig(dir, {
      scale: 99,
      opacity: 0.1,
      cursorLook: false,
      position: { x: 100.4, y: 200.6, petOffsetX: 84.4 },
    });
    assert.equal(updated.scale, 2);
    assert.equal(updated.opacity, 0.3);
    assert.equal(updated.cursorLook, false);
    assert.deepEqual(updated.position, { x: 100, y: 201, petOffsetX: 84 });
    assert.equal(loadConfig(dir).scale, 2);
    assert.equal(loadConfig(dir).cursorLook, false);

    // Legacy raw.githubusercontent.com default URL auto-migrates to jsDelivr
    const migrated = sanitizeConfig({ galleryIndexUrl: LEGACY_GALLERY_INDEX_URL });
    assert.equal(migrated.galleryIndexUrl, DEFAULT_GALLERY_INDEX_URL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transcript helpers extract Antigravity PLANNER_RESPONSE dialogue and first USER_INPUT title', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pet-tr-'));
  try {
    const file = join(dir, 'transcript.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n帮我优化一下登录页性能\n</USER_REQUEST>',
        }),
        JSON.stringify({ type: 'GENERIC', content: 'tool stdout noise' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: '已完成 **登录页** 优化，详见 [login.ts](file:///login.ts)。',
        }),
      ].join('\n'),
    );
    assert.equal(readFirstUserPromptTitle(file), '帮我优化一下登录页性能');
    assert.equal(readLatestTranscriptSummary(file), '已完成 登录页 优化，详见 login.ts。');

    const store = new SessionStateStore({ locale: 'zh-CN' });
    store.setConversationTitle('conv-1', 'Login Page Perf Optimization');
    // PreInvocation must NOT show user input; shows default thinking state instead
    store.applyHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      transcriptPath: file,
      lastUserInput: '请继续排查性能问题',
    });
    assert.equal(store.getDisplayState().detail, '正在思考中…');

    // Tool status is preserved across subsequent PreInvocation turns
    store.applyHook({
      hookEventName: 'PostToolUse',
      conversationId: 'conv-1',
      toolCall: { name: 'read_file', args: { Path: '/repo/login.ts' } },
    });
    assert.equal(store.getDisplayState().detail, '正在查看 login.ts');
    store.applyHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-1',
      lastUserInput: '请继续排查性能问题',
    });
    assert.equal(store.getDisplayState().detail, '正在查看 login.ts');

    // New user turn with no PLANNER_RESPONSE yet must not read older turn's reply
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: '上一轮回复内容',
        }),
        JSON.stringify({
          type: 'USER_INPUT',
          content: '<USER_REQUEST>新一轮问题</USER_REQUEST>',
        }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: '' }),
      ].join('\n'),
    );
    assert.equal(readLatestTranscriptSummary(file, { currentTurnOnly: true }), null);

    // Restore current turn reply and test Stop
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\n帮我优化一下登录页性能\n</USER_REQUEST>',
        }),
        JSON.stringify({ type: 'GENERIC', content: 'tool stdout noise' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: '已完成 **登录页** 优化，详见 [login.ts](file:///login.ts)。',
        }),
      ].join('\n'),
    );
    store.applyHook({
      hookEventName: 'Stop',
      conversationId: 'conv-1',
      transcriptPath: file,
      terminationReason: 'NO_TOOL_CALL',
    });
    const display = store.getDisplayState();
    assert.equal(display.state, 'done');
    assert.equal(display.title, 'Login Page Perf Optimization');
    assert.equal(display.detail, '已完成 登录页 优化，详见 login.ts。');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStateStore prioritizes waiting > error > done > working > review > thinking and expires terminal states', () => {
  let clock = 1000;
  const store = new SessionStateStore({
    bubbleDurationMs: 10_000,
    autoHideDoneBubble: true,
    now: () => clock,
  });

  store.applyHook({
    hookEventName: 'PreInvocation',
    conversationId: 'c1',
    cwd: '/work/demo-app',
    lastUserInput: 'Fix auth bug',
  });
  assert.equal(store.getDisplayState().state, 'thinking');
  assert.equal(store.getDisplayState().workspaceName, 'demo-app');

  // Second session calls ask_question -> waiting wins priority, both sessions stay visible in stack
  clock += 500;
  store.applyHook({
    hookEventName: 'PreToolUse',
    conversationId: 'c2',
    toolCall: { name: 'ask_question', args: { questions: [{ question: 'Pick a database?' }] } },
  });
  const waiting = store.getDisplayState();
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.conversationId, 'c2');
  assert.equal(waiting.needsWindowFocus, true);
  assert.match(waiting.detail, /Pick a database/);
  assert.equal(waiting.sessions.length, 2);
  assert.equal(waiting.sessions[0]?.conversationId, 'c2');
  assert.equal(waiting.sessions[1]?.conversationId, 'c1');

  // c2 finishes normally -> done animation celebrates briefly then yields to c1 thinking
  clock += 500;
  store.applyHook({
    hookEventName: 'Stop',
    conversationId: 'c2',
    terminationReason: 'NO_TOOL_CALL',
  });
  const done = store.getDisplayState();
  assert.equal(done.state, 'done');
  assert.equal(done.canReply, true);

  // After celebration loops (~2.4s), pet animation settles back to c1 thinking while c2 done bubble remains
  clock += 3_000;
  assert.equal(store.getDisplayState().state, 'thinking');
  assert.equal(store.getDisplayState().sessions[0]?.conversationId, 'c2');
  assert.equal(store.getDisplayState().sessions[0]?.state, 'done');

  // After bubbleDurationMs, c2 expires (since autoHideDoneBubble=true) and only c1 remains
  clock += 8_000;
  assert.equal(store.getDisplayState().state, 'thinking');
  assert.equal(store.getDisplayState().conversationId, 'c1');
  assert.equal(store.getDisplayState().sessions.length, 1);

  // When autoHideDoneBubble=false (default), done bubble persists indefinitely while pet returns to idle
  const persistentStore = new SessionStateStore({
    bubbleDurationMs: 10_000,
    autoHideDoneBubble: false,
    now: () => clock,
  });
  persistentStore.applyHook({
    hookEventName: 'Stop',
    conversationId: 'c-persist',
    terminationReason: 'NO_TOOL_CALL',
  });
  assert.equal(persistentStore.getDisplayState().state, 'done');
  clock += 3_000;
  assert.equal(persistentStore.getDisplayState().state, 'idle');
  assert.equal(persistentStore.getDisplayState().sessions.length, 1);
  assert.equal(persistentStore.getDisplayState().sessions[0]?.state, 'done');
  // Still persists well beyond STALE_ACTIVE_MS until user dismisses
  clock += 20 * 60 * 1000;
  assert.equal(persistentStore.getDisplayState().sessions.length, 1);
  assert.equal(persistentStore.dismissBubble('c-persist'), true);
  assert.equal(persistentStore.getDisplayState().sessions.length, 0);

  // Computer Use tool coordinates populate lookTarget and expire automatically
  assert.equal(extractVirtualCursorTarget('read_file', { x: 10, y: 20 }, clock), null);
  store.applyHook({
    hookEventName: 'PostToolUse',
    conversationId: 'c1',
    toolCall: { name: 'computer_use_click', args: { coordinate: [640, 360] } },
  });
  const withLook = store.getDisplayState();
  assert.equal(withLook.lookTarget?.x, 640);
  assert.equal(withLook.lookTarget?.y, 360);
  clock += 4_000;
  assert.equal(store.getDisplayState().lookTarget, null);
});

test('SessionStateStore filters out internal subagent conversations via transcript step 0 and ignoreConversation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pet-subagent-'));
  try {
    const mainTranscript = join(dir, 'main.jsonl');
    const subTranscript = join(dir, 'sub.jsonl');
    writeFileSync(
      mainTranscript,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Hello</USER_REQUEST>',
      }) + '\n',
    );
    writeFileSync(
      subTranscript,
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: '<SYSTEM_MESSAGE>[Message] sender=main-id</SYSTEM_MESSAGE>',
      }) + '\n',
    );

    assert.equal(isSubagentTranscript(mainTranscript), false);
    assert.equal(isSubagentTranscript(subTranscript), true);

    const store = new SessionStateStore({ locale: 'zh-CN' });
    assert.equal(
      store.applyHook({
        hookEventName: 'PreInvocation',
        conversationId: 'main-1',
        transcriptPath: mainTranscript,
      }),
      true,
    );
    assert.equal(
      store.applyHook({
        hookEventName: 'PreInvocation',
        conversationId: 'sub-1',
        transcriptPath: subTranscript,
      }),
      false,
    );
    assert.equal(store.isConversationIgnored('sub-1'), true);
    assert.equal(store.getDisplayState().sessions.length, 1);
    assert.equal(store.getDisplayState().sessions[0]?.conversationId, 'main-1');

    // Async metadata-based ignore removes a subagent bubble that arrived before transcript existed
    assert.equal(
      store.applyHook({
        hookEventName: 'SessionStart',
        conversationId: 'sub-late',
      }),
      true,
    );
    assert.equal(store.getDisplayState().sessions.length, 2);
    assert.equal(store.ignoreConversation('sub-late'), true);
    assert.equal(store.getDisplayState().sessions.length, 1);
    assert.equal(
      store.applyHook({
        hookEventName: 'Stop',
        conversationId: 'sub-late',
      }),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('i18n resolves locales accurately, interpolates templates, and localizes state-machine fallbacks', () => {
  assert.equal(isAppLanguage('auto'), true);
  assert.equal(isAppLanguage('ja'), true);
  assert.equal(isAppLanguage('xx'), false);

  assert.equal(resolveLocale('auto', 'zh-CN'), 'zh-CN');
  assert.equal(resolveLocale('auto', 'zh-HK'), 'zh-TW');
  assert.equal(resolveLocale('auto', 'zh-Hant-TW'), 'zh-TW');
  assert.equal(resolveLocale('auto', 'ja-JP'), 'ja');
  assert.equal(resolveLocale('auto', 'en-US'), 'en');
  assert.equal(resolveLocale('auto', 'de-DE'), 'en');
  assert.equal(resolveLocale('ja', 'zh-CN'), 'ja');

  for (const loc of SUPPORTED_LOCALES) {
    assert.ok(t(loc, 'app.managerTitle').length > 0);
    assert.ok(t(loc, 'pets.switched', { name: 'Maid' }).includes('Maid'));
  }

  const enStore = new SessionStateStore({ locale: 'en' });
  enStore.applyHook({
    hookEventName: 'PreToolUse',
    conversationId: 'en-1',
    toolCall: { name: 'read_file', args: { Path: '/tmp/app.ts' } },
  });
  assert.equal(enStore.getDisplayState().title, 'Reading Code');
  assert.equal(enStore.getDisplayState().detail, 'Viewing app.ts');

  enStore.setLocale('ja');
  enStore.applyHook({
    hookEventName: 'PreInvocation',
    conversationId: 'ja-1',
  });
  assert.equal(
    enStore.getDisplayState().sessions.find((s) => s.conversationId === 'ja-1')?.detail,
    '考えています…',
  );
});

test('pet-registry discovers Codex v2 + dsh-pet packs, imports zip/spritesheet, and enforces read-only boundaries', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-reg-'));
  try {
    const pluginRoot = join(sandbox, 'plugin');
    const dataDir = join(sandbox, 'data');
    const codexHome = join(sandbox, 'codex-home');
    const dshHome = join(sandbox, 'dsh-home');

    // Create external Codex v2 pet
    const codexPetDir = join(codexHome, 'pets', 'pixel-cat');
    mkdirSync(codexPetDir, { recursive: true });
    writeFileSync(
      join(codexPetDir, 'pet.json'),
      JSON.stringify({ id: 'pixel-cat', displayName: 'Pixel Cat', spriteVersionNumber: 2 }),
    );
    writeFileSync(join(codexPetDir, 'spritesheet.webp'), makeMinimalWebpVP8X(1536, 2288));

    // Create external dsh-pet sub-pack (includes drag animation + missing file that must be filtered)
    const dshSubDir = join(dshHome, 'dsh-pet', 'pet');
    const dshAnimDir = join(dshSubDir, 'whale-animation');
    mkdirSync(dshAnimDir, { recursive: true });
    writeFileSync(join(dshAnimDir, 'idle1.webm'), Buffer.from('fake-webm'));
    writeFileSync(join(dshAnimDir, 'drag1.webm'), Buffer.from('fake-webm'));
    writeFileSync(join(dshAnimDir, 'work1.webm'), Buffer.from('fake-webm'));
    writeFileSync(
      join(dshSubDir, 'whale-config.json'),
      JSON.stringify({
        pets: [{ id: 'whale1', name: '大肥鱼' }],
        animations: {
          idle: ['idle1', 'missing-idle'],
          drag: ['drag1', 'missing-drag'],
          clicks: ['idle1'],
          events: { workStatus: ['work1', 'missing-work', 'work1', 'work1', 'work1', 'work1'] },
        },
      }),
    );

    const pets = discoverAllPets({
      pluginRoot,
      dataDir,
      config: DEFAULT_CONFIG,
      env: { CODEX_HOME: codexHome, DSH_HOME: dshHome },
    });

    assert.equal(pets.length, 2);
    const codexPet = pets.find((p) => p.format === 'codex-v2');
    const dshPet = pets.find((p) => p.format === 'dsh-webm');
    assert.ok(codexPet);
    assert.deepEqual(dshPet?.dsh?.idle, ['idle1']);
    assert.deepEqual(dshPet?.dsh?.drag, ['drag1']);
    assert.deepEqual(dshPet?.dsh?.workStatus[1], []);
    assert.ok(dshPet);
    assert.equal(codexPet.codex?.rows, 11);
    assert.equal(dshPet.name, '大肥鱼');
    assert.ok(resolvePetAssetFile(dshPet, 'anim/idle1.webm'));
    assert.equal(resolvePetAssetFile(codexPet, '../escape.txt'), null);

    // Deleting external read-only pet must throw
    assert.throws(() => deleteManagedPet(dataDir, codexPet), /只允许删除/);

    // Import from a zip archive
    const zipBytes = zipSync({
      'my-zip-pet/pet.json': Buffer.from(
        JSON.stringify({ id: 'zip-fox', displayName: 'Zip Fox', spriteVersionNumber: 1 }),
      ),
      'my-zip-pet/spritesheet.png': makeMinimalPng(1536, 1872),
    });
    const zipPath = join(sandbox, 'zip-fox.zip');
    writeFileSync(zipPath, zipBytes);

    const imported = importPetFromPath(dataDir, zipPath);
    assert.equal(imported.source, 'managed');
    assert.equal(imported.format, 'codex-v1');
    assert.equal(imported.name, 'Zip Fox');
    assert.equal(deleteManagedPet(dataDir, imported), true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('gallery fetches index and installs pet into managed dir', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-gal-'));
  try {
    const fakePng = makeMinimalPng(1536, 2288);
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('pets.json')) {
        return new Response(
          JSON.stringify({
            pets: [
              {
                id: 'neko--alice',
                name: 'Neko',
                localized_names: { zh: '小猫' },
                spriteVersionNumber: 2,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('pet.json')) {
        return new Response(
          JSON.stringify({ id: 'neko--alice', displayName: 'Neko', spriteVersionNumber: 2 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(new Uint8Array(fakePng), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    };

    const list = await fetchGalleryIndex('https://example.test/pets.json', [], '小猫', mockFetch);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.localizedName, '小猫');

    const installed = await installGalleryPet(sandbox, list[0]!, mockFetch);
    assert.equal(installed.format, 'codex-v2');
    assert.equal(installed.source, 'managed');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('matchDoneSessionsByHostTitle strictly matches done sessions by title or workspace', () => {
  const sessions = [
    {
      conversationId: 'conv-done-a',
      state: 'done' as const,
      title: 'Fix login redirect loop',
      workspaceName: 'agy-pet',
    },
    {
      conversationId: 'conv-done-b',
      state: 'done' as const,
      title: 'Antigravity Pet Plugin Implementation…',
      workspaceName: 'agy-pet',
    },
    {
      conversationId: 'conv-done-c',
      state: 'done' as const,
      title: 'Refactor billing worker',
      workspaceName: 'payments',
    },
    {
      conversationId: 'conv-thinking',
      state: 'thinking' as const,
      title: 'Active thinking task',
      workspaceName: 'agy-pet',
    },
    {
      conversationId: 'conv-waiting',
      state: 'waiting' as const,
      title: 'Waiting approval task',
      workspaceName: 'payments',
    },
  ];

  // Generic host titles must never dismiss any bubble
  assert.deepEqual(matchDoneSessionsByHostTitle('Antigravity', sessions), []);
  assert.deepEqual(matchDoneSessionsByHostTitle('Google Antigravity', sessions), []);
  assert.deepEqual(matchDoneSessionsByHostTitle('   ', sessions), []);

  // Exact conversation title takes priority over shared workspace name
  assert.deepEqual(
    matchDoneSessionsByHostTitle('Fix login redirect loop — agy-pet — Antigravity', sessions),
    ['conv-done-a'],
  );

  // Leading dot + truncated ellipsis title prefix match
  assert.deepEqual(
    matchDoneSessionsByHostTitle(
      '● Antigravity Pet Plugin Implementation Plan - Antigravity',
      sessions,
    ),
    ['conv-done-b'],
  );

  // Host title truncated with "..." matches full session title
  assert.deepEqual(
    matchDoneSessionsByHostTitle('Refactor billing wor... — Antigravity', sessions),
    ['conv-done-c'],
  );

  // Workspace-only match dismisses done sessions in that workspace, never non-done sessions
  assert.deepEqual(matchDoneSessionsByHostTitle('payments — Antigravity', sessions), [
    'conv-done-c',
  ]);
  assert.deepEqual(matchDoneSessionsByHostTitle('agy-pet - Antigravity', sessions), [
    'conv-done-a',
    'conv-done-b',
  ]);

  // Active/waiting sessions are never matched even if their title matches verbatim
  assert.deepEqual(
    matchDoneSessionsByHostTitle('Active thinking task — Antigravity', sessions),
    [],
  );
  assert.deepEqual(
    matchDoneSessionsByHostTitle('Waiting approval task — Antigravity', sessions),
    [],
  );
});

test('SessionStateStore.dismissDoneByHostTitle dismisses only matching done bubbles', () => {
  const now = 1_700_000_000_000;
  const store = new SessionStateStore({ autoHideDoneBubble: false, now: () => now });

  store.applyHook({
    hookEventName: 'Stop',
    conversationId: 'c1',
    cwd: '/work/agy-pet',
  });
  store.setConversationTitle('c1', 'Optimize Pet Manager UI');

  store.applyHook({
    hookEventName: 'Stop',
    conversationId: 'c2',
    cwd: '/work/agy-pet',
  });
  store.setConversationTitle('c2', 'Add i18n Support');

  store.applyHook({
    hookEventName: 'PreInvocation',
    conversationId: 'c3',
    cwd: '/work/agy-pet',
  });
  store.setConversationTitle('c3', 'Ongoing Work');

  // Generic title does nothing
  assert.deepEqual(store.dismissDoneByHostTitle('Antigravity'), []);
  assert.equal(store.getDisplayState().activeSessionCount, 3);

  // Focusing c1 title dismisses only c1
  assert.deepEqual(
    store.dismissDoneByHostTitle('Optimize Pet Manager UI — agy-pet — Antigravity'),
    ['c1'],
  );
  assert.equal(store.getDisplayState().activeSessionCount, 2);

  // Focusing workspace dismisses remaining done c2, keeps thinking c3
  assert.deepEqual(store.dismissDoneByHostTitle('agy-pet — Antigravity'), ['c2']);
  const display = store.getDisplayState();
  assert.equal(display.activeSessionCount, 1);
  assert.equal(display.conversationId, 'c3');
  assert.equal(display.state, 'thinking');
});

test('parseHostFocusLine decodes ASCII and Unicode JSON lines safely', () => {
  assert.deepEqual(
    parseHostFocusLine('{"focused":true,"title":"\\u684c\\u9762\\u5ba0\\u7269 — Antigravity"}'),
    {
      focused: true,
      title: '桌面宠物 — Antigravity',
    },
  );
  assert.deepEqual(parseHostFocusLine('{"focused":false,"title":""}'), {
    focused: false,
    title: '',
  });
  assert.equal(parseHostFocusLine(''), null);
  assert.equal(parseHostFocusLine('not json'), null);
  assert.equal(parseHostFocusLine('{"focused":"yes"}'), null);
});

test('config defaults and persists dismissDoneOnHostFocus, appIcon, gallery settings, and position', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agy-pet-focus-cfg-'));
  try {
    const initial = loadConfig(sandbox);
    assert.equal(initial.dismissDoneOnHostFocus, true);
    assert.equal(initial.appIcon, 'hug-float');
    assert.equal(initial.galleryEnabled, true);
    assert.equal(initial.gallerySource, 'codexpet');
    assert.equal(initial.gallerySort, 'newest');

    const updated = saveConfig(sandbox, {
      dismissDoneOnHostFocus: false,
      appIcon: 'cosmic-squircle',
      galleryEnabled: false,
      gallerySource: 'codex-pets',
      gallerySort: 'popular',
      position: { x: 100, y: 0, petOffsetX: -12, bubblePlacement: 'bottom' },
    });
    assert.equal(updated.dismissDoneOnHostFocus, false);
    assert.equal(updated.appIcon, 'cosmic-squircle');
    assert.equal(updated.galleryEnabled, false);
    assert.equal(updated.gallerySource, 'codex-pets');
    assert.equal(updated.gallerySort, 'popular');
    assert.equal(updated.position?.bubblePlacement, 'bottom');

    const reloaded = loadConfig(sandbox);
    assert.equal(reloaded.appIcon, 'cosmic-squircle');
    assert.equal(reloaded.galleryEnabled, false);
    assert.equal(reloaded.gallerySource, 'codex-pets');
    assert.equal(reloaded.gallerySort, 'popular');
    assert.equal(reloaded.position?.bubblePlacement, 'bottom');

    const centered = saveConfig(sandbox, {
      position: { x: 420.4, y: 180.6, anchor: 'center' },
    });
    assert.deepEqual(centered.position, { x: 420, y: 181, anchor: 'center' });
    assert.deepEqual(loadConfig(sandbox).position, { x: 420, y: 181, anchor: 'center' });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('fetchGalleryCatalog supports codexpet stats sorting and codex-pets.net API', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('awesome-codex-pet') && url.endsWith('pets.json')) {
      return new Response(
        JSON.stringify([
          { slug: 'alpha--a', name: 'Alpha', spriteVersionNumber: 2 },
          { slug: 'zeta--b', name: 'Zeta', spriteVersionNumber: 1 },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('codexpet.top/stats.json')) {
      return new Response(
        JSON.stringify({
          pets: {
            'alpha--a': { installs: 10, likes: 1, trendingScore: 100, updatedAt: 1000 },
            'zeta--b': { installs: 500, likes: 20, trendingScore: 9000, updatedAt: 5000 },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.startsWith('https://codex-pets.net/api/pets')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('sort'), 'popular');
      return new Response(
        JSON.stringify({
          page: 1,
          pageSize: 30,
          total: 2,
          totalPages: 1,
          pets: [
            {
              id: 'guga',
              displayName: 'Guga',
              description: 'Popular cat',
              spriteVersionNumber: 2,
              ownerHandle: 'alice',
              likeCount: 96,
              downloadCount: 40,
              uploadedAt: '2026-06-01T00:00:00Z',
              spritesheetUrl: 'https://codex-pets.net/assets/pets/guga/spritesheet.webp',
              posterUrl: 'https://codex-pets.net/assets/pets/guga/poster.webp',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const pop = await fetchGalleryCatalog({
    source: 'codexpet',
    sort: 'popular',
    indexUrl: 'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json',
    installedPets: [],
    fetchImpl: mockFetch,
  });
  assert.equal(pop.items[0]!.id, 'zeta--b');
  assert.equal(pop.items[0]!.installs, 500);

  const alpha = await fetchGalleryCatalog({
    source: 'codexpet',
    sort: 'name',
    indexUrl: 'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json',
    installedPets: [],
    fetchImpl: mockFetch,
  });
  assert.equal(alpha.items[0]!.id, 'alpha--a');

  const net = await fetchGalleryCatalog({
    source: 'codex-pets',
    sort: 'popular',
    indexUrl: 'https://cdn.jsdelivr.net/gh/legeling/awesome-codex-pet@main/pets.json',
    installedPets: [],
    fetchImpl: mockFetch,
  });
  assert.equal(net.total, 2);
  assert.equal(net.items[0]!.id, 'guga');
  assert.equal(net.items[0]!.likes, 96);
  assert.equal(net.items[0]!.posterUrl, 'https://codex-pets.net/assets/pets/guga/poster.webp');
  assert.equal(net.sourceInfo.id, 'codex-pets');
});

test('SessionStateStore exports/restores active sessions across reload and reconciles live ListConversations runState', () => {
  let now = 1_000_000;
  const store1 = new SessionStateStore({
    bubbleDurationMs: 12_000,
    now: () => now,
    locale: 'zh-CN',
  });
  store1.applyHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-active',
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
  });
  store1.setConversationTitle('conv-active', 'Active Build Task', true);

  store1.applyHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-finished-during-reload',
    toolCall: { name: 'edit_file', args: { Path: '/a.ts' } },
  });

  const persisted = store1.exportSnapshot();
  assert.equal(persisted.sessions.length, 2);

  // Restore into a brand new store (simulating plugin reload 5 seconds later)
  now += 5_000;
  const store2 = new SessionStateStore({
    bubbleDurationMs: 12_000,
    now: () => now,
    locale: 'zh-CN',
  });
  assert.equal(store2.restoreSnapshot(persisted), true);
  assert.equal(store2.getDisplayState().state, 'working');
  assert.equal(store2.getDisplayState().activeSessionCount, 2);

  // Reconcile with live ListConversations:
  // - conv-active is still running -> kept
  // - conv-finished-during-reload is now IDLE -> cleared
  // - conv-new-running was started before reload -> hydrated as working
  // - conv-subagent is a subagent -> ignored
  const changed = store2.syncLiveConversations([
    {
      id: 'conv-active',
      title: 'Active Build Task',
      authoritative: true,
      runState: 'RUN_STATE_RUNNING',
      updatedAt: now,
    },
    {
      id: 'conv-finished-during-reload',
      title: 'Old Task',
      authoritative: true,
      runState: 'RUN_STATE_IDLE',
      updatedAt: now,
    },
    {
      id: 'conv-new-running',
      title: 'Fresh Background Task',
      authoritative: true,
      runState: 'RUN_STATE_RUNNING',
      updatedAt: now,
    },
    {
      id: 'conv-subagent',
      title: 'Subagent',
      authoritative: false,
      runState: 'RUN_STATE_RUNNING',
      isSubagent: true,
    },
  ]);

  assert.equal(changed, true);
  const display = store2.getDisplayState();
  assert.equal(display.state, 'working');
  const ids = display.sessions.map((s) => s.conversationId).sort();
  assert.deepEqual(ids, ['conv-active', 'conv-new-running']);
  assert.equal(
    display.sessions.find((s) => s.conversationId === 'conv-new-running')?.title,
    'Fresh Background Task',
  );
});
