import { contextBridge, ipcRenderer } from 'electron';
import type {
  IncomingWidgetAction,
  WindowState,
  ZoomTimeBridge,
} from './bridge.ts';
import type { UpdateState } from './updater/feed.ts';
import type { CallingEvent, NetworkBackendState } from './calling-state.ts';
import type { ScreenCaptureState } from './screen-capture.ts';
import type { CallHistoryEntry } from './call-history.ts';

const bridge: ZoomTimeBridge = {
  listCallScreenSources: (callId) =>
    ipcRenderer.invoke('screen:call-sources', callId),
  chooseCallScreenSource: (callId, id) =>
    ipcRenderer.invoke('screen:call-source', callId, id),
  getScreenCaptureState: () => ipcRenderer.invoke('screen:state'),
  openScreenCaptureSettings: () => ipcRenderer.invoke('screen:settings'),
  resetScreenCapturePermission: () =>
    ipcRenderer.invoke('screen:reset-permission'),
  discoverScreenSources: (request) =>
    ipcRenderer.invoke('screen:discover', request),
  startScreenCapture: (selection) =>
    ipcRenderer.invoke('screen:start', selection),
  stopScreenCapture: () => ipcRenderer.invoke('screen:stop'),
  revealScreenCapture: () => ipcRenderer.invoke('screen:reveal'),
  onScreenCaptureState: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      state: ScreenCaptureState,
    ) => callback(state);
    ipcRenderer.on('screen:state', handler);
    return () => ipcRenderer.removeListener('screen:state', handler);
  },
  getUpdateState: () => ipcRenderer.invoke('updates:state'),
  readUpdateNotes: (version) =>
    ipcRenderer.invoke('updates:read-notes', version),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  downloadUpdate: () => ipcRenderer.invoke('updates:download'),
  revealUpdate: () => ipcRenderer.invoke('updates:reveal'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  onUpdateState: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) =>
      callback(state);
    ipcRenderer.on('updates:state', handler);
    return () => ipcRenderer.removeListener('updates:state', handler);
  },
  getState: () => ipcRenderer.invoke('window:getState'),
  setMode: (mode) => ipcRenderer.invoke('window:setMode', mode),
  setPreferences: (preferences) =>
    ipcRenderer.invoke('preferences:set', preferences),
  setupHost: () => ipcRenderer.invoke('pairing:auto-host'),
  setFullScreen: (enabled) => ipcRenderer.invoke('window:fullScreen', enabled),
  minimize: () => ipcRenderer.invoke('window:minimize'),
  restore: () => ipcRenderer.invoke('window:restore'),
  close: () => ipcRenderer.invoke('window:close'),
  getCallingState: () => ipcRenderer.invoke('call:state'),
  createHost: (endpoint) => ipcRenderer.invoke('pairing:host', endpoint),
  copyInvitation: (id) => ipcRenderer.invoke('pairing:copy', id),
  addMember: (name) => ipcRenderer.invoke('pairing:add', name),
  renameMember: (id, name) => ipcRenderer.invoke('pairing:rename', id, name),
  revokeMember: (id) => ipcRenderer.invoke('pairing:revoke', id),
  importInvitation: () => ipcRenderer.invoke('pairing:import'),
  updateEndpoint: (endpoint) =>
    ipcRenderer.invoke('pairing:endpoint', endpoint),
  repairHostEndpoint: () => ipcRenderer.invoke('pairing:repair-host'),
  resetPairing: () => ipcRenderer.invoke('pairing:reset'),
  retryConnection: () => ipcRenderer.invoke('call:retry'),
  authorizeDeviceCheck: () => ipcRenderer.invoke('check:authorize'),
  releaseDeviceCheck: () => ipcRenderer.invoke('check:release'),
  authorizeCapture: (action) => ipcRenderer.invoke('call:authorize', action),
  releaseCapture: () => ipcRenderer.invoke('call:release'),
  sendSignal: (message) => ipcRenderer.invoke('call:send', message),
  onCallEvent: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, event: CallingEvent) =>
      callback(event);
    ipcRenderer.on('call:event', handler);
    return () => ipcRenderer.removeListener('call:event', handler);
  },
  onSettings: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('settings:open', handler);
    return () => ipcRenderer.removeListener('settings:open', handler);
  },
  onState: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, state: WindowState) =>
      callback(state);
    ipcRenderer.on('window:state', handler);
    return () => ipcRenderer.removeListener('window:state', handler);
  },
  onIncomingAction: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      action: IncomingWidgetAction,
    ) => callback(action);
    ipcRenderer.on('incoming:action', handler);
    return () => ipcRenderer.removeListener('incoming:action', handler);
  },
  testIncomingRing: () => ipcRenderer.invoke('incoming:test'),
  chooseRingtone: () => ipcRenderer.invoke('ringtone:choose'),
  resetRingtone: () => ipcRenderer.invoke('ringtone:reset'),
  getCallHistory: () => ipcRenderer.invoke('history:list'),
  clearCallHistory: () => ipcRenderer.invoke('history:clear'),
  onCallHistory: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      entries: CallHistoryEntry[],
    ) => callback(entries);
    ipcRenderer.on('history:update', handler);
    return () => ipcRenderer.removeListener('history:update', handler);
  },
  getNetworkBackendState: () => ipcRenderer.invoke('network:state'),
  openNetworkLogin: () => ipcRenderer.invoke('network:open-login'),
  openTailscaleAdmin: (page) => ipcRenderer.invoke('network:open-admin', page),
  reconnectNetworkBackend: () => ipcRenderer.invoke('network:connect'),
  logoutNetworkBackend: () => ipcRenderer.invoke('network:logout'),
  getIceConfig: () => ipcRenderer.invoke('network:ice-config'),
  onNetworkBackendState: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      state: NetworkBackendState,
    ) => callback(state);
    ipcRenderer.on('network:state', handler);
    return () => ipcRenderer.removeListener('network:state', handler);
  },
};
contextBridge.exposeInMainWorld('zoomtime', bridge);
