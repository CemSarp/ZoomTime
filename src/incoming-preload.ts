import { contextBridge, ipcRenderer } from 'electron';

export interface IncomingWidgetData {
  callerName: string;
  subtitle: string;
  tone: number;
  muted: boolean;
  notched: boolean;
  notchHeight?: number;
  preview?: boolean;
}

export interface IncomingWidgetBridge {
  onData(callback: (data: IncomingWidgetData) => void): () => void;
  accept(audioOnly: boolean): Promise<void>;
  decline(): Promise<void>;
  toggleMute(): Promise<void>;
  openWindow(): Promise<void>;
}

const bridge: IncomingWidgetBridge = {
  onData: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      data: IncomingWidgetData,
    ) => callback(data);
    ipcRenderer.on('incoming:data', handler);
    return () => ipcRenderer.removeListener('incoming:data', handler);
  },
  accept: (audioOnly) => ipcRenderer.invoke('incoming:accept', audioOnly),
  decline: () => ipcRenderer.invoke('incoming:decline'),
  toggleMute: () => ipcRenderer.invoke('incoming:mute'),
  openWindow: () => ipcRenderer.invoke('incoming:open'),
};

contextBridge.exposeInMainWorld('incomingCall', bridge);
