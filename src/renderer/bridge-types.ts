import type {
  BubbleDragState,
  BubbleMetrics,
  CursorVector,
  ElectronBridgeConfig,
  LayoutHint,
} from '../electron/preload.ts';

export interface AgyPetBridge {
  getConnection(): Promise<ElectronBridgeConfig>;
  startPetDrag(): void;
  updatePetDrag(): void;
  endPetDrag(): Promise<{ x: number; y: number } | null>;
  movePetBy(dx: number, dy: number): void;
  commitPetPosition(): Promise<{ x: number; y: number } | null>;
  showContextMenu(): void;
  setIgnoreMouseEvents(ignore: boolean): void;
  reportBubbleMetrics(metrics: BubbleMetrics): void;
  focusHost(): Promise<{ ok: boolean; message: string }>;
  openManager(): void;
  openPetsFolder(): Promise<boolean>;
  pickImportPath(mode: 'folder' | 'file'): Promise<string | null>;
  getPathForFile(file: File): string;
  onCursorUpdate(handler: (vec: CursorVector) => void): () => void;
  onLayoutHint(handler: (hint: LayoutHint) => void): () => void;
  onBubbleDragState(handler: (state: BubbleDragState) => void): () => void;
  onDragCancel(handler: () => void): () => void;
  onIgnoreMouseSync(handler: (ignore: boolean) => void): () => void;
}

declare global {
  interface Window {
    agyPetBridge: AgyPetBridge;
  }
}
