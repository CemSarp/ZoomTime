import type {
  NetworkMode,
  ScreenQuality,
  ThemePreference,
  VideoQuality,
} from '../preferences.ts';
import { ImperativeHost } from './ImperativeHost.tsx';
import {
  calling,
  captureDiscovering,
  captureKind,
  captureSelectedIds,
  captureSources,
  captureState,
  captureStatsOpen,
  checkState,
  closeSettings,
  commitPreviewSize,
  discoverCaptureSources,
  effectivePreviewSize,
  effectiveSpeakerEcho,
  handleSettingsClosed,
  logoutNetwork,
  mediaActive,
  mediaState,
  networkBackend,
  preferences,
  previewSizeDraft,
  ringtoneBusy,
  run,
  runCapture,
  runQuiet,
  runRingtoneAction,
  setCaptureKind,
  setCheckListen,
  settingsBusy,
  settingsError,
  setupBusy,
  speakerEchoStatusText,
  startDeviceCheck,
  startLocalCapture,
  stopDeviceCheck,
  toggleSpeakerEcho,
  updatePreferences,
  updateState,
} from './store.ts';

export function SettingsDialog() {
  const prefs = preferences.value;
  const net = networkBackend.value;
  const c = calling.value;
  const m = mediaState.value;
  const chk = checkState.value;
  const cap = captureState.value;
  const sources = captureSources.value;
  const kind = captureKind.value;
  const capSelected = captureSelectedIds.value;
  const discovering = captureDiscovering.value;
  const upd = updateState.value;
  const busy = settingsBusy.value;
  const chkBusy = chk.active || chk.capturing;
  const capOptions =
    kind === 'window'
      ? sources.windows.map((w) => ({
          id: w.id,
          label: `${w.application} — ${w.title}`,
        }))
      : sources.displays.map((d) => ({
          id: d.id,
          label: `Display ${d.id} · ${d.width} × ${d.height}`,
        }));
  const updateBusy =
    upd?.status === 'checking' ||
    upd?.status === 'downloading' ||
    upd?.status === 'installing';

  const checkStatusText = chk.capturing
    ? 'Waiting for camera and microphone permission…'
    : chk.active
      ? chk.listening
        ? 'Devices on · listening through your output device · use headphones.'
        : 'Devices on · speak to check the meter. Listening is off.'
      : 'Devices are off.';

  const netStatusText =
    net.mode === 'embedded'
      ? net.status === 'running' && net.dnsName
        ? `Connected as ${net.dnsName}${net.certAvailable ? ' · HTTPS ready' : ' · Enable HTTPS in Tailscale DNS to host'}`
        : net.message
      : 'Using the external Tailscale app on this Mac.';

  return (
    <dialog
      id="settings"
      aria-labelledby="settings-title"
      onClose={handleSettingsClosed}
      onCancel={() => stopDeviceCheck()}
    >
      <div class="settings-header">
        <div>
          <h2 id="settings-title">Settings</h2>
          <p class="settings-description">
            Saved on this Mac for future calls.
          </p>
        </div>
        <button
          id="settings-close"
          type="button"
          aria-label="Close settings"
          onClick={closeSettings}
        >
          Done
        </button>
      </div>

      <div class="settings-grid">
        <div class="settings-col">
          <div class="settings-group">
            <label class="setting-row" for="theme">
              <span>
                <strong>Appearance</strong>
                <small>Match macOS or choose warm light or dark mode.</small>
              </span>
              <select
                id="theme"
                value={prefs.theme}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({
                    theme: e.currentTarget.value as ThemePreference,
                  })
                }
              >
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </label>
            <label class="setting-row" for="ringtone">
              <span>
                <strong>Incoming call ringtone</strong>
                <small>
                  Play a chime and show the top call widget when someone calls.
                </small>
              </span>
              <input
                id="ringtone"
                type="checkbox"
                role="switch"
                checked={prefs.ringtone}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({ ringtone: e.currentTarget.checked })
                }
              />
            </label>
            <div class="setting-row setting-action-row">
              <span>
                <strong>Ringtone sound</strong>
                <small id="ringtone-name">
                  {prefs.ringtoneName ?? 'Default'}
                </small>
              </span>
              <div class="setting-btn-group">
                <button
                  id="choose-ringtone"
                  type="button"
                  disabled={ringtoneBusy.value}
                  onClick={() =>
                    void runRingtoneAction(() =>
                      window.zoomtime.chooseRingtone(),
                    )
                  }
                >
                  Choose audio
                </button>
                <button
                  id="reset-ringtone"
                  type="button"
                  disabled={ringtoneBusy.value || !prefs.ringtoneName}
                  onClick={() =>
                    void runRingtoneAction(() =>
                      window.zoomtime.resetRingtone(),
                    )
                  }
                >
                  Use default
                </button>
              </div>
            </div>
            <div class="setting-row setting-action-row">
              <span>
                <strong>Preview call alert</strong>
                <small>
                  Test the ringtone and top-of-screen incoming call widget.
                </small>
              </span>
              <button
                id="test-ring"
                type="button"
                onClick={() => runQuiet(() => window.zoomtime.testIncomingRing())}
              >
                Test ring
              </button>
            </div>
          </div>

          <div class="settings-group">
            <label class="setting-row" for="network-mode">
              <span>
                <strong>Private network</strong>
                <small>
                  Built-in Tailscale connects automatically without installing
                  the separate app.
                </small>
              </span>
              <select
                id="network-mode"
                value={prefs.networkMode}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({
                    networkMode: e.currentTarget.value as NetworkMode,
                  })
                }
              >
                <option value="embedded">Built-in Tailscale</option>
                <option value="system">System Tailscale app</option>
              </select>
            </label>
            <p
              id="network-settings-status"
              class="setting-help"
              role="status"
            >
              {netStatusText}
            </p>
            <div class="row">
              <button
                id="network-settings-login"
                class="primary"
                type="button"
                hidden={!(net.mode === 'embedded' && net.hasAuthUrl)}
                onClick={() => run(() => window.zoomtime.openNetworkLogin())}
              >
                Sign in to Tailscale
              </button>
              <button
                id="network-settings-logout"
                type="button"
                disabled={
                  setupBusy.value ||
                  busy ||
                  Boolean(c.call) ||
                  c.busy ||
                  net.mode !== 'embedded' ||
                  net.status !== 'running'
                }
                onClick={logoutNetwork}
              >
                Sign out
              </button>
            </div>
          </div>

          <div class="settings-group">
            <label class="setting-row" for="normal-always-on-top">
              <span>
                <strong>Regular window always on top</strong>
                <small>
                  Keep the main window above other apps and full-screen spaces.
                </small>
              </span>
              <input
                id="normal-always-on-top"
                type="checkbox"
                role="switch"
                checked={prefs.normalAlwaysOnTop}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({
                    normalAlwaysOnTop: e.currentTarget.checked,
                  })
                }
              />
            </label>
            <label class="setting-row" for="mini-always-on-top">
              <span>
                <strong>Mini window always on top</strong>
                <small>
                  Keep Mini floating above other apps and full-screen video.
                </small>
              </span>
              <input
                id="mini-always-on-top"
                type="checkbox"
                role="switch"
                checked={prefs.miniAlwaysOnTop}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({
                    miniAlwaysOnTop: e.currentTarget.checked,
                  })
                }
              />
            </label>
          </div>

          <div class="settings-group">
            <label class="setting-row" for="quality">
              <span>
                <strong>Camera quality</strong>
                <small>The video you send to each participant.</small>
              </span>
              <select
                id="quality"
                value={prefs.quality}
                disabled={busy || chkBusy}
                onChange={(e) =>
                  void updatePreferences({
                    quality: e.currentTarget.value as VideoQuality,
                  })
                }
              >
                <option value="360p">360p · Data saver</option>
                <option value="720p">720p · HD</option>
                <option value="1080p">1080p · Full HD</option>
              </select>
            </label>
            <p class="setting-help">
              720p balances detail and bandwidth. 1080p uses more power and
              data.
            </p>
            <label class="setting-row" for="mirror">
              <span>
                <strong>Mirror my preview</strong>
                <small>
                  Flip your own view horizontally. Others stay unchanged.
                </small>
              </span>
              <input
                id="mirror"
                type="checkbox"
                role="switch"
                checked={prefs.mirror}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({ mirror: e.currentTarget.checked })
                }
              />
            </label>
            <label class="setting-row" for="mini-self-setting">
              <span>
                <strong>Show me in mini mode</strong>
                <small>Keep a small self-preview alongside your group.</small>
              </span>
              <input
                id="mini-self-setting"
                type="checkbox"
                role="switch"
                checked={prefs.miniSelf}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({ miniSelf: e.currentTarget.checked })
                }
              />
            </label>
            <label class="setting-row" for="preview-size">
              <span>
                <strong>Self-preview size</strong>
                <small>
                  Applies in both modes. Drag its corner to resize directly.
                </small>
              </span>
              <input
                id="preview-size"
                type="range"
                min="18"
                max="45"
                step="1"
                value={String(effectivePreviewSize.value)}
                disabled={busy}
                aria-label="Self-preview size"
                onInput={(e) => {
                  previewSizeDraft.value = Number(e.currentTarget.value);
                }}
                onChange={(e) =>
                  commitPreviewSize(Number(e.currentTarget.value))
                }
              />
            </label>
          </div>

          <div class="settings-group">
            <label class="setting-row" for="speaker-echo-reduction">
              <span>
                <strong>Reduce speaker echo</strong>
                <small>
                  Reduce movie and Mac playback picked up by your microphone.
                </small>
              </span>
              <input
                id="speaker-echo-reduction"
                type="checkbox"
                role="switch"
                aria-describedby="speaker-echo-status"
                checked={effectiveSpeakerEcho.value}
                disabled={busy || chk.capturing || m.capturing}
                onChange={(e) => toggleSpeakerEcho(e.currentTarget.checked)}
              />
            </label>
            <p id="speaker-echo-status" class="setting-help" role="status">
              {speakerEchoStatusText}
            </p>
            <details id="speaker-echo-info" class="speaker-echo-info">
              <summary>How it works</summary>
              <p id="speaker-echo-help" class="setting-help">
                Uses WebRTC echo cancellation to reduce speaker audio picked up
                by your microphone. Switch during a call or device check; your
                microphone may briefly pause. Off keeps normal call echo
                cancellation. macOS may ask for system-audio access. Results
                vary; headphones work best.
              </p>
            </details>
          </div>
        </div>

        <div class="settings-col">
          <section
            class="settings-group device-check"
            aria-labelledby="check-title"
          >
            <h3 id="check-title">Camera and microphone check</h3>
            <p id="check-help" class="setting-help">
              Preview yourself and test your voice before calling. Nothing is
              sent or recorded.
            </p>
            <div class="row">
              <button
                id="check-start"
                type="button"
                hidden={chkBusy}
                disabled={
                  Boolean(c.call) || m.capturing || mediaActive.value || chkBusy
                }
                onClick={startDeviceCheck}
              >
                Start check
              </button>
              <button
                id="check-stop"
                type="button"
                hidden={!chkBusy}
                onClick={stopDeviceCheck}
              >
                Stop check
              </button>
            </div>
            <p id="check-status" class="setting-help" role="status">
              {checkStatusText}
            </p>
            <ImperativeHost>
              <video
                id="check-video"
                autoplay
                muted
                playsinline
                disablepictureinpicture
                aria-label="Local camera check preview"
                hidden
              />
            </ImperativeHost>
            <div id="check-audio" hidden={!chk.active}>
              <label for="check-level" class="setting-help">
                Microphone level
              </label>
              <ImperativeHost>
                <meter
                  id="check-level"
                  min={0}
                  max={100}
                  value={0}
                  aria-label="Microphone input level"
                />
              </ImperativeHost>
              <label class="setting-row" for="check-listen">
                <span>
                  <strong>Listen to my microphone</strong>
                  <small>Use headphones to prevent speaker feedback.</small>
                </span>
                <input
                  id="check-listen"
                  type="checkbox"
                  role="switch"
                  checked={chk.listening}
                  disabled={!chk.active}
                  onChange={(e) => setCheckListen(e.currentTarget.checked)}
                />
              </label>
            </div>
            <p
              id="check-error"
              class="notice"
              role="alert"
              hidden={!chk.error}
            >
              {chk.error}
            </p>
          </section>

          <section class="settings-group" aria-labelledby="screen-title">
            <h3 id="screen-title">Screen capture diagnostic</h3>
            <p class="setting-help">
              Saves a local H.264/PNG diagnostic only; nothing is sent to
              participants. If macOS still reports denied after toggling the
              switch, click <strong>Reset saved entry</strong> (or remove
              ZoomTime with <strong>−</strong> in System Settings), then click{' '}
              <strong>Allow screen access</strong> and reopen from Applications.
            </p>
            <div class="row">
              <button
                id="screen-request"
                type="button"
                disabled={cap.busy || discovering}
                onClick={() => void runCapture(() => discoverCaptureSources(true))}
              >
                Allow screen access
              </button>
              <button
                id="screen-settings"
                type="button"
                onClick={() =>
                  void runCapture(() =>
                    window.zoomtime.openScreenCaptureSettings(),
                  )
                }
              >
                Screen Recording settings
              </button>
              <button
                id="screen-reset"
                type="button"
                disabled={cap.busy || discovering || cap.active}
                onClick={() =>
                  void runCapture(() =>
                    window.zoomtime.resetScreenCapturePermission(),
                  )
                }
              >
                Reset saved entry
              </button>
              <button
                id="screen-refresh"
                type="button"
                disabled={cap.busy || discovering}
                onClick={() =>
                  void runCapture(() => discoverCaptureSources(false))
                }
              >
                Refresh sources
              </button>
            </div>
            <label class="setting-row" for="screen-quality">
              <span>
                <strong>Screen quality</strong>
                <small>
                  Maximum resolution for your next share or local capture. Lower
                  it for slower connections.
                </small>
              </span>
              <select
                id="screen-quality"
                value={prefs.screenQuality}
                disabled={busy}
                onChange={(e) =>
                  void updatePreferences({
                    screenQuality: e.currentTarget.value as ScreenQuality,
                  })
                }
              >
                <option value="480p">480p · Data saver</option>
                <option value="720p">720p · HD</option>
                <option value="1080p">1080p · Full HD</option>
                <option value="1440p">1440p · QHD</option>
              </select>
            </label>
            <label class="setting-row" for="screen-kind">
              <span>
                <strong>Capture source</strong>
                <small>Capture one display or tile up to four windows.</small>
              </span>
              <select
                id="screen-kind"
                value={kind}
                onChange={(e) =>
                  setCaptureKind(
                    e.currentTarget.value as 'display' | 'window',
                  )
                }
              >
                <option value="display">Display</option>
                <option value="window">Windows · up to four</option>
              </select>
            </label>
            <label for="screen-sources" class="setting-help">
              Select sources (Command-click for multiple windows)
            </label>
            <select
              id="screen-sources"
              aria-label="Screen capture sources"
              multiple={kind === 'window'}
              size={kind === 'window' ? 4 : 1}
              onChange={(e) => {
                captureSelectedIds.value = Array.from(
                  e.currentTarget.selectedOptions,
                  (option) => Number(option.value),
                );
              }}
            >
              {capOptions.map((item) => (
                <option
                  key={item.id}
                  value={String(item.id)}
                  selected={capSelected.includes(item.id)}
                >
                  {item.label}
                </option>
              ))}
            </select>
            <div class="row">
              <button
                id="screen-start"
                type="button"
                disabled={cap.busy || discovering || capSelected.length === 0}
                onClick={startLocalCapture}
              >
                {cap.active ? 'Switch selected sources' : 'Start local capture'}
              </button>
              <button
                id="screen-stop"
                type="button"
                disabled={!cap.active && !cap.busy}
                onClick={() =>
                  void runCapture(() => window.zoomtime.stopScreenCapture())
                }
              >
                Stop capture
              </button>
              <button
                id="screen-reveal"
                type="button"
                hidden={!cap.canReveal}
                onClick={() =>
                  void runCapture(() => window.zoomtime.revealScreenCapture())
                }
              >
                Show local output
              </button>
            </div>
            <p
              id="screen-status"
              class="setting-help"
              role="status"
              aria-live="polite"
            >
              {cap.message}
            </p>
            <details
              onToggle={(e) => {
                captureStatsOpen.value = e.currentTarget.open;
              }}
            >
              <summary>Capture performance</summary>
              <pre id="screen-statistics">
                {captureStatsOpen.value && cap.statistics
                  ? JSON.stringify(cap.statistics, null, 2)
                  : ''}
              </pre>
            </details>
          </section>

          <section class="settings-group" aria-labelledby="updates-title">
            <h3 id="updates-title">App updates</h3>
            <p id="update-version" class="setting-help">
              {upd ? `Installed version ${upd.currentVersion}` : ''}
            </p>
            <p
              id="update-status"
              class="setting-help"
              role="status"
              aria-live="polite"
            >
              {upd?.message ??
                'Checking for a release never downloads or installs it.'}
            </p>
            <progress
              id="update-progress"
              max={100}
              value={upd?.percent ?? 0}
              aria-label="Update download progress"
              hidden={upd?.status !== 'downloading'}
            />
            <div class="row">
              <button
                id="update-check"
                type="button"
                disabled={updateBusy || upd?.status === 'ready'}
                onClick={() => run(() => window.zoomtime.checkForUpdates())}
              >
                Check for updates
              </button>
              <button
                id="update-download"
                type="button"
                hidden={upd?.status !== 'available'}
                onClick={() => run(() => window.zoomtime.downloadUpdate())}
              >
                Update ZoomTime
              </button>
              <button
                id="update-install"
                type="button"
                hidden={upd?.status !== 'ready'}
                onClick={() => run(() => window.zoomtime.installUpdate())}
              >
                Restart to update
              </button>
              <button
                id="update-reveal"
                type="button"
                hidden={upd?.canReveal !== true}
                onClick={() => run(() => window.zoomtime.revealUpdate())}
              >
                Show recovery backup
              </button>
            </div>
            <p class="setting-help">
              Signed updates from CemSarp/ZoomTime on GitHub. Pairing and
              preferences stay on this Mac, and your previous version is kept as
              a backup.
            </p>
          </section>
        </div>
      </div>

      <p
        id="settings-error"
        class="notice"
        role="alert"
        hidden={!settingsError.value}
      >
        {settingsError.value}
      </p>
      <p class="setting-help settings-footnote">
        Shortcuts: <kbd>M</kbd> mute · <kbd>V</kbd> camera · <kbd>⌘⇧S</kbd>{' '}
        share screen · <kbd>⌘⇧M</kbd> Mini · <kbd>Esc</kbd> restore.
      </p>
    </dialog>
  );
}
