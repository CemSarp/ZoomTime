import type { ScreenContentType } from '../preferences.ts';
import { Icon, ImperativeHost, MediaButton } from './primitives.tsx';
import {
  activeShareMode, applyWindow, byId, CALL_PROTOCOL_VERSION, callCaptureState, calling,
  callMenuOpen, callPhase, displayError, drmBannerDismissed, drmProtected, effectiveMediaVolume,
  effectiveOutputVolume, formatBitrate, hideSharerCamera, media, mediaActive, mediaState,
  mediaVolumeDraft, memberNames, miniStatusText, openShareOrStop, openSharePickerForSwitch,
  openStreamingBrowser, outputVolumeDraft, preferences, remoteSharing, retryAudioOnly, run,
  runQuiet, setShareContentTypeLive, settingsBusy, shareAudio, shareIndicatorText,
  startOrAcceptCall, streamingBrowserBusy, toastText, toggleCallFullScreen, toggleLiveShareAudio,
  toggleScreenViewerFit, updatePreferences, validTargets, videos, windowState,
} from './store.ts';

const BANDWIDTH_OPTS = [
  ['0', 'Auto · 12 Mbps'],
  ['1500', '1.5 Mbps'],
  ['3000', '3 Mbps'],
  ['6000', '6 Mbps'],
  ['12000', '12 Mbps'],
  ['20000', '20 Mbps'],
] as const;

function CallMenu() {
  const c = calling.value, m = mediaState.value, vol = effectiveOutputVolume.value, prefs = preferences.value;
  const mediaVol = effectiveMediaVolume.value;
  const { active, outgoing, reconnecting } = callPhase.value;
  const inConnectedCall = active && !outgoing;
  const fullScreen = Boolean(windowState.value?.fullScreen);
  const shareDisabled = !m.sharing && !m.choosingScreen && (reconnecting || !Object.values(m.peers).some((p) => p.connection === 'connected'));
  const showSharerCamToggle = remoteSharing.value;
  const isStealthSharing = Boolean(m.sharing && activeShareMode.value === 'stealth');
  const camSend = Number(m.stats.cameraSendKbps ?? 0), camRecv = Number(m.stats.cameraReceiveKbps ?? 0);
  const scrSend = Number(m.stats.screenSendKbps ?? 0), scrRecv = Number(m.stats.screenReceiveKbps ?? 0);
  const hasScreenFlow = Boolean(m.sharing || showSharerCamToggle || scrSend > 0 || scrRecv > 0);

  return (
    <details id="call-menu" class="call-menu" onToggle={(e) => { callMenuOpen.value = e.currentTarget.open; }}>
      <summary aria-label="Call volume, participant and view actions" title="Call volume, people and video view">
        <Icon name="dots" />
      </summary>
      <div>
        <button id="share-screen" type="button" hidden={!inConnectedCall} disabled={shareDisabled} onClick={openShareOrStop}>
          {m.sharing ? 'Stop sharing' : m.choosingScreen ? 'Cancel screen share' : 'Share screen'}
        </button>
        <button id="menu-switch-share" type="button" hidden={!isStealthSharing} onClick={openSharePickerForSwitch}>
          Switch shared source
        </button>
        <button
          id="menu-share-audio"
          type="button"
          hidden={!m.sharing}
          aria-pressed={shareAudio.value ? 'true' : 'false'}
          onClick={toggleLiveShareAudio}
        >
          {shareAudio.value ? 'Mute media audio' : 'Share media audio'}
        </button>
        {m.sharing && shareAudio.value && (
          <>
            <label class="output-volume" for="media-audio-volume">Media audio <output id="media-audio-volume-value">{mediaVol}%</output></label>
            <input
              id="media-audio-volume" type="range" min="0" max="100" step="1" value={String(mediaVol)} disabled={settingsBusy.value}
              aria-label="Shared media audio volume"
              onInput={(e) => { const v = Number(e.currentTarget.value); mediaVolumeDraft.value = v; media.setMediaAudioVolume(v); }}
              onChange={(e) => { void updatePreferences({ mediaAudioVolume: Number(e.currentTarget.value) }).finally(() => { mediaVolumeDraft.value = null; }); }}
            />
          </>
        )}
        {m.sharing && (
          <>
            <label for="menu-share-content">Optimize share for</label>
            <select
              id="menu-share-content"
              aria-label="Optimize screen share for video or text"
              value={prefs.screenContentType}
              disabled={settingsBusy.value}
              onChange={(e) => setShareContentTypeLive(e.currentTarget.value as ScreenContentType)}
            >
              <option value="video">Video &amp; movies</option>
              <option value="text">Text &amp; slides</option>
            </select>
          </>
        )}
        <button id="toggle-share-camera" type="button" hidden={!showSharerCamToggle} aria-pressed={hideSharerCamera.value ? 'true' : 'false'} onClick={() => { hideSharerCamera.value = !hideSharerCamera.value; }}>
          {hideSharerCamera.value ? 'Show sharer camera' : 'Hide sharer camera'}
        </button>
        <button id="toggle-screen-fit" type="button" hidden={!showSharerCamToggle} aria-pressed={prefs.screenViewerFit === 'fill' ? 'true' : 'false'} onClick={toggleScreenViewerFit}>
          {prefs.screenViewerFit === 'fit' ? 'Fill screen (crop edges)' : 'Fit full screen'}
        </button>
        <button id="menu-fullscreen" type="button" hidden={!c.role} onClick={() => { byId<HTMLDetailsElement>('call-menu').open = false; toggleCallFullScreen(); }}>
          {fullScreen ? 'Exit full screen' : 'Full screen'}
        </button>
        <label for="focus-person">Video view</label>
        <ImperativeHost>
          <select id="focus-person" aria-label="Pin a participant or show everyone"><option value="">Show everyone</option></select>
        </ImperativeHost>
        <label class="output-volume" for="output-volume">Call volume <output id="output-volume-value">{vol}%</output></label>
        <input
          id="output-volume" type="range" min="0" max="100" step="1" value={String(vol)} disabled={settingsBusy.value}
          aria-label="Overall call volume" aria-describedby="volume-help"
          onInput={(e) => { const v = Number(e.currentTarget.value); outputVolumeDraft.value = v; videos.setOutputVolume(v); }}
          onChange={(e) => { void updatePreferences({ outputVolume: Number(e.currentTarget.value) }).finally(() => { outputVolumeDraft.value = null; }); }}
        />
        <p id="volume-help" class="volume-help">Only what you hear. macOS output volume still applies.</p>
        <ImperativeHost><div id="participant-volumes" role="group" aria-label="Participant volumes" /></ImperativeHost>
        <div id="menu-bitrates" class="menu-bitrates" hidden={!inConnectedCall}>
          <div class="bitrate-readout" role="status">
            <span>Cam ↑ {formatBitrate(camSend)} · ↓ {formatBitrate(camRecv)}</span>
            {hasScreenFlow && <span>Screen ↑ {formatBitrate(scrSend)} · ↓ {formatBitrate(scrRecv)}</span>}
          </div>
          <label for="menu-bandwidth-limit">Upload limit</label>
          <select
            id="menu-bandwidth-limit" aria-label="Internet upload bandwidth limit"
            value={String(prefs.bandwidthLimitKbps)} disabled={settingsBusy.value}
            onChange={(e) => { void updatePreferences({ bandwidthLimitKbps: Number(e.currentTarget.value) }); }}
          >
            {BANDWIDTH_OPTS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </div>
        <button id="mini-people" type="button" hidden={!c.role} onClick={() => runQuiet(async () => {
          applyWindow(await window.zoomtime.restore());
          byId<HTMLDetailsElement>('call-menu').open = false;
          const group = byId('group'); group.scrollIntoView({ block: 'start' }); group.focus();
        })}>People and invitations</button>
      </div>
    </details>
  );
}

function StageOverlay() {
  const c = calling.value, m = mediaState.value, localActive = mediaActive.value, prefs = preferences.value;
  const cap = callCaptureState.value;
  const { call, incoming, outgoing, remoteJoined } = callPhase.value;
  const fullScreen = Boolean(windowState.value?.fullScreen);
  const participating = Boolean(call || m.capturing || localActive);
  const closeLabel = incoming ? 'Decline call' : participating ? 'Leave call' : 'Close ZoomTime';
  const restoreLabel = fullScreen ? 'Exit full screen (Escape)' : 'Restore normal window (Escape)';
  const miniSelfLabel = prefs.miniSelf ? 'Hide your camera preview' : 'Show your camera preview';
  const isStealthSharing = Boolean(m.sharing && activeShareMode.value === 'stealth');
  const showDrmBanner = Boolean(m.sharing && drmProtected.value && !drmBannerDismissed.value);
  const showAudioPermBanner = Boolean(m.sharing && shareAudio.value && cap.audioActive === false && !showDrmBanner);
  const title = m.capturing ? 'Waiting for permission…'
    : incoming && call ? `${memberNames([call.callerId])} is calling.`
    : outgoing ? 'Calling…' : c.busy ? 'Private call in progress' : 'Your private group.';
  const detail = incoming && call
    ? `In this call: ${memberNames(call.members.filter((x) => x.status === 'joined').map((x) => x.id))}. Accept to share your camera and microphone.`
    : !c.role ? 'Pair your Macs, then choose who to call.'
    : c.busy && !call ? 'Ask a participant to invite you.' : 'Choose named members below. Everyone joins explicitly.';

  return (
    <>
      <div id="empty" hidden={remoteJoined > 0}>
        <span class="avatar" aria-hidden="true"><Icon name="brand" /></span>
        <h2 id="partner-title">{title}</h2>
        <p id="partner-detail">{detail}</p>
      </div>
      <span id="mini-status" role="status" title={windowState.value?.mode === 'mini' ? miniStatusText.value : undefined}>{miniStatusText}</span>
      <div
        id="screen-sharing-indicator"
        class="share-indicator"
        role="status"
        data-paused={String(Boolean(cap.paused))}
        hidden={!m.sharing}
      >
        <span class="share-indicator-text">{shareIndicatorText}</span>
        {isStealthSharing && (
          <button id="switch-share-source" type="button" onClick={openSharePickerForSwitch}>Switch</button>
        )}
        <button id="stop-share-pill" type="button" onClick={() => media.stopScreenShare()}>Stop</button>
      </div>
      <div id="stage-drm-banner" class="stage-banner" role="alert" hidden={!showDrmBanner}>
        <span>Video area looks black (DRM protection). Play in the streaming browser for full video.</span>
        <button type="button" disabled={streamingBrowserBusy.value} onClick={() => { void openStreamingBrowser('auto'); }}>Open streaming browser</button>
        <button type="button" onClick={() => { drmBannerDismissed.value = true; }}>Dismiss</button>
      </div>
      <div id="stage-audio-banner" class="stage-banner" role="status" hidden={!showAudioPermBanner}>
        <span>Allow System Audio Recording so participants hear media audio.</span>
        <button type="button" onClick={() => runQuiet(() => window.zoomtime.openAudioCaptureSettings?.() ?? window.zoomtime.openScreenCaptureSettings())}>Open System Settings</button>
      </div>
      <div class="mini-hover-apron" aria-hidden="true" />
      <div class="mini-controls" role="group" aria-label="Call and window controls">
        <MediaButton id="mini-mute" kind="microphone" off={m.muted} disabled={!localActive || m.capturing} onClick={() => media.toggleMute()} />
        <MediaButton id="mini-camera" kind="camera" off={!m.cameraOn} disabled={!localActive || m.capturing} onClick={() => run(() => media.toggleCamera())} />
        <button id="mini-self" type="button" title={miniSelfLabel} aria-label={miniSelfLabel} aria-pressed={prefs.miniSelf ? 'true' : 'false'} disabled={settingsBusy.value} onClick={() => void updatePreferences({ miniSelf: !prefs.miniSelf })}>
          <Icon name="pip" />
        </button>
        <button id="restore" type="button" title={restoreLabel} aria-label={fullScreen ? 'Exit full screen' : 'Restore normal window'} onClick={() => runQuiet(() => window.zoomtime.restore().then(applyWindow))}>
          <Icon name="restore" />
        </button>
        <button id="close" class="danger" type="button" title={closeLabel} aria-label={closeLabel} data-participating={String(participating)} onClick={() => { if (participating) media.hangup(); else runQuiet(() => window.zoomtime.close()); }}>
          <Icon name="hangup" class="close-call" /><Icon name="close" class="close-window" />
        </button>
      </div>
    </>
  );
}

function CallControlsBar() {
  const c = calling.value, m = mediaState.value, localActive = mediaActive.value;
  const { call, own, incoming, active, outgoing } = callPhase.value;
  const fullScreen = Boolean(windowState.value?.fullScreen);
  const targets = validTargets.value, names = memberNames(targets);
  const ready = Boolean(c.role && c.network.state === 'online' && !c.busy && !call && targets.length > 0);
  const message = displayError.value;
  const needsResume = Object.values(m.peers).some((p) => p.error === 'Click Resume audio to start participant playback.');

  return (
    <>
      <div class="controls" role="group" aria-label="Call controls">
        <button id="call" class="primary pill-btn" type="button" hidden={Boolean(call || m.capturing || localActive)} disabled={!ready || m.capturing} onClick={() => startOrAcceptCall({ action: 'call', targetIds: targets })}>
          {names ? `Call ${names}` : 'Select people to call'}
        </button>
        <button id="accept" class="accept-btn pill-btn" type="button" hidden={!(incoming && !m.capturing)} onClick={() => call && own?.invitationId && startOrAcceptCall({ action: 'accept', callId: call.id, invitationId: own.invitationId })}>Accept call</button>
        <button id="reject" class="pill-btn" type="button" hidden={!(incoming && !m.capturing)} onClick={() => media.hangup()}>Decline</button>
        <button id="cancel" class="pill-btn" type="button" hidden={!(outgoing || m.capturing || (localActive && !call))} onClick={() => media.hangup()}>Cancel</button>
        <MediaButton id="mute" kind="microphone" off={m.muted} hidden={!(active && !outgoing)} disabled={!localActive || m.capturing} onClick={() => media.toggleMute()} />
        <MediaButton id="camera" kind="camera" off={!m.cameraOn} hidden={!(active && !outgoing)} disabled={!localActive || m.capturing} onClick={() => run(() => media.toggleCamera())} />
        <button id="hangup" class="danger pill-btn" type="button" hidden={!(active && !outgoing)} onClick={() => media.hangup()}>Leave call</button>
        <button id="invite-members" class="pill-btn" type="button" hidden={!active} disabled={!targets.length || m.capturing} onClick={() => run(async () => { if (call) await window.zoomtime.sendSignal({ v: CALL_PROTOCOL_VERSION, type: 'invite', callId: call.id, targetIds: targets }); })}>
          {names ? `Invite ${names}` : 'Select people to invite'}
        </button>
        <span class="spacer" />
        <button id="toggle-fullscreen" class="pill-btn subtle-btn" type="button" hidden={!c.role} title="View call in full screen (F)" onClick={toggleCallFullScreen}>
          {fullScreen ? 'Exit full screen' : 'Full screen'}
        </button>
        <button id="mini" class="pill-btn subtle-btn" type="button" title="Float above other windows (⌘⇧M)" onClick={() => runQuiet(() => window.zoomtime.setMode('mini').then(applyWindow))}>Mini window ↘</button>
      </div>
      <p id="error" class="notice" role="alert" hidden={!message}>{message}</p>
      <div class="recovery">
        <button id="audio-only" type="button" hidden={!(m.audioOnlyOffered && !m.capturing)} onClick={retryAudioOnly}>Try microphone only</button>
        <button id="devices" type="button" hidden={!(active && m.error && !m.capturing)} onClick={() => run(() => media.retryDevices())}>Recover devices</button>
        <button id="resume-audio" type="button" hidden={!needsResume} onClick={() => run(() => media.resumeAudio())}>Resume audio</button>
      </div>
      <p id="toast" role="status" class="toast-msg">{toastText}</p>
    </>
  );
}

export function Stage() {
  return (
    <div class="stage-column">
      <section
        class="stage" aria-label="Group video"
        onDblClick={(e) => {
          const target = e.target as HTMLElement | null;
          if (!calling.value.call || target?.closest('button, select, input, details, .self-preview, .participant-camera, .share-indicator, .stage-banner')) return;
          toggleCallFullScreen();
        }}
      >
        <ImperativeHost><div id="remote-grid" class="remote-grid" data-count="0" data-pinned="false" /></ImperativeHost>
        <CallMenu />
        <StageOverlay />
        <ImperativeHost>
          <div id="self-preview" class="self-preview" hidden>
            <video id="local" autoplay muted playsinline disablepictureinpicture aria-label="Your muted self-preview" />
            <span aria-hidden="true">You</span>
          </div>
        </ImperativeHost>
      </section>
      <CallControlsBar />
    </div>
  );
}
