import { CALL_PROTOCOL_VERSION } from '../src/protocol.ts';
import { microphoneConstraints, speakerEchoStatus } from '../src/audio-processing.ts';
import { DeviceCheck } from '../src/device-check.ts';
import { MediaCall } from '../src/media-call.ts';
import { GroupVideoView } from '../src/call-view.ts';
import { ScreenShare } from '../src/screen-share.ts';
import type { CallingState, CaptureAction } from '../src/calling-state.ts';
import type { ClientMessage, ServerMessage } from '../src/protocol.ts';
declare global {
  interface Window { harness: { send(message: ClientMessage): Promise<void>; authorize(action: CaptureAction | 'check' | 'permission-probe'): Promise<void>; release(): Promise<void>; event(callback: (message: ServerMessage | { type: 'action'; action: string; targetIds?: string[]; participantId?: string; volume?: number }) => void): void; result(value: unknown): void } }
}
const systemCapture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
async function probePermissions(): Promise<void> {
  let denied = false;
  try { const stream = await systemCapture({audio:true,video:true}); stream.getTracks().forEach(t=>t.stop()); }
  catch (error) { denied = (error as Error).name === 'NotAllowedError'; }
  await window.harness.authorize('permission-probe');
  try {
    const stream = await systemCapture({audio:true,video:true}); const kinds = stream.getTracks().map(t=>t.kind).sort(); stream.getTracks().forEach(t=>t.stop());
    window.harness.result({type:'permission-probe',denied,kinds});
  } catch (error) { window.harness.result({type:'permission-probe',denied,error:(error as Error).name}); }
  finally { await window.harness.release(); }
}
async function probeSpeakerEcho(): Promise<void> {
  let stream: MediaStream | null = null;
  await window.harness.authorize('check');
  try {
    stream = await systemCapture({ audio: microphoneConstraints(true), video: false });
    const track = stream.getAudioTracks()[0];
    const capabilities = track.getCapabilities().echoCancellation ?? [];
    const status = speakerEchoStatus(track, true);
    const setting = track.getSettings().echoCancellation, transitions = [];
    for (const echoCancellation of [{ ideal: 'all' }, true, { ideal: 'remote-only' }, { ideal: 'all' }, { ideal: 'remote-only' }]) {
      await track.applyConstraints({ echoCancellation }); transitions.push({ requested: echoCancellation, setting: track.getSettings().echoCancellation });
    }
    const replacements = [];
    for (const mode of ['remote-only', 'all']) {
      const replacement = await systemCapture({ audio: { ...microphoneConstraints(false), echoCancellation: { exact: mode } }, video: false });
      replacements.push({ requested: mode, setting: replacement.getAudioTracks()[0].getSettings().echoCancellation }); replacement.getTracks().forEach(t => t.stop());
    }
    window.harness.result({ type: 'echo-probe', status, capabilities, setting, transitions, replacements, live: track.readyState === 'live' });
  } finally { stream?.getTracks().forEach(t => t.stop()); await window.harness.release(); }
}
const captured: MediaStreamTrack[] = [];
let acquisitions = 0;
const identities = new WeakMap<object, string>();
const identity = (peer: object) => { if (!identities.has(peer)) identities.set(peer, crypto.randomUUID()); return identities.get(peer)!; };
const paused = new Map<string, { sender: RTCRtpSender; track: MediaStreamTrack }>();
const freezeVideo = new Map<MediaStreamTrack, () => void>();
let delayNext = false, releasePending: (() => void) | null = null, autoAccept = true;
let failVideo = false, failAudio = false, useDeviceVideo = false;
let firstPeer: RTCPeerConnection | null = null;
let mustStayMuted = false, unsafeAudioReplacement = false;
const replaceTrack = RTCRtpSender.prototype.replaceTrack;
RTCRtpSender.prototype.replaceTrack = function(track) {
  if(mustStayMuted && track?.kind==='audio' && track.enabled)unsafeAudioReplacement=true;
  return replaceTrack.call(this,track);
};
const audio = new AudioContext();
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async (constraints: MediaStreamConstraints) => {
  acquisitions++;
  if(failVideo&&constraints.video){failVideo=false;throw new DOMException('Test camera unavailable','NotReadableError');}
  if(failAudio&&constraints.audio){failAudio=false;throw new DOMException('Test microphone denied','NotAllowedError');}
  const tracks: MediaStreamTrack[] = [];
  if (constraints.video && useDeviceVideo) {
    const stream = await systemCapture({ audio: false, video: constraints.video }); tracks.push(...stream.getVideoTracks());
  } else if (constraints.video) {
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext('2d')!;
    let stopped = false;
    const draw = (time: number) => { if(stopped)return; ctx.fillStyle = `hsl(${time / 10 % 360},60%,40%)`; ctx.fillRect(0, 0, 640, 360); requestAnimationFrame(draw); }; requestAnimationFrame(draw);
    const track = canvas.captureStream(24).getVideoTracks()[0], stop = track.stop.bind(track);
    freezeVideo.set(track, () => { stopped = true; });
    track.stop = () => { stopped = true; stop(); }; tracks.push(track);
  }
  if (constraints.audio) {
    const oscillator = audio.createOscillator(), output = audio.createMediaStreamDestination(); oscillator.connect(output); oscillator.start(); await audio.resume();
    const track = output.stream.getAudioTracks()[0], stop = track.stop.bind(track); let stopped = false;
    track.stop = () => { if(!stopped){stopped=true;oscillator.stop();}stop(); }; tracks.push(track);
  }
  captured.push(...tracks);
  if (delayNext) { delayNext = false; window.harness.result({ type: 'capture-pending' }); await new Promise<void>(resolve => { releasePending = resolve; }); }
  return new MediaStream(tracks);
} });
const local = document.querySelector<HTMLVideoElement>('#local')!; local.muted = true;
const videos = new GroupVideoView(document.querySelector('#remote-grid')!, document.querySelector('#focus-person')!, () => {});
const remoteHeight = () => Math.max(0, ...[...call.connections.keys()].map(id => videos.remote(id).videoHeight));
const call = new MediaCall({ authorizeCapture: action => window.harness.authorize(action), releaseCapture: () => window.harness.release(), sendSignal: m => window.harness.send(m) },
  { local, remote: id => videos.remote(id), remoteScreen: id => videos.remoteScreen(id), removeRemote: id => videos.remove(id), changed: state => { if (latest) videos.render(latest.members, latest.call, state); window.harness.result({ type: 'media', state, liveTracks: captured.filter(t => t.readyState === 'live').length, videoHeight: remoteHeight() }); } });
const monitorGains: GainNode[] = [];
const makeGain = AudioContext.prototype.createGain;
AudioContext.prototype.createGain = function() { const gain = makeGain.call(this); monitorGains.push(gain); return gain; };
const checkVideo = document.createElement('video'); checkVideo.muted = true; document.body.append(checkVideo);
const deviceCheck = new DeviceCheck({ authorizeDeviceCheck: () => window.harness.authorize('check'), releaseDeviceCheck: () => window.harness.release() }, checkVideo,
  state => window.harness.result({ type: 'check', state, monitorGain: monitorGains.at(-1)?.gain.value, liveTracks: captured.filter(t => t.readyState === 'live').length, videoHeight: checkVideo.videoHeight }));
let latest: CallingState;
let screenTrack: MediaStreamTrack | undefined;
function beginShare() {
  return call.startScreenShare('1440p', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960; canvas.height = 540;
    const ctx = canvas.getContext('2d')!;
    const output = canvas.captureStream(24);
    screenTrack = output.getVideoTracks()[0];
    const track = screenTrack;
    const draw = () => {
      if (track.readyState === 'ended') return;
      ctx.fillStyle = '#23b4e2';
      ctx.fillRect(0, 0, 960, 540);
      ctx.fillStyle = '#fff';
      ctx.fillRect(100, 100, 200 + Date.now() % 40, 200);
      requestAnimationFrame(draw);
    };
    draw();
    return output;
  });
}
const start = (audioOnly = false, targetIds?: string[]) => call.start({ action: 'call', targetIds: targetIds ?? latest.members.filter(m => m.id !== latest.selfId && m.online).map(m => m.id) }, audioOnly);

// Decode real WebCodecs H.264 into a ScreenShare track, proving the renderer decode path end
// to end without hardware. The native helper emits Annex-B with SPS/PPS in-band on keyframes;
// VideoEncoder may emit AVCC with out-of-band parameter sets, so normalize each chunk to the
// helper's shape: reframe to Annex-B and prepend the metadata SPS/PPS to keyframes.
function avccToAnnexB(avcc: Uint8Array): Uint8Array {
  const parts: number[] = [];
  let offset = 0;
  while (offset + 4 <= avcc.length) {
    const length =
      ((avcc[offset] << 24) |
        (avcc[offset + 1] << 16) |
        (avcc[offset + 2] << 8) |
        avcc[offset + 3]) >>>
      0;
    offset += 4;
    if (length === 0 || offset + length > avcc.length) break;
    parts.push(0, 0, 0, 1);
    parts.push(...avcc.subarray(offset, offset + length));
    offset += length;
  }
  return Uint8Array.from(parts);
}
function normalizeToAnnexB(data: Uint8Array): Uint8Array {
  const annexB =
    data.length >= 3 &&
    data[0] === 0 &&
    data[1] === 0 &&
    (data[2] === 1 || (data.length >= 4 && data[2] === 0 && data[3] === 1));
  return annexB ? data : avccToAnnexB(data);
}
function parseAvcDescription(
  description: Uint8Array,
): { sps: Uint8Array; pps: Uint8Array } | null {
  if (description.length < 8) return null;
  const numSps = description[5] & 0x1f;
  if (numSps < 1) return null;
  const spsLength = (description[6] << 8) | description[7];
  if (8 + spsLength > description.length) return null;
  const sps = description.subarray(8, 8 + spsLength);
  let offset = 8 + spsLength;
  for (let i = 1; i < numSps; i++) {
    if (offset + 2 > description.length) return null;
    offset += 2 + ((description[offset] << 8) | description[offset + 1]);
  }
  if (offset + 3 > description.length) return null;
  const numPps = description[offset];
  offset += 1;
  if (numPps < 1) return null;
  const ppsLength = (description[offset] << 8) | description[offset + 1];
  offset += 2;
  if (offset + ppsLength > description.length) return null;
  return { sps, pps: description.subarray(offset, offset + ppsLength) };
}
async function runScreenShare(): Promise<void> {
  const result: Record<string, unknown> = { type: 'screen-share' };
  let track: MediaStreamTrack | null = null;
  let trackError = '';
  const share = new ScreenShare({
    onTrack: t => { track = t; },
    onError: e => { trackError = e.message; },
  });
  try {
    const chunks: { data: Uint8Array; keyframe: boolean }[] = [];
    let description: Uint8Array | null = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        chunks.push({ data, keyframe: chunk.type === 'key' });
        if (!description && meta?.decoderConfig?.description)
          description = new Uint8Array(
            meta.decoderConfig.description as ArrayBuffer,
          );
      },
      error: e => { trackError = e.message; },
    });
    encoder.configure({
      codec: 'avc1.42001e',
      width: 320,
      height: 240,
      bitrate: 500_000,
      avc: { format: 'annexb' },
    });
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d')!;
    for (let i = 0; i < 12; i++) {
      ctx.fillStyle = `hsl(${(i * 30) % 360}, 70%, 45%)`;
      ctx.fillRect(0, 0, 320, 240);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(20 + i * 20, 100, 40, 40);
      const frame = new VideoFrame(canvas, { timestamp: i * 33_333 });
      encoder.encode(frame, { keyFrame: i === 0 });
      frame.close();
    }
    await encoder.flush();
    encoder.close();
    result.encodedChunks = chunks.length;
    const parameterSets = description ? parseAvcDescription(description) : null;
    result.parameterSets = !!parameterSets;
    for (const chunk of chunks) {
      let annexB = normalizeToAnnexB(chunk.data);
      if (chunk.keyframe && parameterSets) {
        const head = Uint8Array.from([0, 0, 0, 1]);
        annexB = Uint8Array.from([
          ...head,
          ...parameterSets.sps,
          ...head,
          ...parameterSets.pps,
          ...annexB,
        ]);
      }
      const buffer = new ArrayBuffer(annexB.byteLength);
      new Uint8Array(buffer).set(annexB);
      share.push(buffer, chunk.keyframe);
    }
    const end = Date.now() + 10_000;
    while (!track && !trackError && Date.now() < end)
      await new Promise(r => setTimeout(r, 50));
    const produced = track as MediaStreamTrack | null;
    result.trackError = trackError;
    result.trackAppeared = !!produced;
    if (produced) {
      result.trackKind = produced.kind;
      result.trackLive = produced.readyState === 'live';
      await new Promise(r => setTimeout(r, 250));
      share.stop();
      result.trackAfterStop = produced.readyState;
    } else share.stop();
  } catch (error) {
    result.exception = (error as Error).message;
    share.stop();
  }
  window.harness.result(result);
}

window.harness.event(message => {
  if (message.type === 'action') {
    if (message.action === 'probe-echo') void probeSpeakerEcho();
    if (message.action === 'screen-share') void runScreenShare();
    if (message.action === 'echo-on') void call.setSpeakerEchoReduction(true);
    if (message.action === 'echo-live-on' || message.action === 'echo-live-off') {
      const enabled = message.action === 'echo-live-on'; void call.setSpeakerEchoReduction(enabled).then(() => window.harness.result({ type: 'echo-change', enabled, state: call.state }));
    }
    if (message.action === 'check-start-experimental') void deviceCheck.start('720p', true);
    if (message.action === 'check-start') void deviceCheck.start('720p');
    if (message.action === 'check-stop') void deviceCheck.stop();
    if (message.action === 'check-listen-race') {
      const context = monitorGains.at(-1)!.context as AudioContext, resume = context.resume.bind(context);
      let release!: () => void; context.resume = () => new Promise<void>(resolve => { release = resolve; });
      void (async () => { const listening = deviceCheck.listen(true); await deviceCheck.listen(false); release(); await listening; context.resume = resume; window.harness.result({ type: 'check-race', state: deviceCheck.state, monitorGain: monitorGains.at(-1)!.gain.value }); })();
    }
    if (message.action === 'check-listen') void deviceCheck.listen(true);
    if (message.action === 'check-silence') void deviceCheck.listen(false);
    if (message.action === 'check-delay') { delayNext = true; void deviceCheck.start('720p'); }
    if (message.action === 'check-fail') { failVideo = true; void deviceCheck.start('720p'); }
    if (message.action === 'probe-permissions') void probePermissions();
    if (message.action === 'use-device-video') { useDeviceVideo = true; void call.retryDevices(); }
    if (message.action === 'use-canvas-video') { useDeviceVideo = false; void call.retryDevices(); }
    if (message.action === 'fail-quality') {
      const track = (local.srcObject as MediaStream).getVideoTracks()[0], apply = track.applyConstraints.bind(track);
      track.applyConstraints = async () => { throw new DOMException('Test camera cannot change resolution', 'OverconstrainedError'); };
      void call.setQuality('1080p').then(() => window.harness.result({ type: 'quality', unexpected: true }), error => window.harness.result({ type: 'quality', failed: true, error: error.message, capture: track.getSettings() })).finally(() => { track.applyConstraints = apply; });
    }
    if (message.action === 'quality720') void call.setQuality('720p').then(() => window.harness.result({ type: 'quality', quality: '720p', capture: local.srcObject instanceof MediaStream ? local.srcObject.getVideoTracks()[0]?.getSettings() : null }));
    if (message.action === 'quality1080') void call.setQuality('1080p').then(() => window.harness.result({ type: 'quality', quality: '1080p', capture: local.srcObject instanceof MediaStream ? local.srcObject.getVideoTracks()[0]?.getSettings() : null }));
    if (message.action === 'quality360') void call.setQuality('360p').then(() => window.harness.result({ type: 'quality', quality: '360p', capture: local.srcObject instanceof MediaStream ? local.srcObject.getVideoTracks()[0]?.getSettings() : null }));
    if (message.action === 'start') { mustStayMuted=false; void start(false, message.targetIds); }
    if (message.action === 'start-screen') void beginShare();
    if (message.action === 'stop-screen') call.stopScreenShare();
    if (message.action === 'end-screen-source') {
      screenTrack?.stop(); screenTrack?.dispatchEvent(new Event('ended'));
    }
    if (message.action === 'camera') void call.toggleCamera();
    if (message.action === 'mute') { call.toggleMute(); mustStayMuted=call.state.muted; }
    if (message.action === 'hangup') call.hangup();
    if (message.action === 'recover-devices') void call.retryDevices();
    if (message.action === 'lose-camera') { const track = captured.find(t => t.kind === 'video' && t.readyState === 'live'); track?.stop(); track?.dispatchEvent(new Event('ended')); }
    if (message.action === 'freeze-video') for (const track of captured) if (track.kind === 'video' && track.readyState === 'live') freezeVideo.get(track)?.();
    if (message.action === 'delay-start') { mustStayMuted=false; delayNext = true; void start(false, message.targetIds); }
    if (message.action === 'release-capture') { releasePending?.(); releasePending = null; }
    if (message.action === 'reset-reference') firstPeer = null;
    if (message.action === 'disable-auto-accept') autoAccept=false;
    if (message.action === 'enable-auto-accept') autoAccept=true;
    if (message.action === 'output-volume' && message.volume !== undefined) videos.setOutputVolume(message.volume);
    if (message.action === 'participant-volume' && message.participantId && message.volume !== undefined) videos.setParticipantVolume(message.participantId, message.volume);
    if (message.action === 'pin') videos.pin(message.participantId ?? null);
    if (message.action === 'invite' && latest.call && message.targetIds) void window.harness.send({v:CALL_PROTOCOL_VERSION,type:'invite',callId:latest.call.id,targetIds:message.targetIds});
    if (message.action === 'pause-peer-video' && message.participantId) { const sender=call.connections.get(message.participantId)?.getSenders().find(s=>s.track?.kind==='video'); if(sender?.track){paused.set(message.participantId,{sender,track:sender.track});void sender.replaceTrack(null);} }
    if (message.action === 'resume-peer-video' && message.participantId) { const saved=paused.get(message.participantId);if(saved){void saved.sender.replaceTrack(saved.track);paused.delete(message.participantId);} }
    if (message.action === 'fail-video-start') {failVideo=true;mustStayMuted=false;void start(false, message.targetIds);}
    if (message.action === 'audio-only-start') {mustStayMuted=false;void start(true, message.targetIds);}
    if (message.action === 'fail-audio-start') {failAudio=true;mustStayMuted=false;void start(true, message.targetIds);}
    if (message.action === 'delay-next-capture') delayNext=true;
    if (message.action === 'report') { firstPeer ??= call.connection; window.harness.result({ type: 'report', state: call.state, liveTracks: captured.filter(t => t.readyState === 'live').length, videoHeight: remoteHeight(), peerState: call.connection?.connectionState, samePeer: firstPeer === call.connection, transceivers: call.connection?.getTransceivers().length, unsafeAudioReplacement, acquisitions, localTrackIds: (local.srcObject instanceof MediaStream ? local.srcObject.getTracks().map(t=>t.id) : []), cameraTrackIds: (local.srcObject instanceof MediaStream ? local.srcObject.getVideoTracks().map(t=>t.id) : []), audioEnabled: (local.srcObject instanceof MediaStream ? local.srcObject.getAudioTracks().map(t=>t.enabled) : []), screenTrackState: screenTrack?.readyState, videoCount: document.querySelectorAll('#remote-grid .participant-camera').length, peers: [...call.connections].map(([id,peer])=>({id,identity:identity(peer),connection:peer.connectionState,transceivers:peer.getTransceivers().length,videoHeight:videos.remote(id).videoHeight, screenWidth:videos.remoteScreen(id).hidden ? 0 : videos.remoteScreen(id).videoWidth, videoBitrates:peer.getTransceivers().filter(t=>t.receiver.track.kind==='video').map(t=>t.sender.getParameters().encodings[0]?.maxBitrate ?? 0),hidden:getComputedStyle(videos.remote(id).parentElement!).opacity==='0',stats:call.state.peers[id]?.stats,muted:videos.remote(id).muted,volume:videos.remote(id).volume,videoIdentity:identity(videos.remote(id))})) }); }
    return;
  }
  if (message.type === 'state') {
    latest = { role: message.selfId === message.hostId ? 'host' : 'guest', endpoint: null, selfId:message.selfId,hostId:message.hostId,groupId:message.groupId,members:message.members,busy:message.busy,network:{state:'online',message:''},call:message.call,error:null };
    call.handleState(latest);
    const own=message.call?.members.find(m=>m.id===message.selfId);
    if (autoAccept && own?.status==='invited' && own.invitationId && !call.state.capturing) { mustStayMuted=false; void call.start({action:'accept',callId:message.call!.id,invitationId:own.invitationId}); }
  } else if (message.type === 'ended') call.stop(message.reason);
  else if (message.type === 'description' || message.type === 'ice') void call.handleSignal(message);
});
window.harness.result({ type: 'ready' });
