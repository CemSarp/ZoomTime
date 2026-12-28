import { batch, computed, effect, signal } from '@preact/signals';
import { CALL_PROTOCOL_VERSION } from '../protocol.ts';
import { decodePreferences, type Preferences, type ScreenContentType, type ScreenQuality } from '../preferences.ts';
import type { CallHistoryEntry } from '../call-history.ts';
import { DeviceCheck, type DeviceCheckState } from '../device-check.ts';
import { MediaCall, type MediaState } from '../media-call.ts';
import { screenShareConstraints } from '../screen-share-quality.ts';
import { ScreenShare } from '../screen-share.ts';
import { desktopSourceToSelection } from '../screen-source.ts';
import { GroupVideoView } from '../call-view.ts';
import { emptyCallingState, type CallingState, type NetworkBackendState, type StartCall } from '../calling-state.ts';
import type { UpdateState } from '../updater/feed.ts';
import type { CallScreenSource, WindowState } from '../bridge.ts';
import type { CallCaptureState, CaptureSources, ScreenCaptureState } from '../screen-capture.ts';
import { protectedContentDetected } from '../protected-content.ts';

export const rendererSession = crypto.randomUUID();
const startedAt = Date.now();
const MODALS = ['settings', 'rename-member', 'notifications', 'share-picker', 'confirm-dialog'] as const;

export const windowState = signal<WindowState | null>(null);
export const preferences = signal<Preferences>(decodePreferences(null));
export const calling = signal<CallingState>(emptyCallingState());
export const mediaState = signal<MediaState>({
  capturing: false, speakerEcho: 'standard', muted: false, cameraOn: false,
  error: null, audioOnlyOffered: false, connection: 'idle', stale: false, stats: {}, peers: {},
});
export const mediaActive = signal(false);
export const networkBackend = signal<NetworkBackendState>({
  mode: 'embedded', status: 'starting', dnsName: null, certAvailable: false,
  hasAuthUrl: false, hostListening: false, message: 'Starting built-in Tailscale…',
});
export const updateState = signal<UpdateState | null>(null);
export const callHistory = signal<CallHistoryEntry[]>([]);
export const historyFilter = signal<'all' | 'missed'>('all');
export const dayKey = signal(0);

export const selectedIds = signal<string[]>([]);
export const contactSearch = signal('');
export const copiedMemberId = signal<string | null>(null);
export const toastText = signal('');
export const uiError = signal('');
export const settingsError = signal('');
export const setupBusy = signal(false);
export const setupAction = signal<'host' | 'import' | 'other' | null>(null);
export const settingsBusy = signal(false);
export const ringtoneBusy = signal(false);
export const outputVolumeDraft = signal<number | null>(null);
export const mediaVolumeDraft = signal<number | null>(null);
export const speakerEchoDraft = signal<boolean | null>(null);
export const previewSizeDraft = signal<number | null>(null);
export const diagnosticsOpen = signal(false);
export const callMenuOpen = signal(false);
export const settingsOpen = signal(false);
export const hideSharerCamera = signal(false);
export const connectedAt = signal<number | null>(null);
export const nowTick = signal(Date.now());

export const checkState = signal<DeviceCheckState>({
  active: false, speakerEcho: 'standard', capturing: false, listening: false, level: 0, error: '',
});
export const captureState = signal<ScreenCaptureState>({
  active: false, busy: false, canReveal: false,
  message: 'Screen capture is off. Protected video capture is unsupported.',
});
export const callCaptureState = signal<CallCaptureState>({
  active: false, busy: false, message: 'Screen sharing is off.',
});
export const captureSources = signal<CaptureSources>({ displays: [], windows: [] });
export const captureKind = signal<'display' | 'window'>('display');
export const captureSelectedIds = signal<number[]>([]);
export const captureDiscovering = signal(false);
export const captureStatsOpen = signal(false);

export const confirmModal = signal({ title: 'Confirm action', message: '', confirmLabel: 'Confirm', danger: true });
export const shareSources = signal<CallScreenSource[]>([]);
export const shareSelectedId = signal('');
export const shareStatus = signal('');
export const shareStarting = signal(false);
export const shareRefreshing = signal(false);
export const shareSwitching = signal(false);
export const shareSearch = signal('');
export const drmBannerDismissed = signal(false);
// Two screen-sharing modes:
// - 'stealth' (default): native one-shot CoreGraphics polling + CoreAudio Process Tap media
//   audio, leaving SLSIsScreenWatcherPresent clear so apps/websites cannot detect sharing,
//   and supporting macOS Full-Screen windows across all Spaces.
// - 'standard': Chromium getDisplayMedia picker (paired with echo-free Process Tap audio).
export type ShareCaptureMode = 'stealth' | 'standard';
export const shareCaptureMode = signal<ShareCaptureMode>('stealth');
export const shareAudio = signal(true);
export const shareCursor = signal(true);
export const activeShareMode = signal<ShareCaptureMode | null>(null);

let selectionTouched = false;
let renamingId: string | null = null;
let renameReturnFocus: HTMLElement | null = null;
let lastCallAction: StartCall | null = null;
let confirmResolve: ((accepted: boolean) => void) | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let preferencesTimer: ReturnType<typeof setTimeout> | undefined;
let streamRefreshTimer: ReturnType<typeof setTimeout> | undefined;
let tickTimer: ReturnType<typeof setInterval> | undefined;
let midnightTimer: ReturnType<typeof setTimeout> | undefined;
let resizingPreview = false;
let nativeShareActive = false;
let standardAudioTapActive = false;
let cleanupNativeShare: (() => void) | null = null;

export let videos!: GroupVideoView;
export let media!: MediaCall;
export let check!: DeviceCheck;

export const byId = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
export const cleanError = (cause: unknown, fallback: string) =>
  cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : fallback;
export const toneFor = (key: string) => {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return String(Math.abs(h) % 5);
};
export function formatBitrate(kbps: number): string {
  if (!Number.isFinite(kbps) || kbps <= 0) return '0 kbps';
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`;
}

export function formatLiveDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function showToast(text: string, durationMs = 6000): void {
  clearTimeout(toastTimer);
  toastTimer = undefined;
  toastText.value = text;
  if (text && durationMs > 0) {
    toastTimer = setTimeout(() => {
      toastTimer = undefined;
      if (toastText.value === text) toastText.value = '';
    }, durationMs);
  }
}

export function reportError(cause: unknown): void {
  const msg = cleanError(cause, 'That action failed. Check the connection and retry.');
  uiError.value = msg;
  if (byId<HTMLDialogElement>('settings')?.open) settingsError.value = msg;
}

export const run = (op: () => Promise<unknown>) => { uiError.value = ''; void op().catch(reportError); };
export const runQuiet = (op: () => Promise<unknown>) => { void op().catch(reportError); };

export async function runSetup(op: () => Promise<void>, kind: 'host' | 'import' | 'other' = 'other'): Promise<void> {
  if (setupBusy.value) return;
  batch(() => { setupBusy.value = true; setupAction.value = kind; uiError.value = ''; });
  try { await op(); }
  catch (cause) { showToast('', 0); reportError(cause); }
  finally { batch(() => { setupBusy.value = false; setupAction.value = null; }); }
}

export function confirmAction(opts: { title: string; message: string; confirmLabel: string; danger?: boolean }): Promise<boolean> {
  confirmResolve?.(false);
  confirmResolve = null;
  confirmModal.value = { ...opts, danger: opts.danger !== false };
  return new Promise<boolean>((resolve) => {
    confirmResolve = resolve;
    const dialog = byId<HTMLDialogElement>('confirm-dialog');
    if (!dialog.open) dialog.showModal();
  });
}

export function resolveConfirm(accepted: boolean): void {
  const resolve = confirmResolve;
  confirmResolve = null;
  const dialog = byId<HTMLDialogElement>('confirm-dialog');
  if (dialog.open) dialog.close();
  resolve?.(accepted);
}

// Derived signals
export const memberNames = (ids: string[]) =>
  ids.map((id) => calling.value.members.find((m) => m.id === id)?.name ?? 'Former member').join(', ');

export const validTargets = computed(() => {
  const c = calling.value;
  return selectedIds.value.filter(
    (id) => c.members.some((m) => m.id === id && m.online && id !== c.selfId) &&
      !c.call?.members.some((m) => m.id === id && (m.status === 'joined' || m.status === 'invited')),
  );
});

export const embeddedNotReady = computed(
  () => networkBackend.value.mode === 'embedded' && networkBackend.value.status !== 'running',
);

export const callPhase = computed(() => {
  const c = calling.value, call = c.call, own = call?.members.find((m) => m.id === c.selfId);
  const incoming = own?.status === 'invited', active = own?.status === 'joined';
  return {
    call, own, incoming, active,
    outgoing: Boolean(active && call && call.pairs.length === 0),
    reconnecting: Boolean(call && c.network.state !== 'online'),
    remoteJoined: call?.members.filter((m) => m.id !== c.selfId && m.status === 'joined').length ?? 0,
  };
});

export const remoteSharing = computed(() => {
  const c = calling.value, m = mediaState.value;
  return Boolean(c.call?.members.some((x) => x.id !== c.selfId && x.media.screen && m.peers[x.id]?.connection === 'connected'));
});

export function toggleCallFullScreen(): void {
  const next = !windowState.value?.fullScreen;
  runQuiet(() => window.zoomtime.setFullScreen(next).then(applyWindow));
}

export const statusText = computed(() => {
  const c = calling.value, m = mediaState.value, net = networkBackend.value;
  const { call, incoming, outgoing, reconnecting } = callPhase.value;
  if (m.capturing) return 'Waiting for camera/microphone…';
  if (!c.role) return embeddedNotReady.value && net.status === 'needs-login' ? 'Sign in to Tailscale to begin' : 'Pair your private group';
  if (c.role === 'host' && embeddedNotReady.value) return net.message;
  if (c.network.state !== 'online') return c.network.message;
  if (!call) return c.busy ? 'Call in progress · ask for an invitation' : 'Choose who to call';
  if (incoming) return `Incoming call from ${memberNames([call.callerId])}`;
  if (outgoing) return `Calling ${memberNames(call.members.filter((x) => x.status === 'invited').map((x) => x.id))}…`;
  if (reconnecting) return 'Signaling reconnecting…';
  if (m.connection === 'connected') return connectedAt.value !== null ? `Connected · ${formatLiveDuration(nowTick.value - connectedAt.value)}` : 'Connected';
  return m.connection === 'degraded' ? 'Some connections interrupted' : 'Connecting media…';
});

export const displayError = computed(() => {
  const m = mediaState.value, peers = Object.values(m.peers);
  return uiError.value || calling.value.error || m.error || peers.find((p) => p.error)?.error || m.screenError || peers.find((p) => p.screenError)?.screenError || '';
});
export const miniStatusText = computed(() => displayError.value || statusText.value);
export const localPreviewVisible = computed(() => mediaActive.value && mediaState.value.cameraOn);
export const effectiveOutputVolume = computed(() => outputVolumeDraft.value ?? preferences.value.outputVolume);
export const effectiveMediaVolume = computed(() => mediaVolumeDraft.value ?? preferences.value.mediaAudioVolume);
export const effectivePreviewSize = computed(() => previewSizeDraft.value ?? preferences.value.previewSize);
export const effectiveSpeakerEcho = computed(() => speakerEchoDraft.value ?? preferences.value.speakerEchoReduction);
export const diagnosticsVisible = computed(() => diagnosticsOpen.value && windowState.value?.mode !== 'mini');
export const elapsedText = computed(() => formatLiveDuration(nowTick.value - startedAt));

export const shareIndicatorText = computed(() => {
  const m = mediaState.value, cap = callCaptureState.value, mode = activeShareMode.value;
  if (cap.paused) return 'Shared window minimized';
  const parts = [mode === 'stealth' ? 'Stealth' : mode === 'standard' ? 'Standard' : 'Sharing screen'];
  const h = Number(m.stats.screenHeight ?? 0);
  const fps = Number(m.stats.screenFps ?? 0);
  if (h > 0) parts.push(`${h}p`);
  if (fps > 0) parts.push(`${fps} fps`);
  if (shareAudio.value) {
    if (cap.audioActive === false) parts.push('Audio blocked');
    else parts.push('Audio on');
  }
  return parts.join(' · ');
});

export const statisticsText = computed(() => {
  if (!diagnosticsVisible.value) return 'No active media connection.';
  const c = calling.value, m = mediaState.value, net = networkBackend.value, started = connectedAt.value;
  return JSON.stringify({
    signaling: c.network.state, networkMode: net.mode, networkStatus: net.status,
    call: c.call?.id ? m.connection : c.role ? 'ready' : 'unpaired', ...m.stats,
    peers: Object.fromEntries(Object.entries(m.peers).map(([id, p]) => [id.slice(0, 8), { connection: p.connection, stale: p.stale, ...p.stats }])),
    ...(started ? { connectedSeconds: Math.max(0, Math.floor((nowTick.value - started) / 1000)) } : {}),
  }, null, 2);
});

// macOS 15+ blanks DRM-tagged video frames for every screen-capture API. The native helper
// reports both SCStream's protected-content attachment and Stealth's NV12 black-region heuristic.
export const drmProtected = computed(
  () => protectedContentDetected(captureState.value.statistics) || protectedContentDetected(callCaptureState.value.statistics),
);

export const streamingBrowserBusy = signal(false);
export async function openStreamingBrowser(target: 'auto' | 'safari' = 'auto'): Promise<void> {
  if (streamingBrowserBusy.value) return;
  streamingBrowserBusy.value = true;
  try {
    const res = await window.zoomtime.launchStreamingBrowser(target);
    shareStatus.value = res.message;
    if (res.launched) {
      clearTimeout(streamRefreshTimer);
      streamRefreshTimer = setTimeout(() => {
        streamRefreshTimer = undefined;
        if (byId<HTMLDialogElement>('share-picker')?.open) {
          void refreshShareSources(true);
        }
      }, 1500);
    }
  } catch (cause) {
    shareStatus.value = cleanError(cause, 'Could not open the streaming browser.');
  } finally {
    streamingBrowserBusy.value = false;
  }
}

export const speakerEchoStatusText = computed(() => {
  const chk = checkState.value, status = chk.active ? chk.speakerEcho : mediaState.value.speakerEcho;
  const labels = {
    all: 'System-audio cancellation applied. Acoustic results still depend on your speakers and room.',
    unavailable: 'Unavailable on this microphone/runtime. Standard call echo cancellation continues.',
    standard: 'Off. Standard call echo cancellation stays enabled.',
  };
  if (chk.active || mediaActive.value) return labels[status];
  return preferences.value.speakerEchoReduction ? 'On for calls and device checks. You can change this during a call.' : labels.standard;
});

// State applicators
export function applyWindow(state: WindowState): void {
  const prev = preferences.value;
  if (state.mode === 'mini') for (const id of MODALS) { const d = byId<HTMLDialogElement>(id); if (d?.open) d.close(); }
  batch(() => {
    windowState.value = state;
    preferences.value = state.preferences;
    if (!mediaState.value.sharing) {
      shareAudio.value = state.preferences.screenShareAudio;
      shareCursor.value = state.preferences.screenShowCursor;
    }
  });
  if (prev.speakerEchoReduction !== state.preferences.speakerEchoReduction) {
    void media?.setSpeakerEchoReduction(state.preferences.speakerEchoReduction).catch(reportError);
    void check?.setSpeakerEchoReduction(state.preferences.speakerEchoReduction).catch(reportError);
  }
  if (prev.quality !== state.preferences.quality) void media?.setQuality(state.preferences.quality).catch(reportError);
  if (prev.screenQuality !== state.preferences.screenQuality) {
    media?.setScreenQuality(state.preferences.screenQuality);
    if (nativeShareActive) void window.zoomtime.updateCallScreenCapture?.({ quality: state.preferences.screenQuality }).catch(() => {});
  }
  if (prev.screenContentType !== state.preferences.screenContentType) {
    media?.setScreenContentType(state.preferences.screenContentType);
  }
  if (prev.mediaAudioVolume !== state.preferences.mediaAudioVolume) {
    media?.setMediaAudioVolume(state.preferences.mediaAudioVolume);
  }
  if (prev.screenShowCursor !== state.preferences.screenShowCursor) {
    shareCursor.value = state.preferences.screenShowCursor;
    if (nativeShareActive) void window.zoomtime.updateCallScreenCapture?.({ showCursor: state.preferences.screenShowCursor }).catch(() => {});
  }
  media?.setBitrateLimits({
    bandwidthLimitKbps: state.preferences.bandwidthLimitKbps,
    cameraBitrateKbps: state.preferences.cameraBitrateKbps,
    screenBitrateKbps: state.preferences.screenBitrateKbps,
  });
}

export function applyCalling(next: CallingState): void {
  const prev = calling.value;
  if (next.call?.id !== prev.call?.id && byId<HTMLDialogElement>('share-picker')?.open) byId<HTMLDialogElement>('share-picker').close();
  const nextSel = new Set(selectedIds.value.filter((id) => next.members.some((m) => m.id === id)));
  const others = next.members.filter((m) => m.id !== next.selfId);
  if (!selectionTouched && !next.call && others.length === 1 && others[0].online) nextSel.add(others[0].id);
  for (const m of next.members) {
    const ms = next.call?.members.find((x) => x.id === m.id);
    if (m.id === next.selfId || !m.online || ms?.status === 'joined' || ms?.status === 'invited' || (next.busy && !next.call)) nextSel.delete(m.id);
  }
  batch(() => {
    if (!next.role && prev.role) contactSearch.value = '';
    calling.value = next;
    selectedIds.value = [...nextSel];
    if (!next.call) { connectedAt.value = null; hideSharerCamera.value = false; }
  });
  if (next.call && (checkState.value.active || checkState.value.capturing)) void check.stop('Device check stopped for the call.');
  media.handleState(next);
}

export function applyUpdate(state: UpdateState): void {
  updateState.value = state;
  if (state.status === 'checking' && byId<HTMLDialogElement>('settings')?.open) byId('updates-title')?.scrollIntoView({ block: 'start' });
}

function syncMediaSnapshot(): void {
  const next = media.state;
  batch(() => {
    mediaState.value = next;
    mediaActive.value = media.active;
    if (!next.sharing) {
      activeShareMode.value = null;
      drmBannerDismissed.value = false;
    }
    if (!calling.value.call) connectedAt.value = null;
    else if ((next.connection === 'connected' || next.connection === 'degraded') && connectedAt.value === null) {
      connectedAt.value = Date.now();
      nowTick.value = Date.now();
    }
  });
}

// Actions
export function toggleMemberSelection(id: string, checked: boolean): void {
  selectionTouched = true;
  const next = new Set(selectedIds.value);
  if (checked) next.add(id); else next.delete(id);
  selectedIds.value = [...next];
}

export async function updatePreferences(patch: Partial<Preferences>): Promise<void> {
  if (settingsBusy.value) return;
  clearTimeout(preferencesTimer);
  const prev = preferences.value, next = { ...prev, ...patch };
  batch(() => { settingsBusy.value = true; settingsError.value = ''; });
  try {
    await media.setQuality(next.quality);
    media.setScreenQuality(next.screenQuality);
    media.setScreenContentType(next.screenContentType);
    media.setMediaAudioVolume(next.mediaAudioVolume);
    media.setBitrateLimits({
      bandwidthLimitKbps: next.bandwidthLimitKbps,
      cameraBitrateKbps: next.cameraBitrateKbps,
      screenBitrateKbps: next.screenBitrateKbps,
    });
    await media.setSpeakerEchoReduction(next.speakerEchoReduction);
    await check.setSpeakerEchoReduction(next.speakerEchoReduction);
    applyWindow(await window.zoomtime.setPreferences(next));
  } catch (cause) {
    await Promise.allSettled([media.setQuality(prev.quality), media.setSpeakerEchoReduction(prev.speakerEchoReduction), check.setSpeakerEchoReduction(prev.speakerEchoReduction)]);
    media.setScreenQuality(prev.screenQuality);
    media.setScreenContentType(prev.screenContentType);
    media.setMediaAudioVolume(prev.mediaAudioVolume);
    media.setBitrateLimits({
      bandwidthLimitKbps: prev.bandwidthLimitKbps,
      cameraBitrateKbps: prev.cameraBitrateKbps,
      screenBitrateKbps: prev.screenBitrateKbps,
    });
    reportError(cause);
    settingsError.value = uiError.value;
  } finally {
    settingsBusy.value = false;
  }
}

export function openSettings(): void {
  settingsError.value = '';
  settingsOpen.value = true;
  const d = byId<HTMLDialogElement>('settings');
  if (!d.open) d.showModal();
}

export function openRenameDialog(memberId: string, currentName: string): void {
  renamingId = memberId;
  renameReturnFocus = document.activeElement as HTMLElement | null;
  uiError.value = '';
  byId<HTMLInputElement>('rename-name').value = currentName;
  byId<HTMLDialogElement>('rename-member').showModal();
}

export function submitRename(name: string): void {
  if (!renamingId) return;
  const id = renamingId;
  void runSetup(async () => {
    await window.zoomtime.renameMember(id, name);
    renamingId = null;
    byId<HTMLDialogElement>('rename-member').close();
  });
}

export function handleRenameClosed(): void {
  if (byId<HTMLDialogElement>('rename-member').open) return;
  renamingId = null;
  if (renameReturnFocus?.isConnected && document.activeElement === document.body) renameReturnFocus.focus();
  renameReturnFocus = null;
}

export function copyMemberInvitation(memberId: string): void {
  void runSetup(async () => {
    await window.zoomtime.copyInvitation(memberId);
    showToast('Invitation copied. It contains a secret; share it privately with this person only.');
    clearTimeout(copiedTimer);
    copiedMemberId.value = memberId;
    copiedTimer = setTimeout(() => { if (copiedMemberId.value === memberId) copiedMemberId.value = null; }, 1800);
  });
}

export function startOrAcceptCall(action: StartCall, audioOnly = false): void {
  lastCallAction = action;
  run(async () => { await check.stop(); await media.start(action, audioOnly); });
}

export const retryAudioOnly = () => run(() => lastCallAction ? media.start(lastCallAction, true) : Promise.resolve());

export async function refreshShareSources(autoSelectBrowser = false): Promise<void> {
  const callId = calling.value.call?.id;
  const picker = byId<HTMLDialogElement>('share-picker');
  if (!callId || !picker.open || shareRefreshing.value) return;
  shareRefreshing.value = true;
  const prevIds = new Set(shareSources.value.map((s) => s.id));
  try {
    const sources = await window.zoomtime.listCallScreenSources(callId);
    if (!picker.open || calling.value.call?.id !== callId) return;
    let nextSelected = sources.some((s) => s.id === shareSelectedId.value) ? shareSelectedId.value : '';
    if (autoSelectBrowser) {
      const browserRe = /chrome|safari|edge|brave|firefox|chromium/i;
      const addedBrowser = sources.find((s) => !prevIds.has(s.id) && !s.id.startsWith('screen:') && browserRe.test(s.name));
      if (addedBrowser) nextSelected = addedBrowser.id;
    }
    batch(() => {
      shareSources.value = sources;
      shareSelectedId.value = nextSelected;
      shareStatus.value = sources.length
        ? (shareSwitching.value
          ? 'Choose another display or window to switch without stopping your share.'
          : 'Choose any display, window, or full-screen app to share with the call.')
        : 'No sources found. Check Screen Recording in System Settings and reopen ZoomTime.';
    });
  } catch (cause) {
    if (picker.open) shareStatus.value = cleanError(cause, 'Could not list screens. Check Screen Recording in System Settings.');
  } finally {
    shareRefreshing.value = false;
  }
}

export function openSharePickerForSwitch(): void {
  byId<HTMLDetailsElement>('call-menu').open = false;
  const callId = calling.value.call?.id, picker = byId<HTMLDialogElement>('share-picker');
  if (!callId || !nativeShareActive || picker.open) return;
  void (async () => {
    if (windowState.value?.mode === 'mini') applyWindow(await window.zoomtime.restore());
    if (calling.value.call?.id !== callId || picker.open) return;
    batch(() => {
      shareSwitching.value = true;
      shareCaptureMode.value = 'stealth';
      shareSources.value = [];
      shareSelectedId.value = '';
      shareSearch.value = '';
      shareStatus.value = 'Finding screens and windows…';
      shareStarting.value = false;
    });
    picker.showModal();
    await refreshShareSources(false);
  })().catch(reportError);
}

export function openShareOrStop(): void {
  byId<HTMLDetailsElement>('call-menu').open = false;
  if (mediaState.value.sharing || mediaState.value.choosingScreen) { media.stopScreenShare(); return; }
  const callId = calling.value.call?.id, picker = byId<HTMLDialogElement>('share-picker');
  if (!callId || picker.open) return;
  void (async () => {
    if (windowState.value?.mode === 'mini') applyWindow(await window.zoomtime.restore());
    if (calling.value.call?.id !== callId || picker.open) return;
    batch(() => {
      shareSwitching.value = false;
      shareSources.value = [];
      shareSelectedId.value = '';
      shareSearch.value = '';
      shareAudio.value = preferences.value.screenShareAudio;
      shareCursor.value = preferences.value.screenShowCursor;
      shareStatus.value = 'Finding screens and windows…';
      shareStarting.value = false;
    });
    picker.showModal();
    await refreshShareSources(false);
  })().catch(reportError);
}

export function toggleLiveShareAudio(): void {
  if (!mediaState.value.sharing) return;
  const next = !shareAudio.value;
  shareAudio.value = next;
  media.setScreenAudioEnabled(next);
  if (nativeShareActive) {
    void window.zoomtime.updateCallScreenCapture?.({ audio: next }).catch(() => {});
  } else if (activeShareMode.value === 'standard') {
    if (next && !standardAudioTapActive) {
      void window.zoomtime.startCallMediaAudio?.().then((res) => {
        if (res?.active) standardAudioTapActive = true;
      }).catch(() => {});
    } else if (!next && standardAudioTapActive) {
      standardAudioTapActive = false;
      void window.zoomtime.stopCallMediaAudio?.().catch(() => {});
    }
  }
}

export function setShareContentTypeLive(contentType: ScreenContentType): void {
  media.setScreenContentType(contentType);
  void updatePreferences({ screenContentType: contentType });
}

export function toggleScreenViewerFit(): void {
  const next = preferences.value.screenViewerFit === 'fit' ? 'fill' : 'fit';
  void updatePreferences({ screenViewerFit: next });
}

// Capture the selected source through the stealth native helper (one-shot CoreGraphics
// NV12 video + single-AudioContext CoreAudio Process Tap media audio excluding ZoomTime).
async function stealthCapture(
  id: string,
  quality: ScreenQuality,
  includeAudio: boolean,
  showCursor: boolean,
): Promise<MediaStream> {
  const selection = desktopSourceToSelection(id);
  if (!selection) throw new Error('The selected screen or window is unavailable.');
  let resolveTrack!: (track: MediaStreamTrack) => void;
  let rejectTrack!: (error: Error) => void;
  let settled = false;
  let cleaned = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const trackReady = new Promise<MediaStreamTrack>((resolve, reject) => {
    resolveTrack = (track) => { settled = true; resolve(track); };
    rejectTrack = (error) => { settled = true; reject(error); };
  });
  const screenShare = new ScreenShare({
    onTrack: (track) => resolveTrack(track),
    onError: (error) => {
      if (!settled) rejectTrack(error);
      else {
        cleanup();
        media.stopScreenShare('Screen sharing stopped due to a video decode error. Retry sharing.');
      }
    },
  });
  const unsubscribeAudio = window.zoomtime.onScreenAudio((chunk) => media.pushScreenAudio(chunk));
  const unsubscribe = window.zoomtime.onScreenFrame((frame, keyframe) => screenShare.push(frame, keyframe));
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (cleanupNativeShare === cleanup) cleanupNativeShare = null;
    clearTimeout(timeoutTimer);
    timeoutTimer = undefined;
    nativeShareActive = false;
    unsubscribe();
    unsubscribeAudio();
    screenShare.stop();
    void window.zoomtime.stopCallScreenCapture();
  };
  cleanupNativeShare = cleanup;
  try {
    await window.zoomtime.startCallScreenCapture({
      ...selection,
      quality,
      stealth: true,
      audio: includeAudio,
      showCursor,
      excludeSelf: true,
    });
    const track = await Promise.race([
      trackReady,
      new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(
          () => reject(new Error('Screen share did not start. Check Screen Recording in System Settings, then retry.')),
          20_000,
        );
      }),
    ]);
    clearTimeout(timeoutTimer);
    timeoutTimer = undefined;
    nativeShareActive = true;
    track.addEventListener('ended', cleanup, { once: true });
    return new MediaStream([track]);
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function confirmShareSource(): void {
  const id = shareSelectedId.value, quality = preferences.value.screenQuality, picker = byId<HTMLDialogElement>('share-picker');
  const mode = shareCaptureMode.value, includeAudio = shareAudio.value, showCursor = shareCursor.value;
  const contentType = preferences.value.screenContentType, mediaVolume = preferences.value.mediaAudioVolume;
  const chosen = shareSources.value.find((s) => s.id === id);
  if (!id) return;

  // Hot-switch source on an already-running Stealth share without dropping WebRTC or audio.
  if (shareSwitching.value && nativeShareActive && mediaState.value.sharing) {
    const callId = calling.value.call?.id;
    const selection = desktopSourceToSelection(id);
    if (!callId || !selection) return;
    batch(() => { shareStarting.value = true; shareStatus.value = 'Switching shared source…'; });
    void (async () => {
      await window.zoomtime.chooseCallScreenSource(callId, id);
      await window.zoomtime.startCallScreenCapture({
        ...selection,
        quality,
        stealth: true,
        audio: includeAudio,
        showCursor,
        excludeSelf: true,
      });
      drmBannerDismissed.value = false;
      if (picker.open) picker.close();
    })()
      .catch((cause) => {
        if (picker.open) shareStatus.value = cleanError(cause, 'Could not switch to this source.');
      })
      .finally(() => {
        batch(() => { shareStarting.value = false; shareSwitching.value = false; });
      });
    return;
  }

  if (mediaState.value.choosingScreen) return;
  if (mode === 'standard' && chosen?.fullScreen) {
    shareStatus.value = 'Full-screen apps on another Space require Stealth capture. Switch to Stealth and click Share.';
    return;
  }
  batch(() => { shareStarting.value = true; shareStatus.value = 'Starting screen sharing…'; drmBannerDismissed.value = false; });

  let standardAudioUnsub: (() => void) | null = null;
  let usedStandardTap = false;
  const cleanupStandardAudio = () => {
    standardAudioUnsub?.();
    standardAudioUnsub = null;
    if (usedStandardTap) {
      usedStandardTap = false;
      standardAudioTapActive = false;
      void window.zoomtime.stopCallMediaAudio?.().catch(() => {});
    }
  };

  void media.startScreenShare(
    quality,
    async (callId) => {
      await window.zoomtime.chooseCallScreenSource(callId, id);
      if (!picker.open || calling.value.call?.id !== callId) throw new Error('Screen sharing cancelled.');
      if (mode === 'standard') {
        let requestLoopback = includeAudio;
        if (includeAudio && typeof window.zoomtime.startCallMediaAudio === 'function') {
          const tap = await window.zoomtime.startCallMediaAudio().catch(() => ({ active: false, message: '' }));
          if (tap.active) {
            usedStandardTap = true;
            standardAudioTapActive = true;
            requestLoopback = false;
            standardAudioUnsub = window.zoomtime.onScreenAudio((chunk) => media.pushScreenAudio(chunk));
            cleanupNativeShare = cleanupStandardAudio;
          }
        }
        try {
          return await navigator.mediaDevices.getDisplayMedia(screenShareConstraints(quality, requestLoopback));
        } catch (err) {
          cleanupStandardAudio();
          throw err;
        }
      }
      return stealthCapture(id, quality, includeAudio, showCursor);
    },
    {
      contentType,
      directPcmAudio: () => (mode === 'stealth' ? includeAudio : usedStandardTap),
      mediaVolume,
    },
  ).then(() => {
    if (mediaState.value.sharing) {
      activeShareMode.value = mode;
      // Persist user's share audio/cursor preferences quietly for next time.
      if (preferences.value.screenShareAudio !== includeAudio || preferences.value.screenShowCursor !== showCursor) {
        void updatePreferences({ screenShareAudio: includeAudio, screenShowCursor: showCursor });
      }
      if (picker.open) picker.close();
    }
  }).catch((cause) => {
    cleanupStandardAudio();
    if (picker.open) {
      const message = cleanError(cause, 'Could not share this source. Check Screen Recording in System Settings and retry.');
      batch(() => {
        if (/permission|not authorized|unavailable|no longer available/i.test(message)) {
          shareSources.value = [];
          shareSelectedId.value = '';
        }
        shareStatus.value = message;
      });
    }
  }).finally(() => { shareStarting.value = false; });
}

export async function runCapture(op: () => Promise<unknown>): Promise<void> {
  try { await op(); }
  catch (cause) { captureState.value = { ...captureState.value, message: cleanError(cause, 'Screen capture failed.') }; }
}

export async function discoverCaptureSources(request: boolean): Promise<void> {
  captureDiscovering.value = true;
  try {
    const sources = await window.zoomtime.discoverScreenSources(request);
    batch(() => {
      captureSources.value = sources;
      captureSelectedIds.value = captureKind.value === 'display' && sources.displays.length ? [sources.displays[0].id] : [];
    });
  } finally { captureDiscovering.value = false; }
}

export function bootRenderer(): void {
  document.body.dataset.rendererSession = rendererSession;
  const selfPreview = byId<HTMLDivElement>('self-preview');
  const checkLevel = byId<HTMLMeterElement>('check-level');
  const checkVideo = byId<HTMLVideoElement>('check-video');

  videos = new GroupVideoView(
    byId('remote-grid'), byId<HTMLSelectElement>('focus-person'),
    () => videos.render(calling.value.members, calling.value.call, mediaState.value),
    byId('participant-volumes'),
  );
  media = new MediaCall(window.zoomtime, {
    local: byId<HTMLVideoElement>('local'),
    remote: (id) => videos.remote(id),
    remoteScreen: (id) => videos.remoteScreen(id),
    removeRemote: (id) => videos.remove(id),
    onScreenShareStopped: () => { cleanupNativeShare?.(); },
    changed: syncMediaSnapshot,
  });
  check = new DeviceCheck(
    window.zoomtime, checkVideo,
    (s) => { checkState.value = s; checkLevel.value = s.level; },
    (level) => { checkLevel.value = level; },
  );

  effect(() => {
    const mode = windowState.value?.mode, ds = document.body.dataset;
    if (mode && ds.mode !== mode) ds.mode = mode;
    const fs = String(Boolean(windowState.value?.fullScreen));
    if (ds.fullscreen !== fs) ds.fullscreen = fs;
    const inCall = String(Boolean(calling.value.call || mediaActive.value));
    if (ds.inCall !== inCall) ds.inCall = inCall;
    const paired = String(!!calling.value.role);
    if (ds.paired !== paired) ds.paired = paired;
    const online = String(calling.value.network.state === 'online' && !(calling.value.role === 'host' && embeddedNotReady.value));
    if (ds.online !== online) ds.online = online;
  });
  effect(() => {
    const p = preferences.value;
    document.body.dataset.mirror = String(p.mirror);
    document.body.dataset.miniSelf = String(p.miniSelf);
    document.documentElement.dataset.theme = p.theme;
    videos.setScreenViewerFit(p.screenViewerFit);
  });
  effect(() => { videos.setOutputVolume(effectiveOutputVolume.value); });
  effect(() => { videos.setHideSharerCamera(hideSharerCamera.value); });
  effect(() => { selfPreview.hidden = !localPreviewVisible.value; });
  effect(() => { selfPreview.style.width = `${effectivePreviewSize.value}%`; });
  effect(() => { checkVideo.hidden = !checkState.value.active; });
  effect(() => { videos.render(calling.value.members, calling.value.call, mediaState.value); });
  effect(() => {
    const wantDetailed = diagnosticsVisible.value || callMenuOpen.value || settingsOpen.value;
    const needsTick = connectedAt.value !== null || diagnosticsVisible.value;
    media.setDetailedStats(wantDetailed);
    if (needsTick) {
      nowTick.value = Date.now();
      if (!tickTimer) tickTimer = setInterval(() => { nowTick.value = Date.now(); }, 1000);
    } else if (tickTimer) { clearInterval(tickTimer); tickTimer = undefined; }
  });

  // Self-preview drag resize persistence
  const finishResize = () => {
    if (!resizingPreview) return;
    resizingPreview = false;
    if (!selfPreview.offsetWidth || !selfPreview.parentElement?.clientWidth) return;
    const pct = Math.round((selfPreview.offsetWidth / selfPreview.parentElement.clientWidth) * 100);
    if (Math.abs(pct - preferences.value.previewSize) < 2) selfPreview.style.width = `${preferences.value.previewSize}%`;
  };
  selfPreview.addEventListener('pointerdown', () => { resizingPreview = true; });
  for (const ev of ['pointerup', 'pointercancel', 'blur'] as const) window.addEventListener(ev, finishResize);
  new ResizeObserver(() => {
    if (!resizingPreview || !selfPreview.offsetWidth || settingsBusy.value) return;
    const pct = Math.round((selfPreview.offsetWidth / selfPreview.parentElement!.clientWidth) * 100);
    if (pct < 18 || pct > 45 || Math.abs(pct - preferences.value.previewSize) < 2) return;
    clearTimeout(preferencesTimer);
    preferencesTimer = setTimeout(() => { void updatePreferences({ previewSize: pct }); }, 300);
  }).observe(selfPreview);

  document.addEventListener('keydown', (e) => {
    if (MODALS.some((id) => byId<HTMLDialogElement>(id)?.open)) return;
    const menu = byId<HTMLDetailsElement>('call-menu');
    if (e.key === 'Escape' && menu.open) { e.preventDefault(); menu.open = false; menu.querySelector('summary')!.focus(); return; }
    if (e.key === 'Escape') {
      if (windowState.value?.mode === 'mini') { e.preventDefault(); runQuiet(() => window.zoomtime.restore().then(applyWindow)); }
      else if (windowState.value?.fullScreen) { e.preventDefault(); runQuiet(() => window.zoomtime.setFullScreen(false).then(applyWindow)); }
      return;
    }
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !mediaActive.value || mediaState.value.capturing) return;
    const k = e.key.toLowerCase();
    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      if (k === 'm') { e.preventDefault(); media.toggleMute(); }
      else if (k === 'v') { e.preventDefault(); run(() => media.toggleCamera()); }
      else if (k === 'f') { e.preventDefault(); toggleCallFullScreen(); }
      else if (k === 'z' && remoteSharing.value) { e.preventDefault(); toggleScreenViewerFit(); }
    } else if (e.metaKey && e.shiftKey && !e.altKey && k === 's') {
      const btn = byId<HTMLButtonElement>('share-screen');
      if (!btn.hidden && !btn.disabled) { e.preventDefault(); btn.click(); }
    }
  });
  document.addEventListener('pointerdown', (e) => {
    const menu = byId<HTMLDetailsElement>('call-menu');
    if (e.target instanceof Node && !menu.contains(e.target)) menu.open = false;
  });
  window.addEventListener('beforeunload', () => {
    clearInterval(tickTimer); clearTimeout(toastTimer); clearTimeout(copiedTimer); clearTimeout(midnightTimer); clearTimeout(streamRefreshTimer);
    void check.stop(); media.stop();
    if (captureState.value.active || captureState.value.busy || captureDiscovering.value) void window.zoomtime.stopScreenCapture();
    if (nativeShareActive || standardAudioTapActive) void window.zoomtime.stopCallScreenCapture();
  });

  // Live IPC subscriptions + single hydration guard (no per-channel race booleans)
  const seen = new Set<string>();
  window.zoomtime.onSettings(openSettings);
  window.zoomtime.onUpdateState((s) => { seen.add('update'); applyUpdate(s); });
  window.zoomtime.onNetworkBackendState((s) => { seen.add('net'); networkBackend.value = s; });
  window.zoomtime.onState((s) => { seen.add('win'); applyWindow(s); });
  window.zoomtime.onCallHistory((entries) => { seen.add('history'); callHistory.value = entries; });
  window.zoomtime.onScreenCaptureState((s) => { seen.add('capture'); captureState.value = s; });
  window.zoomtime.onCallScreenCaptureState((s) => {
    callCaptureState.value = s;
    if (s.active && s.audioActive === false && s.audioMessage && shareAudio.value) {
      showToast(s.audioMessage, 8000);
    }
    if (!s.active && !s.busy && nativeShareActive && mediaState.value.sharing) {
      nativeShareActive = false;
      media.stopScreenShare(s.message !== 'Screen sharing stopped.' ? s.message : undefined);
    }
  });
  window.zoomtime.onCallEvent((event) => {
    if (event.type === 'state') { seen.add('call'); applyCalling(event.state); }
    else if (event.type === 'stop') { if (checkState.value.active || checkState.value.capturing) void check.stop(event.reason); media.stop(event.reason); }
    else if (event.type === 'check-stop') void check.stop(event.reason);
    else void media.handleSignal(event.message);
  });
  window.zoomtime.onIncomingAction((inc) => {
    if (inc.type === 'decline') { media.hangup(); return; }
    const { call, own } = callPhase.value;
    if (!call || call.id !== inc.callId || !own?.invitationId || own.invitationId !== inc.invitationId) return;
    startOrAcceptCall({ action: 'accept', callId: call.id, invitationId: own.invitationId }, inc.type === 'accept-audio');
  });

  const scheduleMidnight = () => {
    const now = new Date(), next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
    midnightTimer = setTimeout(() => { dayKey.value += 1; scheduleMidnight(); }, Math.max(1000, next.getTime() - now.getTime()));
  };
  scheduleMidnight();

  run(async () => {
    const [win, call, update, history, net] = await Promise.all([
      window.zoomtime.getState(), window.zoomtime.getCallingState(), window.zoomtime.getUpdateState(),
      window.zoomtime.getCallHistory(), window.zoomtime.getNetworkBackendState(),
    ]);
    batch(() => {
      if (!seen.has('history')) callHistory.value = history;
      if (!seen.has('net')) networkBackend.value = net;
      if (!seen.has('update')) applyUpdate(update);
    });
    if (!seen.has('win')) applyWindow(win);
    if (!seen.has('call')) applyCalling(call);
  });
  void runCapture(async () => {
    const s = await window.zoomtime.getScreenCaptureState();
    if (!seen.has('capture')) captureState.value = s;
  });
}
export { CALL_PROTOCOL_VERSION };
export type { ScreenContentType, ScreenQuality };
