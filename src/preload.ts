import { contextBridge, ipcRenderer } from 'electron';
import { IPC_EVENTS, IPC_INVOKE, type ZoomTimeBridge } from './bridge.ts';

const bridge: Record<string, unknown> = {};

for (const [method, channel] of Object.entries(IPC_INVOKE)) {
  bridge[method] = (...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
}

for (const [method, channel] of Object.entries(IPC_EVENTS)) {
  bridge[method] = (callback: (...args: unknown[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) =>
      callback(...args);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };
}

contextBridge.exposeInMainWorld('zoomtime', bridge as unknown as ZoomTimeBridge);
