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

const bridge = {
  getConnection(): Promise<ElectronBridgeConfig> {
    return ipcRenderer.invoke('agy:get-connection') as Promise<ElectronBridgeConfig>;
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
};

contextBridge.exposeInMainWorld('agyPetBridge', bridge);
