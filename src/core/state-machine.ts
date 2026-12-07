import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { DisplayState, HookPayload, PetState, SessionEntry } from './types.ts';

export const STATE_PRIORITY: Record<PetState, number> = {
  waiting: 60,
  error: 50,
  done: 45,
  working: 40,
  review: 35,
  thinking: 30,
  idle: 10,
};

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
  args?: Record<string, unknown>,
): {
  state: PetState;
  title: string;
  detail: string;
  needsWindowFocus: boolean;
} {
  const normalized = toolName.toLowerCase();

  if (WAITING_TOOLS.has(normalized)) {
    let questionPreview = '有选择题需要你确认';
    const questions = args?.questions;
    if (Array.isArray(questions) && questions.length > 0) {
      const first = questions[0] as { question?: unknown } | undefined;
      if (typeof first?.question === 'string' && first.question.trim() !== '') {
        questionPreview = truncate(first.question, 68);
      }
    }
    return {
      state: 'waiting',
      title: '等你确认',
      detail: questionPreview,
      needsWindowFocus: true,
    };
  }

  if (REVIEW_TOOLS.has(normalized)) {
    const file = pickArgPath(args);
    return {
      state: 'review',
      title: '查阅代码',
      detail: file ? `正在查看 ${file}` : '正在查阅文件与代码',
      needsWindowFocus: false,
    };
  }

  if (normalized === 'run_command') {
    const cmd = typeof args?.CommandLine === 'string' ? args.CommandLine.trim() : '';
    const shortCmd = cmd ? truncate(cmd, 42) : '';
    return {
      state: 'working',
      title: '运行命令',
      detail: shortCmd ? `执行 ${shortCmd}` : '正在执行终端命令',
      needsWindowFocus: false,
    };
  }

  if (normalized === 'edit_file' || normalized === 'write_file' || normalized.includes('replace')) {
    const file = pickArgPath(args);
    return {
      state: 'working',
      title: '编辑文件',
      detail: file ? `正在修改 ${file}` : '正在编写代码',
      needsWindowFocus: false,
    };
  }

  if (normalized === 'search_web' || normalized.includes('browser')) {
    return {
      state: 'working',
      title: '查阅资料',
      detail: '正在搜索或操作浏览器',
      needsWindowFocus: false,
    };
  }

  return {
    state: 'working',
    title: '执行中',
    detail: toolName ? `正在调用 ${truncate(toolName, 32)}` : '正在执行工具',
    needsWindowFocus: false,
  };
}

/**
 * Best-effort read of the latest assistant text snippet from a JSONL transcript file.
 */
export function readLatestTranscriptSummary(transcriptPath?: string): string | null {
  if (!transcriptPath) return null;
  try {
    const raw = readFileSync(transcriptPath, 'utf8');
    const lines = raw.trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i -= 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      // Support common Antigravity transcript shapes cleanly
      const candidates: unknown[] = [
        parsed.response,
        parsed.text,
        parsed.message,
        (parsed.plannerResponse as { response?: unknown } | undefined)?.response,
        (parsed.plannerResponse as { modifiedResponse?: unknown } | undefined)?.modifiedResponse,
      ];
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          const firstLine = candidate
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/[#>*`]/g, '')
            .trim()
            .split(/\r?\n/)
            .find((l) => l.trim().length > 0);
          if (firstLine) return truncate(firstLine, 72);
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
  now?: () => number;
}

export class SessionStateStore {
  private readonly sessions = new Map<string, SessionEntry>();
  private bubbleDurationMs: number;
  private readonly now: () => number;
  private version = 1;

  constructor(options: SessionStateStoreOptions = {}) {
    this.bubbleDurationMs = options.bubbleDurationMs ?? 12_000;
    this.now = options.now ?? (() => Date.now());
  }

  setBubbleDurationMs(ms: number): void {
    this.bubbleDurationMs = Math.max(3_000, Math.min(60_000, Math.round(ms)));
  }

  getVersion(): number {
    return this.version;
  }

  /**
   * Apply an Antigravity hook event and return true if visible state changed.
   */
  applyHook(payload: HookPayload): boolean {
    const event = payload.hookEventName ?? '';
    const conversationId = payload.conversationId?.trim() || 'default';
    const workspaceName = extractWorkspaceName(payload);
    const ts = this.now();
    const prev = this.sessions.get(conversationId);

    switch (event) {
      case 'SessionStart': {
        this.sessions.set(conversationId, {
          conversationId,
          state: 'idle',
          title: '新会话开始',
          detail: workspaceName ? `已连接 ${workspaceName}` : '随时待命',
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: false,
          canReply: false,
          updatedAt: ts,
          expiresAt: ts + WAVE_DURATION_MS,
          waveUntil: ts + WAVE_DURATION_MS,
        });
        this.version += 1;
        return true;
      }

      case 'PreInvocation': {
        const promptHint =
          typeof payload.lastUserInput === 'string' && payload.lastUserInput.trim() !== ''
            ? truncate(payload.lastUserInput, 56)
            : '正在思考方案…';
        this.sessions.set(conversationId, {
          conversationId,
          state: 'thinking',
          title: '思考中',
          detail: promptHint,
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: false,
          canReply: false,
          updatedAt: ts,
          expiresAt: null,
          waveUntil: null,
        });
        this.version += 1;
        return true;
      }

      case 'PreToolUse': {
        const toolName = payload.toolCall?.name ?? '';
        const info = describeToolAction(toolName, payload.toolCall?.args);
        this.sessions.set(conversationId, {
          conversationId,
          state: info.state,
          title: info.title,
          detail: info.detail,
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: info.needsWindowFocus,
          canReply: false,
          updatedAt: ts,
          expiresAt: null,
          waveUntil: null,
        });
        this.version += 1;
        return true;
      }

      case 'PostToolUse': {
        const err = typeof payload.error === 'string' ? payload.error.trim() : '';
        if (err) {
          this.sessions.set(conversationId, {
            conversationId,
            state: 'error',
            title: '工具执行出错',
            detail: truncate(err, 68),
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: false,
            canReply: false,
            updatedAt: ts,
            expiresAt: ts + Math.max(this.bubbleDurationMs, 15_000),
            waveUntil: null,
          });
        } else {
          const toolName = payload.toolCall?.name ?? '';
          const info = toolName
            ? describeToolAction(toolName, payload.toolCall?.args)
            : {
                state: 'thinking' as PetState,
                title: '整理结果',
                detail: prev?.detail || '正在处理工具返回…',
                needsWindowFocus: false,
              };
          this.sessions.set(conversationId, {
            conversationId,
            state: info.state === 'waiting' ? 'thinking' : info.state,
            title: info.state === 'waiting' ? '整理结果' : info.title,
            detail: info.state === 'waiting' ? '已收到答复，继续处理…' : info.detail,
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: false,
            canReply: false,
            updatedAt: ts,
            expiresAt: null,
            waveUntil: null,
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
        this.sessions.set(conversationId, {
          conversationId,
          state: 'thinking',
          title: '思考中',
          detail: prev?.detail || '正在生成回复…',
          workspaceName: workspaceName || prev?.workspaceName || '',
          needsWindowFocus: false,
          canReply: false,
          updatedAt: ts,
          expiresAt: null,
          waveUntil: null,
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
            (typeof payload.error === 'string' && payload.error.trim()) || `任务中断 (${reason})`;
          this.sessions.set(conversationId, {
            conversationId,
            state: 'error',
            title: '执行异常',
            detail: truncate(detail, 68),
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: true,
            canReply: true,
            updatedAt: ts,
            expiresAt: ts + Math.max(this.bubbleDurationMs, 15_000),
            waveUntil: null,
          });
        } else {
          const summary =
            readLatestTranscriptSummary(payload.transcriptPath) || '本轮任务已完成，点我切回查看';
          this.sessions.set(conversationId, {
            conversationId,
            state: 'done',
            title: '已完成',
            detail: summary,
            workspaceName: workspaceName || prev?.workspaceName || '',
            needsWindowFocus: false,
            canReply: true,
            updatedAt: ts,
            expiresAt: ts + this.bubbleDurationMs,
            waveUntil: null,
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
  markReplied(conversationId: string, replyText: string): void {
    const prev = this.sessions.get(conversationId);
    const ts = this.now();
    this.sessions.set(conversationId, {
      conversationId,
      state: 'thinking',
      title: '已发送回复',
      detail: truncate(replyText, 56),
      workspaceName: prev?.workspaceName ?? '',
      needsWindowFocus: false,
      canReply: false,
      updatedAt: ts,
      expiresAt: null,
      waveUntil: null,
    });
    this.version += 1;
  }

  /**
   * Removes expired terminal states and stale inactive sessions.
   * Returns true if any session was removed.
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
      if (entry.expiresAt === null && ts - entry.updatedAt >= STALE_ACTIVE_MS) {
        this.sessions.delete(id);
        changed = true;
      }
    }
    if (changed) this.version += 1;
    return changed;
  }

  /**
   * Dismisses the currently displayed terminal/greeting bubble manually.
   */
  dismissBubble(conversationId?: string | null): boolean {
    if (conversationId) {
      const entry = this.sessions.get(conversationId);
      if (entry && (entry.state === 'done' || entry.state === 'error' || entry.state === 'idle')) {
        this.sessions.delete(conversationId);
        this.version += 1;
        return true;
      }
    }
    return false;
  }

  getDisplayState(): DisplayState {
    this.prune();
    const ts = this.now();
    let best: SessionEntry | null = null;
    for (const entry of this.sessions.values()) {
      if (!best) {
        best = entry;
        continue;
      }
      const pEntry = STATE_PRIORITY[entry.state];
      const pBest = STATE_PRIORITY[best.state];
      if (pEntry > pBest || (pEntry === pBest && entry.updatedAt > best.updatedAt)) {
        best = entry;
      }
    }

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
      };
    }

    return {
      state: best.state,
      waving: best.waveUntil !== null && ts < best.waveUntil,
      conversationId: best.conversationId,
      workspaceName: best.workspaceName,
      title: best.title,
      detail: best.detail,
      needsWindowFocus: best.needsWindowFocus,
      canReply: best.canReply,
      activeSessionCount: this.sessions.size,
      updatedAt: best.updatedAt,
    };
  }
}
