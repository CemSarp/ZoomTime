import type { UpdateState } from './updater/feed.ts';
import type { Preferences } from './preferences.ts';
import type { Bounds, WindowMode } from './window-state.ts';
import type {
  CallingEvent,
  CallingState,
  CaptureAction,
  LoopbackIceConfig,
  NetworkBackendState,
} from './calling-state.ts';
import type { ClientMessage } from './protocol.ts';
import type {
  CallCaptureState,
  CaptureSelection,
  CaptureSources,
  ScreenCaptureState,
} from './screen-capture.ts';
import type { CallHistoryEntry } from './call-history.ts';
import type { StreamingBrowserLaunch } from './streaming-browser.ts';

export interface WindowState {
  mode: WindowMode;
  bounds: Bounds;
  preferencesError: boolean;
  preferences: Preferences;
  fullScreen: boolean;
  minimized: boolean;
  alwaysOnTop: boolean;
}
export interface IncomingWidgetAction {
  type: 'accept' | 'accept-audio' | 'decline';
  callId: string;
  invitationId: string;
}
export interface CallScreenThumbnail {
  width: number;
  height: number;
  rgba: Uint8Array;
}
export interface CallScreenSource {
  id: string;
  name: string;
  fullScreen?: boolean;
  thumbnail?: CallScreenThumbnail;
}
export interface CallScreenUpdate {
  audio?: boolean;
  showCursor?: boolean;
  quality?: import('./preferences.ts').ScreenQuality;
}

export const IPC_INVOKE = {
  listCallScreenSources: 'screen:call-sources',
  chooseCallScreenSource: 'screen:call-source',
  getScreenCaptureState: 'screen:state',
  openScreenCaptureSettings: 'screen:settings',
  openAudioCaptureSettings: 'screen:audio-settings',
  resetScreenCapturePermission: 'screen:reset-permission',
  discoverScreenSources: 'screen:discover',
  startScreenCapture: 'screen:start',
  stopScreenCapture: 'screen:stop',
  revealScreenCapture: 'screen:reveal',
  startCallScreenCapture: 'screen:call-start',
  updateCallScreenCapture: 'screen:call-update',
  stopCallScreenCapture: 'screen:call-stop',
  startCallMediaAudio: 'screen:call-audio-start',
  stopCallMediaAudio: 'screen:call-audio-stop',
  getUpdateState: 'updates:state',
  readUpdateNotes: 'updates:read-notes',
  checkForUpdates: 'updates:check',
  downloadUpdate: 'updates:download',
  revealUpdate: 'updates:reveal',
  installUpdate: 'updates:install',
  getState: 'window:getState',
  setMode: 'window:setMode',
  setPreferences: 'preferences:set',
  setupHost: 'pairing:auto-host',
  setFullScreen: 'window:fullScreen',
  minimize: 'window:minimize',
  restore: 'window:restore',
  close: 'window:close',
  getCallingState: 'call:state',
  createHost: 'pairing:host',
  copyInvitation: 'pairing:copy',
  addMember: 'pairing:add',
  renameMember: 'pairing:rename',
  revokeMember: 'pairing:revoke',
  importInvitation: 'pairing:import',
  updateEndpoint: 'pairing:endpoint',
  repairHostEndpoint: 'pairing:repair-host',
  resetPairing: 'pairing:reset',
  retryConnection: 'call:retry',
  authorizeDeviceCheck: 'check:authorize',
  releaseDeviceCheck: 'check:release',
  authorizeCapture: 'call:authorize',
  releaseCapture: 'call:release',
  sendSignal: 'call:send',
  testIncomingRing: 'incoming:test',
  chooseRingtone: 'ringtone:choose',
  resetRingtone: 'ringtone:reset',
  getCallHistory: 'history:list',
  clearCallHistory: 'history:clear',
  getNetworkBackendState: 'network:state',
  openNetworkLogin: 'network:open-login',
  openTailscaleAdmin: 'network:open-admin',
  reconnectNetworkBackend: 'network:connect',
  logoutNetworkBackend: 'network:logout',
  getIceConfig: 'network:ice-config',
  launchStreamingBrowser: 'browser:launch-streaming',
} as const;

export const IPC_EVENTS = {
  onScreenCaptureState: 'screen:state',
  onCallScreenCaptureState: 'screen:call-state',
  onScreenFrame: 'screen:frame',
  onScreenAudio: 'screen:audio',
  onUpdateState: 'updates:state',
  onSettings: 'settings:open',
  onState: 'window:state',
  onCallEvent: 'call:event',
  onIncomingAction: 'incoming:action',
  onCallHistory: 'history:update',
  onNetworkBackendState: 'network:state',
} as const;

export interface ZoomTimeBridge {
  listCallScreenSources(callId: string): Promise<CallScreenSource[]>;
  chooseCallScreenSource(callId: string, id: string): Promise<void>;
  getScreenCaptureState(): Promise<ScreenCaptureState>;
  openScreenCaptureSettings(): Promise<void>;
  openAudioCaptureSettings(): Promise<void>;
  resetScreenCapturePermission(): Promise<void>;
  discoverScreenSources(requestPermission: boolean): Promise<CaptureSources>;
  startScreenCapture(selection: CaptureSelection): Promise<void>;
  stopScreenCapture(): Promise<void>;
  revealScreenCapture(): Promise<void>;
  onScreenCaptureState(callback: (state: ScreenCaptureState) => void): () => void;
  startCallScreenCapture(selection: CaptureSelection): Promise<void>;
  updateCallScreenCapture(update: CallScreenUpdate): Promise<void>;
  stopCallScreenCapture(): Promise<void>;
  startCallMediaAudio(): Promise<{ active: boolean; message: string }>;
  stopCallMediaAudio(): Promise<void>;
  onCallScreenCaptureState(callback: (state: CallCaptureState) => void): () => void;
  onScreenFrame(callback: (frame: ArrayBuffer, keyframe: boolean) => void): () => void;
  onScreenAudio(callback: (audio: ArrayBuffer) => void): () => void;
  getUpdateState(): Promise<UpdateState>;
  readUpdateNotes(version: string): Promise<WindowState>;
  checkForUpdates(): Promise<void>;
  downloadUpdate(): Promise<void>;
  revealUpdate(): Promise<void>;
  installUpdate(): Promise<void>;
  onUpdateState(callback: (state: UpdateState) => void): () => void;
  getState(): Promise<WindowState>;
  setMode(mode: WindowMode): Promise<WindowState>;
  setPreferences(preferences: Preferences): Promise<WindowState>;
  setupHost(): Promise<void>;
  setFullScreen(enabled: boolean): Promise<WindowState>;
  minimize(): Promise<void>;
  restore(): Promise<WindowState>;
  close(): Promise<void>;
  onSettings(callback: () => void): () => void;
  onState(callback: (state: WindowState) => void): () => void;
  getCallingState(): Promise<CallingState>;
  createHost(endpoint: string): Promise<void>;
  copyInvitation(participantId: string): Promise<void>;
  addMember(name: string): Promise<void>;
  renameMember(participantId: string, name: string): Promise<void>;
  revokeMember(participantId: string): Promise<void>;
  importInvitation(): Promise<void>;
  updateEndpoint(endpoint: string): Promise<string>;
  repairHostEndpoint(): Promise<string>;
  resetPairing(): Promise<void>;
  retryConnection(): Promise<void>;
  authorizeDeviceCheck(): Promise<void>;
  releaseDeviceCheck(): Promise<void>;
  authorizeCapture(action: CaptureAction): Promise<void>;
  releaseCapture(): Promise<void>;
  sendSignal(message: ClientMessage): Promise<void>;
  onCallEvent(callback: (event: CallingEvent) => void): () => void;
  onIncomingAction(callback: (action: IncomingWidgetAction) => void): () => void;
  testIncomingRing(): Promise<void>;
  chooseRingtone(): Promise<WindowState>;
  resetRingtone(): Promise<WindowState>;
  getCallHistory(): Promise<CallHistoryEntry[]>;
  clearCallHistory(): Promise<CallHistoryEntry[]>;
  onCallHistory(callback: (entries: CallHistoryEntry[]) => void): () => void;
  getNetworkBackendState(): Promise<NetworkBackendState>;
  openNetworkLogin(): Promise<void>;
  openTailscaleAdmin(page: 'dns' | 'users'): Promise<void>;
  reconnectNetworkBackend(): Promise<NetworkBackendState>;
  logoutNetworkBackend(): Promise<NetworkBackendState>;
  getIceConfig(): Promise<LoopbackIceConfig>;
  onNetworkBackendState(callback: (state: NetworkBackendState) => void): () => void;
  launchStreamingBrowser(target?: 'auto' | 'safari'): Promise<StreamingBrowserLaunch>;
}
