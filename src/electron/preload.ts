import { contextBridge, ipcRenderer, webUtils } from 'electron';

export interface ElectronBridgeConfig {
  daemonUrl: string;
  daemonToken: string;
  platform: NodeJS.Platform;
}

export interface CursorVector {
  angleRad: number;
  distance: number;
  insideWindow: boolean;
  source: 'virtual' | 'user';
}

export interface LayoutHint {
  bubblePlacement: 'top' | 'bottom';
  petOffsetX: number;
  bubbleOffsetX: number;
}

export interface BubbleMetrics {
  visible: boolean;
  height: number;
}

export interface BubbleDragState {
  hidden: boolean;
}

const bridge = {
  getConnection(): Promise<ElectronBridgeConfig> {
    return ipcRenderer.invoke('agy:get-connection') as Promise<ElectronBridgeConfig>;
  },
  startPetDrag(): void {
    ipcRenderer.send('agy:drag-start');
  },
  updatePetDrag(): void {
    ipcRenderer.send('agy:drag-move');
  },
  endPetDrag(): Promise<{ x: number; y: number } | null> {
    return ipcRenderer.invoke('agy:drag-end') as Promise<{ x: number; y: number } | null>;
  },
  movePetBy(dx: number, dy: number): void {
    ipcRenderer.send('agy:pet-move-by', { dx, dy });
  },
  commitPetPosition(): Promise<{ x: number; y: number } | null> {
    return ipcRenderer.invoke('agy:pet-commit-position') as Promise<{
      x: number;
      y: number;
    } | null>;
  },
  showContextMenu(): void {
    ipcRenderer.send('agy:show-context-menu');
  },
  setIgnoreMouseEvents(ignore: boolean): void {
    ipcRenderer.send('agy:set-ignore-mouse', ignore);
  },
  reportBubbleMetrics(metrics: BubbleMetrics): void {
    ipcRenderer.send('agy:bubble-metrics', metrics);
  },
  focusHost(): Promise<{ ok: boolean; message: string }> {
    return ipcRenderer.invoke('agy:focus-host') as Promise<{ ok: boolean; message: string }>;
  },
  openManager(): void {
    ipcRenderer.send('agy:open-manager');
  },
  openPetsFolder(): Promise<boolean> {
    return ipcRenderer.invoke('agy:open-pets-folder') as Promise<boolean>;
  },
  pickImportPath(mode: 'folder' | 'file'): Promise<string | null> {
    return ipcRenderer.invoke('agy:pick-import-path', mode) as Promise<string | null>;
  },
  getPathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  onCursorUpdate(handler: (vec: CursorVector) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, vec: CursorVector): void => handler(vec);
    ipcRenderer.on('agy:cursor-update', listener);
    return () => ipcRenderer.removeListener('agy:cursor-update', listener);
  },
  onLayoutHint(handler: (hint: LayoutHint) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, hint: LayoutHint): void => handler(hint);
    ipcRenderer.on('agy:layout-hint', listener);
    return () => ipcRenderer.removeListener('agy:layout-hint', listener);
  },
  onBubbleDragState(handler: (state: BubbleDragState) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, state: BubbleDragState): void =>
      handler(state);
    ipcRenderer.on('agy:bubble-drag-state', listener);
    return () => ipcRenderer.removeListener('agy:bubble-drag-state', listener);
  },
  onDragCancel(handler: () => void): () => void {
    const listener = (): void => handler();
    ipcRenderer.on('agy:drag-cancel', listener);
    return () => ipcRenderer.removeListener('agy:drag-cancel', listener);
  },
  onIgnoreMouseSync(handler: (ignore: boolean) => void): () => void {
    const listener = (_event: Electron.IpcRendererEvent, ignore: boolean): void =>
      handler(Boolean(ignore));
    ipcRenderer.on('agy:ignore-mouse-sync', listener);
    return () => ipcRenderer.removeListener('agy:ignore-mouse-sync', listener);
  },
};

contextBridge.exposeInMainWorld('agyPetBridge', bridge);
