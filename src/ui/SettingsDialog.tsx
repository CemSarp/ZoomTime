import { batch } from '@preact/signals';
import type { NetworkMode, ScreenQuality, ThemePreference, VideoQuality } from '../preferences.ts';
import { ImperativeHost, SelectRow, SwitchRow } from './primitives.tsx';
import {
  applyWindow, byId, calling, captureDiscovering, captureKind, captureSelectedIds,
  captureSources, captureState, captureStatsOpen, check, checkState, confirmAction,
  discoverCaptureSources, effectivePreviewSize, effectiveSpeakerEcho, formatBitrate, mediaActive,
  mediaState, networkBackend, preferences, previewSizeDraft, reportError, ringtoneBusy,
  run, runCapture, runQuiet, settingsBusy, settingsError, settingsOpen, setupBusy, speakerEchoDraft,
  speakerEchoStatusText, uiError, updatePreferences, updateState,
} from './store.ts';

const THEME_OPTS = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']] as readonly [ThemePreference, string][];
const NET_OPTS = [['embedded', 'Built-in Tailscale'], ['system', 'System Tailscale app']] as readonly [NetworkMode, string][];
const CAM_OPTS = [['360p', '360p · Data saver'], ['720p', '720p · HD'], ['1080p', '1080p · Full HD']] as readonly [VideoQuality, string][];
const SCR_OPTS = [['480p', '480p · Data saver'], ['720p', '720p · HD'], ['1080p', '1080p · Full HD'], ['1440p', '1440p · QHD']] as readonly [ScreenQuality, string][];
const KIND_OPTS = [['display', 'Display'], ['window', 'Windows · up to four']] as readonly ['display' | 'window', string][];
const CAM_BITRATE_OPTS = [['0', 'Adaptive'], ['300', '300 kbps'], ['600', '600 kbps'], ['1000', '1 Mbps'], ['1500', '1.5 Mbps'], ['2500', '2.5 Mbps']] as readonly [string, string][];
const SCR_BITRATE_OPTS = [['0', 'Adaptive'], ['1000', '1 Mbps'], ['2000', '2 Mbps'], ['4000', '4 Mbps'], ['6000', '6 Mbps'], ['10000', '10 Mbps']] as readonly [string, string][];
const BW_LIMIT_OPTS = [['0', 'Auto · 12 Mbps'], ['1500', '1.5 Mbps'], ['3000', '3 Mbps'], ['6000', '6 Mbps'], ['12000', '12 Mbps'], ['20000', '20 Mbps']] as readonly [string, string][];

async function runRingtone(op: () => Promise<import('../bridge.ts').WindowState>): Promise<void> {
  batch(() => { settingsError.value = ''; ringtoneBusy.value = true; });
  try { applyWindow(await op()); }
  catch (cause) { reportError(cause); settingsError.value = uiError.value; }
  finally { ringtoneBusy.value = false; }
}

export function SettingsDialog() {
  const prefs = preferences.value, net = networkBackend.value, c = calling.value, m = mediaState.value;
  const chk = checkState.value, cap = captureState.value, sources = captureSources.value;
  const kind = captureKind.value, capSel = captureSelectedIds.value, disc = captureDiscovering.value;
  const upd = updateState.value, busy = settingsBusy.value, chkBusy = chk.active || chk.capturing;
  const capOpts = kind === 'window'
    ? sources.windows.map((w) => ({ id: w.id, label: `${w.application} — ${w.title}` }))
    : sources.displays.map((d) => ({ id: d.id, label: `Display ${d.id} · ${d.width} × ${d.height}` }));
  const updBusy = upd?.status === 'checking' || upd?.status === 'downloading' || upd?.status === 'installing';
  const chkStatus = chk.capturing ? 'Waiting for camera and microphone permission…'
    : chk.active ? (chk.listening ? 'Devices on · listening through your output device · use headphones.' : 'Devices on · speak to check the meter. Listening is off.')
    : 'Devices are off.';
  const netStatus = net.mode === 'embedded'
    ? (net.status === 'running' && net.dnsName ? `Connected as ${net.dnsName}${net.certAvailable ? ' · HTTPS ready' : ' · Enable HTTPS in Tailscale DNS to host'}` : net.message)
    : 'Using the external Tailscale app on this Mac.';

  return (
    <dialog
      id="settings" aria-labelledby="settings-title"
      onCancel={() => void check.stop()}
      onClose={() => {
        settingsOpen.value = false;
        if (!byId<HTMLDialogElement>('settings').open) void check.stop();
        if (cap.active || cap.busy || disc) void runCapture(() => window.zoomtime.stopScreenCapture());
      }}
    >
      <div class="settings-header">
        <div><h2 id="settings-title">Settings</h2><p class="settings-description">Saved on this Mac for future calls.</p></div>
        <button id="settings-close" type="button" aria-label="Close settings" onClick={() => { void check.stop(); byId<HTMLDialogElement>('settings').close(); }}>Done</button>
      </div>

      <div class="settings-grid">
        <div class="settings-col">
          <div class="settings-group">
            <SelectRow id="theme" title="Appearance" desc="Match macOS or choose warm light or dark mode." value={prefs.theme} disabled={busy} options={THEME_OPTS} onChange={(theme) => void updatePreferences({ theme })} />
            <SwitchRow id="ringtone" title="Incoming call ringtone" desc="Play a chime and show the top call widget when someone calls." checked={prefs.ringtone} disabled={busy} onChange={(ringtone) => void updatePreferences({ ringtone })} />
            <div class="setting-row setting-action-row">
              <span><strong>Ringtone sound</strong><small id="ringtone-name">{prefs.ringtoneName ?? 'Default'}</small></span>
              <div class="setting-btn-group">
                <button id="choose-ringtone" type="button" disabled={ringtoneBusy.value} onClick={() => void runRingtone(() => window.zoomtime.chooseRingtone())}>Choose audio</button>
                <button id="reset-ringtone" type="button" disabled={ringtoneBusy.value || !prefs.ringtoneName} onClick={() => void runRingtone(() => window.zoomtime.resetRingtone())}>Use default</button>
              </div>
            </div>
            <div class="setting-row setting-action-row">
              <span><strong>Preview call alert</strong><small>Test the ringtone and top-of-screen incoming call widget.</small></span>
              <button id="test-ring" type="button" onClick={() => runQuiet(() => window.zoomtime.testIncomingRing())}>Test ring</button>
            </div>
          </div>

          <div class="settings-group">
            <SelectRow id="network-mode" title="Private network" desc="Built-in Tailscale connects automatically without installing the separate app." value={prefs.networkMode} disabled={busy} options={NET_OPTS} onChange={(networkMode) => void updatePreferences({ networkMode })} />
            <p id="network-settings-status" class="setting-help" role="status">{netStatus}</p>
            <div class="row">
              <button id="network-settings-login" class="primary" type="button" hidden={!(net.mode === 'embedded' && net.hasAuthUrl)} onClick={() => run(() => window.zoomtime.openNetworkLogin())}>Sign in to Tailscale</button>
              <button id="network-settings-logout" type="button" disabled={setupBusy.value || busy || Boolean(c.call) || c.busy || net.mode !== 'embedded' || net.status !== 'running'} onClick={() => void (async () => {
                if (await confirmAction({ title: 'Sign out of built-in Tailscale', message: 'Sign out of built-in Tailscale on this Mac? You will need to sign in again to connect.', confirmLabel: 'Sign out', danger: true }))
                  run(async () => { networkBackend.value = await window.zoomtime.logoutNetworkBackend(); });
              })()}>Sign out</button>
            </div>
          </div>

          <div class="settings-group">
            <SwitchRow id="normal-always-on-top" title="Regular window always on top" desc="Keep the main window above other apps and full-screen spaces." checked={prefs.normalAlwaysOnTop} disabled={busy} onChange={(normalAlwaysOnTop) => void updatePreferences({ normalAlwaysOnTop })} />
            <SwitchRow id="mini-always-on-top" title="Mini window always on top" desc="Keep Mini floating above other apps and full-screen video." checked={prefs.miniAlwaysOnTop} disabled={busy} onChange={(miniAlwaysOnTop) => void updatePreferences({ miniAlwaysOnTop })} />
          </div>

          <div class="settings-group">
            <SelectRow id="quality" title="Camera quality" desc="The video you send to each participant." value={prefs.quality} disabled={busy || chkBusy} options={CAM_OPTS} onChange={(quality) => void updatePreferences({ quality })} />
            <SelectRow id="camera-bitrate" title="Camera bitrate" desc="Adaptive lets WebRTC adjust automatically, or pick a per-peer cap." value={String(prefs.cameraBitrateKbps)} disabled={busy} options={CAM_BITRATE_OPTS} onChange={(v) => void updatePreferences({ cameraBitrateKbps: Number(v) })} />
            <SelectRow id="screen-bitrate" title="Screen share bitrate" desc="Adaptive picks the best rate for your screen quality and group size." value={String(prefs.screenBitrateKbps)} disabled={busy} options={SCR_BITRATE_OPTS} onChange={(v) => void updatePreferences({ screenBitrateKbps: Number(v) })} />
            <SelectRow id="bandwidth-limit" title="Internet upload limit" desc="Total outbound video budget shared across all participants in your call." value={String(prefs.bandwidthLimitKbps)} disabled={busy} options={BW_LIMIT_OPTS} onChange={(v) => void updatePreferences({ bandwidthLimitKbps: Number(v) })} />
            <p id="live-bitrate-summary" class="setting-help" role="status">
              {mediaActive.value
                ? `Live: Camera ↑ ${formatBitrate(Number(m.stats.cameraSendKbps ?? 0))} · ↓ ${formatBitrate(Number(m.stats.cameraReceiveKbps ?? 0))} · Screen ↑ ${formatBitrate(Number(m.stats.screenSendKbps ?? 0))} · ↓ ${formatBitrate(Number(m.stats.screenReceiveKbps ?? 0))}`
                : '720p with Adaptive bitrate balances sharpness and bandwidth. Lower the upload limit on slower connections.'}
            </p>
            <SwitchRow id="mirror" title="Mirror my preview" desc="Flip your own view horizontally. Others stay unchanged." checked={prefs.mirror} disabled={busy} onChange={(mirror) => void updatePreferences({ mirror })} />
            <SwitchRow id="mini-self-setting" title="Show me in mini mode" desc="Keep a small self-preview alongside your group." checked={prefs.miniSelf} disabled={busy} onChange={(miniSelf) => void updatePreferences({ miniSelf })} />
            <label class="setting-row" for="preview-size">
              <span><strong>Self-preview size</strong><small>Applies in both modes. Drag its corner to resize directly.</small></span>
              <input id="preview-size" type="range" min="18" max="45" step="1" value={String(effectivePreviewSize.value)} disabled={busy} aria-label="Self-preview size"
                onInput={(e) => { previewSizeDraft.value = Number(e.currentTarget.value); }}
                onChange={(e) => { const v = Number(e.currentTarget.value); previewSizeDraft.value = v; void updatePreferences({ previewSize: v }).finally(() => { previewSizeDraft.value = null; }); }}
              />
            </label>
          </div>

          <div class="settings-group">
            <SwitchRow id="speaker-echo-reduction" title="Reduce speaker echo" desc="Reduce movie and Mac playback picked up by your microphone." checked={effectiveSpeakerEcho.value} disabled={busy || chk.capturing || m.capturing} describedBy="speaker-echo-status"
              onChange={(checked) => { speakerEchoDraft.value = checked; void updatePreferences({ speakerEchoReduction: checked }).finally(() => { speakerEchoDraft.value = null; }); }}
            />
            <p id="speaker-echo-status" class="setting-help" role="status">{speakerEchoStatusText}</p>
            <details id="speaker-echo-info" class="speaker-echo-info">
              <summary>How it works</summary>
              <p id="speaker-echo-help" class="setting-help">Uses WebRTC echo cancellation to reduce speaker audio picked up by your microphone. Switch during a call or device check; your microphone may briefly pause. Off keeps normal call echo cancellation. macOS may ask for system-audio access. Results vary; headphones work best.</p>
            </details>
          </div>
        </div>

        <div class="settings-col">
          <section class="settings-group device-check" aria-labelledby="check-title">
            <h3 id="check-title">Camera and microphone check</h3>
            <p id="check-help" class="setting-help">Preview yourself and test your voice before calling. Nothing is sent or recorded.</p>
            <div class="row">
              <button id="check-start" type="button" hidden={chkBusy} disabled={Boolean(c.call) || m.capturing || mediaActive.value || chkBusy} onClick={() => void check.start(prefs.quality, prefs.speakerEchoReduction)}>Start check</button>
              <button id="check-stop" type="button" hidden={!chkBusy} onClick={() => void check.stop()}>Stop check</button>
            </div>
            <p id="check-status" class="setting-help" role="status">{chkStatus}</p>
            <ImperativeHost><video id="check-video" autoplay muted playsinline disablepictureinpicture aria-label="Local camera check preview" hidden /></ImperativeHost>
            <div id="check-audio" hidden={!chk.active}>
              <label for="check-level" class="setting-help">Microphone level</label>
              <ImperativeHost><meter id="check-level" min={0} max={100} value={0} aria-label="Microphone input level" /></ImperativeHost>
              <SwitchRow id="check-listen" title="Listen to my microphone" desc="Use headphones to prevent speaker feedback." checked={chk.listening} disabled={!chk.active} onChange={(v) => void check.listen(v)} />
            </div>
            <p id="check-error" class="notice" role="alert" hidden={!chk.error}>{chk.error}</p>
          </section>

          <section class="settings-group" aria-labelledby="screen-title">
            <h3 id="screen-title">Screen capture diagnostic</h3>
            <p class="setting-help">Saves a local H.264/PNG diagnostic only; nothing is sent to participants. If macOS still reports denied after toggling the switch, click <strong>Reset saved entry</strong> (or remove ZoomTime with <strong>−</strong> in System Settings), then click <strong>Allow screen access</strong> and reopen from Applications.</p>
            <div class="row">
              <button id="screen-request" type="button" disabled={cap.busy || disc} onClick={() => void runCapture(() => discoverCaptureSources(true))}>Allow screen access</button>
              <button id="screen-settings" type="button" onClick={() => void runCapture(() => window.zoomtime.openScreenCaptureSettings())}>Screen Recording settings</button>
              <button id="screen-reset" type="button" disabled={cap.busy || disc || cap.active} onClick={() => void runCapture(() => window.zoomtime.resetScreenCapturePermission())}>Reset saved entry</button>
              <button id="screen-refresh" type="button" disabled={cap.busy || disc} onClick={() => void runCapture(() => discoverCaptureSources(false))}>Refresh sources</button>
            </div>
            <SelectRow id="screen-quality" title="Screen quality" desc="Maximum resolution for your next share or local capture. Lower it for slower connections." value={prefs.screenQuality} disabled={busy} options={SCR_OPTS} onChange={(screenQuality) => void updatePreferences({ screenQuality })} />
            <SelectRow id="screen-kind" title="Capture source" desc="Capture one display or tile up to four windows." value={kind} options={KIND_OPTS} onChange={(next) => batch(() => { captureKind.value = next; captureSelectedIds.value = next === 'display' && sources.displays.length ? [sources.displays[0].id] : []; })} />
            <label for="screen-sources" class="setting-help">Select sources (Command-click for multiple windows)</label>
            <select id="screen-sources" aria-label="Screen capture sources" multiple={kind === 'window'} size={kind === 'window' ? 4 : 1} onChange={(e) => { captureSelectedIds.value = Array.from(e.currentTarget.selectedOptions, (o) => Number(o.value)); }}>
              {capOpts.map((item) => <option key={item.id} value={String(item.id)} selected={capSel.includes(item.id)}>{item.label}</option>)}
            </select>
            <div class="row">
              <button id="screen-start" type="button" disabled={cap.busy || disc || capSel.length === 0} onClick={() => void runCapture(() => window.zoomtime.startScreenCapture({ kind, ids: capSel, quality: prefs.screenQuality }))}>{cap.active ? 'Switch selected sources' : 'Start local capture'}</button>
              <button id="screen-stop" type="button" disabled={!cap.active && !cap.busy} onClick={() => void runCapture(() => window.zoomtime.stopScreenCapture())}>Stop capture</button>
              <button id="screen-reveal" type="button" hidden={!cap.canReveal} onClick={() => void runCapture(() => window.zoomtime.revealScreenCapture())}>Show local output</button>
            </div>
            <p id="screen-status" class="setting-help" role="status" aria-live="polite">{cap.message}</p>
            <details onToggle={(e) => { captureStatsOpen.value = e.currentTarget.open; }}>
              <summary>Capture performance</summary>
              <pre id="screen-statistics">{captureStatsOpen.value && cap.statistics ? JSON.stringify(cap.statistics, null, 2) : ''}</pre>
            </details>
          </section>

          <section class="settings-group" aria-labelledby="updates-title">
            <h3 id="updates-title">App updates</h3>
            <p id="update-version" class="setting-help">{upd ? `Installed version ${upd.currentVersion}` : ''}</p>
            <p id="update-status" class="setting-help" role="status" aria-live="polite">{upd?.message ?? 'Checking for a release never downloads or installs it.'}</p>
            <progress id="update-progress" max={100} value={upd?.percent ?? 0} aria-label="Update download progress" hidden={upd?.status !== 'downloading'} />
            <div class="row">
              <button id="update-check" type="button" disabled={updBusy || upd?.status === 'ready'} onClick={() => run(() => window.zoomtime.checkForUpdates())}>Check for updates</button>
              <button id="update-download" type="button" hidden={upd?.status !== 'available'} onClick={() => run(() => window.zoomtime.downloadUpdate())}>Update ZoomTime</button>
              <button id="update-install" type="button" hidden={upd?.status !== 'ready'} onClick={() => run(() => window.zoomtime.installUpdate())}>Restart to update</button>
              <button id="update-reveal" type="button" hidden={upd?.canReveal !== true} onClick={() => run(() => window.zoomtime.revealUpdate())}>Show recovery backup</button>
            </div>
            <p class="setting-help">Signed updates from CemSarp/ZoomTime on GitHub. Pairing and preferences stay on this Mac, and your previous version is kept as a backup.</p>
          </section>
        </div>
      </div>

      <p id="settings-error" class="notice" role="alert" hidden={!settingsError.value}>{settingsError.value}</p>
      <p class="setting-help settings-footnote">Shortcuts: <kbd>M</kbd> mute · <kbd>V</kbd> camera · <kbd>F</kbd> full screen · <kbd>⌘⇧S</kbd> share screen · <kbd>⌘⇧M</kbd> Mini · <kbd>Esc</kbd> restore.</p>
    </dialog>
  );
}
