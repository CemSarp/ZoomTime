import { CALL_PROTOCOL_VERSION } from './protocol.ts';
import stylesheet from './index.css';
import {
  decodePreferences,
  type NetworkMode,
  type Preferences,
  type ScreenQuality,
  type ThemePreference,
  type VideoQuality,
} from './preferences.ts';
import type { CallHistoryEntry } from './call-history.ts';
import { DeviceCheck } from './device-check.ts';
import { setupScreenCapture } from './screen-capture-ui.ts';
import { MediaCall } from './media-call.ts';
import { screenShareConstraints } from './screen-share-quality.ts';
import { GroupVideoView } from './call-view.ts';
import { renderMediaButton } from './call-controls.ts';
import {
  emptyCallingState,
  type NetworkBackendState,
  type StartCall,
  type CallingState,
} from './calling-state.ts';
import type { UpdateState } from './updater/feed.ts';
import type { WindowState } from './bridge.ts';
const link = document.createElement('link');
link.rel = 'stylesheet';
link.href = stylesheet;
document.head.append(link);
const elements = new Map<string, HTMLElement>();
const element = <T extends HTMLElement>(id: string): T => {
  let node = elements.get(id);
  if (!node) {
    node = document.getElementById(id)!;
    elements.set(id, node);
  }
  return node as T;
};
const show = (id: string, visible: boolean) => {
  const node = element(id);
  if (node.hidden === visible) node.hidden = !visible;
};
const disabled = (id: string, value: boolean) => {
  const node = element<HTMLButtonElement>(id);
  if (node.disabled !== value) node.disabled = value;
};
const setText = (id: string, value: string) => {
  const node = element(id);
  if (node.textContent !== value) node.textContent = value;
};
const setNodeText = (node: Node, value: string) => {
  if (node.textContent !== value) node.textContent = value;
};
const setAttr = (node: Element, name: string, value: string) => {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
};
const setData = (node: HTMLElement, key: string, value: string) => {
  if (node.dataset[key] !== value) node.dataset[key] = value;
};
const rendererSession = crypto.randomUUID();
document.body.dataset.rendererSession = rendererSession;
element('session').textContent = rendererSession.slice(0, 8);
const startedAt = Date.now();
let connectedAt: number | null = null;
let callDurationTimer: ReturnType<typeof setInterval> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let windowState: WindowState | null = null;
let preferences = decodePreferences(null);
let settingsBusy = false;
let outputVolumeDraft: number | null = null;
let speakerEchoDraft: boolean | null = null;
let resizingPreview = false;
let preferencesTimer: ReturnType<typeof setTimeout> | undefined;
const settings = element<HTMLDialogElement>('settings');
const notifications = element<HTMLDialogElement>('notifications');
const confirmDialog = element<HTMLDialogElement>('confirm-dialog');
let confirmResolve: ((accepted: boolean) => void) | null = null;
let updateState: UpdateState | undefined;
const sharePicker = element<HTMLDialogElement>('share-picker');
const callScreenSource = element<HTMLSelectElement>('call-screen-source');
const contactSearch = element<HTMLInputElement>('contact-search');
const selfPreview = element<HTMLDivElement>('self-preview');
const diagnostics = document.querySelector<HTMLDetailsElement>('.diagnostics');
let elapsedTimer: ReturnType<typeof setInterval> | undefined;
let calling: CallingState = emptyCallingState();
let networkBackend: NetworkBackendState = {
  mode: 'embedded',
  status: 'starting',
  dnsName: null,
  certAvailable: false,
  hasAuthUrl: false,
  hostListening: false,
  message: 'Starting built-in Tailscale…',
};
let receivedWindowEvent = false;
let receivedCallEvent = false;
let receivedHistoryEvent = false;
let receivedNetworkEvent = false;
const selected = new Set<string>();
let selectionTouched = false;
let renamingId: string | null = null;
const renameDialog = element<HTMLDialogElement>('rename-member');
let action: StartCall | null = null;
let setupBusy = false;
let setupAction: 'host' | 'import' | 'other' | null = null;
let uiError = '';
const local = element<HTMLVideoElement>('local');
const videos = new GroupVideoView(
  element('remote-grid'),
  element<HTMLSelectElement>('focus-person'),
  () => render(),
  element('participant-volumes'),
);
const media = new MediaCall(window.zoomtime, {
  local,
  remote: (id) => videos.remote(id),
  remoteScreen: (id) => videos.remoteScreen(id),
  removeRemote: (id) => videos.remove(id),
  changed: () => render(),
});
const check = new DeviceCheck(
  window.zoomtime,
  element<HTMLVideoElement>('check-video'),
  () => renderCheck(),
  (level) => {
    element<HTMLMeterElement>('check-level').value = level;
  },
);
function cleanError(cause: unknown, fallback: string): string {
  return cause instanceof Error
    ? cause.message.replace(
        /^Error invoking remote method '[^']+': Error: /,
        '',
      )
    : fallback;
}
function toneFor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++)
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return String(Math.abs(hash) % 5);
}
function showToast(text: string, durationMs = 6000): void {
  clearTimeout(toastTimer);
  toastTimer = undefined;
  setText('toast', text);
  if (text && durationMs > 0) {
    toastTimer = setTimeout(() => {
      toastTimer = undefined;
      if (element('toast').textContent === text) setText('toast', '');
    }, durationMs);
  }
}
function formatLiveDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
function confirmAction(options: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
}): Promise<boolean> {
  if (confirmResolve) {
    confirmResolve(false);
    confirmResolve = null;
  }
  setText('confirm-title', options.title);
  setText('confirm-message', options.message);
  const ok = element<HTMLButtonElement>('confirm-ok');
  ok.textContent = options.confirmLabel;
  ok.className = options.danger === false ? 'primary' : 'danger';
  return new Promise<boolean>((resolve) => {
    confirmResolve = resolve;
    if (!confirmDialog.open) confirmDialog.showModal();
  });
}
element('confirm-ok').addEventListener('click', () => {
  const resolve = confirmResolve;
  confirmResolve = null;
  confirmDialog.close();
  resolve?.(true);
});
element('confirm-cancel').addEventListener('click', () => confirmDialog.close());
confirmDialog.addEventListener('close', () => {
  const resolve = confirmResolve;
  confirmResolve = null;
  resolve?.(false);
});
function error(cause: unknown): void {
  uiError = cleanError(
    cause,
    'That action failed. Check the connection and retry.',
  );
  if (settings.open) {
    setText('settings-error', uiError);
    show('settings-error', true);
  }
  render();
}
function run(operation: () => Promise<unknown>): void {
  uiError = '';
  void operation().catch(error);
}
async function setup(
  operation: () => Promise<void>,
  kind: 'host' | 'import' | 'other' = 'other',
): Promise<void> {
  if (setupBusy) return;
  setupBusy = true;
  setupAction = kind;
  uiError = '';
  render();
  try {
    await operation();
  } catch (cause) {
    showToast('', 0);
    error(cause);
  } finally {
    setupBusy = false;
    setupAction = null;
    render();
  }
}
function applyWindow(state: WindowState): void {
  const first = windowState === null;
  const previousMode = windowState?.mode;
  windowState = state;
  setData(document.body, 'mode', state.mode);
  if (state.mode === 'mini') {
    if (settings.open) settings.close();
    if (renameDialog.open) renameDialog.close();
    if (notifications.open) notifications.close();
    if (sharePicker.open) sharePicker.close();
    if (confirmDialog.open) confirmDialog.close();
  }
  const changedQuality = preferences.quality !== state.preferences.quality;
  const changedScreenQuality =
    preferences.screenQuality !== state.preferences.screenQuality;
  const changedEcho =
    preferences.speakerEchoReduction !== state.preferences.speakerEchoReduction;
  const changedPrefs =
    first ||
    (Object.keys(preferences) as (keyof Preferences)[]).some(
      (key) => preferences[key] !== state.preferences[key],
    );
  preferences = state.preferences;
  renderNotifications();
  if (changedEcho) {
    void media
      .setSpeakerEchoReduction(preferences.speakerEchoReduction)
      .catch(error);
    void check
      .setSpeakerEchoReduction(preferences.speakerEchoReduction)
      .catch(error);
  }
  if (changedPrefs) applyPreferences();
  if (changedQuality) void media.setQuality(preferences.quality).catch(error);
  if (changedScreenQuality) media.setScreenQuality(preferences.screenQuality);
  setText('size', `${state.bounds.width} × ${state.bounds.height}`);
  show('preferences', state.preferencesError);
  if (previousMode !== state.mode) syncDiagnostics();
}
function applyPreferences(): void {
  const outputVolume = outputVolumeDraft ?? preferences.outputVolume;
  videos.setOutputVolume(outputVolume);
  element<HTMLInputElement>('output-volume').value = String(outputVolume);
  element('output-volume-value').textContent = `${outputVolume}%`;
  document.body.dataset.mirror = String(preferences.mirror);
  document.body.dataset.miniSelf = String(preferences.miniSelf);
  element<HTMLInputElement>('normal-always-on-top').checked =
    preferences.normalAlwaysOnTop;
  element<HTMLInputElement>('mini-always-on-top').checked =
    preferences.miniAlwaysOnTop;
  element<HTMLInputElement>('speaker-echo-reduction').checked =
    speakerEchoDraft ?? preferences.speakerEchoReduction;
  element<HTMLInputElement>('mirror').checked = preferences.mirror;
  element<HTMLInputElement>('mini-self-setting').checked = preferences.miniSelf;
  element<HTMLSelectElement>('quality').value = preferences.quality;
  element<HTMLSelectElement>('screen-quality').value =
    preferences.screenQuality;
  element<HTMLInputElement>('preview-size').value = String(
    preferences.previewSize,
  );
  element<HTMLSelectElement>('theme').value = preferences.theme;
  document.documentElement.dataset.theme = preferences.theme;
  element<HTMLSelectElement>('network-mode').value = preferences.networkMode;
  element<HTMLInputElement>('ringtone').checked = preferences.ringtone;
  element('ringtone-name').textContent = preferences.ringtoneName ?? 'Default';
  element<HTMLButtonElement>('reset-ringtone').disabled =
    !preferences.ringtoneName;
  renderSpeakerEcho();
  selfPreview.style.width = `${preferences.previewSize}%`;
  element('mini-self').setAttribute(
    'aria-pressed',
    String(preferences.miniSelf),
  );
  element('mini-self').setAttribute(
    'aria-label',
    preferences.miniSelf
      ? 'Hide your camera preview'
      : 'Show your camera preview',
  );
  element('mini-self').title = preferences.miniSelf
    ? 'Hide your camera preview'
    : 'Show your camera preview';
}
async function updatePreferences(patch: Partial<Preferences>): Promise<void> {
  if (settingsBusy) {
    applyPreferences();
    return;
  }
  clearTimeout(preferencesTimer);
  const next = { ...preferences, ...patch };
  const preferenceControls = [
    'quality',
    'screen-quality',
    'mirror',
    'mini-self-setting',
    'preview-size',
    'mini-self',
    'normal-always-on-top',
    'mini-always-on-top',
    'speaker-echo-reduction',
    'output-volume',
    'theme',
    'ringtone',
    'network-mode',
  ];
  settingsBusy = true;
  for (const id of preferenceControls)
    (element(id) as HTMLInputElement).disabled = true;
  show('settings-error', false);
  try {
    await media.setQuality(next.quality);
    media.setScreenQuality(next.screenQuality);
    await media.setSpeakerEchoReduction(next.speakerEchoReduction);
    await check.setSpeakerEchoReduction(next.speakerEchoReduction);
    applyWindow(await window.zoomtime.setPreferences(next));
  } catch (cause) {
    await Promise.allSettled([
      media.setQuality(preferences.quality),
      media.setSpeakerEchoReduction(preferences.speakerEchoReduction),
      check.setSpeakerEchoReduction(preferences.speakerEchoReduction),
    ]);
    media.setScreenQuality(preferences.screenQuality);
    applyPreferences();
    error(cause);
    element('settings-error').textContent = uiError;
    show('settings-error', true);
  } finally {
    settingsBusy = false;
    for (const id of preferenceControls)
      (element(id) as HTMLInputElement).disabled = false;
    render();
  }
}
function renderSpeakerEcho(): void {
  const status = check.state.active
    ? check.state.speakerEcho
    : media.state.speakerEcho;
  const usingMicrophone = check.state.active || media.active;
  const activeStatus = {
    all: 'System-audio cancellation applied. Acoustic results still depend on your speakers and room.',
    unavailable:
      'Unavailable on this microphone/runtime. Standard call echo cancellation continues.',
    standard: 'Off. Standard call echo cancellation stays enabled.',
  };
  setText(
    'speaker-echo-status',
    usingMicrophone
      ? activeStatus[status]
      : preferences.speakerEchoReduction
        ? 'On for calls and device checks. You can change this during a call.'
        : activeStatus.standard,
  );
}
function renderCheck(): void {
  renderSpeakerEcho();
  const state = check.state,
    busy = state.active || state.capturing;
  disabled(
    'speaker-echo-reduction',
    settingsBusy || state.capturing || media.state.capturing,
  );
  disabled(
    'check-start',
    !!calling.call || media.state.capturing || media.active || busy,
  );
  show('check-start', !busy);
  show('check-stop', busy);
  show('check-video', state.active);
  show('check-audio', state.active);
  element<HTMLInputElement>('check-listen').disabled = !state.active;
  element<HTMLInputElement>('check-listen').checked = state.listening;
  element<HTMLMeterElement>('check-level').value = state.level;
  element<HTMLSelectElement>('quality').disabled = settingsBusy || busy;
  const status = state.capturing
    ? 'Waiting for camera and microphone permission…'
    : state.active
      ? state.listening
        ? 'Devices on · listening through your output device · use headphones.'
        : 'Devices on · speak to check the meter. Listening is off.'
      : 'Devices are off.';
  setText('check-status', status);
  setText('check-error', state.error);
  show('check-error', !!state.error);
}
function applyUpdate(state: UpdateState): void {
  updateState = state;
  renderNotifications();
  element('update-version').textContent =
    `Installed version ${state.currentVersion}`;
  element('update-status').textContent = state.message;
  if (state.status === 'checking' && settings.open)
    element('updates-title').scrollIntoView({ block: 'start' });
  const busy =
    state.status === 'checking' ||
    state.status === 'downloading' ||
    state.status === 'installing';
  disabled('update-check', busy || state.status === 'ready');
  show('update-download', state.status === 'available');
  show('update-reveal', state.canReveal === true);
  show('update-install', state.status === 'ready');
  show('update-progress', state.status === 'downloading');
  element<HTMLProgressElement>('update-progress').value = state.percent ?? 0;
}
function renderNotifications(): void {
  const state = updateState;
  if (!state) return;
  const available =
    state.status === 'available' ||
    state.status === 'downloading' ||
    state.status === 'ready';
  const unreadNotes =
    !!state.installedNotes &&
    state.currentVersion !== preferences.lastReadUpdate;
  const announcement = available
    ? `ZoomTime ${state.version} update available`
    : unreadNotes
      ? `What’s new in ZoomTime ${state.currentVersion}`
      : '';
  show('notification-dot', available || unreadNotes);
  show('notification-label', available || unreadNotes);
  setText(
    'notification-label',
    state.status === 'ready'
      ? 'Update ready'
      : available
        ? 'Update available'
        : 'What’s new',
  );
  setText('notification-announcement', announcement);
  setAttr(
    element('open-notifications'),
    'aria-label',
    announcement
      ? `Update notifications · ${announcement}`
      : 'Update notifications',
  );
  setText('notification-available', state.message);
  show('notification-notes', !!state.installedNotes);
  setText(
    'notification-notes-title',
    `What’s new in ZoomTime ${state.currentVersion}`,
  );
  setText('notification-notes-body', state.installedNotes ?? '');
}
function openSettings(): void {
  show('settings-error', false);
  renderCheck();
  if (!settings.open) settings.showModal();
}
function applyCalling(state: CallingState): void {
  if (state.call?.id !== calling.call?.id && sharePicker.open)
    sharePicker.close();
  if (!state.role && calling.role) contactSearch.value = '';
  calling = state;
  if (state.call && (check.state.active || check.state.capturing))
    void check.stop('Device check stopped for the call.');
  media.handleState(state);
}
const contactRows = new Map<
  string,
  {
    root: HTMLElement;
    input: HTMLInputElement;
    avatar: HTMLElement;
    name: HTMLElement;
    status: HTMLElement;
    actions: HTMLButtonElement[];
  }
>();
function selectedMembers(): string[] {
  return [...selected].filter(
    (id) =>
      calling.members.some(
        (m) => m.id === id && m.online && id !== calling.selfId,
      ) &&
      !calling.call?.members.some(
        (m) => m.id === id && (m.status === 'joined' || m.status === 'invited'),
      ),
  );
}
function memberNames(ids: string[]): string {
  return ids
    .map(
      (id) => calling.members.find((m) => m.id === id)?.name ?? 'Former member',
    )
    .join(', ');
}
function renderContacts(): void {
  show('group', !!calling.role);
  show('member-management', calling.role === 'host');
  const onlineCount = calling.members.filter((m) => m.online).length;
  setText(
    'group-meta',
    calling.members.length
      ? `${onlineCount} online · ${calling.members.length}/5`
      : 'Up to 5',
  );
  for (const [id, row] of contactRows)
    if (!calling.members.some((m) => m.id === id)) {
      row.root.remove();
      contactRows.delete(id);
      selected.delete(id);
    }
  const others = calling.members.filter((m) => m.id !== calling.selfId);
  const searchKey = (text: string) =>
    text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  const query = searchKey(contactSearch.value.trim());
  let matches = 0;
  if (
    !selectionTouched &&
    !calling.call &&
    others.length === 1 &&
    others[0].online
  )
    selected.add(others[0].id);
  for (const member of calling.members) {
    let row = contactRows.get(member.id);
    if (!row) {
      const root = document.createElement('div'),
        label = document.createElement('label'),
        input = document.createElement('input'),
        avatar = document.createElement('span'),
        name = document.createElement('span'),
        status = document.createElement('span');
      root.className = 'contact-row';
      root.dataset.memberId = member.id;
      input.type = 'checkbox';
      input.value = member.id;
      avatar.className = 'contact-avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.dataset.tone = toneFor(member.id);
      status.className = 'contact-status';
      input.addEventListener('change', () => {
        selectionTouched = true;
        if (input.checked) selected.add(member.id);
        else selected.delete(member.id);
        render();
      });
      label.append(input, avatar, name);
      root.append(label, status);
      const actions: HTMLButtonElement[] = [];
      if (calling.role === 'host') {
        const actionsWrap = document.createElement('div');
        actionsWrap.className = 'contact-actions';
        const button = (
          text: string,
          operation: (btn: HTMLButtonElement) => Promise<void>,
        ) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = text;
          b.dataset.baseLabel = text;
          b.addEventListener('click', () => {
            void setup(() => operation(b));
          });
          actions.push(b);
          actionsWrap.append(b);
        };
        if (member.id !== calling.selfId)
          button('Copy invitation', async (btn) => {
            await window.zoomtime.copyInvitation(member.id);
            showToast(
              'Invitation copied. It contains a secret; share it privately with this person only.',
            );
            btn.textContent = 'Copied ✓';
            setTimeout(() => {
              if (btn.textContent === 'Copied ✓')
                btn.textContent = 'Copy invitation';
            }, 1800);
          });
        button('Rename', async () => {
          renamingId = member.id;
          element<HTMLInputElement>('rename-name').value =
            calling.members.find((m) => m.id === member.id)?.name ?? '';
          renameDialog.showModal();
        });
        if (member.id !== calling.selfId)
          button('Revoke', async () => {
            const targetName =
              calling.members.find((m) => m.id === member.id)?.name ??
              'this member';
            const confirmed = await confirmAction({
              title: `Revoke ${targetName}`,
              message: `Revoke ${targetName}’s private invitation and remove them from any active call?`,
              confirmLabel: 'Revoke',
              danger: true,
            });
            if (confirmed) await window.zoomtime.revokeMember(member.id);
          });
        root.append(actionsWrap);
      }
      element('contacts').append(root);
      row = { root, input, avatar, name, status, actions };
      contactRows.set(member.id, row);
    }
    const own = member.id === calling.selfId,
      membership = calling.call?.members.find((m) => m.id === member.id);
    const match = searchKey(member.name).includes(query);
    if (row.root.hidden === match) row.root.hidden = !match;
    if (match) matches++;
    const unavailable =
      own ||
      !member.online ||
      membership?.status === 'joined' ||
      membership?.status === 'invited' ||
      (calling.busy && !calling.call);
    if (unavailable) selected.delete(member.id);
    if (row.input.disabled !== (setupBusy || !!unavailable))
      row.input.disabled = setupBusy || !!unavailable;
    const isChecked = selected.has(member.id);
    if (row.input.checked !== isChecked) row.input.checked = isChecked;
    setData(row.root, 'online', String(member.online));
    const initial = member.name.trim()[0]?.toUpperCase() ?? '?';
    setNodeText(row.avatar, initial);
    setNodeText(
      row.name,
      `${member.name}${own ? ' · You' : ''}${member.id === calling.hostId ? ' · Host' : ''}`,
    );
    setAttr(row.input, 'aria-label', `Select ${member.name}`);
    setNodeText(
      row.status,
      !member.online
        ? 'Offline'
        : membership?.status === 'joined'
          ? 'Joined'
          : membership?.status === 'invited'
            ? 'Invited'
            : membership?.status === 'declined'
              ? 'Declined'
              : membership?.status === 'expired'
                ? 'Invitation expired'
                : membership?.status === 'left'
                  ? 'Left'
                  : 'Online',
    );
    for (const button of row.actions) {
      if (button.disabled !== setupBusy) button.disabled = setupBusy;
      setAttr(
        button,
        'aria-label',
        `${button.dataset.baseLabel ?? button.textContent} · ${member.name}`,
      );
    }
  }
  disabled('add-member', setupBusy || calling.members.length >= 5);
  show('contacts-empty', !!query && !matches);
}
contactSearch.addEventListener('input', () => {
  element('contacts').scrollTop = 0;
  renderContacts();
});
function render(): void {
  renderCheck();
  renderContacts();
  disabled('rename-save', setupBusy);
  setText('rename-error', uiError);
  show('rename-error', !!uiError);
  const state = media.state,
    call = calling.call,
    own = call?.members.find((m) => m.id === calling.selfId);
  const incoming = own?.status === 'invited',
    active = own?.status === 'joined';
  const outgoing = active && call!.pairs.length === 0;
  const localActive = media.active,
    targets = selectedMembers(),
    names = memberNames(targets);
  const ready =
    !!calling.role &&
    calling.network.state === 'online' &&
    !calling.busy &&
    !call &&
    targets.length > 0;
  const reconnecting = !!call && calling.network.state !== 'online';
  const embeddedNotReady =
    networkBackend.mode === 'embedded' && networkBackend.status !== 'running';
  if (!call) {
    connectedAt = null;
    if (callDurationTimer) {
      clearInterval(callDurationTimer);
      callDurationTimer = undefined;
    }
  } else if (
    state.connection === 'connected' ||
    state.connection === 'degraded'
  ) {
    if (connectedAt === null) connectedAt = Date.now();
    if (!callDurationTimer) {
      callDurationTimer = setInterval(() => {
        if (
          connectedAt !== null &&
          calling.call &&
          calling.network.state === 'online' &&
          !media.state.capturing &&
          media.state.connection === 'connected'
        ) {
          setText('status', `Connected · ${formatLiveDuration(Date.now() - connectedAt)}`);
        }
      }, 1000);
    }
  }
  let status = !calling.role
    ? embeddedNotReady && networkBackend.status === 'needs-login'
      ? 'Sign in to Tailscale to begin'
      : 'Pair your private group'
    : calling.role === 'host' && embeddedNotReady
      ? networkBackend.message
      : calling.network.state !== 'online'
        ? calling.network.message
        : !call
          ? calling.busy
            ? 'Call in progress · ask for an invitation'
            : 'Choose who to call'
          : incoming
            ? `Incoming call from ${memberNames([call!.callerId])}`
            : outgoing
              ? `Calling ${memberNames(call!.members.filter((m) => m.status === 'invited').map((m) => m.id))}…`
              : reconnecting
                ? 'Signaling reconnecting…'
                : state.connection === 'connected'
                  ? connectedAt !== null
                    ? `Connected · ${formatLiveDuration(Date.now() - connectedAt)}`
                    : 'Connected'
                  : state.connection === 'degraded'
                    ? 'Some connections interrupted'
                    : 'Connecting media…';
  if (state.capturing) status = 'Waiting for camera/microphone…';
  setData(document.body, 'paired', String(!!calling.role));
  setData(
    document.body,
    'online',
    String(
      calling.network.state === 'online' &&
        !(calling.role === 'host' && embeddedNotReady),
    ),
  );
  setText('status', status);
  const embeddedHostMismatch =
    calling.role === 'host' &&
    networkBackend.mode === 'embedded' &&
    networkBackend.status === 'running' &&
    !!networkBackend.dnsName &&
    !!calling.endpoint &&
    !calling.endpoint.startsWith(`wss://${networkBackend.dnsName}:8443/`);
  const showBanner =
    networkBackend.mode === 'embedded' &&
    (networkBackend.status !== 'running' || embeddedHostMismatch);
  show('network-banner', showBanner);
  setText(
    'network-banner-text',
    embeddedHostMismatch
      ? `Built-in Tailscale is ready (${networkBackend.dnsName}). Open Update host address → Detect current Tailscale name to switch without losing group keys.`
      : networkBackend.message,
  );
  show(
    'network-login',
    networkBackend.mode === 'embedded' && networkBackend.hasAuthUrl,
  );
  show(
    'onboarding-login',
    networkBackend.mode === 'embedded' && networkBackend.hasAuthUrl,
  );
  show(
    'network-reconnect',
    networkBackend.mode === 'embedded' &&
      (networkBackend.status === 'stopped' ||
        networkBackend.status === 'error'),
  );
  show(
    'onboarding-reconnect',
    networkBackend.mode === 'embedded' &&
      (networkBackend.status === 'stopped' ||
        networkBackend.status === 'error'),
  );
  const stepDone =
    networkBackend.mode === 'embedded' && networkBackend.status === 'running';
  setData(element('onboarding-step-network'), 'done', String(stepDone));
  setText('onboarding-step-badge', stepDone ? '✓' : '1');
  setText(
    'onboarding-net-pill',
    networkBackend.mode === 'system'
      ? 'System Tailscale app'
      : networkBackend.status === 'running'
        ? networkBackend.certAvailable
          ? 'Connected · HTTPS ready'
          : 'Connected · Enable HTTPS to host'
        : networkBackend.status === 'needs-login'
          ? 'Sign in needed'
          : networkBackend.status === 'error' ||
              networkBackend.status === 'stopped'
            ? 'Disconnected'
            : 'Connecting…',
  );
  setData(
    element('onboarding-net-pill'),
    'tone',
    networkBackend.mode === 'system'
      ? 'neutral'
      : networkBackend.status === 'running'
        ? networkBackend.certAvailable
          ? 'ok'
          : 'warn'
        : networkBackend.status === 'needs-login' ||
            networkBackend.status === 'error'
          ? 'warn'
          : 'neutral',
  );
  setText(
    'onboarding-net-guide',
    networkBackend.mode === 'system'
      ? 'Using the external Tailscale app on this Mac. Sign in to the same Tailscale network on every Mac before hosting or joining.'
      : networkBackend.status === 'running'
        ? networkBackend.certAvailable
          ? `Signed in as ${networkBackend.dnsName ?? 'your Tailscale node'}. You’re all set — choose Host or Join below.`
          : `Signed in as ${networkBackend.dnsName ?? 'your Tailscale node'}. Ready to join a friend’s group now, or open Tailscale DNS to enable HTTPS before hosting.`
        : networkBackend.status === 'needs-login'
          ? 'Click Sign in to Tailscale to link your account once in your browser. ZoomTime connects automatically every time you open it — no separate Tailscale app needed.'
          : networkBackend.message,
  );
  setText(
    'onboarding-subtitle',
    preferences.networkMode === 'embedded'
      ? networkBackend.status === 'running' && networkBackend.dnsName
        ? `Private video calls for 2–5 friends · Connected as ${networkBackend.dnsName}`
        : 'Private video calls for 2–5 friends — sign in once in your browser, no separate Tailscale app required.'
      : 'Everyone needs the Tailscale app signed in to the same private network with their own account.',
  );
  setText(
    'host-setup-copy',
    preferences.networkMode === 'embedded'
      ? 'Creates your permanent private signaling address using built-in Tailscale.'
      : 'Opens Tailscale and configures your private signaling address.',
  );
  setText(
    'network-settings-status',
    networkBackend.mode === 'embedded'
      ? networkBackend.status === 'running' && networkBackend.dnsName
        ? `Connected as ${networkBackend.dnsName}${networkBackend.certAvailable ? ' · HTTPS ready' : ' · Enable HTTPS in Tailscale DNS to host'}`
        : networkBackend.message
      : 'Using the external Tailscale app on this Mac.',
  );
  show(
    'network-settings-login',
    networkBackend.mode === 'embedded' && networkBackend.hasAuthUrl,
  );
  disabled(
    'network-settings-logout',
    setupBusy ||
      settingsBusy ||
      !!calling.call ||
      calling.busy ||
      networkBackend.mode !== 'embedded' ||
      networkBackend.status !== 'running',
  );
  show('onboarding', !calling.role);
  show('paired', !!calling.role || !!calling.error);
  show('dashboard-row', !!calling.role);
  show('endpoint-recovery', !!calling.role && !calling.error);
  show('repair-host-row', calling.role === 'host');
  setText('saved-endpoint', calling.endpoint ?? '—');
  const endpointBusy =
    setupBusy ||
    calling.busy ||
    !!calling.call ||
    state.capturing ||
    localActive;
  disabled('repair-host', endpointBusy);
  disabled('save-endpoint', endpointBusy);
  setText(
    'pairing-status',
    calling.role === 'host'
      ? 'This Mac hosts your private group. Keep ZoomTime open for others after leaving a call.'
      : calling.role === 'guest'
        ? 'Paired with your private group.'
        : 'Secure pairing needs recovery.',
  );
  for (const id of ['host', 'manual-host', 'import', 'reset'])
    disabled(id, setupBusy);
  disabled('retry', setupBusy || (calling.role === 'host' && calling.busy));
  show('retry', calling.network.state !== 'online');
  setText(
    'host',
    setupBusy && setupAction === 'host' ? 'Setting up…' : 'Host on this Mac',
  );
  setText(
    'import',
    setupBusy && setupAction === 'import'
      ? 'Connecting…'
      : 'Paste my invitation',
  );
  show('call', !call && !state.capturing && !localActive);
  disabled('call', !ready || state.capturing);
  setText('call', names ? `Call ${names}` : 'Select people to call');
  show('invite-members', !!active);
  disabled('invite-members', !targets.length || state.capturing);
  setText(
    'invite-members',
    names ? `Invite ${names}` : 'Select people to invite',
  );
  show('accept', !!incoming && !state.capturing);
  show('reject', !!incoming && !state.capturing);
  show('cancel', !!outgoing || state.capturing || (localActive && !call));
  for (const id of ['mute', 'camera', 'hangup'])
    show(id, !!active && !outgoing);
  for (const id of ['mute', 'camera', 'mini-mute', 'mini-camera'])
    disabled(id, !localActive || state.capturing);
  for (const id of ['mute', 'mini-mute']) {
    renderMediaButton(
      element<HTMLButtonElement>(id),
      'microphone',
      state.muted,
    );
  }
  for (const id of ['camera', 'mini-camera']) {
    renderMediaButton(
      element<HTMLButtonElement>(id),
      'camera',
      !state.cameraOn,
    );
  }
  const closeLabel = incoming
    ? 'Decline call'
    : call || state.capturing || localActive
      ? 'Leave call'
      : 'Close ZoomTime';
  const closeBtn = element('close');
  if (closeBtn.title !== closeLabel) closeBtn.title = closeLabel;
  setAttr(closeBtn, 'aria-label', closeLabel);
  setData(
    closeBtn,
    'participating',
    String(!!call || state.capturing || localActive),
  );
  show('mini-people', !!calling.role);
  show('share-screen', !!active && !outgoing);
  disabled(
    'share-screen',
    !state.sharing &&
      !state.choosingScreen &&
      (reconnecting ||
        !Object.values(state.peers).some(
          (peer) => peer.connection === 'connected',
        )),
  );
  setText(
    'share-screen',
    state.sharing
      ? 'Stop sharing'
      : state.choosingScreen
        ? 'Cancel screen share'
        : 'Share screen',
  );
  show('screen-sharing-indicator', !!state.sharing);
  show('self-preview', localActive && state.cameraOn);
  const remoteJoined =
    call?.members.filter(
      (m) => m.id !== calling.selfId && m.status === 'joined',
    ).length ?? 0;
  show('empty', !remoteJoined);
  videos.render(calling.members, call, state);
  setText(
    'partner-title',
    state.capturing
      ? 'Waiting for permission…'
      : incoming
        ? `${memberNames([call!.callerId])} is calling.`
        : outgoing
          ? 'Calling…'
          : calling.busy
            ? 'Private call in progress'
            : 'Your private group.',
  );
  setText(
    'partner-detail',
    incoming
      ? `In this call: ${memberNames(call!.members.filter((m) => m.status === 'joined').map((m) => m.id))}. Accept to share your camera and microphone.`
      : !calling.role
        ? 'Pair your Macs, then choose who to call.'
        : calling.busy && !call
          ? 'Ask a participant to invite you.'
          : 'Choose named members below. Everyone joins explicitly.',
  );
  const peerValues = Object.values(state.peers);
  const peerError = peerValues.find((p) => p.error)?.error;
  const screenError =
    state.screenError || peerValues.find((p) => p.screenError)?.screenError;
  const message =
    uiError || calling.error || state.error || peerError || screenError || '';
  setText('error', message);
  show('error', !!message);
  const miniStatusText = message || status;
  setText('mini-status', miniStatusText);
  if (element('mini-status').title !== miniStatusText)
    element('mini-status').title = miniStatusText;
  show('audio-only', state.audioOnlyOffered && !state.capturing);
  show('devices', !!active && !!state.error && !state.capturing);
  show(
    'resume-audio',
    peerValues.some(
      (p) => p.error === 'Click Resume audio to start participant playback.',
    ),
  );
  renderStatistics(state);
}
function renderStatistics(state = media.state): void {
  if (diagnostics && (!diagnostics.open || windowState?.mode === 'mini'))
    return;
  const call = calling.call;
  setText(
    'statistics',
    JSON.stringify(
      {
        signaling: calling.network.state,
        networkMode: networkBackend.mode,
        networkStatus: networkBackend.status,
        call: call?.id ? state.connection : calling.role ? 'ready' : 'unpaired',
        ...state.stats,
        peers: Object.fromEntries(
          Object.entries(state.peers).map(([id, peer]) => [
            id.slice(0, 8),
            { connection: peer.connection, stale: peer.stale, ...peer.stats },
          ]),
        ),
        ...(connectedAt
          ? { connectedSeconds: Math.floor((Date.now() - connectedAt) / 1000) }
          : {}),
      },
      null,
      2,
    ),
  );
}
function updateElapsed(): void {
  const seconds = Math.floor((Date.now() - startedAt) / 1000);
  setText(
    'elapsed',
    `${Math.floor(seconds / 60)
      .toString()
      .padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`,
  );
}
function syncDiagnostics(): void {
  const visible = !!diagnostics?.open && windowState?.mode !== 'mini';
  media.setDetailedStats(visible);
  if (visible) {
    updateElapsed();
    renderStatistics();
    if (!elapsedTimer)
      elapsedTimer = setInterval(() => {
        updateElapsed();
        if (connectedAt) renderStatistics();
      }, 1000);
  } else if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = undefined;
  }
}
element('host').addEventListener('click', () => {
  void setup(async () => {
    showToast(
      preferences.networkMode === 'embedded'
        ? 'Preparing your built-in Tailscale host endpoint…'
        : 'Opening Tailscale and preparing your private endpoint…',
      0,
    );
    await window.zoomtime.setupHost();
    showToast(
      'Host ready. Add named members below, then copy each person’s private invitation.',
    );
  }, 'host');
});
element('host-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void setup(
    () =>
      window.zoomtime.createHost(
        element<HTMLInputElement>('endpoint').value.trim(),
      ),
    'host',
  );
});
element('import').addEventListener('click', () => {
  void setup(() => window.zoomtime.importInvitation(), 'import');
});
element('repair-host').addEventListener('click', () => {
  void setup(async () => {
    showToast('Checking Tailscale and updating your private endpoint…', 0);
    const endpoint = await window.zoomtime.repairHostEndpoint();
    showToast(
      `Host address updated to ${endpoint}. Share it with guests or copy fresh invitations; existing keys were kept.`,
    );
  });
});
element('endpoint-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void setup(async () => {
    const input = element<HTMLInputElement>('update-endpoint');
    const endpoint = await window.zoomtime.updateEndpoint(input.value);
    input.value = '';
    showToast(
      calling.role === 'host'
        ? `Host address updated to ${endpoint}. Share it with guests; existing keys were kept.`
        : `Host address updated to ${endpoint}. Reconnecting…`,
    );
  });
});
element('member-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void setup(async () => {
    await window.zoomtime.addMember(
      element<HTMLInputElement>('member-name').value,
    );
    element<HTMLInputElement>('member-name').value = '';
  });
});
element('mini-people').addEventListener('click', () =>
  run(async () => {
    applyWindow(await window.zoomtime.restore());
    element<HTMLDetailsElement>('call-menu').open = false;
    element('group').scrollIntoView({ block: 'start' });
    element('group').focus();
  }),
);
element('share-screen').addEventListener('click', () => {
  element<HTMLDetailsElement>('call-menu').open = false;
  if (media.state.sharing || media.state.choosingScreen) {
    media.stopScreenShare();
    return;
  }
  const callId = calling.call?.id;
  if (!callId || sharePicker.open) return;
  void (async () => {
    if (windowState?.mode === 'mini')
      applyWindow(await window.zoomtime.restore());
    if (calling.call?.id !== callId || sharePicker.open) return;
    callScreenSource.replaceChildren();
    disabled('confirm-share', true);
    setText('share-picker-status', 'Finding screens and windows…');
    sharePicker.showModal();
    try {
      const sources = await window.zoomtime.listCallScreenSources(callId);
      if (!sharePicker.open || calling.call?.id !== callId) return;
      const screens = sources.filter((s) => s.id.startsWith('screen:'));
      const windows = sources.filter((s) => !s.id.startsWith('screen:'));
      const items: (HTMLOptionElement | HTMLOptGroupElement)[] = [
        new Option('Select a screen or window', ''),
      ];
      if (screens.length) {
        const group = document.createElement('optgroup');
        group.label = 'Displays';
        for (const source of screens)
          group.append(new Option(source.name, source.id));
        items.push(group);
      }
      if (windows.length) {
        const group = document.createElement('optgroup');
        group.label = 'Windows';
        for (const source of windows)
          group.append(new Option(source.name, source.id));
        items.push(group);
      }
      callScreenSource.replaceChildren(...items);
      setText(
        'share-picker-status',
        sources.length
          ? 'Participants in this call can see what you select. Your Mac’s playback audio stays local.'
          : 'No sources found. Check Screen Recording in System Settings and reopen ZoomTime.',
      );
    } catch (cause) {
      if (sharePicker.open)
        setText(
          'share-picker-status',
          cleanError(
            cause,
            'Could not list screens. Check Screen Recording in System Settings.',
          ),
        );
    }
  })().catch(error);
});
callScreenSource.addEventListener('change', () =>
  disabled('confirm-share', !callScreenSource.value),
);
element('cancel-share-picker').addEventListener('click', () =>
  sharePicker.close(),
);
sharePicker.addEventListener('close', () => {
  if (media.state.choosingScreen) media.stopScreenShare();
});
element('confirm-share').addEventListener('click', () => {
  const id = callScreenSource.value;
  const quality = preferences.screenQuality;
  if (!id || media.state.choosingScreen) return;
  disabled('confirm-share', true);
  callScreenSource.disabled = true;
  setText('share-picker-status', 'Starting screen sharing…');
  void media
    .startScreenShare(quality, async (callId) => {
      await window.zoomtime.chooseCallScreenSource(callId, id);
      if (!sharePicker.open || calling.call?.id !== callId)
        throw new Error('Screen sharing cancelled.');
      return navigator.mediaDevices.getDisplayMedia(
        screenShareConstraints(quality),
      );
    })
    .then(() => {
      if (sharePicker.open && media.state.sharing) sharePicker.close();
    })
    .catch(() => {
      if (sharePicker.open) {
        callScreenSource.replaceChildren();
        setText(
          'share-picker-status',
          'Could not share this source. Check Screen Recording in System Settings, then close this picker and try again.',
        );
      }
    })
    .finally(() => {
      callScreenSource.disabled = false;
    });
});
element('retry').addEventListener('click', () => {
  void setup(() => window.zoomtime.retryConnection());
});
element('reset').addEventListener('click', () => {
  void (async () => {
    const confirmed = await confirmAction({
      title: calling.role === 'host' ? 'Reset private group' : 'Leave group',
      message:
        calling.role === 'host'
          ? 'Reset this group, end its call, and revoke every pairing invitation?'
          : 'Forget this group and leave your call?',
      confirmLabel: 'Reset',
      danger: true,
    });
    if (!confirmed) return;
    media.stop();
    await setup(() => window.zoomtime.resetPairing());
  })();
});
element('call').addEventListener('click', () => {
  action = { action: 'call', targetIds: selectedMembers() };
  run(async () => {
    await check.stop();
    await media.start(action!);
  });
});
element('accept').addEventListener('click', () => {
  const call = calling.call,
    own = call?.members.find((m) => m.id === calling.selfId);
  if (!call || !own?.invitationId) return;
  action = {
    action: 'accept',
    callId: call.id,
    invitationId: own.invitationId,
  };
  run(async () => {
    await check.stop();
    await media.start(action!);
  });
});
element('invite-members').addEventListener('click', () =>
  run(async () => {
    if (calling.call)
      await window.zoomtime.sendSignal({
        v: CALL_PROTOCOL_VERSION,
        type: 'invite',
        callId: calling.call.id,
        targetIds: selectedMembers(),
      });
  }),
);
element('audio-only').addEventListener('click', () =>
  run(() => (action ? media.start(action, true) : Promise.resolve())),
);
for (const id of ['reject', 'cancel', 'hangup'])
  element(id).addEventListener('click', () => media.hangup());
for (const id of ['mute', 'mini-mute'])
  element(id).addEventListener('click', () => media.toggleMute());
for (const id of ['camera', 'mini-camera'])
  element(id).addEventListener('click', () => run(() => media.toggleCamera()));
element('devices').addEventListener('click', () =>
  run(() => media.retryDevices()),
);
element('resume-audio').addEventListener('click', () =>
  run(async () => {
    await media.resumeAudio();
    render();
  }),
);
element('mini').addEventListener('click', () =>
  run(() => window.zoomtime.setMode('mini').then(applyWindow)),
);
element('restore').addEventListener('click', () =>
  run(() => window.zoomtime.restore().then(applyWindow)),
);
element('close').addEventListener('click', () => {
  if (calling.call || media.state.capturing || media.active) media.hangup();
  else run(() => window.zoomtime.close());
});
element('open-settings').addEventListener('click', openSettings);
element('update-check').addEventListener('click', () =>
  run(() => window.zoomtime.checkForUpdates()),
);
element('update-download').addEventListener('click', () =>
  run(() => window.zoomtime.downloadUpdate()),
);
element('update-install').addEventListener('click', () =>
  run(() => window.zoomtime.installUpdate()),
);
element('update-reveal').addEventListener('click', () =>
  run(() => window.zoomtime.revealUpdate()),
);
element('open-notifications').addEventListener('click', () =>
  notifications.showModal(),
);
function markUpdateNotesRead(): void {
  const state = updateState;
  if (
    state?.installedNotes &&
    state.currentVersion !== preferences.lastReadUpdate
  )
    run(async () =>
      applyWindow(await window.zoomtime.readUpdateNotes(state.currentVersion)),
    );
}
notifications.addEventListener('close', markUpdateNotesRead);
element('close-notifications').addEventListener('click', () =>
  notifications.close(),
);
element('notification-updates').addEventListener('click', () => {
  notifications.close();
  openSettings();
  element('updates-title').scrollIntoView({ block: 'start' });
  element('update-check').focus({ preventScroll: true });
});
window.zoomtime.onUpdateState(applyUpdate);
settings.addEventListener('close', () => {
  if (!settings.open) void check.stop();
});
settings.addEventListener('cancel', () => {
  void check.stop();
});
element('check-start').addEventListener('click', () => {
  void check.start(preferences.quality, preferences.speakerEchoReduction);
});
element('check-stop').addEventListener('click', () => {
  void check.stop();
});
element('check-listen').addEventListener('change', () => {
  void check.listen(element<HTMLInputElement>('check-listen').checked);
});
element('settings-close').addEventListener('click', () => {
  void check.stop();
  settings.close();
});
element('output-volume').addEventListener('input', () => {
  const value = Number(element<HTMLInputElement>('output-volume').value);
  outputVolumeDraft = value;
  videos.setOutputVolume(value);
  element('output-volume-value').textContent = `${value}%`;
});
element('output-volume').addEventListener('change', () => {
  void updatePreferences({
    outputVolume: Number(element<HTMLInputElement>('output-volume').value),
  }).finally(() => {
    outputVolumeDraft = null;
    applyPreferences();
  });
});
element('mirror').addEventListener('change', () => {
  void updatePreferences({
    mirror: element<HTMLInputElement>('mirror').checked,
  });
});
element('speaker-echo-reduction').addEventListener('change', () => {
  speakerEchoDraft = element<HTMLInputElement>(
    'speaker-echo-reduction',
  ).checked;
  void updatePreferences({ speakerEchoReduction: speakerEchoDraft }).finally(
    () => {
      speakerEchoDraft = null;
      applyPreferences();
    },
  );
});
element('normal-always-on-top').addEventListener('change', () => {
  void updatePreferences({
    normalAlwaysOnTop: element<HTMLInputElement>('normal-always-on-top')
      .checked,
  });
});
element('mini-always-on-top').addEventListener('change', () => {
  void updatePreferences({
    miniAlwaysOnTop: element<HTMLInputElement>('mini-always-on-top').checked,
  });
});
element('mini-self-setting').addEventListener('change', () => {
  void updatePreferences({
    miniSelf: element<HTMLInputElement>('mini-self-setting').checked,
  });
});
element('mini-self').addEventListener('click', () => {
  void updatePreferences({ miniSelf: !preferences.miniSelf });
});
element('quality').addEventListener('change', () => {
  void updatePreferences({
    quality: element<HTMLSelectElement>('quality').value as VideoQuality,
  });
});
element('screen-quality').addEventListener('change', () => {
  void updatePreferences({
    screenQuality: element<HTMLSelectElement>('screen-quality')
      .value as ScreenQuality,
  });
});
element('theme').addEventListener('change', () => {
  void updatePreferences({
    theme: element<HTMLSelectElement>('theme').value as ThemePreference,
  });
});
element('network-mode').addEventListener('change', () => {
  void updatePreferences({
    networkMode: element<HTMLSelectElement>('network-mode')
      .value as NetworkMode,
  });
});
for (const id of [
  'network-login',
  'onboarding-login',
  'network-settings-login',
]) {
  element(id).addEventListener('click', () =>
    run(() => window.zoomtime.openNetworkLogin()),
  );
}
for (const id of ['network-reconnect', 'onboarding-reconnect']) {
  element(id).addEventListener('click', () =>
    run(async () => {
      networkBackend = await window.zoomtime.reconnectNetworkBackend();
      render();
    }),
  );
}
element('onboarding-open-users').addEventListener('click', () =>
  run(() => window.zoomtime.openTailscaleAdmin('users')),
);
element('onboarding-open-dns').addEventListener('click', () =>
  run(() => window.zoomtime.openTailscaleAdmin('dns')),
);
element('onboarding-device-check').addEventListener('click', () => {
  openSettings();
  element('check-title').scrollIntoView({ block: 'start' });
});
element('network-settings-logout').addEventListener('click', () => {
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
      networkBackend = await window.zoomtime.logoutNetworkBackend();
      render();
    });
  })();
});
window.zoomtime.onNetworkBackendState((next) => {
  receivedNetworkEvent = true;
  networkBackend = next;
  render();
});
element('ringtone').addEventListener('change', () => {
  void updatePreferences({
    ringtone: element<HTMLInputElement>('ringtone').checked,
  });
});
element('test-ring').addEventListener('click', () =>
  run(() => window.zoomtime.testIncomingRing()),
);
element('choose-ringtone').addEventListener('click', async () => {
  show('settings-error', false);
  const choose = element<HTMLButtonElement>('choose-ringtone');
  const reset = element<HTMLButtonElement>('reset-ringtone');
  choose.disabled = true;
  reset.disabled = true;
  try {
    applyWindow(await window.zoomtime.chooseRingtone());
  } catch (cause) {
    error(cause);
    element('settings-error').textContent = uiError;
    show('settings-error', true);
  } finally {
    choose.disabled = false;
    reset.disabled = !preferences.ringtoneName;
  }
});
element('reset-ringtone').addEventListener('click', async () => {
  show('settings-error', false);
  const choose = element<HTMLButtonElement>('choose-ringtone');
  const reset = element<HTMLButtonElement>('reset-ringtone');
  choose.disabled = true;
  reset.disabled = true;
  try {
    applyWindow(await window.zoomtime.resetRingtone());
  } catch (cause) {
    error(cause);
    element('settings-error').textContent = uiError;
    show('settings-error', true);
  } finally {
    choose.disabled = false;
    reset.disabled = !preferences.ringtoneName;
  }
});
element('preview-size').addEventListener('input', () => {
  selfPreview.style.width = `${element<HTMLInputElement>('preview-size').value}%`;
});
element('preview-size').addEventListener('change', () => {
  void updatePreferences({
    previewSize: Number(element<HTMLInputElement>('preview-size').value),
  });
});
const finishPreviewResize = () => {
  if (!resizingPreview) return;
  resizingPreview = false;
  if (!selfPreview.offsetWidth || !selfPreview.parentElement?.clientWidth)
    return;
  const percent = Math.round(
    (selfPreview.offsetWidth / selfPreview.parentElement.clientWidth) * 100,
  );
  if (Math.abs(percent - preferences.previewSize) < 2) {
    selfPreview.style.width = `${preferences.previewSize}%`;
  }
};
selfPreview.addEventListener('pointerdown', () => {
  resizingPreview = true;
});
window.addEventListener('pointerup', finishPreviewResize);
window.addEventListener('pointercancel', finishPreviewResize);
window.addEventListener('blur', finishPreviewResize);
// Persist a user resize as a fraction so it scales with either window mode.
new ResizeObserver(() => {
  if (!resizingPreview || !selfPreview.offsetWidth || settingsBusy) return;
  const percent = Math.round(
    (selfPreview.offsetWidth / selfPreview.parentElement!.clientWidth) * 100,
  );
  if (
    percent < 18 ||
    percent > 45 ||
    Math.abs(percent - preferences.previewSize) < 2
  )
    return;
  clearTimeout(preferencesTimer);
  preferencesTimer = setTimeout(() => {
    void updatePreferences({ previewSize: percent });
  }, 300);
}).observe(selfPreview);
window.zoomtime.onSettings(openSettings);
document.addEventListener('keydown', (event) => {
  if (
    settings.open ||
    renameDialog.open ||
    notifications.open ||
    sharePicker.open ||
    confirmDialog.open
  )
    return;
  if (event.key === 'Escape' && element<HTMLDetailsElement>('call-menu').open) {
    event.preventDefault();
    element<HTMLDetailsElement>('call-menu').open = false;
    element<HTMLElement>('call-menu').querySelector('summary')!.focus();
    return;
  }
  if (event.key === 'Escape') {
    if (windowState?.mode === 'mini') {
      event.preventDefault();
      run(() => window.zoomtime.restore().then(applyWindow));
    } else if (windowState?.fullScreen) {
      event.preventDefault();
      run(() => window.zoomtime.setFullScreen(false).then(applyWindow));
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
  const inCall = media.active && !media.state.capturing;
  if (!inCall) return;
  const key = event.key.toLowerCase();
  if (!event.metaKey && !event.ctrlKey && !event.altKey) {
    if (key === 'm') {
      event.preventDefault();
      media.toggleMute();
    } else if (key === 'v') {
      event.preventDefault();
      run(() => media.toggleCamera());
    }
  } else if (event.metaKey && event.shiftKey && !event.altKey && key === 's') {
    const shareBtn = element<HTMLButtonElement>('share-screen');
    if (!shareBtn.hidden && !shareBtn.disabled) {
      event.preventDefault();
      shareBtn.click();
    }
  }
});
document.addEventListener('pointerdown', (event) => {
  const menu = element<HTMLDetailsElement>('call-menu');
  if (event.target instanceof Node && !menu.contains(event.target))
    menu.open = false;
});
window.addEventListener('beforeunload', () => {
  clearInterval(callDurationTimer);
  clearTimeout(toastTimer);
  void check.stop();
  media.stop();
});
window.zoomtime.onState((next) => {
  receivedWindowEvent = true;
  applyWindow(next);
});
window.zoomtime.onCallEvent((event) => {
  if (event.type === 'state') {
    receivedCallEvent = true;
    applyCalling(event.state);
  } else if (event.type === 'stop') {
    if (check.state.active || check.state.capturing)
      void check.stop(event.reason);
    media.stop(event.reason);
  } else if (event.type === 'check-stop') void check.stop(event.reason);
  else void media.handleSignal(event.message);
});
window.zoomtime.onIncomingAction((incoming) => {
  if (incoming.type === 'decline') {
    media.hangup();
    return;
  }
  const call = calling.call,
    own = call?.members.find((m) => m.id === calling.selfId);
  if (
    !call ||
    call.id !== incoming.callId ||
    !own?.invitationId ||
    own.invitationId !== incoming.invitationId
  )
    return;
  action = {
    action: 'accept',
    callId: call.id,
    invitationId: own.invitationId,
  };
  run(async () => {
    await check.stop();
    await media.start(action!, incoming.type === 'accept-audio');
  });
});
let callHistory: CallHistoryEntry[] = [];
let historyFilter: 'all' | 'missed' = 'all';

function formatCallDuration(durationMs: number): string {
  if (!durationMs || durationMs <= 0) return '—';
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

function formatTotalDuration(durationMs: number): string {
  const totalMinutes = Math.round(durationMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

const timeFormatter = new Intl.DateTimeFormat([], {
  hour: 'numeric',
  minute: '2-digit',
});
const shortDateFormatter = new Intl.DateTimeFormat([], {
  month: 'short',
  day: 'numeric',
});
const weekdayFormatter = new Intl.DateTimeFormat([], { weekday: 'narrow' });

function formatCallTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfEntry = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const dayDiff = Math.round((startOfToday - startOfEntry) / 86_400_000);
  const time = timeFormatter.format(date);
  if (dayDiff === 0) return `Today · ${time}`;
  if (dayDiff === 1) return `Yesterday · ${time}`;
  return `${shortDateFormatter.format(date)} · ${time}`;
}

function renderHistoryList(): void {
  const missedCount = callHistory.filter((e) => e.outcome === 'missed').length;
  const badge = element('history-missed-badge');
  badge.textContent = `${missedCount} missed`;
  badge.hidden = missedCount === 0;
  element('history-filter-all').setAttribute(
    'aria-pressed',
    String(historyFilter === 'all'),
  );
  element('history-filter-missed').setAttribute(
    'aria-pressed',
    String(historyFilter === 'missed'),
  );
  element<HTMLButtonElement>('history-clear').disabled =
    callHistory.length === 0;

  const visible =
    historyFilter === 'missed'
      ? callHistory.filter((e) => e.outcome === 'missed')
      : callHistory;
  const list = element('history-list');
  list.replaceChildren();
  const empty = element('history-empty');
  empty.hidden = visible.length > 0;
  empty.textContent =
    historyFilter === 'missed'
      ? 'No missed calls in the last 90 days.'
      : 'No calls recorded in the last 90 days.';

  for (const entry of visible.slice(0, 50)) {
    const row = document.createElement('div');
    row.className = 'history-item';
    row.setAttribute('role', 'listitem');

    const whoText = entry.participants.join(', ');
    const avatar = document.createElement('span');
    avatar.className = 'history-avatar';
    avatar.dataset.tone = toneFor(whoText);
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = (whoText.trim()[0] ?? '?').toUpperCase();

    const main = document.createElement('div');
    main.className = 'history-main';
    const who = document.createElement('span');
    who.className = 'history-who';
    who.textContent = whoText;
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    const pill = document.createElement('span');
    pill.className = 'history-pill';
    pill.dataset.outcome = entry.outcome;
    pill.textContent =
      entry.outcome === 'completed'
        ? entry.direction === 'incoming'
          ? 'Incoming'
          : 'Outgoing'
        : entry.outcome === 'missed'
          ? entry.direction === 'incoming'
            ? 'Missed'
            : 'No answer'
          : entry.outcome === 'declined'
            ? 'Declined'
            : 'Cancelled';
    meta.append(pill);
    main.append(who, meta);

    const right = document.createElement('div');
    right.className = 'history-right';
    const duration = document.createElement('span');
    duration.className = 'history-duration';
    duration.textContent = formatCallDuration(entry.durationMs);
    const when = document.createElement('span');
    when.className = 'history-when';
    when.textContent = formatCallTimestamp(entry.startedAt);
    right.append(duration, when);

    row.append(avatar, main, right);
    list.append(row);
  }
}

function renderHistoryInsights(): void {
  const missedCount = callHistory.filter((e) => e.outcome === 'missed').length;
  const totalDurationMs = callHistory.reduce((sum, e) => sum + e.durationMs, 0);
  setText('insight-total', String(callHistory.length));
  setText('insight-duration', formatTotalDuration(totalDurationMs));
  setText('insight-missed', String(missedCount));

  const chart = element('insight-chart');
  chart.replaceChildren();
  const now = new Date();
  const year = now.getFullYear(),
    month = now.getMonth(),
    day = now.getDate();
  const buckets = Array.from({ length: 14 }, (_, index) => {
    const startDate = new Date(year, month, day - (13 - index));
    const endDate = new Date(year, month, day - (12 - index));
    return {
      dayStart: startDate.getTime(),
      dayEnd: endDate.getTime(),
      date: startDate,
      minutes: 0,
      calls: 0,
    };
  });
  for (const entry of callHistory) {
    for (const bucket of buckets) {
      if (
        entry.startedAt >= bucket.dayStart &&
        entry.startedAt < bucket.dayEnd
      ) {
        bucket.calls += 1;
        bucket.minutes += entry.durationMs / 60_000;
        break;
      }
    }
  }
  const maxMinutes = Math.max(
    1,
    ...buckets.map((b) => Math.max(b.minutes, b.calls > 0 ? 1 : 0)),
  );
  for (let i = 0; i < buckets.length; i++) {
    const bucket = buckets[i];
    const col = document.createElement('div');
    col.className = 'chart-col';
    const track = document.createElement('div');
    track.className = 'chart-track';
    const bar = document.createElement('div');
    bar.className = 'chart-bar';
    const active = bucket.calls > 0;
    bar.dataset.active = String(active);
    const heightPct = active
      ? Math.max(
          16,
          Math.round((Math.max(bucket.minutes, 1) / maxMinutes) * 100),
        )
      : 8;
    bar.style.height = `${heightPct}%`;
    track.append(bar);
    const dayLabel = shortDateFormatter.format(bucket.date);
    const mins = Math.round(bucket.minutes);
    col.title = active
      ? `${dayLabel}: ${bucket.calls} ${bucket.calls === 1 ? 'call' : 'calls'} · ${mins}m`
      : `${dayLabel}: No calls`;
    const label = document.createElement('span');
    label.className = 'chart-day';
    label.textContent =
      i === 13 ? 'Now' : i % 3 === 0 ? weekdayFormatter.format(bucket.date) : '';
    col.append(track, label);
    chart.append(col);
  }
}

function renderHistory(): void {
  renderHistoryList();
  renderHistoryInsights();
}

function scheduleMidnightHistoryRefresh(): void {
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
  setTimeout(() => {
    renderHistory();
    scheduleMidnightHistoryRefresh();
  }, delay);
}
scheduleMidnightHistoryRefresh();

element('history-filter-all').addEventListener('click', () => {
  historyFilter = 'all';
  renderHistoryList();
});
element('history-filter-missed').addEventListener('click', () => {
  historyFilter = 'missed';
  renderHistoryList();
});
element('history-clear').addEventListener('click', () => {
  void (async () => {
    const confirmed = await confirmAction({
      title: 'Clear call history',
      message: 'Delete all local call history from the last 90 days on this Mac?',
      confirmLabel: 'Clear',
      danger: true,
    });
    if (!confirmed) return;
    run(async () => {
      callHistory = await window.zoomtime.clearCallHistory();
      renderHistory();
    });
  })();
});
window.zoomtime.onCallHistory((entries) => {
  receivedHistoryEvent = true;
  callHistory = entries;
  renderHistory();
});

diagnostics?.addEventListener('toggle', syncDiagnostics);
run(async () => {
  const [win, call, update, history, net] = await Promise.all([
    window.zoomtime.getState(),
    window.zoomtime.getCallingState(),
    window.zoomtime.getUpdateState(),
    window.zoomtime.getCallHistory(),
    window.zoomtime.getNetworkBackendState(),
  ]);
  if (!receivedHistoryEvent) callHistory = history;
  if (!receivedNetworkEvent) networkBackend = net;
  if (!receivedWindowEvent) applyWindow(win);
  if (!receivedCallEvent) applyCalling(call);
  if (!updateState) applyUpdate(update);
  renderHistory();
  render();
});
setupScreenCapture();
syncDiagnostics();
render();

element('rename-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (renamingId)
    void setup(async () => {
      await window.zoomtime.renameMember(
        renamingId!,
        element<HTMLInputElement>('rename-name').value,
      );
      renameDialog.close();
      renamingId = null;
    });
});
element('rename-cancel').addEventListener('click', () => renameDialog.close());
renameDialog.addEventListener('close', () => {
  if (!renameDialog.open) renamingId = null;
});
