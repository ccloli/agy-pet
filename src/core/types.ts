export type PetState = 'idle' | 'thinking' | 'working' | 'review' | 'waiting' | 'done' | 'error';

export type Locale = 'zh-CN' | 'zh-TW' | 'en' | 'ja';
export type AppLanguage = 'auto' | Locale;

export type CodexRowName =
  | 'idle'
  | 'running-right'
  | 'running-left'
  | 'waving'
  | 'jumping'
  | 'failed'
  | 'waiting'
  | 'running'
  | 'review';

export type PetFormat = 'codex-v1' | 'codex-v2' | 'dsh-webm';
export type PetSource = 'builtin' | 'managed' | 'codex-dir' | 'dsh-dir';

export interface CodexPetMeta {
  spritesheetFile: string;
  version: 1 | 2;
  columns: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  imageWidth: number;
  imageHeight: number;
}

export interface DshAnimationCategory {
  id: string;
  weight: number;
  actions: string[];
  noMirror?: boolean;
}

/**
 * Subset of dsh-pet's config.jsonc animation definitions consumed by Agy Pet.
 * workStatus slots follow dsh-pet's fixed index contract:
 *   [0] thinking, [1] working, [2] result, [3] waiting, [4] success, [5] error
 */
export interface DshPetMeta {
  animationDirs: string[];
  idle: string[];
  clicks: string[];
  drag: string[];
  workStatus: Array<string[]>;
  categories?: DshAnimationCategory[];
  idleWeight?: number;
  avatarFile?: string;
}

export interface PetRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  format: PetFormat;
  source: PetSource;
  rootDir: string;
  removable: boolean;
  codex?: CodexPetMeta;
  dsh?: DshPetMeta;
}

export type AppIconId = 'hug-float' | 'peek-arch' | 'cosmic-squircle' | 'classic-svg';

export type GallerySourceId = 'codexpet' | 'codex-pets';
export type GallerySortMode = 'popular' | 'newest' | 'name';

export interface WindowPosition {
  x: number;
  y: number;
  anchor?: 'center';
  petOffsetX?: number;
  bubblePlacement?: 'top' | 'bottom';
}

export interface AppConfig {
  activePetId: string;
  appIcon: AppIconId;
  language: AppLanguage;
  scale: number;
  opacity: number;
  alwaysOnTop: boolean;
  lockPosition: boolean;
  visible: boolean;
  showTrayIcon: boolean;
  showBubble: boolean;
  autoHideDoneBubble: boolean;
  dismissDoneOnHostFocus: boolean;
  cursorLook: boolean;
  dshRandomAnimations: boolean;
  bubbleDurationMs: number;
  position: WindowPosition | null;
  discoverCodexDir: boolean;
  discoverDshDir: boolean;
  customDshPaths: string[];
  galleryEnabled: boolean;
  gallerySource: GallerySourceId;
  gallerySort: GallerySortMode;
  galleryIndexUrl: string;
}

export interface HookToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface HookPayload {
  hookEventName?: string;
  conversationId?: string;
  parentConversationId?: string;
  isSubagent?: boolean;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  cwd?: string;
  toolCall?: HookToolCall;
  error?: string;
  terminationReason?: string;
  fullyIdle?: boolean;
  stepIdx?: number;
  invocationNum?: number;
}

export interface LookTarget {
  x: number;
  y: number;
  until: number;
}

export interface SessionEntry {
  conversationId: string;
  state: PetState;
  title: string;
  detail: string;
  workspaceName: string;
  needsWindowFocus: boolean;
  canReply: boolean;
  updatedAt: number;
  expiresAt: number | null;
  waveUntil: number | null;
  doneAnimUntil: number | null;
  lookTarget: LookTarget | null;
}

export interface SessionBubbleItem {
  conversationId: string;
  state: PetState;
  waving: boolean;
  title: string;
  detail: string;
  workspaceName: string;
  needsWindowFocus: boolean;
  canReply: boolean;
  updatedAt: number;
}

export interface DisplayState {
  state: PetState;
  waving: boolean;
  conversationId: string | null;
  workspaceName: string;
  title: string;
  detail: string;
  needsWindowFocus: boolean;
  canReply: boolean;
  activeSessionCount: number;
  updatedAt: number;
  lookTarget: LookTarget | null;
  sessions: SessionBubbleItem[];
}

export interface DaemonSnapshot {
  version: number;
  pluginVersion?: string;
  display: DisplayState;
  config: AppConfig;
  pets: PetRecord[];
  replyBridgeAvailable: boolean;
  dataDir: string;
  petsDir: string;
}

export interface RuntimeInfo {
  pid: number;
  port: number;
  token: string;
  dataDir: string;
  pluginRoot: string;
  startedAt: string;
}

export interface ReplyBridgeInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
}

export interface GalleryEntry {
  id: string;
  name: string;
  localizedName?: string;
  description: string;
  author: string;
  version: 1 | 2;
  petJsonUrl: string;
  spritesheetUrl: string;
  previewUrl?: string;
  posterUrl?: string;
  source?: GallerySourceId;
  likes?: number;
  installs?: number;
  updatedAt?: number;
  installed: boolean;
}
