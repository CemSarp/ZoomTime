import {
  app, autoUpdater, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, Menu,
  nativeTheme, powerMonitor, protocol, safeStorage, screen, session, shell, systemPreferences,
  type IpcMainInvokeEvent,
} from 'electron';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { WindowState } from './bridge.ts';
import { CallHistoryTracker, pruneCallHistory, readCallHistory, writeCallHistory, type CallHistoryEntry } from './call-history.ts';
import { CallingService } from './calling-service.ts';
import type { NetworkBackendStatus } from './calling-state.ts';
import { EmbeddedTailscale } from './embedded-tailscale.ts';
import type { IncomingWidgetData } from './incoming-preload.ts';
import { requireAppleSilicon } from './platform.ts';
import { decodePreferences } from './preferences.ts';
import { parseClientMessage, parseInvitation } from './protocol.ts';
import { clearCustomRingtone, installCustomRingtone, resolveRingtoneFile, RINGTONE_EXTENSIONS, RingtonePlayer } from './ringtone.ts';
import { captureSelection, ScreenCapture } from './screen-capture.ts';
import { desktopSourceToSelection } from './screen-source.ts';
import {
  allowCallDisplay, allowCallMedia, assetPath, CALL_PERMISSIONS_POLICY, CONTENT_SECURITY_POLICY,
  isDisplayMediaRequest, isTrustedIpc, isWindowMode, PROBE_PERMISSIONS_POLICY, WIDGET_CONTENT_SECURITY_POLICY,
} from './security.ts';
import { readSettings, writeSettings } from './settings.ts';
import { launchStreamingBrowser } from './streaming-browser.ts';
import { connectTailscale, repairTailscaleHost, setupTailscaleHost } from './tailscale.ts';
import { NativeUpdates, nativeUpdateOutcome, prepareNativeSession } from './updater/controller.ts';
import { releaseNotes } from './updater/feed.ts';
import { loadSigningPolicy } from './updater/verify.ts';
import { changeFullScreen, clampBounds, defaultBounds, leaveFullScreen, type WindowMode } from './window-state.ts';

const exec = promisify(execFile);
protocol.registerSchemesAsPrivileged([{ scheme: 'zoomtime', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

let restoreWindow: (() => void) | null = null;
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => restoreWindow?.());
  app.whenReady().then(createWindow).catch(() => {
    dialog.showErrorBox('ZoomTime could not open', 'Please restart the app. No camera or microphone was started.');
    app.quit();
  });
}
app.on('window-all-closed', () => app.quit());
app.on('activate', () => restoreWindow?.());

const nameTone = (text: string) => {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return Math.abs(h) % 5;
};

async function createWindow(): Promise<void> {
  try { requireAppleSilicon(process.arch); } catch {
    dialog.showErrorBox('Apple Silicon required', 'This version requires an Apple Silicon Mac running the native arm64 app. Intel Macs and Rosetta are no longer supported.');
    app.quit(); return;
  }
  if (process.platform !== 'darwin' || Number(release().split('.')[0]) < 23) {
    dialog.showErrorBox('macOS 14 or newer required', 'This private prototype supports MacBooks running macOS Sonoma 14 or newer.');
    app.quit(); return;
  }

  // Packaged zoomtime:// static asset handler (cached in memory after first read)
  if (app.isPackaged) {
    const assetCache = new Map<string, Uint8Array>(), root = join(app.getAppPath(), '.webpack', 'renderer');
    protocol.handle('zoomtime', (request) => {
      const rel = assetPath(request.url);
      if (!rel) return new Response('Not found', { status: 404 });
      try {
        let bytes = assetCache.get(rel);
        if (!bytes) { bytes = new Uint8Array(readFileSync(join(root, rel))); assetCache.set(rel, bytes); }
        const mime = rel.endsWith('.html') ? 'text/html' : rel.endsWith('.css') ? 'text/css' : 'text/javascript';
        const isWidget = rel.startsWith('incoming_widget/');
        return new Response(new Uint8Array(bytes), {
          headers: {
            'Content-Type': `${mime}; charset=utf-8`,
            'Content-Security-Policy': isWidget ? WIDGET_CONTENT_SECURITY_POLICY : CONTENT_SECURITY_POLICY,
            'Permissions-Policy': isWidget ? PROBE_PERMISSIONS_POLICY : CALL_PERMISSIONS_POLICY,
          },
        });
      } catch { return new Response('Not found', { status: 404 }); }
    });
  }

  const userData = app.getPath('userData');
  const entry = app.isPackaged ? 'zoomtime://app/main_window/index.html' : MAIN_WINDOW_WEBPACK_ENTRY;
  const widgetEntry = app.isPackaged ? 'zoomtime://app/incoming_widget/index.html' : INCOMING_WIDGET_WEBPACK_ENTRY;
  const settingsFile = join(userData, 'window-bounds.json');
  const loaded = readSettings(settingsFile), remembered = loaded.bounds;
  let preferences = loaded.preferences, preferencesError = loaded.error;
  let mode: WindowMode = 'normal', switching = false, appliedAllWorkspaces = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined, resizePublishTimer: ReturnType<typeof setTimeout> | undefined;

  const areas = () => {
    const primary = screen.getPrimaryDisplay();
    return [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => d.workArea);
  };
  const initialBounds = clampBounds(remembered.normal ?? defaultBounds('normal', screen.getPrimaryDisplay().workArea), areas(), 'normal');
  nativeTheme.themeSource = preferences.theme;
  const windowBg = () => (nativeTheme.shouldUseDarkColors ? '#141318' : '#faf8f4');

  // Keep a standard NSWindow (not type: 'panel') so always-on-top off stays off full-screen Spaces.
  const window = new BrowserWindow({
    ...initialBounds, minWidth: 640, minHeight: 420, show: false, title: 'ZoomTime',
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 }, backgroundColor: windowBg(),
    fullscreenable: true, autoHideMenuBar: true,
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY, nodeIntegration: false, contextIsolation: true,
      sandbox: true, webSecurity: true, webviewTag: false, backgroundThrottling: true, devTools: !app.isPackaged,
    },
  });

  const applyAlwaysOnTop = () => {
    const onTop = mode === 'mini' ? preferences.miniAlwaysOnTop : preferences.normalAlwaysOnTop;
    window.setAlwaysOnTop(onTop, onTop ? 'floating' : 'normal');
    if (!window.isFullScreen() && (onTop !== appliedAllWorkspaces || window.isVisibleOnAllWorkspaces() !== onTop)) {
      window.setVisibleOnAllWorkspaces(onTop, { visibleOnFullScreen: onTop });
      appliedAllWorkspaces = onTop;
    }
  };
  applyAlwaysOnTop();
  remembered.normal ??= initialBounds;

  const state = (): WindowState => ({
    mode, bounds: window.getBounds(), preferencesError, preferences,
    fullScreen: window.isFullScreen(), minimized: window.isMinimized(), alwaysOnTop: window.isAlwaysOnTop(),
  });
  const send = (channel: string, ...args: unknown[]) => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, ...args);
  };
  const publish = () => send('window:state', state());
  const save = () => {
    clearTimeout(saveTimer);
    const failed = !writeSettings(settingsFile, remembered, preferences);
    if (preferencesError !== failed) { preferencesError = failed; publish(); }
  };
  const captureBounds = (broadcast: boolean) => {
    if (switching || window.isDestroyed() || window.isFullScreen() || window.isMaximized() || window.isMinimized()) return;
    remembered[mode] = window.getBounds();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 250);
    if (broadcast && !resizePublishTimer) resizePublishTimer = setTimeout(() => { resizePublishTimer = undefined; publish(); }, 100);
  };

  let windowQueue: Promise<unknown> = Promise.resolve();
  const queueWindow = <T>(op: () => Promise<T>): Promise<T> => {
    const res = windowQueue.then(op);
    windowQueue = res.catch(() => {});
    return res;
  };
  const windowError = () => dialog.showErrorBox('Window could not change', 'Use Control–Command–F to leave full screen, then retry.');
  const setMode = async (next: WindowMode): Promise<WindowState> => {
    if (next === mode) return state();
    if (next === 'mini') { calling.endDeviceCheck('Device check stopped for mini mode.'); void screenCapture.stop(); }
    if (!window.isFullScreen() && !window.isMaximized()) remembered[mode] = window.getBounds();
    switching = true;
    try {
      await leaveFullScreen(window);
      if (window.isMaximized()) window.unmaximize();
      const display = screen.getDisplayMatching(window.getBounds());
      mode = next;
      window.setMinimumSize(mode === 'mini' ? 160 : 640, mode === 'mini' ? 90 : 420);
      window.setWindowButtonVisibility(mode === 'normal');
      window.setFullScreenable(mode === 'normal');
      window.setBounds(clampBounds(remembered[mode] ?? defaultBounds(mode, display.workArea), areas(), mode));
      applyAlwaysOnTop();
      remembered[mode] = window.getBounds();
      save(); publish();
      return state();
    } finally { switching = false; }
  };
  const restore = async () => {
    await leaveFullScreen(window);
    await setMode('normal');
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
    return state();
  };
  const minimize = async () => { await leaveFullScreen(window); window.minimize(); };
  restoreWindow = () => { if (!window.isDestroyed()) void queueWindow(restore).catch(windowError); };

  // Trusted IPC registration helpers
  const authorize = (event: IpcMainInvokeEvent, target: BrowserWindow | null, expectedUrl: string, label: string) => {
    if (!target || target.isDestroyed() || event.sender !== target.webContents ||
      !isTrustedIpc(event.senderFrame?.url ?? '', expectedUrl, event.senderFrame === target.webContents.mainFrame))
      throw new Error(`Unauthorized ${label} request`);
  };
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => { authorize(event, window, entry, 'window'); return fn(...args); });
  };
  const handleWidget = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => { authorize(event, widgetWindow, widgetEntry, 'incoming-widget'); return fn(...args); });
  };

  // Ringtone & strictly stateless, zero-media notch-style incoming call widget
  const defaultRingtone = app.isPackaged ? join(process.resourcesPath, 'ringtone.mp3') : join(app.getAppPath(), 'build', 'ringtone.mp3');
  const ringtoneDir = join(userData, 'custom-ringtone');
  const resolvedRingtone = resolveRingtoneFile(defaultRingtone, ringtoneDir);
  if (!resolvedRingtone.custom && preferences.ringtoneName) { preferences = { ...preferences, ringtoneName: null }; save(); }
  const ringtone = new RingtonePlayer(resolvedRingtone.file);

  interface ActiveIncoming { callId: string; invitationId: string; callerName: string; subtitle: string; tone: number; preview: boolean; }
  let widgetWindow: BrowserWindow | null = null, widgetReady: Promise<void> | null = null;
  let activeIncoming: ActiveIncoming | null = null, bounceId = -1;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  const notchHeight = () => { const d = screen.getPrimaryDisplay(); const h = d.workArea.y - d.bounds.y; return h >= 32 ? h : 0; };
  const positionWidget = (w: BrowserWindow) => {
    const d = screen.getPrimaryDisplay(), nh = notchHeight(), notched = nh > 0;
    const width = 432, height = notched ? nh + 132 : 144;
    w.setBounds({ x: Math.round(d.bounds.x + (d.bounds.width - width) / 2), y: notched ? d.bounds.y : d.workArea.y + 6, width, height });
  };
  const ensureWidget = async (): Promise<BrowserWindow> => {
    if (widgetWindow && !widgetWindow.isDestroyed()) { await widgetReady; return widgetWindow; }
    const w = new BrowserWindow({
      width: 432, height: 170, show: false, frame: false, transparent: true,
      hasShadow: false, roundedCorners: false, enableLargerThanScreen: true,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, type: 'panel', backgroundColor: '#00000000',
      webPreferences: { preload: INCOMING_WIDGET_PRELOAD_WEBPACK_ENTRY, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, webviewTag: false, devTools: false },
    });
    w.setAlwaysOnTop(true, 'screen-saver');
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.on('will-attach-webview', (e) => e.preventDefault());
    widgetWindow = w;
    widgetReady = w.loadURL(widgetEntry).catch((err) => {
      if (widgetWindow === w) { widgetWindow = null; widgetReady = null; }
      if (!w.isDestroyed()) w.destroy();
      throw err;
    });
    await widgetReady;
    return w;
  };
  const sendWidgetData = () => {
    if (!activeIncoming || !widgetWindow || widgetWindow.isDestroyed() || widgetWindow.webContents.isDestroyed()) return;
    const nh = notchHeight();
    const payload: IncomingWidgetData = {
      callerName: activeIncoming.callerName, subtitle: activeIncoming.subtitle, tone: activeIncoming.tone,
      muted: ringtone.isMuted || !preferences.ringtone, notched: nh > 0, notchHeight: nh, preview: activeIncoming.preview,
    };
    widgetWindow.webContents.send('incoming:data', payload);
  };
  const dismissIncoming = () => {
    clearTimeout(previewTimer); previewTimer = undefined; activeIncoming = null; ringtone.stop();
    if (bounceId >= 0) { app.dock?.cancelBounce(bounceId); bounceId = -1; }
    if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.hide();
  };
  const showIncoming = (info: ActiveIncoming) => {
    const same = activeIncoming && !activeIncoming.preview && !info.preview && activeIncoming.invitationId === info.invitationId;
    activeIncoming = info;
    if (!same) {
      clearTimeout(previewTimer); previewTimer = undefined;
      if (preferences.ringtone) ringtone.start({ loop: !info.preview, volume: Math.max(0.15, preferences.outputVolume / 100) });
      if (!info.preview && bounceId < 0) bounceId = app.dock?.bounce('informational') ?? -1;
    }
    if (info.preview) previewTimer = setTimeout(() => { if (activeIncoming?.preview) dismissIncoming(); }, 6000);
    void ensureWidget().then((w) => {
      if (!activeIncoming || activeIncoming.invitationId !== info.invitationId || w.isDestroyed()) return;
      positionWidget(w); sendWidgetData(); w.showInactive();
    }).catch(() => {});
  };

  // Call history (local-only, 90-day retention)
  const historyFile = join(userData, 'call-history.json');
  let callHistory = readCallHistory(historyFile);
  const historyTracker = new CallHistoryTracker();
  const recordHistory = (entry: CallHistoryEntry | null) => {
    if (!entry) return;
    callHistory = pruneCallHistory([entry, ...callHistory]);
    writeCallHistory(historyFile, callHistory);
    send('history:update', callHistory);
  };

  // Embedded Tailscale sidecar & calling coordinator
  let prevEmbeddedStatus: NetworkBackendStatus = 'disabled';
  let calling: CallingService;
  const syncBackgroundThrottling = () => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.setBackgroundThrottling(!calling.localInUse);
  };
  const syncHostListener = () => {
    if (preferences.networkMode !== 'embedded' || !calling) return;
    const net = embeddedTailscale.state;
    if (calling.state.role === 'host' && calling.localPort) {
      if (net.status === 'running' && net.certAvailable && !net.hostListening) embeddedTailscale.enableHostListener(calling.localPort);
    } else if (net.hostListening) embeddedTailscale.disableHostListener();
  };
  const helperPath = (name: string) => app.isPackaged ? join(process.resourcesPath, name) : join(app.getAppPath(), 'out', 'native', process.arch, name);
  const embeddedTailscale = new EmbeddedTailscale(helperPath('ZoomTimeNet'), join(userData, 'tsnet-state'), (netState) => {
    const becameRunning = prevEmbeddedStatus !== 'running' && netState.status === 'running';
    prevEmbeddedStatus = netState.status;
    syncHostListener();
    if (calling && preferences.networkMode === 'embedded') {
      calling.setPaused(netState.status === 'needs-login' || netState.status === 'stopped');
      if (becameRunning && calling.state.role === 'guest' && calling.state.network.state !== 'online') calling.reconnectNow();
    }
    send('network:state', netState);
  });
  calling = new CallingService(
    join(userData, 'pairing.bin'), safeStorage,
    (event) => {
      syncBackgroundThrottling();
      if (event.type === 'state') {
        syncHostListener();
        recordHistory(historyTracker.observe(event.state));
        const call = event.state.call, own = call?.members.find((m) => m.id === event.state.selfId);
        if (callSources && callSources.callId !== call?.id) callSources = null;
        if (selectedScreen && selectedScreen.callId !== call?.id) selectedScreen = null;
        if (!call && screenCapture.callInUse) void screenCapture.stopCallCapture();
        if (call && own?.status === 'invited' && own.invitationId) {
          const caller = event.state.members.find((m) => m.id === call.callerId);
          const joinedCount = call.members.filter((m) => m.status === 'joined').length;
          showIncoming({
            callId: call.id, invitationId: own.invitationId, callerName: caller?.name ?? 'Private call',
            subtitle: joinedCount > 1 ? `Incoming group call · ${joinedCount} in call` : 'Incoming call',
            tone: nameTone(call.callerId), preview: false,
          });
        } else if (activeIncoming && !activeIncoming.preview) dismissIncoming();
      } else if (event.type === 'stop') {
        callSources = null; selectedScreen = null;
        if (screenCapture.callInUse) void screenCapture.stopCallCapture();
        if (activeIncoming && !activeIncoming.preview) dismissIncoming();
      }
      send('call:event', event);
    },
    47831,
    () => (preferences.networkMode === 'embedded' ? (host, port) => embeddedTailscale.createSignalingSocket(host, port) : undefined),
  );

  // Native updater & local screen capture helper
  const nativeUpdateRoot = join(userData, 'updates');
  const bundledNotes = () => {
    const file = join(process.resourcesPath, `v${app.getVersion()}.md`);
    try { if (app.isPackaged && statSync(file).size <= 32_768) return releaseNotes(readFileSync(file, 'utf8')); } catch { /* Fall back to GitHub notes. */ }
  };
  const updates = new NativeUpdates(
    app.getVersion(), process.arch, autoUpdater,
    (selected, progress) => {
      if (!app.isPackaged) throw new Error('Update from the packaged app in Applications.');
      return prepareNativeSession({
        executable: process.execPath, current: app.getVersion(), selected,
        policy: loadSigningPolicy(join(process.resourcesPath, 'signing-policy.json')),
        root: nativeUpdateRoot, home: homedir(), progress,
      });
    },
    (s) => send('updates:state', s), undefined, bundledNotes(),
  );
  const nativeOutcomePromise = nativeUpdateOutcome(nativeUpdateRoot, app.getVersion());
  app.once('will-quit', () => { void updates.dispose(); });

  const screenCapture = new ScreenCapture(
    helperPath('ZoomTimeCapture'),
    join(userData, 'captures'),
    (s) => send('screen:state', s),
    (s) => send('screen:call-state', s),
  );
  interface CallSourceEntry {
    id: string;
    name: string;
    desktopSource?: Electron.DesktopCapturerSource;
    fullScreen?: boolean;
    thumbnail?: { width: number; height: number; rgba: Uint8Array };
  }
  let callSources: { callId: string; entries: CallSourceEntry[] } | null = null;
  let selectedScreen: { callId: string; source: CallSourceEntry; expiresAt: number } | null = null;
  let activeCallSelection: import('./screen-capture.ts').CaptureSelection | null = null;
  const zoomTimePids = () => [...new Set([process.pid, ...app.getAppMetrics().map((m) => m.pid)])];
  const requireScreenCall = (callId: string) => {
    calling.authorizeCapture({ action: 'screen', callId });
    if (screenCapture.inUse) throw new Error('Stop the local screen capture in Settings before sharing.');
  };
  const displayAllowed = () => {
    if (!selectedScreen || selectedScreen.expiresAt < Date.now()) return false;
    try { requireScreenCall(selectedScreen.callId); return true; } catch { return false; }
  };

  // Setup lock & Tailscale helpers
  let setupPending = false;
  const assertNotInstalling = () => { if (updates.state.status === 'installing') throw new Error('Wait for the update to finish.'); };
  const withSetupLock = async <T>(fn: () => Promise<T>, busyMsg = 'Wait for host setup to finish.'): Promise<T> => {
    if (setupPending) throw new Error(busyMsg);
    setupPending = true;
    try { return await fn(); } finally { setupPending = false; }
  };
  const tailscaleCommand = async (args: string[]): Promise<string> => {
    const cli = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'].find(existsSync);
    if (!cli) throw new Error('Install Tailscale in Applications, then retry. Both Macs need Tailscale.');
    try { return (await exec(cli, args, { timeout: 20_000, maxBuffer: 1_048_576, encoding: 'utf8' })).stdout; }
    catch { throw new Error('Tailscale could not complete setup. Open Tailscale, connect and sign in, then retry. Check HTTPS certificates are enabled if hosting.'); }
  };
  const openAndConnectTailscale = async (requireCli = true): Promise<void> => {
    const appPath = '/Applications/Tailscale.app';
    if (!existsSync(appPath)) throw new Error('Install Tailscale in Applications first. Sign in with your own account on each Mac.');
    if (await shell.openPath(appPath)) throw new Error('Tailscale could not open. Open it from Applications and retry.');
    await connectTailscale(tailscaleCommand, requireCli);
  };
  const requireEmbeddedReady = async (opts: { hostPort?: number; requireCert?: boolean; openLogin?: boolean; loginMessage: string; certMessage?: string }): Promise<string | null> => {
    await embeddedTailscale.start(opts.hostPort ?? 0);
    const net = await embeddedTailscale.waitUntilSettled(25_000);
    if (net.status === 'needs-login') {
      if (opts.openLogin && net.hasAuthUrl) await embeddedTailscale.openAuthUrl((u) => shell.openExternal(u)).catch(() => {});
      throw new Error(opts.loginMessage);
    }
    if (net.status !== 'running') throw new Error(net.message);
    if (opts.requireCert) {
      if (!net.certAvailable) throw new Error(opts.certMessage ?? 'Enable HTTPS certificates in your Tailscale admin DNS settings, then retry.');
      const ready = embeddedTailscale.readyEndpoint;
      if (!ready) throw new Error('Built-in Tailscale has no valid private hostname. Enable MagicDNS in your tailnet and retry.');
      return ready;
    }
    return embeddedTailscale.readyEndpoint;
  };

  // Widget IPC handlers
  handleWidget('incoming:accept', (audioOnly) => {
    const cur = activeIncoming; dismissIncoming();
    if (!cur || cur.preview) return;
    if (!window.isDestroyed() && (!window.isVisible() || window.isMinimized())) void queueWindow(restore).catch(() => {});
    else if (!window.isDestroyed()) window.show();
    send('incoming:action', { type: audioOnly === true ? 'accept-audio' : 'accept', callId: cur.callId, invitationId: cur.invitationId });
  });
  handleWidget('incoming:decline', () => {
    const cur = activeIncoming; dismissIncoming();
    if (!cur || cur.preview) return;
    historyTracker.markDeclined(cur.callId);
    send('incoming:action', { type: 'decline', callId: cur.callId, invitationId: cur.invitationId });
  });
  handleWidget('incoming:mute', () => { if (preferences.ringtone) { ringtone.setMuted(!ringtone.isMuted); sendWidgetData(); } });
  handleWidget('incoming:open', () => restoreWindow?.());

  // Main renderer IPC handlers
  handle('incoming:test', () => {
    if (activeIncoming && !activeIncoming.preview) return;
    showIncoming({ callId: 'preview', invitationId: `preview-${Date.now()}`, callerName: 'Alex', subtitle: 'Incoming call · Preview', tone: 0, preview: true });
  });
  handle('ringtone:choose', async () => {
    const picked = await dialog.showOpenDialog(window, { title: 'Choose ringtone', buttonLabel: 'Use ringtone', properties: ['openFile'], filters: [{ name: 'Audio files', extensions: [...RINGTONE_EXTENSIONS] }] });
    if (picked.canceled || !picked.filePaths.length) return state();
    const installed = await installCustomRingtone(picked.filePaths[0], ringtoneDir);
    ringtone.setFile(installed.file);
    preferences = { ...preferences, ringtoneName: installed.name };
    save(); publish(); return state();
  });
  handle('ringtone:reset', async () => {
    await clearCustomRingtone(ringtoneDir);
    ringtone.setFile(defaultRingtone);
    preferences = { ...preferences, ringtoneName: null };
    save(); publish(); return state();
  });
  handle('history:list', () => {
    const pruned = pruneCallHistory(callHistory);
    if (pruned.length !== callHistory.length) { callHistory = pruned; writeCallHistory(historyFile, callHistory); }
    return callHistory;
  });
  handle('history:clear', () => { callHistory = []; writeCallHistory(historyFile, callHistory); send('history:update', callHistory); return callHistory; });

  handle('screen:call-sources', async (callId) => {
    if (typeof callId !== 'string') throw new Error('Invalid screen share request.');
    requireScreenCall(callId);
    const perm = systemPreferences.getMediaAccessStatus('screen');
    if (perm === 'denied' || perm === 'restricted') throw new Error('Allow ZoomTime in System Settings → Privacy & Security → Screen Recording, then reopen the app.');
    callSources = null; selectedScreen = null;
    const [desktopEntries, nativeSources] = await Promise.all([
      desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 224, height: 126 } }),
      screenCapture.inUse ? Promise.resolve(null) : screenCapture.discover(false).catch(() => null),
    ]);
    if (window.isDestroyed()) throw new Error('Window closed.');
    requireScreenCall(callId);
    const entries: CallSourceEntry[] = [];
    const seenWindowIds = new Set<number>();
    const fullScreenById = new Map<number, boolean>();
    if (nativeSources) {
      for (const w of nativeSources.windows) {
        if (w.fullScreen) fullScreenById.set(w.id, true);
      }
    }
    let thumbCount = 0;
    const extractThumbnail = (img: Electron.NativeImage): { width: number; height: number; rgba: Uint8Array } | undefined => {
      if (thumbCount >= 24 || img.isEmpty()) return undefined;
      const sz = img.getSize();
      if (sz.width < 2 || sz.height < 2) return undefined;
      const bgra = img.toBitmap();
      if (bgra.length < sz.width * sz.height * 4) return undefined;
      const rgba = new Uint8Array(sz.width * sz.height * 4);
      for (let i = 0; i < rgba.length; i += 4) {
        rgba[i] = bgra[i + 2];
        rgba[i + 1] = bgra[i + 1];
        rgba[i + 2] = bgra[i];
        rgba[i + 3] = bgra[i + 3];
      }
      thumbCount += 1;
      return { width: sz.width, height: sz.height, rgba };
    };
    for (const e of desktopEntries) {
      if (e.name.toLowerCase().includes('facetime')) continue;
      const parsed = desktopSourceToSelection(e.id);
      if (parsed?.kind === 'window') seenWindowIds.add(parsed.ids[0]);
      const isFs = parsed?.kind === 'window' && fullScreenById.get(parsed.ids[0]) === true;
      const thumbnail = extractThumbnail(e.thumbnail);
      entries.push({
        id: e.id,
        name: isFs && !e.name.includes('(Full Screen)') ? `${e.name} (Full Screen)` : e.name,
        desktopSource: e,
        ...(isFs ? { fullScreen: true } : {}),
        ...(thumbnail ? { thumbnail } : {}),
      });
    }
    // Append macOS Full-Screen / other-Space windows discovered by ScreenCaptureKit that
    // Chromium's desktopCapturer omits because they live on separate macOS Spaces.
    if (nativeSources) {
      for (const w of nativeSources.windows) {
        if (seenWindowIds.has(w.id)) continue;
        const appLabel = w.application || 'Application';
        const title = w.title || appLabel;
        if (appLabel.toLowerCase().includes('facetime') || title.toLowerCase().includes('facetime')) continue;
        const label = title.toLowerCase().includes(appLabel.toLowerCase()) ? title : `${appLabel} — ${title}`;
        entries.push({
          id: `window:${w.id}:0`,
          name: w.fullScreen ? `${label} (Full Screen)` : label,
          fullScreen: Boolean(w.fullScreen || !w.onScreen),
        });
      }
    }
    const bounded = entries.slice(0, 250);
    callSources = { callId, entries: bounded };
    return bounded.map(({ id, name, fullScreen, thumbnail }) => ({
      id,
      name,
      ...(fullScreen ? { fullScreen } : {}),
      ...(thumbnail ? { thumbnail } : {}),
    }));
  });
  handle('screen:call-source', (callId, id) => {
    if (typeof callId !== 'string' || typeof id !== 'string' || callSources?.callId !== callId) throw new Error('Choose a screen or window again.');
    requireScreenCall(callId);
    const source = callSources.entries.find((e) => e.id === id);
    if (!source) throw new Error('The selected screen or window is unavailable.');
    selectedScreen = { callId, source, expiresAt: Date.now() + 5000 };
  });
  handle('screen:state', () => screenCapture.state);
  handle('screen:settings', () => screenCapture.openPermissionSettings(() => shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')));
  handle('screen:audio-settings', async () => {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture').catch(() =>
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'),
    );
  });
  handle('screen:reset-permission', async () => {
    if (calling.localInUse) throw new Error('Finish the call or device check before resetting Screen Recording.');
    assertNotInstalling();
    await screenCapture.resetPermission();
  });
  handle('screen:discover', async (request) => {
    if (typeof request !== 'boolean') throw new Error('Invalid permission request.');
    assertNotInstalling();
    return screenCapture.discover(request);
  });
  handle('screen:start', async (selection) => {
    if (calling.localInUse) throw new Error('Finish the call or device check before starting local screen capture.');
    assertNotInstalling();
    await screenCapture.start(selection);
  });
  handle('screen:stop', () => screenCapture.stop());
  handle('screen:reveal', () => { shell.showItemInFolder(screenCapture.outputPath()); });
  handle('screen:call-start', async (selection) => {
    assertNotInstalling();
    const validated = captureSelection(selection);
    if (!displayAllowed() || !selectedScreen)
      throw new Error('Choose a screen or window in an active call before sharing.');
    const expected = desktopSourceToSelection(selectedScreen.source.id);
    if (!expected || expected.kind !== validated.kind || validated.ids.length !== 1 || validated.ids[0] !== expected.ids[0])
      throw new Error('The selected screen or window does not match your share choice.');
    selectedScreen = null;
    // Always pass ZoomTime PIDs so Stealth display capture excludes ZoomTime's floating Mini
    // window (zero hall-of-mirrors) AND CoreAudio Process Tap excludes ZoomTime voices.
    const excludePids = zoomTimePids();
    activeCallSelection = validated;
    await screenCapture.startCallCapture(
      validated,
      (frame, keyframe) => {
        send('screen:frame', frame, keyframe);
      },
      {
        onAudio: (chunk) => send('screen:audio', chunk),
        excludePids,
      },
    );
  });
  handle('screen:call-update', async (value) => {
    assertNotInstalling();
    if (!value || typeof value !== 'object') throw new Error('Invalid live share update.');
    const update = value as Record<string, unknown>;
    if (!screenCapture.callVideoActive) return;
    if (typeof update.audio === 'boolean') {
      if (activeCallSelection) activeCallSelection = { ...activeCallSelection, audio: update.audio };
      screenCapture.setCallCaptureAudio(update.audio, zoomTimePids());
    }
    if (typeof update.showCursor === 'boolean') {
      if (activeCallSelection) activeCallSelection = { ...activeCallSelection, showCursor: update.showCursor };
      screenCapture.setCallCaptureCursor(update.showCursor);
    }
    if (
      update.quality === '480p' ||
      update.quality === '720p' ||
      update.quality === '1080p' ||
      update.quality === '1440p'
    ) {
      if (activeCallSelection && activeCallSelection.quality !== update.quality) {
        activeCallSelection = { ...activeCallSelection, quality: update.quality };
        await screenCapture.startCallCapture(
          activeCallSelection,
          (frame, keyframe) => {
            send('screen:frame', frame, keyframe);
          },
          {
            onAudio: (chunk) => send('screen:audio', chunk),
            excludePids: zoomTimePids(),
          },
        );
      }
    }
  });
  handle('screen:call-audio-start', async () => {
    assertNotInstalling();
    const callId = calling.state.call?.id;
    if (!callId) return { active: false, message: 'Join a call before sharing audio.' };
    requireScreenCall(callId);
    return screenCapture.startAudioOnlyCapture((chunk) => send('screen:audio', chunk), zoomTimePids());
  });
  handle('screen:call-audio-stop', () => screenCapture.stopAudioOnlyCapture());
  handle('screen:call-stop', () => {
    activeCallSelection = null;
    return screenCapture.stopCallCapture();
  });

  handle('updates:state', () => updates.state);
  handle('updates:read-notes', (version) => {
    if (version !== updates.state.currentVersion || !updates.state.installedNotes) throw new Error('No release notes are available for this version.');
    preferences = { ...preferences, lastReadUpdate: version as string };
    save(); return state();
  });
  handle('updates:check', () => updates.check());
  handle('updates:download', () => updates.download());
  handle('updates:install', () => updates.install(() => {
    if (!app.isPackaged || calling.inUse || screenCapture.inUse || screenCapture.callInUse) throw new Error('End all calls, device checks and screen capture before restarting.');
  }));
  handle('updates:reveal', async () => { shell.showItemInFolder(await updates.verifiedPath()); });

  handle('network:state', () => embeddedTailscale.state);
  handle('network:open-login', () => embeddedTailscale.openAuthUrl((url) => shell.openExternal(url)));
  handle('network:open-admin', async (page) => {
    if (page !== 'dns' && page !== 'users') throw new Error('Unsupported Tailscale admin page.');
    await shell.openExternal(page === 'dns' ? 'https://login.tailscale.com/admin/dns' : 'https://login.tailscale.com/admin/users');
  });
  handle('network:connect', () => withSetupLock(async () => {
    if (preferences.networkMode === 'embedded') {
      await embeddedTailscale.start(calling.state.role === 'host' ? (calling.localPort ?? 47831) : 0);
      return embeddedTailscale.state;
    }
    await openAndConnectTailscale(calling.state.role === 'host');
    if (calling.state.role && !calling.inUse) await calling.retry();
    return embeddedTailscale.state;
  }, 'Wait for network setup to finish.'));
  handle('network:logout', () => withSetupLock(async () => {
    if (calling.inUse) throw new Error('End all calls, hosted calls and device checks before signing out of built-in Tailscale.');
    await embeddedTailscale.logout();
    return embeddedTailscale.state;
  }, 'Wait for network setup to finish.'));
  handle('network:ice-config', () => (preferences.networkMode !== 'embedded' ? { mode: 'system' } : embeddedTailscale.getIceConfig()));

  // DRM workaround: a software-composited second browser instance whose video frames the
  // WindowServer compositor does not blank, so shared capture shows real protected video.
  handle('browser:launch-streaming', (target) => launchStreamingBrowser(userData, target === 'safari' ? 'safari' : 'auto'));

  handle('preferences:set', async (value) => {
    const decoded = decodePreferences(value);
    const rec = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
    const decRec = decoded as unknown as Record<string, unknown>;
    const providedKeys = rec ? Object.keys(rec).filter((k) => rec[k] !== undefined) : [];
    const decodedKeys = Object.keys(decRec).filter((k) => decRec[k] !== undefined);
    if (!rec || providedKeys.length !== decodedKeys.length || decodedKeys.some((k) => rec[k] !== decRec[k])) throw new Error('Invalid preferences.');
    const netChanged = decoded.networkMode !== preferences.networkMode;
    if (netChanged && setupPending) throw new Error('Wait for network setup to finish.');
    if (netChanged && calling.inUse) throw new Error('End all calls, hosted calls and device checks before switching network mode.');
    const { lastReadUpdate, ringtoneName } = preferences;
    preferences = { ...decoded, ringtoneName, lastReadUpdate };
    if (lastReadUpdate === undefined) delete preferences.lastReadUpdate;
    nativeTheme.themeSource = preferences.theme;
    window.setBackgroundColor(windowBg());
    applyAlwaysOnTop(); save(); publish();
    if (netChanged) {
      await withSetupLock(async () => {
        if (preferences.networkMode === 'embedded') await embeddedTailscale.start(calling.state.role === 'host' ? (calling.localPort ?? 47831) : 0);
        else { calling.setPaused(false); await embeddedTailscale.stop(); embeddedTailscale.setSystemMode(); }
        if (calling.state.role && !calling.inUse) await calling.retry();
      }, 'Wait for network setup to finish.');
    }
    return state();
  });

  handle('call:state', () => calling.state);
  handle('pairing:auto-host', async () => {
    if (setupPending || calling.state.role || calling.state.error) throw new Error('Reset existing pairing before setting up a host.');
    await withSetupLock(async () => {
      const endpoint = preferences.networkMode === 'embedded'
        ? (await requireEmbeddedReady({ hostPort: 47831, requireCert: true, openLogin: true, loginMessage: 'Finish signing in to Tailscale in your browser, then press Host on this Mac again.', certMessage: 'Enable HTTPS certificates in your Tailscale admin DNS settings, then press Host again.' }))!
        : (await openAndConnectTailscale(), await setupTailscaleHost(tailscaleCommand));
      if (window.isDestroyed()) return;
      await calling.createHost(endpoint);
      syncHostListener();
    });
  });
  handle('pairing:host', async (endpoint) => { if (setupPending) throw new Error('Wait for host setup to finish.'); await calling.createHost(endpoint); });
  handle('pairing:copy', (id) => clipboard.writeText(calling.invitation(id)));
  handle('pairing:add', (name) => { if (setupPending) throw new Error('Wait for host setup.'); calling.addMember(name); });
  handle('pairing:rename', (id, name) => { if (setupPending) throw new Error('Wait for host setup.'); calling.renameMember(id, name); });
  handle('pairing:revoke', (id) => { if (setupPending) throw new Error('Wait for host setup.'); calling.revokeMember(id); });
  handle('pairing:import', async () => {
    if (setupPending) throw new Error('Wait for host setup to finish.');
    const invitation = await clipboard.readText();
    let valid = false;
    try { valid = invitation.length <= 8192 && !!parseInvitation(JSON.parse(invitation)); } catch { /* Never echo clipboard text. */ }
    if (!valid) throw new Error('Invalid ZoomTime invitation. Copy a fresh invitation from the host.');
    await withSetupLock(async () => {
      if (preferences.networkMode === 'embedded') await requireEmbeddedReady({ openLogin: true, loginMessage: 'Finish signing in to Tailscale in your browser, then paste your invitation again.' });
      else await openAndConnectTailscale(false);
      if (!window.isDestroyed()) await calling.importInvitation(invitation);
    });
  });
  handle('pairing:endpoint', (endpoint) => withSetupLock(() => calling.updateEndpoint(endpoint)));
  handle('pairing:repair-host', async () => {
    if (setupPending) throw new Error('Wait for host setup to finish.');
    const cur = calling.state;
    if (cur.role !== 'host' || !cur.endpoint || cur.error) throw new Error('Only a paired host can detect and update its Tailscale Serve address.');
    if (calling.inUse) throw new Error('End all calls, hosted calls and device checks before updating the host address.');
    const curEndpoint = cur.endpoint;
    return withSetupLock(async () => {
      const next = preferences.networkMode === 'embedded'
        ? (await requireEmbeddedReady({ hostPort: calling.localPort ?? 47831, requireCert: true, loginMessage: 'Sign in to built-in Tailscale first, then retry detecting your address.', certMessage: 'Enable MagicDNS and HTTPS certificates in your Tailscale DNS settings, then retry.' }))!
        : (await openAndConnectTailscale(), await repairTailscaleHost(tailscaleCommand, curEndpoint));
      if (window.isDestroyed()) return next;
      const updated = await calling.updateEndpoint(next);
      syncHostListener();
      return updated;
    });
  });
  handle('pairing:reset', async () => { if (setupPending) throw new Error('Wait for host setup to finish.'); await calling.reset(); });
  handle('call:retry', async () => {
    if (setupPending) throw new Error('Wait for host setup to finish.');
    if (preferences.networkMode === 'embedded') {
      if (embeddedTailscale.state.status !== 'running') await embeddedTailscale.start(calling.state.role === 'host' ? (calling.localPort ?? 47831) : 0);
    } else if (calling.state.role) await openAndConnectTailscale(calling.state.role === 'host').catch(() => {});
    await calling.retry();
  });
  handle('check:authorize', () => { assertNotInstalling(); calling.authorizeDeviceCheck(); syncBackgroundThrottling(); });
  handle('check:release', () => { calling.releaseDeviceCheck(); syncBackgroundThrottling(); });
  handle('call:authorize', (action) => {
    assertNotInstalling(); calling.authorizeCapture(action);
    if (activeIncoming && !activeIncoming.preview) dismissIncoming();
    syncBackgroundThrottling();
  });
  handle('call:release', () => { calling.releaseCapture(); syncBackgroundThrottling(); });
  handle('call:send', (value) => {
    const parsed = parseClientMessage(value), activeCallId = calling.state.call?.id;
    if (parsed && activeCallId && 'callId' in parsed && parsed.callId === activeCallId) {
      if (parsed.type === 'reject') historyTracker.markDeclined(parsed.callId);
      else if (parsed.type === 'cancel') historyTracker.markCancelled(parsed.callId);
    }
    calling.send(value);
  });
  handle('window:getState', () => state());
  handle('window:setMode', (next) => { if (!isWindowMode(next)) throw new Error('Unsupported window mode'); return queueWindow(() => setMode(next)); });
  handle('window:restore', () => queueWindow(restore));
  handle('window:minimize', () => queueWindow(minimize));
  handle('window:fullScreen', (enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid full-screen request.');
    return queueWindow(async () => {
      if (!enabled) await leaveFullScreen(window);
      else {
        if (mode !== 'normal') await setMode('normal');
        await changeFullScreen(window, true);
      }
      return state();
    });
  });
  handle('window:close', () => { window.close(); });

  // Session & WebContents security boundaries
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const types = 'mediaTypes' in details ? details.mediaTypes : undefined;
    callback(contents === window.webContents && (isDisplayMediaRequest(permission, types)
      ? isTrustedIpc(details.requestingUrl, entry, details.isMainFrame) && displayAllowed()
      : allowCallMedia(permission, details.requestingUrl, entry, details.isMainFrame, calling.captureAllowed || calling.deviceCheckAllowed, types ?? [])));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    contents === window.webContents && (permission === 'display-capture'
      ? details.isMainFrame && details.requestingUrl === entry && displayAllowed()
      : allowCallMedia(permission, details.requestingUrl ?? '', entry, details.isMainFrame, calling.captureAllowed || calling.deviceCheckAllowed, details.mediaType ? [details.mediaType] : [])));
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const allowed = allowCallDisplay(request.frame?.url ?? '', entry, request.frame === window.webContents.mainFrame, displayAllowed(), request);
    const sel = selectedScreen;
    if (!allowed || !sel || !sel.source.desktopSource) return callback({});
    selectedScreen = null;
    callback({
      video: sel.source.desktopSource,
      ...(request.audioRequested ? { audio: 'loopback' } : {}),
    });
  });
  session.defaultSession.setDevicePermissionHandler(() => false);
  session.defaultSession.on('will-download', (e) => e.preventDefault());
  const devOrigin = app.isPackaged ? '' : new URL(entry).origin;
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    let ok = false;
    if (app.isPackaged) ok = assetPath(details.url) !== null;
    else try { ok = new URL(details.url).origin === devOrigin; } catch { ok = false; }
    callback({ cancel: !ok });
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  window.webContents.on('will-attach-webview', (e) => e.preventDefault());
  window.webContents.on('did-start-loading', () => {
    callSources = null; selectedScreen = null; dismissIncoming(); void screenCapture.stop(); void screenCapture.stopCallCapture();
    if (calling.inUse) calling.interrupt('App view reloaded. Start a new call explicitly.');
  });
  window.webContents.on('render-process-gone', () => {
    recordHistory(historyTracker.flush()); dismissIncoming(); void screenCapture.stop(); void screenCapture.stopCallCapture(); void embeddedTailscale.stop(); void calling.shutdown(); app.quit();
  });
  window.webContents.on('did-fail-load', (_e, _c, _d, _u, isMain) => {
    if (isMain) { dialog.showErrorBox('ZoomTime could not load', 'Restart ZoomTime or rebuild the package.'); app.quit(); }
  });

  // Window, power, display, theme & menu lifecycle
  window.on('minimize', publish);
  window.on('restore', publish);
  window.on('enter-full-screen', publish);
  window.on('leave-full-screen', () => { applyAlwaysOnTop(); publish(); });
  window.on('move', () => captureBounds(false));
  window.on('resize', () => captureBounds(true));
  window.on('close', () => {
    recordHistory(historyTracker.flush()); dismissIncoming();
    void screenCapture.stop(); void screenCapture.stopCallCapture(); void embeddedTailscale.stop();
    calling.interrupt('App closed'); void calling.shutdown();
    if (!window.isFullScreen() && !window.isMaximized()) remembered[mode] = window.getBounds();
    save();
  });
  let captureQuitPending = false;
  app.on('before-quit', (e) => {
    dismissIncoming();
    if ((screenCapture.inUse || screenCapture.callInUse || embeddedTailscale.busy || calling.inUse) && !captureQuitPending) {
      e.preventDefault(); captureQuitPending = true;
      void Promise.allSettled([calling.shutdown(), screenCapture.stop(), screenCapture.stopCallCapture(), embeddedTailscale.stop()]).finally(() => app.quit());
    } else void calling.shutdown();
  });
  const onSuspend = () => { dismissIncoming(); void screenCapture.stop(); void screenCapture.stopCallCapture(); calling.interrupt('Mac went to sleep. Start a new call after waking.', true); };
  const onResume = () => { calling.interrupt('Mac woke up. Start a new call when ready.', true); if (preferences.networkMode === 'embedded') embeddedTailscale.wake(); calling.reconnectNow(); };
  const recoverDisplay = () => {
    if (!window.isDestroyed()) window.setBounds(clampBounds(window.getBounds(), areas(), mode));
    if (widgetWindow && !widgetWindow.isDestroyed() && widgetWindow.isVisible()) positionWidget(widgetWindow);
  };
  const onThemeUpdated = () => { if (!window.isDestroyed()) window.setBackgroundColor(windowBg()); };
  powerMonitor.on('suspend', onSuspend); powerMonitor.on('resume', onResume);
  screen.on('display-removed', recoverDisplay); screen.on('display-metrics-changed', recoverDisplay);
  nativeTheme.on('updated', onThemeUpdated);
  window.on('closed', () => {
    clearTimeout(saveTimer); clearTimeout(resizePublishTimer); dismissIncoming();
    if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.destroy();
    widgetWindow = null; restoreWindow = null;
    nativeTheme.removeListener('updated', onThemeUpdated);
    powerMonitor.removeListener('suspend', onSuspend); powerMonitor.removeListener('resume', onResume);
    screen.removeListener('display-removed', recoverDisplay); screen.removeListener('display-metrics-changed', recoverDisplay);
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'ZoomTime', submenu: [
        { label: 'Settings…', accelerator: 'CommandOrControl+,', click: () => { void queueWindow(restore).then(() => window.webContents.send('settings:open')).catch(windowError); } },
        { label: 'Check for Updates…', click: () => { void queueWindow(restore).then(() => { window.webContents.send('settings:open'); return updates.check(); }).catch(windowError); } },
        { type: 'separator' }, { role: 'quit' },
      ],
    },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    {
      label: 'Window', submenu: [
        { label: 'Toggle mini mode', accelerator: 'CommandOrControl+Shift+M', click: () => { void queueWindow(() => setMode(mode === 'normal' ? 'mini' : 'normal')).catch(windowError); } },
        { label: 'Restore normal window', accelerator: 'CommandOrControl+Shift+R', click: () => restoreWindow?.() },
        { label: 'Minimize', accelerator: 'CommandOrControl+M', click: () => { void queueWindow(minimize).catch(windowError); } },
        { label: 'Enter / Exit full screen', accelerator: 'Control+Command+F', click: () => { if (mode === 'normal') void queueWindow(() => changeFullScreen(window, !window.isFullScreen())).catch(windowError); } },
        { role: 'close' },
      ],
    },
  ]));

  window.once('ready-to-show', () => window.show());
  if (preferences.networkMode === 'embedded') void embeddedTailscale.start(0);
  else embeddedTailscale.setSystemMode();

  // Overlap Keychain pairing unlock & local signaling startup with renderer load and update receipt check.
  const [, nativeOutcome] = await Promise.all([
    window.loadURL(entry),
    nativeOutcomePromise,
    calling.initialize().then(() => syncHostListener()),
  ]);
  if (nativeOutcome) { updates.state = { ...updates.state, message: nativeOutcome }; send('updates:state', updates.state); }
  if (app.isPackaged) {
    const discover = () => { void updates.checkOnFocus(); };
    window.on('focus', discover); discover();
  }
  syncHostListener();
}
