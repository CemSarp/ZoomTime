import { ImperativeHost } from './ImperativeHost.tsx';
import {
  acceptCall,
  calling,
  callPhase,
  closeOrHangup,
  commitOutputVolume,
  displayError,
  effectiveOutputVolume,
  hangupCall,
  inviteSelected,
  mediaActive,
  mediaState,
  memberNames,
  miniStatusText,
  openMiniPeople,
  openShareOrStop,
  preferences,
  restoreWindow,
  resumeAudio,
  retryAudioOnly,
  retryDevices,
  setMiniMode,
  setOutputVolumeLive,
  settingsBusy,
  startCall,
  toastText,
  toggleCamera,
  toggleMute,
  updatePreferences,
  validTargets,
} from './store.ts';

function MediaButton(props: {
  id: string;
  kind: 'microphone' | 'camera';
  off: boolean;
  disabled?: boolean;
  hidden?: boolean;
  onClick: () => void;
}) {
  const { id, kind, off, disabled, hidden, onClick } = props;
  const label =
    kind === 'microphone'
      ? off
        ? 'Unmute microphone'
        : 'Mute microphone'
      : off
        ? 'Turn camera on'
        : 'Turn camera off';
  return (
    <button
      id={id}
      type="button"
      class="media-button"
      title={label}
      aria-label={label}
      aria-pressed={off ? 'true' : 'false'}
      data-symbol={`${kind}-${off}`}
      data-off={String(off)}
      disabled={disabled}
      hidden={hidden}
      onClick={onClick}
    >
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        focusable="false"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        {kind === 'microphone' ? (
          <>
            <rect x="9" y="3" width="6" height="12" rx="3" />
            <path d="M6 10v2a6 6 0 0 0 12 0v-2M12 18v3M9 21h6" />
          </>
        ) : (
          <>
            <rect x="3" y="6" width="12" height="12" rx="3" />
            <path d="m15 10 6-3v10l-6-3" />
          </>
        )}
        {off && <path data-slash="true" d="m3 3 18 18" />}
      </svg>
    </button>
  );
}

// Isolated zero-signal containers owned imperatively by GroupVideoView & MediaCall
function RemoteGridHost() {
  return (
    <ImperativeHost>
      <div
        id="remote-grid"
        class="remote-grid"
        data-count="0"
        data-pinned="false"
      />
    </ImperativeHost>
  );
}

function FocusSelectHost() {
  return (
    <ImperativeHost>
      <select
        id="focus-person"
        aria-label="Pin a participant or show everyone"
      >
        <option value="">Show everyone</option>
      </select>
    </ImperativeHost>
  );
}

function ParticipantVolumesHost() {
  return (
    <ImperativeHost>
      <div
        id="participant-volumes"
        role="group"
        aria-label="Participant volumes"
      />
    </ImperativeHost>
  );
}

function SelfPreviewHost() {
  return (
    <ImperativeHost>
      <div id="self-preview" class="self-preview" hidden>
        <video
          id="local"
          autoplay
          muted
          playsinline
          disablepictureinpicture
          aria-label="Your muted self-preview"
        />
        <span aria-hidden="true">You</span>
      </div>
    </ImperativeHost>
  );
}

function CallMenu() {
  const c = calling.value;
  const m = mediaState.value;
  const { active, outgoing, reconnecting } = callPhase.value;
  const volume = effectiveOutputVolume.value;
  const hasConnectedPeer = Object.values(m.peers).some(
    (peer) => peer.connection === 'connected',
  );
  const shareDisabled =
    !m.sharing && !m.choosingScreen && (reconnecting || !hasConnectedPeer);

  return (
    <details id="call-menu" class="call-menu">
      <summary
        aria-label="Call volume, participant and view actions"
        title="Call volume, people and video view"
      >
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          focusable="false"
          fill="currentColor"
        >
          <circle cx="5" cy="12" r="1.7" />
          <circle cx="12" cy="12" r="1.7" />
          <circle cx="19" cy="12" r="1.7" />
        </svg>
      </summary>
      <div>
        <button
          id="share-screen"
          type="button"
          hidden={!(active && !outgoing)}
          disabled={shareDisabled}
          onClick={openShareOrStop}
        >
          {m.sharing
            ? 'Stop sharing'
            : m.choosingScreen
              ? 'Cancel screen share'
              : 'Share screen'}
        </button>
        <label for="focus-person">Video view</label>
        <FocusSelectHost />
        <label class="output-volume" for="output-volume">
          Call volume <output id="output-volume-value">{volume}%</output>
        </label>
        <input
          id="output-volume"
          type="range"
          min="0"
          max="100"
          step="1"
          value={String(volume)}
          disabled={settingsBusy.value}
          aria-label="Overall call volume"
          aria-describedby="volume-help"
          onInput={(e) => setOutputVolumeLive(Number(e.currentTarget.value))}
          onChange={(e) => commitOutputVolume(Number(e.currentTarget.value))}
        />
        <p id="volume-help" class="volume-help">
          Only what you hear. macOS output volume still applies.
        </p>
        <ParticipantVolumesHost />
        <button
          id="mini-people"
          type="button"
          hidden={!c.role}
          onClick={openMiniPeople}
        >
          People and invitations
        </button>
      </div>
    </details>
  );
}

function StageOverlay() {
  const c = calling.value;
  const m = mediaState.value;
  const localActive = mediaActive.value;
  const prefs = preferences.value;
  const { call, incoming, outgoing, remoteJoined } = callPhase.value;
  const miniStatus = miniStatusText.value;
  const participating = Boolean(call || m.capturing || localActive);
  const closeLabel = incoming
    ? 'Decline call'
    : participating
      ? 'Leave call'
      : 'Close ZoomTime';
  const miniSelfLabel = prefs.miniSelf
    ? 'Hide your camera preview'
    : 'Show your camera preview';
  const partnerTitle = m.capturing
    ? 'Waiting for permission…'
    : incoming && call
      ? `${memberNames([call.callerId])} is calling.`
      : outgoing
        ? 'Calling…'
        : c.busy
          ? 'Private call in progress'
          : 'Your private group.';
  const partnerDetail =
    incoming && call
      ? `In this call: ${memberNames(
          call.members.filter((x) => x.status === 'joined').map((x) => x.id),
        )}. Accept to share your camera and microphone.`
      : !c.role
        ? 'Pair your Macs, then choose who to call.'
        : c.busy && !call
          ? 'Ask a participant to invite you.'
          : 'Choose named members below. Everyone joins explicitly.';

  return (
    <>
      <div id="empty" hidden={remoteJoined > 0}>
        <span class="avatar" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="currentColor">
            <rect x="2.5" y="6.5" width="13" height="11" rx="3.5" />
            <path d="M16.5 10.2 21 7.6a1.1 1.1 0 0 1 1.65.95v6.9a1.1 1.1 0 0 1-1.65.95l-4.5-2.6Z" />
          </svg>
        </span>
        <h2 id="partner-title">{partnerTitle}</h2>
        <p id="partner-detail">{partnerDetail}</p>
      </div>
      <span id="mini-status" role="status" title={miniStatus}>
        {miniStatus}
      </span>
      <span
        id="screen-sharing-indicator"
        class="share-indicator"
        role="status"
        hidden={!m.sharing}
      >
        Sharing screen
      </span>
      <div
        class="mini-controls"
        role="group"
        aria-label="Call and window controls"
      >
        <MediaButton
          id="mini-mute"
          kind="microphone"
          off={m.muted}
          disabled={!localActive || m.capturing}
          onClick={toggleMute}
        />
        <MediaButton
          id="mini-camera"
          kind="camera"
          off={!m.cameraOn}
          disabled={!localActive || m.capturing}
          onClick={toggleCamera}
        />
        <button
          id="mini-self"
          type="button"
          title={miniSelfLabel}
          aria-label={miniSelfLabel}
          aria-pressed={prefs.miniSelf ? 'true' : 'false'}
          disabled={settingsBusy.value}
          onClick={() => void updatePreferences({ miniSelf: !prefs.miniSelf })}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <rect x="13" y="11" width="5" height="6" rx="1" />
          </svg>
        </button>
        <button
          id="restore"
          type="button"
          title="Restore normal window (Escape)"
          aria-label="Restore normal window"
          onClick={restoreWindow}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M14 4h6v6M20 4l-7 7M4 14v6h6M4 20l7-7" />
          </svg>
        </button>
        <button
          id="close"
          class="danger"
          type="button"
          title={closeLabel}
          aria-label={closeLabel}
          data-participating={String(participating)}
          onClick={closeOrHangup}
        >
          <svg
            class="close-call"
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M3 14v-3c5-5 13-5 18 0v3l-5 1v-4a13 13 0 0 0-8 0v4z" />
          </svg>
          <svg
            class="close-window"
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
    </>
  );
}

function CallControlsBar() {
  const c = calling.value;
  const m = mediaState.value;
  const localActive = mediaActive.value;
  const { call, incoming, active, outgoing } = callPhase.value;
  const targets = validTargets.value;
  const names = memberNames(targets);
  const ready = Boolean(
    c.role &&
      c.network.state === 'online' &&
      !c.busy &&
      !call &&
      targets.length > 0,
  );
  const message = displayError.value;
  const needsResumeAudio = Object.values(m.peers).some(
    (p) => p.error === 'Click Resume audio to start participant playback.',
  );

  return (
    <>
      <div class="controls" role="group" aria-label="Call controls">
        <button
          id="call"
          class="primary pill-btn"
          type="button"
          hidden={Boolean(call || m.capturing || localActive)}
          disabled={!ready || m.capturing}
          onClick={startCall}
        >
          {names ? `Call ${names}` : 'Select people to call'}
        </button>
        <button
          id="accept"
          class="accept-btn pill-btn"
          type="button"
          hidden={!(incoming && !m.capturing)}
          onClick={() => acceptCall(false)}
        >
          Accept call
        </button>
        <button
          id="reject"
          class="pill-btn"
          type="button"
          hidden={!(incoming && !m.capturing)}
          onClick={hangupCall}
        >
          Decline
        </button>
        <button
          id="cancel"
          class="pill-btn"
          type="button"
          hidden={!(outgoing || m.capturing || (localActive && !call))}
          onClick={hangupCall}
        >
          Cancel
        </button>
        <MediaButton
          id="mute"
          kind="microphone"
          off={m.muted}
          hidden={!(active && !outgoing)}
          disabled={!localActive || m.capturing}
          onClick={toggleMute}
        />
        <MediaButton
          id="camera"
          kind="camera"
          off={!m.cameraOn}
          hidden={!(active && !outgoing)}
          disabled={!localActive || m.capturing}
          onClick={toggleCamera}
        />
        <button
          id="hangup"
          class="danger pill-btn"
          type="button"
          hidden={!(active && !outgoing)}
          onClick={hangupCall}
        >
          Leave call
        </button>
        <button
          id="invite-members"
          class="pill-btn"
          type="button"
          hidden={!active}
          disabled={!targets.length || m.capturing}
          onClick={inviteSelected}
        >
          {names ? `Invite ${names}` : 'Select people to invite'}
        </button>
        <span class="spacer" />
        <button
          id="mini"
          class="pill-btn subtle-btn"
          type="button"
          title="Float above other windows (⌘⇧M)"
          onClick={setMiniMode}
        >
          Mini window ↘
        </button>
      </div>
      <p id="error" class="notice" role="alert" hidden={!message}>
        {message}
      </p>
      <div class="recovery">
        <button
          id="audio-only"
          type="button"
          hidden={!(m.audioOnlyOffered && !m.capturing)}
          onClick={retryAudioOnly}
        >
          Try microphone only
        </button>
        <button
          id="devices"
          type="button"
          hidden={!(active && m.error && !m.capturing)}
          onClick={retryDevices}
        >
          Recover devices
        </button>
        <button
          id="resume-audio"
          type="button"
          hidden={!needsResumeAudio}
          onClick={resumeAudio}
        >
          Resume audio
        </button>
      </div>
      <p id="toast" role="status" class="toast-msg">
        {toastText}
      </p>
    </>
  );
}

export function Stage() {
  return (
    <div class="stage-column">
      <section class="stage" aria-label="Group video">
        <RemoteGridHost />
        <CallMenu />
        <StageOverlay />
        <SelfPreviewHost />
      </section>
      <CallControlsBar />
    </div>
  );
}
