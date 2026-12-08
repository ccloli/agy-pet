import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { resolveLocale, t } from './i18n.ts';
import type {
  DisplayState,
  HookPayload,
  Locale,
  LookTarget,
  PetState,
  SessionBubbleItem,
  SessionEntry,
} from './types.ts';

export const STATE_PRIORITY: Record<PetState, number> = {
  waiting: 60,
  error: 50,
  done: 45,
  working: 40,
  review: 35,
  thinking: 30,
  idle: 10,
};

export interface LiveConversationSummary {
  id: string;
  title: string;
  authoritative: boolean;
  runState: string;
  updatedAt?: number;
  isSubagent?: boolean;
}

export interface PersistedSessionSnapshot {
  version: 1;
  savedAt: number;
  sessions: SessionEntry[];
  authoritativeTitles: Array<[string, string]>;
  ignoredConversations: string[];
}

const VALID_PET_STATES = new Set<PetState>([
  'idle',
  'thinking',
  'working',
  'review',
  'waiting',
  'done',
  'error',
]);

const REVIEW_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
]);

const WAITING_TOOLS = new Set(['ask_question', 'ask_user_question']);

const STALE_ACTIVE_MS = 10 * 60 * 1000;
const WAVE_DURATION_MS = 3_000;
const DONE_ANIM_DURATION_MS = 2_400;
const VIRTUAL_LOOK_DURATION_MS = 3_500;
const COMPUTER_USE_TOOL_RE =
  /(computer|cua|actuator|desktop|mouse|cursor|pointer|click|move|drag|scroll)/i;

function extractCoordPair(val: unknown): { x: number; y: number } | null {
  if (Array.isArray(val) && val.length >= 2) {
    const x = val[0];
    const y = val[1];
    if (
      typeof x === 'number' &&
      typeof y === 'number' &&
      Number.isFinite(x) &&
      Number.isFinite(y)
    ) {
      return { x: Math.round(x), y: Math.round(y) };
    }
  }
  if (val && typeof val === 'object') {
    const obj = val as { x?: unknown; y?: unknown };
    if (
      typeof obj.x === 'number' &&
      typeof obj.y === 'number' &&
      Number.isFinite(obj.x) &&
      Number.isFinite(obj.y)
    ) {
      return { x: Math.round(obj.x), y: Math.round(obj.y) };
    }
  }
  return null;
}

const GENERIC_HOST_TITLES = new Set([
  'antigravity',
  'google antigravity',
  'visual studio code',
  'code',
  '对话',
  '對話',
  'chat',
  '会話',
  '新会话',
  '新對話',
  'new session',
  '新しい会話',
  '思考中',
  'thinking',
  '执行中',
  '執行中',
  'working',
  '作業中',
]);

function normalizeTitleToken(raw: string): string {
  return raw
    .replace(/^[●•*]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function splitHostWindowSegments(hostTitle: string): string[] {
  const normalized = normalizeTitleToken(hostTitle);
  if (!normalized || GENERIC_HOST_TITLES.has(normalized)) return [];
  const rawParts = hostTitle.split(/\s+[—–\-|·]\s+/);
  const segments: string[] = [];
  for (const part of rawParts) {
    const clean = normalizeTitleToken(part);
    if (!clean || clean.length < 2 || GENERIC_HOST_TITLES.has(clean)) continue;
    segments.push(clean);
  }
  return segments;
}

function titleMatchesSegment(sessionTitle: string, segment: string): boolean {
  const s = normalizeTitleToken(sessionTitle);
  if (!s || s.length < 2 || GENERIC_HOST_TITLES.has(s)) return false;
  if (segment === s) return true;
  if (s.endsWith('…')) {
    const prefix = s.slice(0, -1).trim();
    if (prefix.length >= 6 && segment.startsWith(prefix)) return true;
  }
  if (segment.endsWith('…') || segment.endsWith('...')) {
    const prefix = segment.replace(/(?:…|\.{3})$/, '').trim();
    if (prefix.length >= 6 && s.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Strictly matches a focused Antigravity host window title against currently completed ('done')
 * sessions. Generic titles like "Antigravity" never match anything. Specific conversation-title
 * matches take priority over exact workspace-segment matches.
 */
export function matchDoneSessionsByHostTitle(
  hostTitle: string,
  sessions: ReadonlyArray<
    Pick<SessionEntry, 'conversationId' | 'state' | 'title' | 'workspaceName'>
  >,
): string[] {
  const segments = splitHostWindowSegments(hostTitle);
  if (segments.length === 0) return [];

  const doneSessions = sessions.filter((s) => s.state === 'done');
  if (doneSessions.length === 0) return [];

  const titleMatched: string[] = [];
  for (const entry of doneSessions) {
    if (segments.some((seg) => titleMatchesSegment(entry.title, seg))) {
      titleMatched.push(entry.conversationId);
    }
  }
  if (titleMatched.length > 0) return titleMatched;

  const workspaceMatched: string[] = [];
  for (const entry of doneSessions) {
    const ws = normalizeTitleToken(entry.workspaceName);
    if (!ws || ws.length < 2 || GENERIC_HOST_TITLES.has(ws)) continue;
    if (segments.includes(ws)) {
      workspaceMatched.push(entry.conversationId);
    }
  }
  return workspaceMatched;
}

/**
 * Extracts a Computer Use / virtual-pointer screen coordinate from tool arguments
 * so Codex v2 pets can look toward the agent's virtual cursor target when available.
 */
export function extractVirtualCursorTarget(
  toolName: string,
  args: Record<string, unknown> | undefined,
  ts: number,
): LookTarget | null {
  if (!args || !COMPUTER_USE_TOOL_RE.test(toolName)) return null;
  const direct = extractCoordPair(args);
  if (direct) return { ...direct, until: ts + VIRTUAL_LOOK_DURATION_MS };
  for (const key of ['coordinate', 'coordinates', 'point', 'position', 'target', 'cursor']) {
    const pair = extractCoordPair(args[key]);
    if (pair) return { ...pair, until: ts + VIRTUAL_LOOK_DURATION_MS };
  }
  return null;
}

function truncate(text: string, max = 72): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function extractWorkspaceName(payload: HookPayload): string {
  const pathCandidate = payload.workspacePaths?.[0] || payload.cwd || '';
  if (!pathCandidate) return '';
  return basename(pathCandidate.replace(/[\\/]+$/, '')) || '';
}

function pickArgPath(args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  for (const key of ['Path', 'path', 'AbsolutePath', 'TargetFile', 'file_path', 'DirectoryPath']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return basename(val.trim());
    }
  }
  return '';
}

function describeToolAction(
  toolName: string,
  args: Record<string, unknown> | undefined,
  locale: Locale,
): {
  state: PetState;
  title: string;
  detail: string;
  needsWindowFocus: boolean;
} {
  const normalized = toolName.toLowerCase();

  if (WAITING_TOOLS.has(normalized)) {
    let questionPreview = t(locale, 'state.waitingDetail');
    const questions = args?.questions;
    if (Array.isArray(questions) && questions.length > 0) {
      const first = questions[0] as { question?: unknown } | undefined;
      if (typeof first?.question === 'string' && first.question.trim() !== '') {
        questionPreview = truncate(first.question, 68);
      }
    }
    return {
      state: 'waiting',
      title: t(locale, 'state.waitingTitle'),
      detail: questionPreview,
      needsWindowFocus: true,
    };
  }

  if (REVIEW_TOOLS.has(normalized)) {
    const file = pickArgPath(args);
    return {
      state: 'review',
      title: t(locale, 'state.reviewTitle'),
      detail: file ? t(locale, 'state.reviewFile', { file }) : t(locale, 'state.reviewGeneric'),
      needsWindowFocus: false,
    };
  }

  if (normalized === 'run_command') {
    const cmd = typeof args?.CommandLine === 'string' ? args.CommandLine.trim() : '';
    const shortCmd = cmd ? truncate(cmd, 42) : '';
    return {
      state: 'working',
      title: t(locale, 'state.runCmdTitle'),
      detail: shortCmd
        ? t(locale, 'state.runCmdDetail', { cmd: shortCmd })
        : t(locale, 'state.runCmdGeneric'),
      needsWindowFocus: false,
    };
  }

  if (normalized === 'edit_file' || normalized === 'write_file' || normalized.includes('replace')) {
    const file = pickArgPath(args);
    return {
      state: 'working',
      title: t(locale, 'state.editTitle'),
      detail: file ? t(locale, 'state.editFile', { file }) : t(locale, 'state.editGeneric'),
      needsWindowFocus: false,
    };
  }

  if (normalized === 'search_web' || normalized.includes('browser')) {
    return {
      state: 'working',
      title: t(locale, 'state.webTitle'),
      detail: t(locale, 'state.webGeneric'),
      needsWindowFocus: false,
    };
  }

  return {
    state: 'working',
    title: t(locale, 'state.workingTitle'),
    detail: toolName
      ? t(locale, 'state.workingTool', { tool: truncate(toolName, 32) })
      : t(locale, 'state.workingGeneric'),
    needsWindowFocus: false,
  };
}

function cleanMarkdownToPlainText(markdown: string, max = 140): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~>#]/g, '')
    .replace(/^\s*[-+•]\s+/gm, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(plain, max);
}

/**
 * Detects whether a transcript belongs to an internal Antigravity subagent rather than
 * a user-initiated conversation (main chat or side chat). Subagent transcripts always
 * begin at step 0 with a SYSTEM / SYSTEM_MESSAGE dispatch from a parent agent, whereas
 * user conversations begin with USER_EXPLICIT / USER_INPUT.
 */
export function isSubagentTranscript(transcriptPath?: string): boolean {
  if (!transcriptPath) return false;
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    const firstLine = raw.split(/\r?\n/, 1)[0]?.trim();
    if (!firstLine) return false;
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    const source = typeof parsed.source === 'string' ? parsed.source.toUpperCase() : '';
    const entryType = typeof parsed.type === 'string' ? parsed.type.toUpperCase() : '';
    const stepIndex = typeof parsed.step_index === 'number' ? parsed.step_index : 0;
    return stepIndex === 0 && source === 'SYSTEM' && entryType === 'SYSTEM_MESSAGE';
  } catch {
    return false;
  }
}

/**
 * Reads the first user request from Antigravity's JSONL transcript as an immediate
 * fallback conversation title before ConversationService returns the official title.
 */
export function readFirstUserPromptTitle(transcriptPath?: string): string | null {
  if (!transcriptPath) return null;
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < Math.min(lines.length, 30); i += 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof parsed.type === 'string' && parsed.type.toUpperCase() === 'USER_INPUT') {
        const content = typeof parsed.content === 'string' ? parsed.content : '';
        const cleaned = content
          .replace(/<\/?USER_REQUEST>/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned) return truncate(cleaned, 44);
      }
    }
  } catch {
    // ignore unreadable transcript
  }
  return null;
}

/**
 * Reads the latest assistant dialogue text from Antigravity's JSONL transcript file.
 * Supports Antigravity's native `{ type: "PLANNER_RESPONSE", content: "..." }` entries
 * as well as legacy response/message fields.
 */
export function readLatestTranscriptSummary(
  transcriptPath?: string,
  options?: { currentTurnOnly?: boolean },
): string | null {
  if (!transcriptPath) return null;
  const currentTurnOnly = options?.currentTurnOnly ?? true;
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    const lines = raw.trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 60); i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const entryType = typeof parsed.type === 'string' ? parsed.type.toUpperCase() : '';
      if (entryType === 'USER_INPUT') {
        if (currentTurnOnly) break;
        continue;
      }
      // Skip non-assistant entries (tool output GENERIC, SYSTEM_MESSAGE)
      if (entryType === 'SYSTEM_MESSAGE' || entryType === 'GENERIC') {
        continue;
      }

      const candidates: unknown[] = [];
      if (entryType === 'PLANNER_RESPONSE' || entryType === 'ASSISTANT' || entryType === '') {
        candidates.push(
          parsed.content,
          parsed.response,
          parsed.text,
          parsed.message,
          (parsed.plannerResponse as { response?: unknown } | undefined)?.response,
          (parsed.plannerResponse as { modifiedResponse?: unknown } | undefined)?.modifiedResponse,
        );
      }

      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          const cleaned = cleanMarkdownToPlainText(candidate, 140);
          if (cleaned) return cleaned;
        }
      }
    }
  } catch {
    // ignore unreadable transcript
  }
  return null;
}

export interface SessionStateStoreOptions {
  bubbleDurationMs?: number;
  autoHideDoneBubble?: boolean;
  locale?: Locale;
  now?: () => number;
}

export class SessionStateStore {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly authoritativeTitles = new Map<string, string>();
  private readonly fallbackTitles = new Map<string, string>();
  private readonly ignoredConversations = new Set<string>();
  private bubbleDurationMs: number;
  private autoHideDoneBubble: boolean;
  private locale: Locale;
  private readonly now: () => number;
  private version = 1;

  constructor(options: SessionStateStoreOptions = {}) {
    this.bubbleDurationMs = options.bubbleDurationMs ?? 12_000;
    this.autoHideDoneBubble = options.autoHideDoneBubble ?? false;
    this.locale = options.locale ?? resolveLocale('auto');
    this.now = options.now ?? (() => Date.now());
  }

  setLocale(locale: Locale): void {
    this.locale = locale;
  }

  setBubbleDurationMs(ms: number): void {
    this.bubbleDurationMs = Math.max(3_000, Math.min(60_000, Math.round(ms)));
  }

  setAutoHideDoneBubble(enabled: boolean): void {
    if (this.autoHideDoneBubble === enabled) return;
    this.autoHideDoneBubble = enabled;
    const ts = this.now();
    let changed = false;
    for (const entry of this.sessions.values()) {
      if (entry.state === 'done') {
        entry.expiresAt = enabled ? ts + this.bubbleDurationMs : null;
        changed = true;
      }
    }
    if (changed) this.version += 1;
  }

  getVersion(): number {
    return this.version;
  }

  /**
   * Permanently ignores an internal subagent conversation and removes any existing bubble for it.
   * Returns true if a visible session entry was removed.
   */
  ignoreConversation(conversationId: string): boolean {
    const id = conversationId.trim();
    if (!id || id === 'default') return false;
    this.ignoredConversations.add(id);
    this.authoritativeTitles.delete(id);
    this.fallbackTitles.delete(id);
    if (this.sessions.delete(id)) {
      this.version += 1;
      return true;
    }
    return false;
  }

  isConversationIgnored(conversationId: string): boolean {
    return this.ignoredConversations.has(conversationId.trim());
  }

  /**
   * Stores a conversation title resolved from Antigravity's ConversationService
   * and refreshes any active session entry for that conversation.
   */
  setConversationTitle(conversationId: string, title: string, authoritative = true): boolean {
    const cleaned = truncate(title, 120);
    if (!cleaned) return false;
    if (authoritative) {
      const prevTitle = this.authoritativeTitles.get(conversationId);
      this.authoritativeTitles.set(conversationId, cleaned);
      const entry = this.sessions.get(conversationId);
      if (entry && entry.title !== cleaned) {
        entry.title = cleaned;
        this.version += 1;
        return true;
      }
      return prevTitle !== cleaned;
    }

    if (this.authoritativeTitles.has(conversationId)) {
      return false;
    }
    const prevFallback = this.fallbackTitles.get(conversationId);
    this.fallbackTitles.set(conversationId, cleaned);
    const entry = this.sessions.get(conversationId);
    if (entry && entry.title !== cleaned) {
      entry.title = cleaned;
      this.version += 1;
      return true;
    }
    return prevFallback !== cleaned;
  }

  private resolveTitle(
    conversationId: string,
    payload: HookPayload,
    fallback: string,
    prevTitle?: string,
  ): string {
    const authoritative = this.authoritativeTitles.get(conversationId);
    if (authoritative) return authoritative;
    const knownFallback = this.fallbackTitles.get(conversationId);
    if (knownFallback) return knownFallback;
    if (prevTitle && prevTitle !== fallback) return prevTitle;
    const workspace = extractWorkspaceName(payload);
    if (workspace) return workspace;
    return prevTitle || fallback;
  }

  /**
   * Apply an Antigravity hook event and return true if visible state changed.
   */
  applyHook(payload: HookPayload): boolean {
    const event = payload.hookEventName ?? '';
    const conversationId = payload.conversationId?.trim() || 'default';
    if (conversationId !== 'default') {
      if (this.ignoredConversations.has(conversationId)) {
        return false;
      }
      const hasParent =
        payload.isSubagent === true ||
        (typeof payload.parentConversationId === 'string' &&
          payload.parentConversationId.trim() !== '');
      if (hasParent || isSubagentTranscript(payload.transcriptPath)) {
        return this.ignoreConversation(conversationId);
      }
    }
    const workspaceName = extractWorkspaceName(payload);
    const ts = this.now();
    const prev = this.sessions.get(conversationId);
    const activePrevLook = prev?.lookTarget && ts < prev.lookTarget.until ? prev.lookTarget : null;

    switch (event) {
      case 'SessionStart': {
        this.sessions.set(conversationId, {
          conversationId,
          state: 'idle',
          title: this.resolveTitle(
            conversationId,
            payload,
            t(this.locale, 'state.newSession'),
            prev?.title,
          ),
          detail: workspaceName
            ? t(this.locale, 'state.connectedWorkspace', { workspace: workspaceName })
            : t(this.locale, 'state.ready'),
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: false,
          canReply: false,
          updatedAt: ts,
          expiresAt: ts + WAVE_DURATION_MS,
          waveUntil: ts + WAVE_DURATION_MS,
          doneAnimUntil: null,
          lookTarget: null,
        });
        this.version += 1;
        return true;
      }

      case 'PreInvocation': {
        // Never display the user's latest prompt in the bubble — keep active agent status or default.
        const detail =
          prev && prev.state !== 'idle' && prev.state !== 'done' && prev.detail
            ? prev.detail
            : t(this.locale, 'state.thinkingDetail');
        this.sessions.set(conversationId, {
          conversationId,
          state: 'thinking',
          title: this.resolveTitle(
            conversationId,
            payload,
            t(this.locale, 'state.thinkingTitle'),
            prev?.title,
          ),
          detail,
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: false,
          canReply: false,
          updatedAt: ts,
          expiresAt: null,
          waveUntil: null,
          doneAnimUntil: null,
          lookTarget: activePrevLook,
        });
        this.version += 1;
        return true;
      }

      case 'PreToolUse': {
        const toolName = payload.toolCall?.name ?? '';
        const info = describeToolAction(toolName, payload.toolCall?.args, this.locale);
        const toolLook = extractVirtualCursorTarget(toolName, payload.toolCall?.args, ts);
        this.sessions.set(conversationId, {
          conversationId,
          state: info.state,
          title: this.resolveTitle(conversationId, payload, info.title, prev?.title),
          detail: info.detail,
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: info.needsWindowFocus,
          canReply: false,
          updatedAt: ts,
          expiresAt: null,
          waveUntil: null,
          doneAnimUntil: null,
          lookTarget: toolLook ?? activePrevLook,
        });
        this.version += 1;
        return true;
      }

      case 'PostToolUse': {
        const err = typeof payload.error === 'string' ? payload.error.trim() : '';
        const toolName = payload.toolCall?.name ?? '';
        const toolLook = extractVirtualCursorTarget(toolName, payload.toolCall?.args, ts);
        if (err) {
          this.sessions.set(conversationId, {
            conversationId,
            state: 'error',
            title: this.resolveTitle(
              conversationId,
              payload,
              t(this.locale, 'state.toolErrorTitle'),
              prev?.title,
            ),
            detail: truncate(err, 90),
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: false,
            canReply: false,
            updatedAt: ts,
            expiresAt: ts + Math.max(this.bubbleDurationMs, 15_000),
            waveUntil: null,
            doneAnimUntil: null,
            lookTarget: null,
          });
        } else {
          const info = toolName
            ? describeToolAction(toolName, payload.toolCall?.args, this.locale)
            : {
                state: 'thinking' as PetState,
                title: t(this.locale, 'state.toolResultTitle'),
                detail: prev?.detail || t(this.locale, 'state.toolResultGeneric'),
                needsWindowFocus: false,
              };
          this.sessions.set(conversationId, {
            conversationId,
            state: info.state === 'waiting' ? 'thinking' : info.state,
            title: this.resolveTitle(conversationId, payload, info.title, prev?.title),
            detail: info.state === 'waiting' ? t(this.locale, 'state.waitingResumed') : info.detail,
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: false,
            canReply: false,
            updatedAt: ts,
            expiresAt: null,
            waveUntil: null,
            doneAnimUntil: null,
            lookTarget: toolLook ?? activePrevLook,
          });
        }
        this.version += 1;
        return true;
      }

      case 'PostInvocation': {
        // Maintain active state without overwriting a waiting or error state
        if (prev && (prev.state === 'waiting' || prev.state === 'error')) {
          return false;
        }
        const interimReply = readLatestTranscriptSummary(payload.transcriptPath, {
          currentTurnOnly: true,
        });
        this.sessions.set(conversationId, {
          conversationId,
          state: 'thinking',
          title: this.resolveTitle(
            conversationId,
            payload,
            t(this.locale, 'state.chattingTitle'),
            prev?.title,
          ),
          detail: interimReply || prev?.detail || t(this.locale, 'state.thinkingDetail'),
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: false,
          canReply: false,
          updatedAt: ts,
          expiresAt: null,
          waveUntil: null,
          doneAnimUntil: null,
          lookTarget: activePrevLook,
        });
        this.version += 1;
        return true;
      }

      case 'Stop': {
        const reason = (payload.terminationReason ?? 'NO_TOOL_CALL').toUpperCase();
        if (reason === 'USER_CANCELED') {
          const existed = this.sessions.delete(conversationId);
          if (existed) this.version += 1;
          return existed;
        }

        const isError =
          reason === 'ERROR' ||
          reason === 'MAX_INVOCATIONS' ||
          reason === 'MAX_FORCED_INVOCATIONS' ||
          reason === 'MAX_TOKEN_BUDGET_EXCEEDED' ||
          (typeof payload.error === 'string' && payload.error.trim() !== '');

        if (isError) {
          const detail =
            (typeof payload.error === 'string' && payload.error.trim()) ||
            t(this.locale, 'state.interruptedReason', { reason });
          this.sessions.set(conversationId, {
            conversationId,
            state: 'error',
            title: this.resolveTitle(
              conversationId,
              payload,
              t(this.locale, 'state.errorTitle'),
              prev?.title,
            ),
            detail: truncate(detail, 120),
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: true,
            canReply: true,
            updatedAt: ts,
            expiresAt: ts + Math.max(this.bubbleDurationMs, 15_000),
            waveUntil: null,
            doneAnimUntil: null,
            lookTarget: null,
          });
        } else {
          const latestReply = readLatestTranscriptSummary(payload.transcriptPath, {
            currentTurnOnly: true,
          });
          this.sessions.set(conversationId, {
            conversationId,
            state: 'done',
            title: this.resolveTitle(
              conversationId,
              payload,
              t(this.locale, 'pet.defaultConvTitle'),
              prev?.title,
            ),
            detail: latestReply || prev?.detail || t(this.locale, 'state.doneDefaultDetail'),
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: false,
            canReply: true,
            updatedAt: ts,
            expiresAt: this.autoHideDoneBubble ? ts + this.bubbleDurationMs : null,
            waveUntil: null,
            doneAnimUntil: ts + DONE_ANIM_DURATION_MS,
            lookTarget: null,
          });
        }
        this.version += 1;
        return true;
      }

      default:
        return false;
    }
  }

  /**
   * Mark a conversation as actively thinking right after user sends a text reply from the bubble.
   */
  markReplied(conversationId: string, _replyText: string): void {
    const prev = this.sessions.get(conversationId);
    const ts = this.now();
    this.sessions.set(conversationId, {
      conversationId,
      state: 'thinking',
      title:
        this.authoritativeTitles.get(conversationId) ||
        this.fallbackTitles.get(conversationId) ||
        prev?.title ||
        t(this.locale, 'pet.defaultConvTitle'),
      detail: t(this.locale, 'state.thinkingDetail'),
      workspaceName: prev?.workspaceName ?? '',
      needsWindowFocus: false,
      canReply: false,
      updatedAt: ts,
      expiresAt: null,
      waveUntil: null,
      doneAnimUntil: null,
      lookTarget: null,
    });
    this.version += 1;
  }

  /**
   * Removes expired terminal states, expires finished celebration animations, and prunes stale active sessions.
   * Returns true if any visible state changed.
   */
  prune(): boolean {
    const ts = this.now();
    let changed = false;
    for (const [id, entry] of this.sessions) {
      if (entry.expiresAt !== null && ts >= entry.expiresAt) {
        this.sessions.delete(id);
        changed = true;
        continue;
      }
      if (entry.doneAnimUntil !== null && ts >= entry.doneAnimUntil) {
        entry.doneAnimUntil = null;
        changed = true;
      }
      // Persistent completed bubbles wait for user confirmation; only stale in-flight sessions expire.
      if (
        entry.expiresAt === null &&
        entry.state !== 'done' &&
        ts - entry.updatedAt >= STALE_ACTIVE_MS
      ) {
        this.sessions.delete(id);
        changed = true;
      }
    }
    if (changed) this.version += 1;
    return changed;
  }

  /**
   * Dismisses a specific session bubble manually (terminal, greeting, or active).
   */
  dismissBubble(conversationId?: string | null): boolean {
    if (conversationId && this.sessions.delete(conversationId)) {
      this.version += 1;
      return true;
    }
    return false;
  }

  /**
   * Dismisses completed ('done') bubbles whose conversation title or workspace explicitly matches
   * the currently focused Antigravity window title. Returns the dismissed conversation IDs.
   */
  dismissDoneByHostTitle(hostTitle: string): string[] {
    const matched = matchDoneSessionsByHostTitle(hostTitle, [...this.sessions.values()]);
    if (matched.length === 0) return [];
    let removed = false;
    for (const id of matched) {
      if (this.sessions.delete(id)) {
        removed = true;
      }
    }
    if (removed) this.version += 1;
    return matched;
  }

  /**
   * Exports non-idle sessions and title metadata so active conversations survive plugin reloads.
   */
  exportSnapshot(): PersistedSessionSnapshot {
    this.prune();
    return {
      version: 1,
      savedAt: this.now(),
      sessions: [...this.sessions.values()].map((entry) => ({
        ...entry,
        lookTarget: entry.lookTarget ? { ...entry.lookTarget } : null,
      })),
      authoritativeTitles: [...this.authoritativeTitles.entries()].slice(-50),
      ignoredConversations: [...this.ignoredConversations].slice(-100),
    };
  }

  /**
   * Restores previously persisted sessions after a daemon/plugin reload, automatically pruning
   * expired or stale entries.
   */
  restoreSnapshot(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const snap = raw as Partial<PersistedSessionSnapshot>;
    let changed = false;

    if (Array.isArray(snap.ignoredConversations)) {
      for (const id of snap.ignoredConversations) {
        if (typeof id === 'string' && id.trim() !== '') {
          this.ignoredConversations.add(id.trim());
        }
      }
    }

    if (Array.isArray(snap.authoritativeTitles)) {
      for (const pair of snap.authoritativeTitles) {
        if (
          Array.isArray(pair) &&
          typeof pair[0] === 'string' &&
          typeof pair[1] === 'string' &&
          pair[0].trim() !== '' &&
          pair[1].trim() !== ''
        ) {
          this.authoritativeTitles.set(pair[0].trim(), pair[1].trim());
        }
      }
    }

    if (Array.isArray(snap.sessions)) {
      for (const item of snap.sessions) {
        if (!item || typeof item !== 'object') continue;
        const convId = typeof item.conversationId === 'string' ? item.conversationId.trim() : '';
        if (!convId || this.ignoredConversations.has(convId)) continue;
        if (!VALID_PET_STATES.has(item.state) || item.state === 'idle') continue;
        if (typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt)) continue;
        if (this.sessions.has(convId)) continue;

        this.sessions.set(convId, {
          conversationId: convId,
          state: item.state,
          title: typeof item.title === 'string' ? item.title : '',
          detail: typeof item.detail === 'string' ? item.detail : '',
          workspaceName: typeof item.workspaceName === 'string' ? item.workspaceName : '',
          needsWindowFocus: Boolean(item.needsWindowFocus),
          canReply: Boolean(item.canReply),
          updatedAt: item.updatedAt,
          expiresAt:
            typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt)
              ? item.expiresAt
              : null,
          waveUntil:
            typeof item.waveUntil === 'number' && Number.isFinite(item.waveUntil)
              ? item.waveUntil
              : null,
          doneAnimUntil:
            typeof item.doneAnimUntil === 'number' && Number.isFinite(item.doneAnimUntil)
              ? item.doneAnimUntil
              : null,
          lookTarget: null,
        });
        changed = true;
      }
    }

    this.prune();
    if (changed) {
      this.version += 1;
    }
    return this.sessions.size > 0;
  }

  /**
   * Reconciles in-memory session state with Antigravity's live `ListConversations` runState:
   *   - Hydrates any `RUN_STATE_RUNNING` top-level conversations missed before plugin load/reload.
   *   - Clears stale restored active sessions whose runState is now `RUN_STATE_IDLE`.
   */
  syncLiveConversations(conversations: ReadonlyArray<LiveConversationSummary>): boolean {
    const ts = this.now();
    let changed = false;
    const liveMap = new Map<string, LiveConversationSummary>();

    for (const conv of conversations) {
      const id = (conv.id ?? '').trim();
      if (!id || id === 'default') continue;
      if (conv.isSubagent) {
        this.ignoreConversation(id);
        continue;
      }
      if (this.ignoredConversations.has(id)) continue;
      liveMap.set(id, conv);

      const cleanTitle = (conv.title ?? '').replace(/\s+/g, ' ').trim();
      if (cleanTitle) {
        if (conv.authoritative) {
          this.authoritativeTitles.set(id, cleanTitle);
        } else if (!this.authoritativeTitles.has(id)) {
          this.fallbackTitles.set(id, cleanTitle);
        }
      }

      if (conv.runState === 'RUN_STATE_RUNNING') {
        const existing = this.sessions.get(id);
        const resolvedTitle =
          this.authoritativeTitles.get(id) ||
          cleanTitle ||
          existing?.title ||
          t(this.locale, 'pet.defaultConvTitle');
        const effectiveTs =
          typeof conv.updatedAt === 'number' && Number.isFinite(conv.updatedAt)
            ? Math.max(conv.updatedAt, ts - 60_000)
            : ts;

        if (!existing || existing.state === 'done' || existing.state === 'idle') {
          this.sessions.set(id, {
            conversationId: id,
            state: 'working',
            title: resolvedTitle,
            detail: t(this.locale, 'state.workingGeneric'),
            workspaceName: existing?.workspaceName ?? '',
            needsWindowFocus: false,
            canReply: false,
            updatedAt: effectiveTs,
            expiresAt: null,
            waveUntil: null,
            doneAnimUntil: null,
            lookTarget: null,
          });
          changed = true;
        } else if (resolvedTitle && existing.title !== resolvedTitle) {
          existing.title = resolvedTitle;
          changed = true;
        }
      }
    }

    // Reconcile restored in-flight sessions that already settled to IDLE while reloading
    for (const [id, entry] of this.sessions) {
      if (entry.state !== 'thinking' && entry.state !== 'working' && entry.state !== 'review') {
        continue;
      }
      const live = liveMap.get(id);
      if (live && live.runState === 'RUN_STATE_IDLE') {
        this.sessions.delete(id);
        changed = true;
      }
    }

    if (changed) {
      this.version += 1;
    }
    return changed;
  }

  getDisplayState(): DisplayState {
    this.prune();
    const ts = this.now();
    const ordered = [...this.sessions.values()].sort((a, b) => {
      const diff = STATE_PRIORITY[b.state] - STATE_PRIORITY[a.state];
      if (diff !== 0) return diff;
      return b.updatedAt - a.updatedAt;
    });
    const best = ordered[0] ?? null;

    if (!best) {
      return {
        state: 'idle',
        waving: false,
        conversationId: null,
        workspaceName: '',
        title: '',
        detail: '',
        needsWindowFocus: false,
        canReply: false,
        activeSessionCount: 0,
        updatedAt: ts,
        lookTarget: null,
        sessions: [],
      };
    }

    const sessions: SessionBubbleItem[] = ordered.slice(0, 5).map((entry) => ({
      conversationId: entry.conversationId,
      state: entry.state,
      waving: entry.waveUntil !== null && ts < entry.waveUntil,
      title: entry.title,
      detail: entry.detail,
      workspaceName: entry.workspaceName,
      needsWindowFocus: entry.needsWindowFocus,
      canReply: entry.canReply,
      updatedAt: entry.updatedAt,
    }));

    // Pet character animation settles back to idle once a completed task's celebration loops finish,
    // while its done bubble can remain visible until the user confirms/dismisses it.
    let animState: PetState = 'idle';
    let animPriority = -1;
    let lookTarget: LookTarget | null = null;
    for (const entry of ordered) {
      const effectiveState: PetState =
        entry.state === 'done' && (entry.doneAnimUntil === null || ts >= entry.doneAnimUntil)
          ? 'idle'
          : entry.state;
      const p = STATE_PRIORITY[effectiveState];
      if (p > animPriority) {
        animPriority = p;
        animState = effectiveState;
      }
      if (!lookTarget && entry.lookTarget && ts < entry.lookTarget.until) {
        lookTarget = entry.lookTarget;
      }
    }

    return {
      state: animState,
      waving: best.waveUntil !== null && ts < best.waveUntil,
      conversationId: best.conversationId,
      workspaceName: best.workspaceName,
      title: best.title,
      detail: best.detail,
      needsWindowFocus: best.needsWindowFocus,
      canReply: best.canReply,
      activeSessionCount: this.sessions.size,
      updatedAt: best.updatedAt,
      lookTarget,
      sessions,
    };
  }
}
