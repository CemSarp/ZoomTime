import { Icon, ImperativeHost, MediaButton } from './primitives.tsx';
import {
  applyWindow, byId, CALL_PROTOCOL_VERSION, calling, callPhase, displayError,
  effectiveOutputVolume, media, mediaActive, mediaState, memberNames, miniStatusText,
  openShareOrStop, outputVolumeDraft, preferences, retryAudioOnly, run, runQuiet,
  settingsBusy, startOrAcceptCall, toastText, updatePreferences, validTargets, videos,
} from './store.ts';

function CallMenu() {
  const c = calling.value, m = mediaState.value, vol = effectiveOutputVolume.value;
  const { active, outgoing, reconnecting } = callPhase.value;
  const shareDisabled = !m.sharing && !m.choosingScreen && (reconnecting || !Object.values(m.peers).some((p) => p.connection === 'connected'));

  return (
    <details id="call-menu" class="call-menu">
      <summary aria-label="Call volume, participant and view actions" title="Call volume, people and video view">
        <Icon name="dots" />
      </summary>
      <div>
        <button id="share-screen" type="button" hidden={!(active && !outgoing)} disabled={shareDisabled} onClick={openShareOrStop}>
          {m.sharing ? 'Stop sharing' : m.choosingScreen ? 'Cancel screen share' : 'Share screen'}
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
  const { call, incoming, outgoing, remoteJoined } = callPhase.value;
  const participating = Boolean(call || m.capturing || localActive);
  const closeLabel = incoming ? 'Decline call' : participating ? 'Leave call' : 'Close ZoomTime';
  const miniSelfLabel = prefs.miniSelf ? 'Hide your camera preview' : 'Show your camera preview';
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
      <span id="mini-status" role="status" title={miniStatusText.value}>{miniStatusText}</span>
      <span id="screen-sharing-indicator" class="share-indicator" role="status" hidden={!m.sharing}>Sharing screen</span>
      <div class="mini-controls" role="group" aria-label="Call and window controls">
        <MediaButton id="mini-mute" kind="microphone" off={m.muted} disabled={!localActive || m.capturing} onClick={() => media.toggleMute()} />
        <MediaButton id="mini-camera" kind="camera" off={!m.cameraOn} disabled={!localActive || m.capturing} onClick={() => run(() => media.toggleCamera())} />
        <button id="mini-self" type="button" title={miniSelfLabel} aria-label={miniSelfLabel} aria-pressed={prefs.miniSelf ? 'true' : 'false'} disabled={settingsBusy.value} onClick={() => void updatePreferences({ miniSelf: !prefs.miniSelf })}>
          <Icon name="pip" />
        </button>
        <button id="restore" type="button" title="Restore normal window (Escape)" aria-label="Restore normal window" onClick={() => runQuiet(() => window.zoomtime.restore().then(applyWindow))}>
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
      <section class="stage" aria-label="Group video">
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
