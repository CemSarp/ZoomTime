import {
  app,
  autoUpdater,
  BrowserWindow,
  Menu,
  dialog,
  desktopCapturer,
  ipcMain,
  nativeTheme,
  protocol,
  screen,
  session,
  safeStorage,
  clipboard,
  powerMonitor,
  systemPreferences,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  connectTailscale,
  repairTailscaleHost,
  setupTailscaleHost,
} from './tailscale.ts';
import { EmbeddedTailscale } from './embedded-tailscale.ts';
import type { NetworkBackendStatus } from './calling-state.ts';
import { decodePreferences } from './preferences.ts';
import { join } from 'node:path';
import { release, homedir } from 'node:os';
import { runUpdateHelper, updateOutcome } from './update-installer.ts';
import {
  clampBounds,
  defaultBounds,
  leaveFullScreen,
  changeFullScreen,
  type WindowMode,
} from './window-state.ts';
import {
  assetPath,
  CONTENT_SECURITY_POLICY,
  WIDGET_CONTENT_SECURITY_POLICY,
  CALL_PERMISSIONS_POLICY,
  PROBE_PERMISSIONS_POLICY,
  allowCallMedia,
  allowCallDisplay,
  isDisplayMediaRequest,
  isTrustedIpc,
  isWindowMode,
} from './security.ts';
import { readSettings, writeSettings } from './settings.ts';
import type { WindowState } from './bridge.ts';
import { NativeUpdates } from './native-updates.ts';
import { releaseNotes } from './updates.ts';
import { loadSigningPolicy } from './release-signing.ts';
import {
  prepareNativeSession,
  nativeUpdateOutcome,
} from './native-installation.ts';
import { CallingService } from './calling-service.ts';
import {
  CallHistoryTracker,
  pruneCallHistory,
  readCallHistory,
  writeCallHistory,
  type CallHistoryEntry,
} from './call-history.ts';
import { ScreenCapture } from './screen-capture.ts';
import {
  clearCustomRingtone,
  installCustomRingtone,
  resolveRingtoneFile,
  RINGTONE_EXTENSIONS,
  RingtonePlayer,
} from './ringtone.ts';
import type { IncomingWidgetData } from './incoming-preload.ts';
import { requireAppleSilicon } from './platform.ts';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'zoomtime',
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

const updateRoot = join(app.getPath('appData'), 'ZoomTime-update-jobs');
const helperArgument = process.argv.indexOf('--zoomtime-update-helper');
let restoreWindow: (() => void) | null = null;
if (helperArgument !== -1) {
  app
    .whenReady()
    .then(async () => {
      app.setActivationPolicy('prohibited');
      await runUpdateHelper(
        process.argv[helperArgument + 1] ?? '',
        process.execPath,
        process.arch,
        updateRoot,
        homedir(),
      );
    })
    .then(
      () => app.exit(0),
      () => app.exit(1),
    );
} else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => restoreWindow?.());
  app
    .whenReady()
    .then(createWindow)
    .catch(() => {
      dialog.showErrorBox(
        'ZoomTime could not open',
        'Please restart the app. No camera or microphone was started.',
      );
      app.quit();
    });
}
app.on('window-all-closed', () => app.quit());
app.on('activate', () => restoreWindow?.());

async function createWindow(): Promise<void> {
  try {
    requireAppleSilicon(process.arch);
  } catch {
    dialog.showErrorBox(
      'Apple Silicon required',
      'This version requires an Apple Silicon Mac running the native arm64 app. Intel Macs and Rosetta are no longer supported.',
    );
    app.quit();
    return;
  }
  if (process.platform !== 'darwin' || Number(release().split('.')[0]) < 23) {
    dialog.showErrorBox(
      'macOS 14 or newer required',
      'This private prototype supports MacBooks running macOS Sonoma 14 or newer.',
    );
    app.quit();
    return;
  }
  if (app.isPackaged) {
    protocol.handle('zoomtime', (request) => {
      const relative = assetPath(request.url);
      if (!relative) return new Response('Not found', { status: 404 });
      try {
        const mime = relative.endsWith('.html')
          ? 'text/html'
          : relative.endsWith('.css')
            ? 'text/css'
            : 'text/javascript';
        const isWidget = relative.startsWith('incoming_widget/');
        return new Response(
          new Uint8Array(
            readFileSync(
              join(app.getAppPath(), '.webpack', 'renderer', relative),
            ),
          ),
          {
            headers: {
              'Content-Type': `${mime}; charset=utf-8`,
              'Content-Security-Policy': isWidget
                ? WIDGET_CONTENT_SECURITY_POLICY
                : CONTENT_SECURITY_POLICY,
              'Permissions-Policy': isWidget
                ? PROBE_PERMISSIONS_POLICY
                : CALL_PERMISSIONS_POLICY,
            },
          },
        );
      } catch {
        return new Response('Not found', { status: 404 });
      }
    });
  }
  const entry = app.isPackaged
    ? 'zoomtime://app/main_window/index.html'
    : MAIN_WINDOW_WEBPACK_ENTRY;
  const settingsFile = join(app.getPath('userData'), 'window-bounds.json');
  const loaded = readSettings(settingsFile);
  const remembered = loaded.bounds;
  let preferences = loaded.preferences;
  let preferencesError = loaded.error;
  let mode: WindowMode = 'normal';
  let switching = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const areas = () => {
    const primary = screen.getPrimaryDisplay();
    return [
      primary,
      ...screen.getAllDisplays().filter((d) => d.id !== primary.id),
    ].map((d) => d.workArea);
  };
  const bounds = clampBounds(
    remembered.normal ??
      defaultBounds('normal', screen.getPrimaryDisplay().workArea),
    areas(),
    'normal',
  );
  nativeTheme.themeSource = preferences.theme;
  const windowBg = () =>
    nativeTheme.shouldUseDarkColors ? '#141318' : '#faf8f4';
  const window = new BrowserWindow({
    ...bounds,
    minWidth: 640,
    minHeight: 420,
    show: false,
    // Keep a standard NSWindow (not `type: 'panel'`); in Electron on macOS,
    // `type: 'panel'` forces `isVisibleOnAllWorkspaces()` to stay true even
    // after `setVisibleOnAllWorkspaces(false)`, causing the window to pop up
    // over full-screen apps when always-on-top is disabled.
    title: 'ZoomTime',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: windowBg(),
    fullscreenable: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      backgroundThrottling: true,
      devTools: !app.isPackaged,
    },
  });
  let appliedAllWorkspaces = false;
  const applyAlwaysOnTop = () => {
    const onTop =
      mode === 'mini'
        ? preferences.miniAlwaysOnTop
        : preferences.normalAlwaysOnTop;
    window.setAlwaysOnTop(onTop, onTop ? 'floating' : 'normal');
    if (
      !window.isFullScreen() &&
      (onTop !== appliedAllWorkspaces ||
        window.isVisibleOnAllWorkspaces() !== onTop)
    ) {
      window.setVisibleOnAllWorkspaces(onTop, {
        visibleOnFullScreen: onTop,
      });
      appliedAllWorkspaces = onTop;
    }
  };
  applyAlwaysOnTop();
  remembered.normal ??= bounds;
  const state = (): WindowState => ({
    mode,
    bounds: window.getBounds(),
    preferencesError,
    preferences,
    fullScreen: window.isFullScreen(),
    minimized: window.isMinimized(),
    alwaysOnTop: window.isAlwaysOnTop(),
  });
  const publish = () => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send('window:state', state());
  };
  const save = () => {
    clearTimeout(saveTimer);
    const failed = !writeSettings(settingsFile, remembered, preferences);
    if (preferencesError !== failed) {
      preferencesError = failed;
      publish();
    }
  };
  const captureBounds = () => {
    if (
      switching ||
      window.isDestroyed() ||
      window.isFullScreen() ||
      window.isMaximized() ||
      window.isMinimized()
    )
      return;
    remembered[mode] = window.getBounds();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 250);
    publish();
  };
  const setMode = async (next: WindowMode): Promise<WindowState> => {
    if (next === mode) return state();
    if (next === 'mini') {
      calling.endDeviceCheck('Device check stopped for mini mode.');
      void screenCapture.stop();
    }
    if (!window.isFullScreen() && !window.isMaximized())
      remembered[mode] = window.getBounds();
    switching = true;
    try {
      await leaveFullScreen(window);
      if (window.isMaximized()) window.unmaximize();
      const currentDisplay = screen.getDisplayMatching(window.getBounds());
      mode = next;
      window.setMinimumSize(
        mode === 'mini' ? 160 : 640,
        mode === 'mini' ? 90 : 420,
      );
      window.setWindowButtonVisibility(mode === 'normal');
      window.setFullScreenable(mode === 'normal');
      window.setBounds(
        clampBounds(
          remembered[mode] ?? defaultBounds(mode, currentDisplay.workArea),
          areas(),
          mode,
        ),
      );
      applyAlwaysOnTop();
      remembered[mode] = window.getBounds();
      save();
      publish();
      return state();
    } finally {
      switching = false;
    }
  };
  let windowQueue: Promise<unknown> = Promise.resolve();
  const queueWindow = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = windowQueue.then(operation);
    windowQueue = result.catch(() => {});
    return result;
  };
  const windowError = () =>
    dialog.showErrorBox(
      'Window could not change',
      'Use Control–Command–F to leave full screen, then retry.',
    );
  const restore = async () => {
    await leaveFullScreen(window);
    await setMode('normal');
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return state();
  };
  const minimize = async () => {
    await leaveFullScreen(window);
    window.minimize();
  };
  restoreWindow = () => {
    if (!window.isDestroyed()) void queueWindow(restore).catch(windowError);
  };
  const authorize = (event: IpcMainInvokeEvent) => {
    if (
      event.sender !== window.webContents ||
      !isTrustedIpc(
        event.senderFrame?.url ?? '',
        entry,
        event.senderFrame === window.webContents.mainFrame,
      )
    )
      throw new Error('Unauthorized window request');
  };
  const syncBackgroundThrottling = () => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.setBackgroundThrottling(!calling.localInUse);
  };
  const defaultRingtone = app.isPackaged
    ? join(process.resourcesPath, 'ringtone.mp3')
    : join(app.getAppPath(), 'build', 'ringtone.mp3');
  const ringtoneDir = join(app.getPath('userData'), 'custom-ringtone');
  const resolvedRingtone = resolveRingtoneFile(defaultRingtone, ringtoneDir);
  if (!resolvedRingtone.custom && preferences.ringtoneName) {
    preferences = { ...preferences, ringtoneName: null };
  }
  const ringtone = new RingtonePlayer(resolvedRingtone.file);
  const widgetEntry = app.isPackaged
    ? 'zoomtime://app/incoming_widget/index.html'
    : INCOMING_WIDGET_WEBPACK_ENTRY;
  interface ActiveIncoming {
    callId: string;
    invitationId: string;
    callerName: string;
    subtitle: string;
    tone: number;
    preview: boolean;
  }
  let widgetWindow: BrowserWindow | null = null;
  let widgetReady: Promise<void> | null = null;
  let activeIncoming: ActiveIncoming | null = null;
  let bounceId = -1;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  const nameTone = (text: string) => {
    let hash = 0;
    for (let i = 0; i < text.length; i++)
      hash = (hash * 31 + text.charCodeAt(i)) | 0;
    return Math.abs(hash) % 5;
  };
  const isNotchedDisplay = () => {
    const d = screen.getPrimaryDisplay();
    return d.workArea.y - d.bounds.y >= 32;
  };
  const positionWidget = (w: BrowserWindow, notched: boolean) => {
    const d = screen.getPrimaryDisplay();
    const width = 424;
    const height = notched ? 148 : 132;
    const x = Math.round(d.bounds.x + (d.bounds.width - width) / 2);
    const y = notched ? d.bounds.y : d.workArea.y + 4;
    w.setBounds({ x, y, width, height });
  };
  const ensureWidget = async (): Promise<BrowserWindow> => {
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      await widgetReady;
      return widgetWindow;
    }
    const w = new BrowserWindow({
      width: 424,
      height: 148,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      type: 'panel',
      backgroundColor: '#00000000',
      webPreferences: {
        preload: INCOMING_WIDGET_PRELOAD_WEBPACK_ENTRY,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
        devTools: false,
      },
    });
    w.setAlwaysOnTop(true, 'pop-up-menu');
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.on('will-attach-webview', (e) => e.preventDefault());
    widgetWindow = w;
    widgetReady = w.loadURL(widgetEntry);
    await widgetReady;
    return w;
  };
  const sendWidgetData = () => {
    if (
      !activeIncoming ||
      !widgetWindow ||
      widgetWindow.isDestroyed() ||
      widgetWindow.webContents.isDestroyed()
    )
      return;
    const payload: IncomingWidgetData = {
      callerName: activeIncoming.callerName,
      subtitle: activeIncoming.subtitle,
      tone: activeIncoming.tone,
      muted: ringtone.isMuted || !preferences.ringtone,
      notched: isNotchedDisplay(),
      preview: activeIncoming.preview,
    };
    widgetWindow.webContents.send('incoming:data', payload);
  };
  const dismissIncoming = () => {
    clearTimeout(previewTimer);
    previewTimer = undefined;
    activeIncoming = null;
    ringtone.stop();
    if (bounceId >= 0) {
      app.dock?.cancelBounce(bounceId);
      bounceId = -1;
    }
    if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.hide();
  };
  const showIncoming = (info: ActiveIncoming) => {
    const same =
      activeIncoming &&
      !activeIncoming.preview &&
      !info.preview &&
      activeIncoming.invitationId === info.invitationId;
    activeIncoming = info;
    if (!same) {
      clearTimeout(previewTimer);
      previewTimer = undefined;
      if (preferences.ringtone) {
        ringtone.start({
          loop: !info.preview,
          volume: Math.max(0.15, preferences.outputVolume / 100),
        });
      }
      if (!info.preview && bounceId < 0) {
        bounceId = app.dock?.bounce('informational') ?? -1;
      }
    }
    if (info.preview) {
      previewTimer = setTimeout(() => {
        if (activeIncoming?.preview) dismissIncoming();
      }, 6000);
    }
    void ensureWidget()
      .then((w) => {
        if (
          !activeIncoming ||
          activeIncoming.invitationId !== info.invitationId
        )
          return;
        if (w.isDestroyed()) return;
        positionWidget(w, isNotchedDisplay());
        sendWidgetData();
        w.showInactive();
      })
      .catch(() => {});
  };
  const authorizeWidget = (event: IpcMainInvokeEvent) => {
    if (
      !widgetWindow ||
      widgetWindow.isDestroyed() ||
      event.sender !== widgetWindow.webContents ||
      !isTrustedIpc(
        event.senderFrame?.url ?? '',
        widgetEntry,
        event.senderFrame === widgetWindow.webContents.mainFrame,
      )
    )
      throw new Error('Unauthorized incoming-widget request');
  };
  ipcMain.handle('incoming:accept', (event, audioOnly: unknown) => {
    authorizeWidget(event);
    const current = activeIncoming;
    dismissIncoming();
    if (!current || current.preview) return;
    if (
      !window.isDestroyed() &&
      (!window.isVisible() || window.isMinimized())
    ) {
      void queueWindow(restore).catch(() => {});
    } else if (!window.isDestroyed()) {
      window.show();
    }
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('incoming:action', {
        type: audioOnly === true ? 'accept-audio' : 'accept',
        callId: current.callId,
        invitationId: current.invitationId,
      });
    }
  });
  ipcMain.handle('incoming:decline', (event) => {
    authorizeWidget(event);
    const current = activeIncoming;
    dismissIncoming();
    if (!current || current.preview) return;
    historyTracker.markDeclined(current.callId);
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('incoming:action', {
        type: 'decline',
        callId: current.callId,
        invitationId: current.invitationId,
      });
    }
  });
  ipcMain.handle('incoming:mute', (event) => {
    authorizeWidget(event);
    ringtone.setMuted(!ringtone.isMuted);
    sendWidgetData();
  });
  ipcMain.handle('incoming:open', (event) => {
    authorizeWidget(event);
    restoreWindow?.();
  });
  ipcMain.handle('incoming:test', (event) => {
    authorize(event);
    if (activeIncoming && !activeIncoming.preview) return;
    showIncoming({
      callId: 'preview',
      invitationId: `preview-${Date.now()}`,
      callerName: 'Alex',
      subtitle: 'Incoming call · Preview',
      tone: 0,
      preview: true,
    });
  });
  ipcMain.handle('ringtone:choose', async (event) => {
    authorize(event);
    const picked = await dialog.showOpenDialog(window, {
      title: 'Choose ringtone',
      buttonLabel: 'Use ringtone',
      properties: ['openFile'],
      filters: [{ name: 'Audio files', extensions: [...RINGTONE_EXTENSIONS] }],
    });
    if (picked.canceled || picked.filePaths.length === 0) return state();
    const installed = await installCustomRingtone(
      picked.filePaths[0],
      ringtoneDir,
    );
    ringtone.setFile(installed.file);
    preferences = { ...preferences, ringtoneName: installed.name };
    save();
    publish();
    return state();
  });
  ipcMain.handle('ringtone:reset', async (event) => {
    authorize(event);
    await clearCustomRingtone(ringtoneDir);
    ringtone.setFile(defaultRingtone);
    preferences = { ...preferences, ringtoneName: null };
    save();
    publish();
    return state();
  });
  const historyFile = join(app.getPath('userData'), 'call-history.json');
  let callHistory = readCallHistory(historyFile);
  const historyTracker = new CallHistoryTracker();
  const recordHistory = (entry: CallHistoryEntry | null) => {
    if (!entry) return;
    callHistory = pruneCallHistory([entry, ...callHistory]);
    writeCallHistory(historyFile, callHistory);
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('history:update', callHistory);
    }
  };
  ipcMain.handle('history:list', (event) => {
    authorize(event);
    const pruned = pruneCallHistory(callHistory);
    if (pruned.length !== callHistory.length) {
      callHistory = pruned;
      writeCallHistory(historyFile, callHistory);
    }
    return callHistory;
  });
  ipcMain.handle('history:clear', (event) => {
    authorize(event);
    callHistory = [];
    writeCallHistory(historyFile, callHistory);
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('history:update', callHistory);
    }
    return callHistory;
  });
  let prevEmbeddedStatus: NetworkBackendStatus = 'disabled';
  let calling: CallingService;
  const embeddedTailscale = new EmbeddedTailscale(
    app.isPackaged
      ? join(process.resourcesPath, 'ZoomTimeNet')
      : join(
          app.getAppPath(),
          'out',
          'native',
          process.arch,
          'ZoomTimeNet',
        ),
    join(app.getPath('userData'), 'tsnet-state'),
    (netState) => {
      const becameRunning =
        prevEmbeddedStatus !== 'running' && netState.status === 'running';
      prevEmbeddedStatus = netState.status;
      if (
        netState.mode === 'embedded' &&
        netState.status === 'running' &&
        calling &&
        calling.state.role === 'host' &&
        calling.localPort &&
        !netState.hostListening &&
        netState.certAvailable
      ) {
        embeddedTailscale.enableHostListener(calling.localPort);
      }
      if (
        becameRunning &&
        netState.mode === 'embedded' &&
        calling &&
        calling.state.role === 'guest' &&
        calling.state.network.state === 'offline' &&
        !calling.inUse
      ) {
        void calling.retry().catch(() => {});
      }
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('network:state', netState);
      }
    },
  );
  calling = new CallingService(
    join(app.getPath('userData'), 'pairing.bin'),
    safeStorage,
    (event) => {
      syncBackgroundThrottling();
      if (event.type === 'state') {
        if (preferences.networkMode === 'embedded') {
          if (event.state.role === 'host' && calling.localPort) {
            if (
              embeddedTailscale.state.status === 'running' &&
              embeddedTailscale.state.certAvailable &&
              !embeddedTailscale.state.hostListening
            ) {
              embeddedTailscale.enableHostListener(calling.localPort);
            }
          } else if (
            event.state.role !== 'host' &&
            embeddedTailscale.state.hostListening
          ) {
            embeddedTailscale.disableHostListener();
          }
        }
        recordHistory(historyTracker.observe(event.state));
        const call = event.state.call;
        const own = call?.members.find((m) => m.id === event.state.selfId);
        if (call && own?.status === 'invited' && own.invitationId) {
          const caller = event.state.members.find(
            (m) => m.id === call.callerId,
          );
          const callerName = caller?.name ?? 'Private call';
          const joinedCount = call.members.filter(
            (m) => m.status === 'joined',
          ).length;
          showIncoming({
            callId: call.id,
            invitationId: own.invitationId,
            callerName,
            subtitle:
              joinedCount > 1
                ? `Incoming group call · ${joinedCount} in call`
                : 'Incoming call',
            tone: nameTone(call.callerId),
            preview: false,
          });
        } else if (activeIncoming && !activeIncoming.preview) {
          dismissIncoming();
        }
      } else if (event.type === 'stop') {
        if (activeIncoming && !activeIncoming.preview) dismissIncoming();
      }
      if (!window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send('call:event', event);
    },
    47831,
    () =>
      preferences.networkMode === 'embedded'
        ? (hostname, port) =>
            embeddedTailscale.createSignalingSocket(hostname, port)
        : undefined,
  );
  const nativeUpdateRoot = join(app.getPath('userData'), 'updates');
  const bundledNotes = () => {
    const path = join(process.resourcesPath, `v${app.getVersion()}.md`);
    try {
      if (app.isPackaged && statSync(path).size <= 32_768)
        return releaseNotes(readFileSync(path, 'utf8'));
    } catch {
      // GitHub release metadata supplies the notes when no local copy exists.
    }
  };
  const updates = new NativeUpdates(
    app.getVersion(),
    process.arch,
    autoUpdater,
    (selected, progress) => {
      if (!app.isPackaged)
        throw new Error('Update from the packaged app in Applications.');
      const policy = loadSigningPolicy(
        join(process.resourcesPath, 'signing-policy.json'),
      );
      return prepareNativeSession({
        executable: process.execPath,
        current: app.getVersion(),
        selected,
        policy,
        root: nativeUpdateRoot,
        home: homedir(),
        progress,
      });
    },
    (state) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send('updates:state', state);
    },
    undefined,
    bundledNotes(),
  );
  const nativeOutcome = await nativeUpdateOutcome(
    nativeUpdateRoot,
    app.getVersion(),
  );
  if (nativeOutcome)
    updates.state = { ...updates.state, message: nativeOutcome };
  app.once('will-quit', () => {
    void updates.dispose();
  });
  const screenCapture = new ScreenCapture(
    app.isPackaged
      ? join(process.resourcesPath, 'ZoomTimeCapture')
      : join(
          app.getAppPath(),
          'out',
          'native',
          process.arch,
          'ZoomTimeCapture',
        ),
    join(app.getPath('userData'), 'captures'),
    (state) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send('screen:state', state);
    },
  );
  let callSources: {
    callId: string;
    entries: Electron.DesktopCapturerSource[];
  } | null = null;
  let selectedScreen: {
    callId: string;
    source: Electron.DesktopCapturerSource;
    expiresAt: number;
  } | null = null;
  const requireScreenCall = (callId: string) => {
    calling.authorizeCapture({ action: 'screen', callId });
    if (screenCapture.inUse)
      throw new Error(
        'Stop the local screen capture in Settings before sharing.',
      );
  };
  const displayAllowed = () => {
    if (!selectedScreen || selectedScreen.expiresAt < Date.now()) return false;
    try {
      requireScreenCall(selectedScreen.callId);
      return true;
    } catch {
      return false;
    }
  };
  ipcMain.handle('screen:call-sources', async (event, callId: unknown) => {
    authorize(event);
    if (typeof callId !== 'string')
      throw new Error('Invalid screen share request.');
    requireScreenCall(callId);
    const permission = systemPreferences.getMediaAccessStatus('screen');
    if (permission === 'denied' || permission === 'restricted')
      throw new Error(
        'Allow ZoomTime in System Settings → Privacy & Security → Screen Recording, then reopen the app.',
      );
    callSources = null;
    selectedScreen = null;
    const entries = (
      await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 },
      })
    ).slice(0, 250);
    authorize(event);
    requireScreenCall(callId);
    callSources = { callId, entries };
    return entries.map(({ id, name }) => ({ id, name }));
  });
  ipcMain.handle(
    'screen:call-source',
    (event, callId: unknown, id: unknown) => {
      authorize(event);
      if (
        typeof callId !== 'string' ||
        typeof id !== 'string' ||
        callSources?.callId !== callId
      )
        throw new Error('Choose a screen or window again.');
      requireScreenCall(callId);
      const source = callSources.entries.find((entry) => entry.id === id);
      if (!source)
        throw new Error('The selected screen or window is unavailable.');
      selectedScreen = { callId, source, expiresAt: Date.now() + 5000 };
      callSources = null;
    },
  );
  ipcMain.handle('screen:state', (event) => {
    authorize(event);
    return screenCapture.state;
  });
  ipcMain.handle('screen:settings', async (event) => {
    authorize(event);
    await screenCapture.openPermissionSettings(() =>
      shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      ),
    );
  });
  ipcMain.handle('screen:reset-permission', async (event) => {
    authorize(event);
    if (calling.localInUse)
      throw new Error(
        'Finish the call or device check before resetting Screen Recording.',
      );
    if (updates.state.status === 'installing')
      throw new Error('Wait for the update to finish.');
    await screenCapture.resetPermission();
  });
  ipcMain.handle('screen:discover', async (event, request: unknown) => {
    authorize(event);
    if (typeof request !== 'boolean')
      throw new Error('Invalid permission request.');
    if (updates.state.status === 'installing')
      throw new Error('Wait for the update to finish.');
    return screenCapture.discover(request);
  });
  ipcMain.handle('screen:start', async (event, selection: unknown) => {
    authorize(event);
    if (calling.localInUse)
      throw new Error(
        'Finish the call or device check before starting local screen capture.',
      );
    if (updates.state.status === 'installing')
      throw new Error('Wait for the update to finish.');
    await screenCapture.start(selection);
  });
  ipcMain.handle('screen:stop', async (event) => {
    authorize(event);
    await screenCapture.stop();
  });
  ipcMain.handle('screen:reveal', (event) => {
    authorize(event);
    shell.showItemInFolder(screenCapture.outputPath());
  });
  const resultArgument = process.argv.indexOf('--zoomtime-update-result');
  if (resultArgument !== -1) {
    const message = await updateOutcome(
      process.argv[resultArgument + 1] ?? '',
      updateRoot,
    );
    if (message) updates.state = { ...updates.state, message };
  }
  ipcMain.handle('updates:state', (event) => {
    authorize(event);
    return updates.state;
  });
  ipcMain.handle('updates:read-notes', (event, version: unknown) => {
    authorize(event);
    if (
      version !== updates.state.currentVersion ||
      !updates.state.installedNotes
    )
      throw new Error('No release notes are available for this version.');
    preferences = { ...preferences, lastReadUpdate: version as string };
    save();
    return state();
  });
  ipcMain.handle('updates:check', async (event) => {
    authorize(event);
    await updates.check();
  });
  ipcMain.handle('updates:download', async (event) => {
    authorize(event);
    await updates.download();
  });
  ipcMain.handle('updates:install', async (event) => {
    authorize(event);
    await updates.install(() => {
      if (!app.isPackaged || calling.inUse || screenCapture.inUse)
        throw new Error(
          'End all calls, device checks and screen capture before restarting.',
        );
    });
  });
  ipcMain.handle('updates:reveal', async (event) => {
    authorize(event);
    shell.showItemInFolder(await updates.verifiedPath());
  });
  const exec = promisify(execFile);
  let setupPending = false;
  const tailscaleCommand = async (args: string[]): Promise<string> => {
    const cli = [
      '/usr/local/bin/tailscale',
      '/opt/homebrew/bin/tailscale',
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    ].find(existsSync);
    if (!cli)
      throw new Error(
        'Install Tailscale in Applications, then retry. Both Macs need Tailscale.',
      );
    try {
      return (
        await exec(cli, args, {
          timeout: 20_000,
          maxBuffer: 1_048_576,
          encoding: 'utf8',
        })
      ).stdout;
    } catch {
      throw new Error(
        'Tailscale could not complete setup. Open Tailscale, connect and sign in, then retry. Check HTTPS certificates are enabled if hosting.',
      );
    }
  };
  const openAndConnectTailscale = async (requireCli = true): Promise<void> => {
    const path = '/Applications/Tailscale.app';
    if (!existsSync(path))
      throw new Error(
        'Install Tailscale in Applications first. Sign in with your own account on each Mac.',
      );
    const opened = await shell.openPath(path);
    if (opened)
      throw new Error(
        'Tailscale could not open. Open it from Applications and retry.',
      );
    await connectTailscale(tailscaleCommand, requireCli);
  };
  ipcMain.handle('network:state', (event) => {
    authorize(event);
    return embeddedTailscale.state;
  });
  ipcMain.handle('network:open-login', async (event) => {
    authorize(event);
    await embeddedTailscale.openAuthUrl((url) => shell.openExternal(url));
  });
  ipcMain.handle('network:open-admin', async (event, page: unknown) => {
    authorize(event);
    if (page !== 'dns' && page !== 'users')
      throw new Error('Unsupported Tailscale admin page.');
    const target =
      page === 'dns'
        ? 'https://login.tailscale.com/admin/dns'
        : 'https://login.tailscale.com/admin/users';
    await shell.openExternal(target);
  });
  ipcMain.handle('network:connect', async (event) => {
    authorize(event);
    if (preferences.networkMode === 'embedded') {
      await embeddedTailscale.start(
        calling.state.role === 'host' ? (calling.localPort ?? 47831) : 0,
      );
      return embeddedTailscale.state;
    }
    await openAndConnectTailscale(calling.state.role === 'host');
    if (calling.state.role && !calling.inUse) {
      await calling.retry();
    }
    return embeddedTailscale.state;
  });
  ipcMain.handle('network:logout', async (event) => {
    authorize(event);
    if (calling.inUse)
      throw new Error(
        'End all calls, hosted calls and device checks before signing out of built-in Tailscale.',
      );
    await embeddedTailscale.logout();
    return embeddedTailscale.state;
  });
  ipcMain.handle('network:ice-config', (event) => {
    authorize(event);
    if (preferences.networkMode !== 'embedded') return { mode: 'system' };
    return embeddedTailscale.getIceConfig();
  });
  ipcMain.handle('pairing:auto-host', async (event) => {
    authorize(event);
    if (setupPending || calling.state.role || calling.state.error)
      throw new Error('Reset existing pairing before setting up a host.');
    setupPending = true;
    try {
      let endpoint: string;
      if (preferences.networkMode === 'embedded') {
        await embeddedTailscale.start(47831);
        const netState = await embeddedTailscale.waitUntilSettled(25_000);
        if (netState.status === 'needs-login') {
          if (netState.hasAuthUrl) {
            await embeddedTailscale
              .openAuthUrl((url) => shell.openExternal(url))
              .catch(() => {});
          }
          throw new Error(
            'Finish signing in to Tailscale in your browser, then press Host on this Mac again.',
          );
        }
        if (netState.status !== 'running') {
          throw new Error(netState.message);
        }
        if (!netState.certAvailable) {
          throw new Error(
            'Enable HTTPS certificates in your Tailscale admin DNS settings, then press Host again.',
          );
        }
        const ready = embeddedTailscale.readyEndpoint;
        if (!ready) {
          throw new Error(
            'Built-in Tailscale has no valid private hostname. Enable MagicDNS in your tailnet and retry.',
          );
        }
        endpoint = ready;
      } else {
        await openAndConnectTailscale();
        endpoint = await setupTailscaleHost(tailscaleCommand);
      }
      if (window.isDestroyed()) return;
      await calling.createHost(endpoint);
      if (preferences.networkMode === 'embedded' && calling.localPort) {
        embeddedTailscale.enableHostListener(calling.localPort);
      }
    } finally {
      setupPending = false;
    }
  });
  ipcMain.handle('preferences:set', async (event, value: unknown) => {
    authorize(event);
    const decoded = decodePreferences(value);
    if (
      !value ||
      typeof value !== 'object' ||
      Object.keys(value).length !== Object.keys(decoded).length ||
      Object.entries(decoded).some(
        ([key, item]) => (value as Record<string, unknown>)[key] !== item,
      )
    )
      throw new Error('Invalid preferences.');
    const networkModeChanged = decoded.networkMode !== preferences.networkMode;
    if (networkModeChanged && calling.inUse)
      throw new Error(
        'End all calls, hosted calls and device checks before switching network mode.',
      );
    const { lastReadUpdate, ringtoneName } = preferences;
    preferences = { ...decoded, ringtoneName, lastReadUpdate };
    if (lastReadUpdate === undefined) delete preferences.lastReadUpdate;
    nativeTheme.themeSource = preferences.theme;
    window.setBackgroundColor(windowBg());
    applyAlwaysOnTop();
    save();
    publish();
    if (networkModeChanged) {
      if (preferences.networkMode === 'embedded') {
        await embeddedTailscale.start(
          calling.state.role === 'host' ? (calling.localPort ?? 47831) : 0,
        );
      } else {
        await embeddedTailscale.stop();
        embeddedTailscale.setSystemMode();
      }
      if (calling.state.role && !calling.inUse) {
        await calling.retry();
      }
    }
    return state();
  });
  ipcMain.handle('call:state', (event) => {
    authorize(event);
    return calling.state;
  });
  ipcMain.handle('pairing:host', async (event, endpoint: unknown) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup to finish.');
    await calling.createHost(endpoint);
  });
  ipcMain.handle('pairing:copy', async (event, id: unknown) => {
    authorize(event);
    await clipboard.writeText(calling.invitation(id));
  });
  ipcMain.handle('pairing:add', (event, name: unknown) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup.');
    calling.addMember(name);
  });
  ipcMain.handle('pairing:rename', (event, id: unknown, name: unknown) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup.');
    calling.renameMember(id, name);
  });
  ipcMain.handle('pairing:revoke', (event, id: unknown) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup.');
    calling.revokeMember(id);
  });
  ipcMain.handle('pairing:import', async (event) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup to finish.');
    setupPending = true;
    try {
      const invitation = await clipboard.readText();
      if (preferences.networkMode === 'embedded') {
        await embeddedTailscale.start(0);
        const netState = await embeddedTailscale.waitUntilSettled(25_000);
        if (netState.status === 'needs-login') {
          if (netState.hasAuthUrl) {
            await embeddedTailscale
              .openAuthUrl((url) => shell.openExternal(url))
              .catch(() => {});
          }
          throw new Error(
            'Finish signing in to Tailscale in your browser, then paste your invitation again.',
          );
        }
        if (netState.status !== 'running') {
          throw new Error(netState.message);
        }
      } else {
        await openAndConnectTailscale(false);
      }
      if (window.isDestroyed()) return;
      await calling.importInvitation(invitation);
    } finally {
      setupPending = false;
    }
  });
  ipcMain.handle('pairing:endpoint', async (event, endpoint: unknown) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup to finish.');
    setupPending = true;
    try {
      return await calling.updateEndpoint(endpoint);
    } finally {
      setupPending = false;
    }
  });
  ipcMain.handle('pairing:repair-host', async (event) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup to finish.');
    const current = calling.state;
    if (current.role !== 'host' || !current.endpoint || current.error)
      throw new Error(
        'Only a paired host can detect and update its Tailscale Serve address.',
      );
    if (calling.inUse)
      throw new Error(
        'End all calls, hosted calls and device checks before updating the host address.',
      );
    setupPending = true;
    try {
      let next: string;
      if (preferences.networkMode === 'embedded') {
        await embeddedTailscale.start(calling.localPort ?? 47831);
        const netState = await embeddedTailscale.waitUntilSettled(25_000);
        if (netState.status === 'needs-login') {
          throw new Error(
            'Sign in to built-in Tailscale first, then retry detecting your address.',
          );
        }
        if (netState.status !== 'running') {
          throw new Error(netState.message);
        }
        if (!netState.certAvailable || !embeddedTailscale.readyEndpoint) {
          throw new Error(
            'Enable MagicDNS and HTTPS certificates in your Tailscale DNS settings, then retry.',
          );
        }
        next = embeddedTailscale.readyEndpoint;
      } else {
        await openAndConnectTailscale();
        next = await repairTailscaleHost(tailscaleCommand, current.endpoint);
      }
      if (window.isDestroyed()) return next;
      const updated = await calling.updateEndpoint(next);
      if (preferences.networkMode === 'embedded' && calling.localPort) {
        embeddedTailscale.enableHostListener(calling.localPort);
      }
      return updated;
    } finally {
      setupPending = false;
    }
  });
  ipcMain.handle('pairing:reset', async (event) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup to finish.');
    await calling.reset();
  });
  ipcMain.handle('call:retry', async (event) => {
    authorize(event);
    if (setupPending) throw new Error('Wait for host setup to finish.');
    if (preferences.networkMode === 'embedded') {
      if (embeddedTailscale.state.status !== 'running') {
        await embeddedTailscale.start(
          calling.state.role === 'host' ? (calling.localPort ?? 47831) : 0,
        );
      }
    } else if (calling.state.role) {
      await openAndConnectTailscale(calling.state.role === 'host').catch(
        () => {},
      );
    }
    await calling.retry();
  });
  ipcMain.handle('check:authorize', (event) => {
    authorize(event);
    if (updates.state.status === 'installing')
      throw new Error('Wait for the update to finish.');
    calling.authorizeDeviceCheck();
    syncBackgroundThrottling();
  });
  ipcMain.handle('check:release', (event) => {
    authorize(event);
    calling.releaseDeviceCheck();
    syncBackgroundThrottling();
  });
  ipcMain.handle('call:authorize', (event, action: unknown) => {
    authorize(event);
    if (updates.state.status === 'installing')
      throw new Error('Wait for the update to finish.');
    calling.authorizeCapture(action);
    if (activeIncoming && !activeIncoming.preview) dismissIncoming();
    syncBackgroundThrottling();
  });
  ipcMain.handle('call:release', (event) => {
    authorize(event);
    calling.releaseCapture();
    syncBackgroundThrottling();
  });
  ipcMain.handle('call:send', (event, value: unknown) => {
    authorize(event);
    if (value && typeof value === 'object') {
      const kind = (value as { type?: unknown }).type;
      if (kind === 'reject') historyTracker.markDeclined();
      else if (kind === 'cancel') historyTracker.markCancelled();
    }
    calling.send(value);
  });
  ipcMain.handle('window:getState', (event) => {
    authorize(event);
    return state();
  });
  ipcMain.handle('window:setMode', (event, next: unknown) => {
    authorize(event);
    if (!isWindowMode(next)) throw new Error('Unsupported window mode');
    return queueWindow(() => setMode(next));
  });
  ipcMain.handle('window:restore', (event) => {
    authorize(event);
    return queueWindow(restore);
  });
  ipcMain.handle('window:minimize', (event) => {
    authorize(event);
    return queueWindow(minimize);
  });
  ipcMain.handle('window:fullScreen', (event, enabled: unknown) => {
    authorize(event);
    if (typeof enabled !== 'boolean')
      throw new Error('Invalid full-screen request.');
    return queueWindow(async () => {
      if (!enabled) await leaveFullScreen(window);
      else if (mode === 'normal') await changeFullScreen(window, true);
      return state();
    });
  });
  ipcMain.handle('window:close', (event) => {
    authorize(event);
    window.close();
  });

  session.defaultSession.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      const types = 'mediaTypes' in details ? details.mediaTypes : undefined;
      callback(
        contents === window.webContents &&
          (isDisplayMediaRequest(permission, types)
            ? isTrustedIpc(details.requestingUrl, entry, details.isMainFrame) &&
              displayAllowed()
            : allowCallMedia(
                permission,
                details.requestingUrl,
                entry,
                details.isMainFrame,
                calling.captureAllowed || calling.deviceCheckAllowed,
                types ?? [],
              )),
      );
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      contents === window.webContents &&
      (permission === 'display-capture'
        ? details.isMainFrame &&
          details.requestingUrl === entry &&
          displayAllowed()
        : allowCallMedia(
            permission,
            details.requestingUrl ?? '',
            entry,
            details.isMainFrame,
            calling.captureAllowed || calling.deviceCheckAllowed,
            details.mediaType ? [details.mediaType] : [],
          )),
  );
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const frame = request.frame;
    const allowed = allowCallDisplay(
      frame?.url ?? '',
      entry,
      frame === window.webContents.mainFrame,
      displayAllowed(),
      request,
    );
    const selection = selectedScreen;
    if (!allowed || !selection) return callback({});
    selectedScreen = null;
    callback({ video: selection.source });
  });
  session.defaultSession.setDevicePermissionHandler(() => false);
  session.defaultSession.on('will-download', (event) => event.preventDefault());
  const devOrigin = app.isPackaged ? '' : new URL(entry).origin;
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    let permitted = false;
    if (app.isPackaged) permitted = assetPath(details.url) !== null;
    else {
      try {
        permitted = new URL(details.url).origin === devOrigin;
      } catch {
        permitted = false;
      }
    }
    callback({ cancel: !permitted });
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) =>
    event.preventDefault(),
  );
  window.webContents.on('did-start-loading', () => {
    callSources = null;
    selectedScreen = null;
    dismissIncoming();
    void screenCapture.stop();
    if (calling.inUse)
      calling.interrupt('App view reloaded. Start a new call explicitly.');
  });
  window.webContents.on('render-process-gone', () => {
    dismissIncoming();
    void screenCapture.stop();
    void embeddedTailscale.stop();
    void calling.shutdown();
    app.quit();
  });
  window.webContents.on(
    'did-fail-load',
    (_event, _code, _description, _url, isMainFrame) => {
      if (isMainFrame) {
        dialog.showErrorBox(
          'ZoomTime could not load',
          'Restart ZoomTime or rebuild the package.',
        );
        app.quit();
      }
    },
  );
  window.on('minimize', publish);
  window.on('restore', publish);
  window.on('enter-full-screen', publish);
  window.on('leave-full-screen', () => {
    applyAlwaysOnTop();
    publish();
  });
  window.on('move', captureBounds);
  window.on('resize', captureBounds);
  window.on('close', () => {
    recordHistory(historyTracker.flush());
    dismissIncoming();
    void screenCapture.stop();
    void embeddedTailscale.stop();
    calling.interrupt('App closed');
    void calling.shutdown();
    if (!window.isFullScreen() && !window.isMaximized())
      remembered[mode] = window.getBounds();
    save();
  });
  let captureQuitPending = false;
  app.on('before-quit', (event) => {
    dismissIncoming();
    void calling.shutdown();
    if (
      (screenCapture.inUse || embeddedTailscale.running) &&
      !captureQuitPending
    ) {
      event.preventDefault();
      captureQuitPending = true;
      void Promise.allSettled([
        screenCapture.stop(),
        embeddedTailscale.stop(),
      ]).finally(() => app.quit());
    }
  });
  const onSuspend = () => {
    dismissIncoming();
    void screenCapture.stop();
    calling.interrupt(
      'Mac went to sleep. Start a new call after waking.',
      true,
    );
  };
  const onResume = () =>
    calling.interrupt('Mac woke up. Start a new call when ready.', true);
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('resume', onResume);
  const recoverDisplay = () => {
    if (window.isDestroyed()) return;
    window.setBounds(clampBounds(window.getBounds(), areas(), mode));
  };
  screen.on('display-removed', recoverDisplay);
  screen.on('display-metrics-changed', recoverDisplay);
  const onThemeUpdated = () => {
    if (!window.isDestroyed()) window.setBackgroundColor(windowBg());
  };
  nativeTheme.on('updated', onThemeUpdated);
  window.on('closed', () => {
    clearTimeout(saveTimer);
    dismissIncoming();
    if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.destroy();
    widgetWindow = null;
    restoreWindow = null;
    nativeTheme.removeListener('updated', onThemeUpdated);
    powerMonitor.removeListener('suspend', onSuspend);
    powerMonitor.removeListener('resume', onResume);
    screen.removeListener('display-removed', recoverDisplay);
    screen.removeListener('display-metrics-changed', recoverDisplay);
  });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'ZoomTime',
        submenu: [
          {
            label: 'Settings…',
            accelerator: 'CommandOrControl+,',
            click: () => {
              void queueWindow(restore)
                .then(() => window.webContents.send('settings:open'))
                .catch(windowError);
            },
          },
          {
            label: 'Check for Updates…',
            click: () => {
              void queueWindow(restore)
                .then(() => {
                  window.webContents.send('settings:open');
                  return updates.check();
                })
                .catch(windowError);
            },
          },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'Window',
        submenu: [
          {
            label: 'Toggle mini mode',
            accelerator: 'CommandOrControl+Shift+M',
            click: () => {
              void queueWindow(() =>
                setMode(mode === 'normal' ? 'mini' : 'normal'),
              ).catch(windowError);
            },
          },
          {
            label: 'Restore normal window',
            accelerator: 'CommandOrControl+Shift+R',
            click: () => restoreWindow?.(),
          },
          {
            label: 'Minimize',
            accelerator: 'CommandOrControl+M',
            click: () => {
              void queueWindow(minimize).catch(windowError);
            },
          },
          {
            label: 'Enter / Exit Full Screen',
            accelerator: 'Control+Command+F',
            click: () => {
              if (mode === 'normal')
                void queueWindow(() =>
                  changeFullScreen(window, !window.isFullScreen()),
                ).catch(windowError);
            },
          },
          { role: 'close' },
        ],
      },
    ]),
  );
  window.once('ready-to-show', () => window.show());
  await window.loadURL(entry);
  if (preferences.networkMode === 'embedded') {
    void embeddedTailscale.start(0);
  } else {
    embeddedTailscale.setSystemMode();
  }
  if (app.isPackaged) {
    const discoverUpdate = () => {
      void updates.checkOnFocus();
    };
    window.on('focus', discoverUpdate);
    discoverUpdate();
  }
  await calling.initialize();
  if (
    preferences.networkMode === 'embedded' &&
    calling.state.role === 'host' &&
    calling.localPort
  ) {
    embeddedTailscale.enableHostListener(calling.localPort);
  }
}
