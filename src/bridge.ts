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
  CaptureSelection,
  CaptureSources,
  ScreenCaptureState,
} from './screen-capture.ts';
import type { CallHistoryEntry } from './call-history.ts';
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
export interface CallScreenSource {
  id: string;
  name: string;
}
export interface ZoomTimeBridge {
  listCallScreenSources(callId: string): Promise<CallScreenSource[]>;
  chooseCallScreenSource(callId: string, id: string): Promise<void>;
  getScreenCaptureState(): Promise<ScreenCaptureState>;
  openScreenCaptureSettings(): Promise<void>;
  resetScreenCapturePermission(): Promise<void>;
  discoverScreenSources(requestPermission: boolean): Promise<CaptureSources>;
  startScreenCapture(selection: CaptureSelection): Promise<void>;
  stopScreenCapture(): Promise<void>;
  revealScreenCapture(): Promise<void>;
  onScreenCaptureState(
    callback: (state: ScreenCaptureState) => void,
  ): () => void;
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
  onIncomingAction(
    callback: (action: IncomingWidgetAction) => void,
  ): () => void;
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
  onNetworkBackendState(
    callback: (state: NetworkBackendState) => void,
  ): () => void;
}
