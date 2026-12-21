import { batch, computed, effect, signal } from '@preact/signals';
import { CALL_PROTOCOL_VERSION } from '../protocol.ts';
import {
  decodePreferences,
  type Preferences,
  type ScreenQuality,
} from '../preferences.ts';
import type { CallHistoryEntry } from '../call-history.ts';
import { DeviceCheck, type DeviceCheckState } from '../device-check.ts';
import { MediaCall, type MediaState } from '../media-call.ts';
import { screenShareConstraints } from '../screen-share-quality.ts';
import { GroupVideoView } from '../call-view.ts';
import {
  emptyCallingState,
  type CallingState,
  type NetworkBackendState,
  type StartCall,
} from '../calling-state.ts';
import type { UpdateState } from '../updater/feed.ts';
import type {
  CallScreenSource,
  WindowState,
} from '../bridge.ts';
import type {
  CaptureSources,
  ScreenCaptureState,
} from '../screen-capture.ts';

export const rendererSession = crypto.randomUUID();
const startedAt = Date.now();

const INITIAL_MEDIA: MediaState = {
  capturing: false,
  speakerEcho: 'standard',
  muted: false,
  cameraOn: false,
  error: null,
  audioOnlyOffered: false,
  connection: 'idle',
  stale: false,
  stats: {},
  peers: {},
};

const INITIAL_CHECK: DeviceCheckState = {
  active: false,
  speakerEcho: 'standard',
  capturing: false,
  listening: false,
  level: 0,
  error: '',
};

const INITIAL_NETWORK: NetworkBackendState = {
  mode: 'embedded',
  status: 'starting',
  dnsName: null,
  certAvailable: false,
  hasAuthUrl: false,
  hostListening: false,
  message: 'Starting built-in Tailscale…',
};

const INITIAL_CAPTURE: ScreenCaptureState = {
  active: false,
  busy: false,
  canReveal: false,
  message: 'Screen capture is off. Protected video capture is unsupported.',
};

// Core reactive state signals
export const windowState = signal<WindowState | null>(null);
export const preferences = signal<Preferences>(decodePreferences(null));
export const calling = signal<CallingState>(emptyCallingState());
export const mediaState = signal<MediaState>(INITIAL_MEDIA);
export const mediaActive = signal(false);
export const networkBackend = signal<NetworkBackendState>(INITIAL_NETWORK);
export const updateState = signal<UpdateState | null>(null);
export const callHistory = signal<CallHistoryEntry[]>([]);
export const historyFilter = signal<'all' | 'missed'>('all');
export const dayKey = signal(0);

// UI interaction signals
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
export const speakerEchoDraft = signal<boolean | null>(null);
export const previewSizeDraft = signal<number | null>(null);
export const diagnosticsOpen = signal(false);
export const connectedAt = signal<number | null>(null);
export const nowTick = signal(Date.now());

// Device check & local screen capture diagnostic signals
export const checkState = signal<DeviceCheckState>(INITIAL_CHECK);
export const captureState = signal<ScreenCaptureState>(INITIAL_CAPTURE);
export const captureSources = signal<CaptureSources>({
  displays: [],
  windows: [],
});
export const captureKind = signal<'display' | 'window'>('display');
export const captureSelectedIds = signal<number[]>([]);
export const captureDiscovering = signal(false);
export const captureStatsOpen = signal(false);

// Modal state signals
export interface ConfirmModalState {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
}
export const confirmModal = signal<ConfirmModalState>({
  title: 'Confirm action',
  message: '',
  confirmLabel: 'Confirm',
  danger: true,
});
export const shareSources = signal<CallScreenSource[]>([]);
export const shareSelectedId = signal('');
export const shareStatus = signal('');
export const shareStarting = signal(false);

// Non-reactive runtime handles
let selectionTouched = false;
let renamingId: string | null = null;
let renameReturnFocus: HTMLElement | null = null;
let lastCallAction: StartCall | null = null;
let confirmResolve: ((accepted: boolean) => void) | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let preferencesTimer: ReturnType<typeof setTimeout> | undefined;
let tickTimer: ReturnType<typeof setInterval> | undefined;
let midnightTimer: ReturnType<typeof setTimeout> | undefined;
let resizingPreview = false;
let receivedWindowEvent = false;
let receivedCallEvent = false;
let receivedHistoryEvent = false;
let receivedNetworkEvent = false;

let videos!: GroupVideoView;
let media!: MediaCall;
let check!: DeviceCheck;

export const byId = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

export function cleanError(cause: unknown, fallback: string): string {
  return cause instanceof Error
    ? cause.message.replace(
        /^Error invoking remote method '[^']+': Error: /,
        '',
      )
    : fallback;
}

export function toneFor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++)
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return String(Math.abs(hash) % 5);
}

export function formatLiveDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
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
  const message = cleanError(
    cause,
    'That action failed. Check the connection and retry.',
  );
  uiError.value = message;
  if (byId<HTMLDialogElement>('settings')?.open) settingsError.value = message;
}

export function run(operation: () => Promise<unknown>): void {
  uiError.value = '';
  void operation().catch(reportError);
}

export function runQuiet(operation: () => Promise<unknown>): void {
  void operation().catch(reportError);
}

export async function runSetup(
  operation: () => Promise<void>,
  kind: 'host' | 'import' | 'other' = 'other',
): Promise<void> {
  if (setupBusy.value) return;
  batch(() => {
    setupBusy.value = true;
    setupAction.value = kind;
    uiError.value = '';
  });
  try {
    await operation();
  } catch (cause) {
    showToast('', 0);
    reportError(cause);
  } finally {
    batch(() => {
      setupBusy.value = false;
      setupAction.value = null;
    });
  }
}

export function confirmAction(options: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> {
  if (confirmResolve) {
    confirmResolve(false);
    confirmResolve = null;
  }
  confirmModal.value = {
    title: options.title,
    message: options.message,
    confirmLabel: options.confirmLabel,
    danger: options.danger !== false,
  };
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

// Derived computed selectors
export function memberNames(ids: string[]): string {
  const members = calling.value.members;
  return ids
    .map((id) => members.find((m) => m.id === id)?.name ?? 'Former member')
    .join(', ');
}

export const validTargets = computed(() => {
  const c = calling.value;
  return selectedIds.value.filter(
    (id) =>
      c.members.some((m) => m.id === id && m.online && id !== c.selfId) &&
      !c.call?.members.some(
        (m) => m.id === id && (m.status === 'joined' || m.status === 'invited'),
      ),
  );
});

export const embeddedNotReady = computed(
  () =>
    networkBackend.value.mode === 'embedded' &&
    networkBackend.value.status !== 'running',
);

export const callPhase = computed(() => {
  const c = calling.value;
  const call = c.call;
  const own = call?.members.find((m) => m.id === c.selfId);
  const incoming = own?.status === 'invited';
  const active = own?.status === 'joined';
  const outgoing = Boolean(active && call && call.pairs.length === 0);
  const reconnecting = Boolean(call && c.network.state !== 'online');
  const remoteJoined =
    call?.members.filter((m) => m.id !== c.selfId && m.status === 'joined')
      .length ?? 0;
  return { call, own, incoming, active, outgoing, reconnecting, remoteJoined };
});

export const statusText = computed(() => {
  const c = calling.value;
  const m = mediaState.value;
  const net = networkBackend.value;
  const { call, incoming, outgoing, reconnecting } = callPhase.value;
  if (m.capturing) return 'Waiting for camera/microphone…';
  if (!c.role) {
    return embeddedNotReady.value && net.status === 'needs-login'
      ? 'Sign in to Tailscale to begin'
      : 'Pair your private group';
  }
  if (c.role === 'host' && embeddedNotReady.value) return net.message;
  if (c.network.state !== 'online') return c.network.message;
  if (!call) {
    return c.busy
      ? 'Call in progress · ask for an invitation'
      : 'Choose who to call';
  }
  if (incoming) return `Incoming call from ${memberNames([call.callerId])}`;
  if (outgoing) {
    return `Calling ${memberNames(
      call.members.filter((x) => x.status === 'invited').map((x) => x.id),
    )}…`;
  }
  if (reconnecting) return 'Signaling reconnecting…';
  if (m.connection === 'connected') {
    const started = connectedAt.value;
    return started !== null
      ? `Connected · ${formatLiveDuration(nowTick.value - started)}`
      : 'Connected';
  }
  if (m.connection === 'degraded') return 'Some connections interrupted';
  return 'Connecting media…';
});

export const displayError = computed(() => {
  const m = mediaState.value;
  const peers = Object.values(m.peers);
  const peerError = peers.find((p) => p.error)?.error;
  const screenError =
    m.screenError || peers.find((p) => p.screenError)?.screenError;
  return uiError.value || calling.value.error || m.error || peerError || screenError || '';
});

export const miniStatusText = computed(
  () => displayError.value || statusText.value,
);

export const localPreviewVisible = computed(
  () => mediaActive.value && mediaState.value.cameraOn,
);

export const effectiveOutputVolume = computed(
  () => outputVolumeDraft.value ?? preferences.value.outputVolume,
);

export const effectivePreviewSize = computed(
  () => previewSizeDraft.value ?? preferences.value.previewSize,
);

export const effectiveSpeakerEcho = computed(
  () => speakerEchoDraft.value ?? preferences.value.speakerEchoReduction,
);

export const diagnosticsVisible = computed(
  () => diagnosticsOpen.value && windowState.value?.mode !== 'mini',
);

export const elapsedText = computed(() => {
  const seconds = Math.max(0, Math.floor((nowTick.value - startedAt) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
});

export const statisticsText = computed(() => {
  if (!diagnosticsVisible.value) return 'No active media connection.';
  const c = calling.value;
  const m = mediaState.value;
  const net = networkBackend.value;
  const started = connectedAt.value;
  return JSON.stringify(
    {
      signaling: c.network.state,
      networkMode: net.mode,
      networkStatus: net.status,
      call: c.call?.id ? m.connection : c.role ? 'ready' : 'unpaired',
      ...m.stats,
      peers: Object.fromEntries(
        Object.entries(m.peers).map(([id, peer]) => [
          id.slice(0, 8),
          { connection: peer.connection, stale: peer.stale, ...peer.stats },
        ]),
      ),
      ...(started
        ? { connectedSeconds: Math.max(0, Math.floor((nowTick.value - started) / 1000)) }
        : {}),
    },
    null,
    2,
  );
});

export const speakerEchoStatusText = computed(() => {
  const chk = checkState.value;
  const status = chk.active ? chk.speakerEcho : mediaState.value.speakerEcho;
  const usingMic = chk.active || mediaActive.value;
  const labels = {
    all: 'System-audio cancellation applied. Acoustic results still depend on your speakers and room.',
    unavailable:
      'Unavailable on this microphone/runtime. Standard call echo cancellation continues.',
    standard: 'Off. Standard call echo cancellation stays enabled.',
  };
  if (usingMic) return labels[status];
  return preferences.value.speakerEchoReduction
    ? 'On for calls and device checks. You can change this during a call.'
    : labels.standard;
});

// State applicators
export function applyWindow(state: WindowState): void {
  const prev = preferences.value;
  const changedQuality = prev.quality !== state.preferences.quality;
  const changedScreenQuality =
    prev.screenQuality !== state.preferences.screenQuality;
  const changedEcho =
    prev.speakerEchoReduction !== state.preferences.speakerEchoReduction;

  if (state.mode === 'mini') {
    for (const id of [
      'settings',
      'rename-member',
      'notifications',
      'share-picker',
      'confirm-dialog',
    ]) {
      const dialog = byId<HTMLDialogElement>(id);
      if (dialog?.open) dialog.close();
    }
  }

  batch(() => {
    windowState.value = state;
    preferences.value = state.preferences;
  });

  if (changedEcho) {
    void media
      ?.setSpeakerEchoReduction(state.preferences.speakerEchoReduction)
      .catch(reportError);
    void check
      ?.setSpeakerEchoReduction(state.preferences.speakerEchoReduction)
      .catch(reportError);
  }
  if (changedQuality)
    void media?.setQuality(state.preferences.quality).catch(reportError);
  if (changedScreenQuality)
    media?.setScreenQuality(state.preferences.screenQuality);
}

export function applyCalling(next: CallingState): void {
  const prev = calling.value;
  if (next.call?.id !== prev.call?.id) {
    const picker = byId<HTMLDialogElement>('share-picker');
    if (picker?.open) picker.close();
  }

  const nextSelected = new Set(
    selectedIds.value.filter((id) => next.members.some((m) => m.id === id)),
  );
  const others = next.members.filter((m) => m.id !== next.selfId);
  if (!selectionTouched && !next.call && others.length === 1 && others[0].online) {
    nextSelected.add(others[0].id);
  }
  for (const member of next.members) {
    const own = member.id === next.selfId;
    const membership = next.call?.members.find((m) => m.id === member.id);
    const unavailable =
      own ||
      !member.online ||
      membership?.status === 'joined' ||
      membership?.status === 'invited' ||
      (next.busy && !next.call);
    if (unavailable) nextSelected.delete(member.id);
  }

  batch(() => {
    if (!next.role && prev.role) contactSearch.value = '';
    calling.value = next;
    selectedIds.value = [...nextSelected];
    if (!next.call) connectedAt.value = null;
  });

  if (next.call && (checkState.value.active || checkState.value.capturing)) {
    void check.stop('Device check stopped for the call.');
  }
  media.handleState(next);
}

export function applyUpdate(state: UpdateState): void {
  updateState.value = state;
  if (state.status === 'checking' && byId<HTMLDialogElement>('settings')?.open) {
    byId('updates-title')?.scrollIntoView({ block: 'start' });
  }
}

function syncMediaSnapshot(): void {
  const next = media.state;
  batch(() => {
    mediaState.value = next;
    mediaActive.value = media.active;
    if (!calling.value.call) {
      connectedAt.value = null;
    } else if (
      (next.connection === 'connected' || next.connection === 'degraded') &&
      connectedAt.value === null
    ) {
      connectedAt.value = Date.now();
      nowTick.value = Date.now();
    }
  });
}

// Actions
export function toggleMemberSelection(id: string, checked: boolean): void {
  selectionTouched = true;
  const next = new Set(selectedIds.value);
  if (checked) next.add(id);
  else next.delete(id);
  selectedIds.value = [...next];
}

export async function updatePreferences(
  patch: Partial<Preferences>,
): Promise<void> {
  if (settingsBusy.value) return;
  clearTimeout(preferencesTimer);
  const prev = preferences.value;
  const next = { ...prev, ...patch };
  batch(() => {
    settingsBusy.value = true;
    settingsError.value = '';
  });
  try {
    await media.setQuality(next.quality);
    media.setScreenQuality(next.screenQuality);
    await media.setSpeakerEchoReduction(next.speakerEchoReduction);
    await check.setSpeakerEchoReduction(next.speakerEchoReduction);
    applyWindow(await window.zoomtime.setPreferences(next));
  } catch (cause) {
    await Promise.allSettled([
      media.setQuality(prev.quality),
      media.setSpeakerEchoReduction(prev.speakerEchoReduction),
      check.setSpeakerEchoReduction(prev.speakerEchoReduction),
    ]);
    media.setScreenQuality(prev.screenQuality);
    reportError(cause);
    settingsError.value = uiError.value;
  } finally {
    settingsBusy.value = false;
  }
}

export function setOutputVolumeLive(value: number): void {
  outputVolumeDraft.value = value;
  videos.setOutputVolume(value);
}

export function commitOutputVolume(value: number): void {
  void updatePreferences({ outputVolume: value }).finally(() => {
    outputVolumeDraft.value = null;
  });
}

export function toggleSpeakerEcho(checked: boolean): void {
  speakerEchoDraft.value = checked;
  void updatePreferences({ speakerEchoReduction: checked }).finally(() => {
    speakerEchoDraft.value = null;
  });
}

export function commitPreviewSize(value: number): void {
  previewSizeDraft.value = value;
  void updatePreferences({ previewSize: value }).finally(() => {
    previewSizeDraft.value = null;
  });
}

export function openSettings(): void {
  settingsError.value = '';
  const dialog = byId<HTMLDialogElement>('settings');
  if (!dialog.open) dialog.showModal();
}

export function closeSettings(): void {
  void check.stop();
  byId<HTMLDialogElement>('settings').close();
}

export function handleSettingsClosed(): void {
  if (!byId<HTMLDialogElement>('settings').open) void check.stop();
  if (
    captureState.value.active ||
    captureState.value.busy ||
    captureDiscovering.value
  ) {
    void runCapture(() => window.zoomtime.stopScreenCapture());
  }
}

export function openRenameDialog(memberId: string, currentName: string): void {
  renamingId = memberId;
  renameReturnFocus = document.activeElement as HTMLElement | null;
  uiError.value = '';
  const input = byId<HTMLInputElement>('rename-name');
  input.value = currentName;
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
  if (!byId<HTMLDialogElement>('rename-member').open) {
    renamingId = null;
    if (
      renameReturnFocus?.isConnected &&
      document.activeElement === document.body
    ) {
      renameReturnFocus.focus();
    }
    renameReturnFocus = null;
  }
}

export function copyMemberInvitation(memberId: string): void {
  void runSetup(async () => {
    await window.zoomtime.copyInvitation(memberId);
    showToast(
      'Invitation copied. It contains a secret; share it privately with this person only.',
    );
    clearTimeout(copiedTimer);
    copiedMemberId.value = memberId;
    copiedTimer = setTimeout(() => {
      if (copiedMemberId.value === memberId) copiedMemberId.value = null;
    }, 1800);
  });
}

export function revokeMember(memberId: string, targetName: string): void {
  void runSetup(async () => {
    const confirmed = await confirmAction({
      title: `Revoke ${targetName}`,
      message: `Revoke ${targetName}’s private invitation and remove them from any active call?`,
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (confirmed) await window.zoomtime.revokeMember(memberId);
  });
}

export function startCall(): void {
  lastCallAction = { action: 'call', targetIds: validTargets.value };
  run(async () => {
    await check.stop();
    await media.start(lastCallAction!);
  });
}

export function acceptCall(audioOnly = false): void {
  const { call, own } = callPhase.value;
  if (!call || !own?.invitationId) return;
  lastCallAction = {
    action: 'accept',
    callId: call.id,
    invitationId: own.invitationId,
  };
  run(async () => {
    await check.stop();
    await media.start(lastCallAction!, audioOnly);
  });
}

export function retryAudioOnly(): void {
  run(() =>
    lastCallAction ? media.start(lastCallAction, true) : Promise.resolve(),
  );
}

export function inviteSelected(): void {
  run(async () => {
    const call = calling.value.call;
    if (call) {
      await window.zoomtime.sendSignal({
        v: CALL_PROTOCOL_VERSION,
        type: 'invite',
        callId: call.id,
        targetIds: validTargets.value,
      });
    }
  });
}

export function hangupCall(): void {
  media.hangup();
}

export function toggleMute(): void {
  media.toggleMute();
}

export function toggleCamera(): void {
  run(() => media.toggleCamera());
}

export function retryDevices(): void {
  run(() => media.retryDevices());
}

export function resumeAudio(): void {
  run(async () => {
    await media.resumeAudio();
    syncMediaSnapshot();
  });
}

export function setMiniMode(): void {
  runQuiet(() => window.zoomtime.setMode('mini').then(applyWindow));
}

export function restoreWindow(): void {
  runQuiet(() => window.zoomtime.restore().then(applyWindow));
}

export function closeOrHangup(): void {
  if (calling.value.call || mediaState.value.capturing || mediaActive.value)
    media.hangup();
  else runQuiet(() => window.zoomtime.close());
}

export function openMiniPeople(): void {
  runQuiet(async () => {
    applyWindow(await window.zoomtime.restore());
    byId<HTMLDetailsElement>('call-menu').open = false;
    const group = byId('group');
    group.scrollIntoView({ block: 'start' });
    group.focus();
  });
}

export function openShareOrStop(): void {
  byId<HTMLDetailsElement>('call-menu').open = false;
  if (mediaState.value.sharing || mediaState.value.choosingScreen) {
    media.stopScreenShare();
    return;
  }
  const callId = calling.value.call?.id;
  const picker = byId<HTMLDialogElement>('share-picker');
  if (!callId || picker.open) return;
  void (async () => {
    if (windowState.value?.mode === 'mini')
      applyWindow(await window.zoomtime.restore());
    if (calling.value.call?.id !== callId || picker.open) return;
    batch(() => {
      shareSources.value = [];
      shareSelectedId.value = '';
      shareStatus.value = 'Finding screens and windows…';
      shareStarting.value = false;
    });
    picker.showModal();
    try {
      const sources = await window.zoomtime.listCallScreenSources(callId);
      if (!picker.open || calling.value.call?.id !== callId) return;
      batch(() => {
        shareSources.value = sources;
        shareSelectedId.value = '';
        shareStatus.value = sources.length
          ? 'Participants in this call can see what you select. Your Mac’s playback audio stays local.'
          : 'No sources found. Check Screen Recording in System Settings and reopen ZoomTime.';
      });
    } catch (cause) {
      if (picker.open) {
        shareStatus.value = cleanError(
          cause,
          'Could not list screens. Check Screen Recording in System Settings.',
        );
      }
    }
  })().catch(reportError);
}

export function confirmShareSource(): void {
  const id = shareSelectedId.value;
  const quality = preferences.value.screenQuality;
  if (!id || mediaState.value.choosingScreen) return;
  const picker = byId<HTMLDialogElement>('share-picker');
  batch(() => {
    shareStarting.value = true;
    shareStatus.value = 'Starting screen sharing…';
  });
  void media
    .startScreenShare(quality, async (callId) => {
      await window.zoomtime.chooseCallScreenSource(callId, id);
      if (!picker.open || calling.value.call?.id !== callId)
        throw new Error('Screen sharing cancelled.');
      return navigator.mediaDevices.getDisplayMedia(
        screenShareConstraints(quality),
      );
    })
    .then(() => {
      if (picker.open && mediaState.value.sharing) picker.close();
    })
    .catch(() => {
      if (picker.open) {
        batch(() => {
          shareSources.value = [];
          shareSelectedId.value = '';
          shareStatus.value =
            'Could not share this source. Check Screen Recording in System Settings, then close this picker and try again.';
        });
      }
    })
    .finally(() => {
      shareStarting.value = false;
    });
}

export function handleSharePickerClosed(): void {
  if (mediaState.value.choosingScreen) media.stopScreenShare();
}

export function markUpdateNotesRead(): void {
  const state = updateState.value;
  if (
    state?.installedNotes &&
    state.currentVersion !== preferences.value.lastReadUpdate
  ) {
    runQuiet(async () =>
      applyWindow(await window.zoomtime.readUpdateNotes(state.currentVersion)),
    );
  }
}

export function openUpdatesFromNotifications(): void {
  byId<HTMLDialogElement>('notifications').close();
  openSettings();
  byId('updates-title').scrollIntoView({ block: 'start' });
  byId('update-check').focus({ preventScroll: true });
}

export function setupHostAction(): void {
  void runSetup(async () => {
    showToast(
      preferences.value.networkMode === 'embedded'
        ? 'Preparing your built-in Tailscale host endpoint…'
        : 'Opening Tailscale and preparing your private endpoint…',
      0,
    );
    await window.zoomtime.setupHost();
    showToast(
      'Host ready. Add named members below, then copy each person’s private invitation.',
    );
  }, 'host');
}

export function createManualHost(endpoint: string): void {
  void runSetup(() => window.zoomtime.createHost(endpoint.trim()), 'host');
}

export function importInvitationAction(): void {
  void runSetup(() => window.zoomtime.importInvitation(), 'import');
}

export function repairHostEndpointAction(): void {
  void runSetup(async () => {
    showToast('Checking Tailscale and updating your private endpoint…', 0);
    const endpoint = await window.zoomtime.repairHostEndpoint();
    showToast(
      `Host address updated to ${endpoint}. Share it with guests or copy fresh invitations; existing keys were kept.`,
    );
  });
}

export function updateEndpointAction(value: string, clear: () => void): void {
  void runSetup(async () => {
    const endpoint = await window.zoomtime.updateEndpoint(value);
    clear();
    showToast(
      calling.value.role === 'host'
        ? `Host address updated to ${endpoint}. Share it with guests; existing keys were kept.`
        : `Host address updated to ${endpoint}. Reconnecting…`,
    );
  });
}

export function addMemberAction(name: string, clear: () => void): void {
  void runSetup(async () => {
    await window.zoomtime.addMember(name);
    clear();
  });
}

export function resetPairingAction(): void {
  void (async () => {
    const isHost = calling.value.role === 'host';
    const confirmed = await confirmAction({
      title: isHost ? 'Reset private group' : 'Leave group',
      message: isHost
        ? 'Reset this group, end its call, and revoke every pairing invitation?'
        : 'Forget this group and leave your call?',
      confirmLabel: 'Reset',
      danger: true,
    });
    if (!confirmed) return;
    media.stop();
    await runSetup(() => window.zoomtime.resetPairing());
  })();
}

export function reconnectNetwork(): void {
  run(async () => {
    networkBackend.value = await window.zoomtime.reconnectNetworkBackend();
  });
}

export function logoutNetwork(): void {
  void (async () => {
    const confirmed = await confirmAction({
      title: 'Sign out of built-in Tailscale',
      message:
        'Sign out of built-in Tailscale on this Mac? You will need to sign in again to connect.',
      confirmLabel: 'Sign out',
      danger: true,
    });
    if (!confirmed) return;
    run(async () => {
      networkBackend.value = await window.zoomtime.logoutNetworkBackend();
    });
  })();
}

export async function runRingtoneAction(
  op: () => Promise<WindowState>,
): Promise<void> {
  batch(() => {
    settingsError.value = '';
    ringtoneBusy.value = true;
  });
  try {
    applyWindow(await op());
  } catch (cause) {
    reportError(cause);
    settingsError.value = uiError.value;
  } finally {
    ringtoneBusy.value = false;
  }
}

export function clearHistoryAction(): void {
  void (async () => {
    const confirmed = await confirmAction({
      title: 'Clear call history',
      message:
        'Delete all local call history from the last 90 days on this Mac?',
      confirmLabel: 'Clear',
      danger: true,
    });
    if (!confirmed) return;
    run(async () => {
      callHistory.value = await window.zoomtime.clearCallHistory();
    });
  })();
}

export function startDeviceCheck(): void {
  void check.start(
    preferences.value.quality,
    preferences.value.speakerEchoReduction,
  );
}

export function stopDeviceCheck(): void {
  void check.stop();
}

export function setCheckListen(enabled: boolean): void {
  void check.listen(enabled);
}

// Local screen capture diagnostic actions (absorbs src/screen-capture-ui.ts)
export async function runCapture(op: () => Promise<unknown>): Promise<void> {
  try {
    await op();
  } catch (cause) {
    captureState.value = {
      ...captureState.value,
      message: cleanError(cause, 'Screen capture failed.'),
    };
  }
}

export function setCaptureKind(kind: 'display' | 'window'): void {
  batch(() => {
    captureKind.value = kind;
    captureSelectedIds.value =
      kind === 'display' && captureSources.value.displays.length
        ? [captureSources.value.displays[0].id]
        : [];
  });
}

export async function discoverCaptureSources(request: boolean): Promise<void> {
  captureDiscovering.value = true;
  try {
    const sources = await window.zoomtime.discoverScreenSources(request);
    batch(() => {
      captureSources.value = sources;
      captureSelectedIds.value =
        captureKind.value === 'display' && sources.displays.length
          ? [sources.displays[0].id]
          : [];
    });
  } finally {
    captureDiscovering.value = false;
  }
}

export function startLocalCapture(): void {
  void runCapture(() =>
    window.zoomtime.startScreenCapture({
      kind: captureKind.value,
      ids: captureSelectedIds.value,
      quality: preferences.value.screenQuality as ScreenQuality,
    }),
  );
}

function scheduleMidnightRefresh(): void {
  const now = new Date();
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    1,
  );
  const delay = Math.max(1000, nextMidnight.getTime() - now.getTime());
  midnightTimer = setTimeout(() => {
    dayKey.value += 1;
    scheduleMidnightRefresh();
  }, delay);
}

export function bootRenderer(): void {
  document.body.dataset.rendererSession = rendererSession;

  const local = byId<HTMLVideoElement>('local');
  const selfPreview = byId<HTMLDivElement>('self-preview');
  const checkLevel = byId<HTMLMeterElement>('check-level');

  videos = new GroupVideoView(
    byId('remote-grid'),
    byId<HTMLSelectElement>('focus-person'),
    () => videos.render(calling.value.members, calling.value.call, mediaState.value),
    byId('participant-volumes'),
  );
  media = new MediaCall(window.zoomtime, {
    local,
    remote: (id) => videos.remote(id),
    remoteScreen: (id) => videos.remoteScreen(id),
    removeRemote: (id) => videos.remove(id),
    changed: syncMediaSnapshot,
  });
  check = new DeviceCheck(
    window.zoomtime,
    byId<HTMLVideoElement>('check-video'),
    (state) => {
      checkState.value = state;
      checkLevel.value = state.level;
    },
    (level) => {
      checkLevel.value = level;
    },
  );

  // Sync document & body datasets
  effect(() => {
    const mode = windowState.value?.mode;
    if (mode && document.body.dataset.mode !== mode)
      document.body.dataset.mode = mode;
    const paired = String(!!calling.value.role);
    if (document.body.dataset.paired !== paired)
      document.body.dataset.paired = paired;
    const online = String(
      calling.value.network.state === 'online' &&
        !(calling.value.role === 'host' && embeddedNotReady.value),
    );
    if (document.body.dataset.online !== online)
      document.body.dataset.online = online;
  });

  effect(() => {
    const prefs = preferences.value;
    document.body.dataset.mirror = String(prefs.mirror);
    document.body.dataset.miniSelf = String(prefs.miniSelf);
    document.documentElement.dataset.theme = prefs.theme;
  });

  // Sync output volume to GroupVideoView
  effect(() => {
    videos.setOutputVolume(effectiveOutputVolume.value);
  });

  // Sync self-preview & check-video visibility ONLY when their own signals change
  // so smoke.mjs synthetic self-preview overrides survive unrelated state events.
  const checkVideo = byId<HTMLVideoElement>('check-video');
  effect(() => {
    selfPreview.hidden = !localPreviewVisible.value;
  });
  effect(() => {
    selfPreview.style.width = `${effectivePreviewSize.value}%`;
  });
  effect(() => {
    checkVideo.hidden = !checkState.value.active;
  });

  // Sync imperative GroupVideoView tiles whenever call/members/media change
  effect(() => {
    videos.render(calling.value.members, calling.value.call, mediaState.value);
  });

  // Manage live 1s clock & detailed WebRTC stats collection
  effect(() => {
    const needsTick = connectedAt.value !== null || diagnosticsVisible.value;
    media.setDetailedStats(diagnosticsVisible.value);
    if (needsTick) {
      nowTick.value = Date.now();
      if (!tickTimer) {
        tickTimer = setInterval(() => {
          nowTick.value = Date.now();
        }, 1000);
      }
    } else if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = undefined;
    }
  });

  // Self-preview corner drag resize observer
  const finishPreviewResize = () => {
    if (!resizingPreview) return;
    resizingPreview = false;
    if (!selfPreview.offsetWidth || !selfPreview.parentElement?.clientWidth)
      return;
    const percent = Math.round(
      (selfPreview.offsetWidth / selfPreview.parentElement.clientWidth) * 100,
    );
    if (Math.abs(percent - preferences.value.previewSize) < 2) {
      selfPreview.style.width = `${preferences.value.previewSize}%`;
    }
  };
  selfPreview.addEventListener('pointerdown', () => {
    resizingPreview = true;
  });
  window.addEventListener('pointerup', finishPreviewResize);
  window.addEventListener('pointercancel', finishPreviewResize);
  window.addEventListener('blur', finishPreviewResize);
  new ResizeObserver(() => {
    if (!resizingPreview || !selfPreview.offsetWidth || settingsBusy.value)
      return;
    const percent = Math.round(
      (selfPreview.offsetWidth / selfPreview.parentElement!.clientWidth) * 100,
    );
    if (
      percent < 18 ||
      percent > 45 ||
      Math.abs(percent - preferences.value.previewSize) < 2
    )
      return;
    clearTimeout(preferencesTimer);
    preferencesTimer = setTimeout(() => {
      void updatePreferences({ previewSize: percent });
    }, 300);
  }).observe(selfPreview);

  // Global keyboard shortcuts & call-menu outside click dismissal
  document.addEventListener('keydown', (event) => {
    const anyModalOpen = [
      'settings',
      'rename-member',
      'notifications',
      'share-picker',
      'confirm-dialog',
    ].some((id) => byId<HTMLDialogElement>(id)?.open);
    if (anyModalOpen) return;

    const callMenu = byId<HTMLDetailsElement>('call-menu');
    if (event.key === 'Escape' && callMenu.open) {
      event.preventDefault();
      callMenu.open = false;
      callMenu.querySelector('summary')!.focus();
      return;
    }
    if (event.key === 'Escape') {
      if (windowState.value?.mode === 'mini') {
        event.preventDefault();
        restoreWindow();
      } else if (windowState.value?.fullScreen) {
        event.preventDefault();
        runQuiet(() => window.zoomtime.setFullScreen(false).then(applyWindow));
      }
      return;
    }
    const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
    if (
      activeTag === 'INPUT' ||
      activeTag === 'TEXTAREA' ||
      activeTag === 'SELECT'
    )
      return;
    if (!mediaActive.value || mediaState.value.capturing) return;

    const key = event.key.toLowerCase();
    if (!event.metaKey && !event.ctrlKey && !event.altKey) {
      if (key === 'm') {
        event.preventDefault();
        toggleMute();
      } else if (key === 'v') {
        event.preventDefault();
        toggleCamera();
      }
    } else if (
      event.metaKey &&
      event.shiftKey &&
      !event.altKey &&
      key === 's'
    ) {
      const shareBtn = byId<HTMLButtonElement>('share-screen');
      if (!shareBtn.hidden && !shareBtn.disabled) {
        event.preventDefault();
        shareBtn.click();
      }
    }
  });

  document.addEventListener('pointerdown', (event) => {
    const menu = byId<HTMLDetailsElement>('call-menu');
    if (event.target instanceof Node && !menu.contains(event.target))
      menu.open = false;
  });

  window.addEventListener('beforeunload', () => {
    clearInterval(tickTimer);
    clearTimeout(toastTimer);
    clearTimeout(copiedTimer);
    clearTimeout(midnightTimer);
    void check.stop();
    media.stop();
    if (
      captureState.value.active ||
      captureState.value.busy ||
      captureDiscovering.value
    ) {
      void window.zoomtime.stopScreenCapture();
    }
  });

  // IPC subscriptions
  window.zoomtime.onSettings(openSettings);
  window.zoomtime.onUpdateState(applyUpdate);
  window.zoomtime.onNetworkBackendState((next) => {
    receivedNetworkEvent = true;
    networkBackend.value = next;
  });
  window.zoomtime.onState((next) => {
    receivedWindowEvent = true;
    applyWindow(next);
  });
  window.zoomtime.onCallHistory((entries) => {
    receivedHistoryEvent = true;
    callHistory.value = entries;
  });
  window.zoomtime.onScreenCaptureState((next) => {
    captureState.value = next;
  });
  window.zoomtime.onCallEvent((event) => {
    if (event.type === 'state') {
      receivedCallEvent = true;
      applyCalling(event.state);
    } else if (event.type === 'stop') {
      if (checkState.value.active || checkState.value.capturing)
        void check.stop(event.reason);
      media.stop(event.reason);
    } else if (event.type === 'check-stop') {
      void check.stop(event.reason);
    } else {
      void media.handleSignal(event.message);
    }
  });
  window.zoomtime.onIncomingAction((incoming) => {
    if (incoming.type === 'decline') {
      media.hangup();
      return;
    }
    const { call, own } = callPhase.value;
    if (
      !call ||
      call.id !== incoming.callId ||
      !own?.invitationId ||
      own.invitationId !== incoming.invitationId
    )
      return;
    acceptCall(incoming.type === 'accept-audio');
  });

  scheduleMidnightRefresh();

  // Initial state hydration
  run(async () => {
    const [win, call, update, history, net] = await Promise.all([
      window.zoomtime.getState(),
      window.zoomtime.getCallingState(),
      window.zoomtime.getUpdateState(),
      window.zoomtime.getCallHistory(),
      window.zoomtime.getNetworkBackendState(),
    ]);
    batch(() => {
      if (!receivedHistoryEvent) callHistory.value = history;
      if (!receivedNetworkEvent) networkBackend.value = net;
      if (!updateState.value) applyUpdate(update);
    });
    if (!receivedWindowEvent) applyWindow(win);
    if (!receivedCallEvent) applyCalling(call);
  });

  void runCapture(async () => {
    captureState.value = await window.zoomtime.getScreenCaptureState();
  });
}
