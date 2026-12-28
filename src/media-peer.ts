import { validLoopbackTurnUrl, type LoopbackIceConfig } from './calling-state.ts';
import { CALL_PROTOCOL_VERSION, type ClientMessage, type MediaStatus, type PeerSnapshot, type ServerMessage } from './protocol.ts';

export interface MediaPeerState {
  connection: string;
  stale: boolean;
  error: string | null;
  screenError?: string;
  audioLevel: number | null;
  stats: Record<string, string | number>;
}
interface PeerOptions {
  selfId: string;
  callId: string;
  snapshot: PeerSnapshot;
  stream: MediaStream;
  remote: HTMLVideoElement;
  iceConfig?: LoopbackIceConfig;
  remoteScreen?(): HTMLVideoElement;
  send(message: ClientMessage): Promise<void>;
  changed(): void;
}

export interface SdpTuningOptions {
  stereoAudio?: boolean;
  screenStartBitrateKbps?: number;
}

// Pure SDP tuning (zero protocol version bump, 100% backward compatible):
// 1. Audio section: enables true stereo Opus (`stereo=1;sprop-stereo=1;maxaveragebitrate=128000`)
//    so shared movies/music keep full L/R separation instead of collapsing to mono speech.
// 2. Video sections (consistent across all bundled m=video sections per RFC 8843 max-bundle
//    so payload types never collide): adds `x-google-start-bitrate` on VP9/AV1 (used by the
//    screen transceiver; camera uses H.264) so 1080p/1440p shares start crisp from second 1
//    instead of ramping up from 300 kbps / 640x360.
export function tuneSessionDescription(sdp: string, opts: SdpTuningOptions = {}): string {
  if (!sdp || !sdp.includes('m=')) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const sections: string[][] = [];
  for (const line of lines) {
    if (line.startsWith('m=') || sections.length === 0) sections.push([line]);
    else sections[sections.length - 1].push(line);
  }

  for (let s = 0; s < sections.length; s++) {
    const sec = sections[s];
    const header = sec[0] ?? '';
    if (opts.stereoAudio && header.startsWith('m=audio ')) {
      const opusPts: string[] = [];
      for (const line of sec) {
        const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
        if (m) opusPts.push(m[1]);
      }
      for (const pt of opusPts) {
        const fmtpIdx = sec.findIndex((l) => l.startsWith(`a=fmtp:${pt} `));
        if (fmtpIdx >= 0) {
          let line = sec[fmtpIdx];
          if (!/\buseinbandfec=/.test(line)) line += ';useinbandfec=1';
          if (!/\bstereo=/.test(line)) line += ';stereo=1';
          if (!/\bsprop-stereo=/.test(line)) line += ';sprop-stereo=1';
          if (!/\bmaxaveragebitrate=/.test(line)) line += ';maxaveragebitrate=128000';
          sec[fmtpIdx] = line;
        } else {
          const rtpIdx = sec.findIndex((l) => l.startsWith(`a=rtpmap:${pt} `));
          if (rtpIdx >= 0) {
            sec.splice(
              rtpIdx + 1,
              0,
              `a=fmtp:${pt} minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000`,
            );
          }
        }
      }
    } else if (header.startsWith('m=video ')) {
      const startKbps = opts.screenStartBitrateKbps ?? 0;
      if (startKbps > 0) {
        const targetPts: string[] = [];
        for (const line of sec) {
          const m = /^a=rtpmap:(\d+)\s+(?:VP9|AV1)\/90000/i.exec(line);
          if (m) targetPts.push(m[1]);
        }
        for (const pt of targetPts) {
          const fmtpIdx = sec.findIndex((l) => l.startsWith(`a=fmtp:${pt} `));
          if (fmtpIdx >= 0) {
            if (!/\bx-google-start-bitrate=/.test(sec[fmtpIdx])) {
              sec[fmtpIdx] += `;x-google-start-bitrate=${Math.round(startKbps)}`;
            }
          } else {
            const rtpIdx = sec.findIndex((l) => l.startsWith(`a=rtpmap:${pt} `));
            if (rtpIdx >= 0) {
              sec.splice(rtpIdx + 1, 0, `a=fmtp:${pt} x-google-start-bitrate=${Math.round(startKbps)}`);
            }
          }
        }
      }
    }
  }
  return sections.flat().join(eol);
}

let cachedCameraPrefs: RTCRtpCodec[] | null | undefined;
let cachedScreenPrefs: RTCRtpCodec[] | null | undefined;
function preferredCameraCodecs(): RTCRtpCodec[] | null {
  if (cachedCameraPrefs !== undefined) return cachedCameraPrefs;
  if (typeof RTCRtpReceiver === 'undefined' || typeof RTCRtpReceiver.getCapabilities !== 'function') {
    cachedCameraPrefs = null;
    return null;
  }
  const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
  const h264 = codecs?.filter((c) => c.mimeType.toLowerCase() === 'video/h264') ?? [];
  if (!codecs?.length || !h264.length) {
    cachedCameraPrefs = null;
    return null;
  }
  const support = codecs.filter((c) => ['video/rtx', 'video/red', 'video/ulpfec'].includes(c.mimeType.toLowerCase()));
  cachedCameraPrefs = [...h264, ...support, ...codecs.filter((c) => !h264.includes(c) && !support.includes(c))];
  return cachedCameraPrefs;
}
// Electron 44's sandboxed WebRTC encoder chokes to 0.5-4.1 fps on H.264/H.265 at >=1080p,
// while VP9 (profile-id=0) and AV1 (profile=0) sustain 29+ fps at full 2560x1440 (~5 ms/frame).
// Prefer VP9 -> AV1 -> VP8 -> H.264 on the screen transceiver while keeping H.264 for camera.
function preferredScreenCodecs(): RTCRtpCodec[] | null {
  if (cachedScreenPrefs !== undefined) return cachedScreenPrefs;
  if (typeof RTCRtpReceiver === 'undefined' || typeof RTCRtpReceiver.getCapabilities !== 'function') {
    cachedScreenPrefs = null;
    return null;
  }
  const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
  if (!codecs?.length) {
    cachedScreenPrefs = null;
    return null;
  }
  const vp9 = codecs.filter((c) => c.mimeType.toLowerCase() === 'video/vp9');
  const av1 = codecs.filter((c) => c.mimeType.toLowerCase() === 'video/av1');
  const vp8 = codecs.filter((c) => c.mimeType.toLowerCase() === 'video/vp8');
  const primary = [...vp9, ...av1, ...vp8];
  if (!primary.length) {
    cachedScreenPrefs = preferredCameraCodecs();
    return cachedScreenPrefs;
  }
  const support = codecs.filter((c) => ['video/rtx', 'video/red', 'video/ulpfec'].includes(c.mimeType.toLowerCase()));
  cachedScreenPrefs = [...primary, ...support, ...codecs.filter((c) => !primary.includes(c) && !support.includes(c))];
  return cachedScreenPrefs;
}

export class MediaPeer {
  readonly connection: RTCPeerConnection;
  readonly remoteId: string;
  private options: PeerOptions;
  private snapshot: PeerSnapshot;
  private stream: MediaStream;
  private sharing: { track: MediaStreamTrack; camera: number; screen: number; degradation?: RTCDegradationPreference } | null = null;
  private cameraMaxBitrate: number | undefined;
  private shareVideo: HTMLVideoElement | null = null;
  private remoteMedia: MediaStatus = { audio: false, video: false };
  private value: MediaPeerState = { connection: 'new', stale: false, error: null, audioLevel: null, stats: {} };
  private readonly embeddedMode: boolean;
  private closed = false;
  private queue = Promise.resolve();
  private makingOffer = false;
  private offered = 0;
  private remoteGeneration = 0;
  private localGeneration = 0;
  private confirmedGeneration = 0;
  private earlyIce: { generation: number; candidate: RTCIceCandidateInit | null }[] = [];
  private localIce: RTCIceCandidateInit[] = [];
  private ufrags = new Map<string, number>();
  private initialTimer: ReturnType<typeof setTimeout> | undefined;
  private outageTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryRequested = false;
  private statsBusy = false;
  private wasDetailed = false;
  private last = { at: 0, sent: 0, received: 0, camSent: 0, screenSent: 0, camRecv: 0, screenRecv: 0, frames: 0, screenFrames: 0, screenEncoded: 0, frameAt: Date.now() };

  constructor(options: PeerOptions) {
    this.options = options;
    this.snapshot = options.snapshot;
    this.stream = options.stream;
    this.remoteId = options.snapshot.a === options.selfId ? options.snapshot.b : options.snapshot.a;
    const turn = options.iceConfig?.mode === 'embedded' && options.iceConfig.turn && validLoopbackTurnUrl(options.iceConfig.turn.url)
      ? options.iceConfig.turn : undefined;
    this.embeddedMode = Boolean(turn);
    const peer = new RTCPeerConnection({
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
      ...(turn
        ? { iceServers: [{ urls: turn.url, username: turn.username, credential: turn.credential }], iceTransportPolicy: 'relay' as const }
        : { iceServers: [] }),
    });
    this.connection = peer;
    peer.ontrack = (event) => {
      if (this.closed) return;
      if (event.transceiver && event.transceiver === this.screenTransceiver()) {
        this.shareVideo = this.options.remoteScreen?.() ?? null;
        if (this.shareVideo) {
          this.shareVideo.srcObject = new MediaStream([event.track]);
          void this.shareVideo.play().catch(() => {});
        }
        return;
      }
      const remote = this.options.remote;
      const stream = remote.srcObject instanceof MediaStream ? remote.srcObject : new MediaStream();
      if (!stream.getTracks().includes(event.track)) stream.addTrack(event.track);
      if (remote.srcObject !== stream) remote.srcObject = stream;
      void this.resumeAudio().catch(() => {});
    };
    peer.onicecandidate = (event) => {
      if (this.closed || !event.candidate) return;
      if (this.localIce.length >= 100) { this.fail('Too many pending ICE candidates.'); return; }
      this.localIce.push(event.candidate.toJSON());
      this.flushIce();
    };
    peer.onconnectionstatechange = () => {
      if (this.closed) return;
      this.value.connection = peer.connectionState;
      if (peer.connectionState === 'connected') {
        clearTimeout(this.initialTimer);
        this.initialTimer = undefined;
        if (!this.value.stale) { this.last.frameAt = Date.now(); this.clearOutage(); }
        this.confirmConnected();
      } else if (peer.connectionState === 'failed') this.outage(true);
      else if (peer.connectionState === 'disconnected') this.outage(false);
      this.options.changed();
    };
    this.initialTimer = setTimeout(() => this.fail(
      this.embeddedMode
        ? 'Media did not connect within 30 seconds over built-in Tailscale. Check that both Macs are signed in to the same tailnet.'
        : 'Media did not connect within 30 seconds. No STUN/TURN fallback is configured.',
    ), 30_000);
  }

  get state(): MediaPeerState { return { ...this.value, stats: { ...this.value.stats } }; }
  get pairId(): string { return this.snapshot.id; }
  private get polite(): boolean { return this.options.selfId !== this.snapshot.offererId; }
  private valid(generation: number): boolean { return !this.closed && this.snapshot.generation === generation; }
  private base() { return { v: CALL_PROTOCOL_VERSION as typeof CALL_PROTOCOL_VERSION, callId: this.options.callId, pairId: this.snapshot.id, generation: this.snapshot.generation }; }
  private screenTransceiver(): RTCRtpTransceiver | undefined {
    return this.connection.getTransceivers().filter((t) => t.receiver.track.kind === 'video')[1];
  }

  private async setLocalTuned(desc: RTCSessionDescriptionInit): Promise<void> {
    if (desc.sdp) {
      const tuned = tuneSessionDescription(desc.sdp, { stereoAudio: true, screenStartBitrateKbps: 2500 });
      if (tuned !== desc.sdp) {
        try {
          await this.connection.setLocalDescription({ type: desc.type, sdp: tuned });
          return;
        } catch {
          // Fall back safely to unmodified SDP if a peer or runtime rejects a tuned parameter.
        }
      }
    }
    await this.connection.setLocalDescription(desc);
  }

  private serial(operation: () => Promise<void>, captureUpdate = false): Promise<void> {
    const generation = this.snapshot.generation;
    this.queue = this.queue.then(async () => {
      if (!this.closed && (captureUpdate || this.valid(generation))) await operation();
    }).catch(() => {
      if (!this.closed && (captureUpdate || this.valid(generation)))
        this.fail('Media negotiation failed for this participant. Check devices and the private network.');
    });
    return this.queue;
  }

  apply(snapshot: PeerSnapshot, remoteMedia: MediaStatus): void {
    if (this.closed) return;
    const wasVideo = this.remoteMedia.video, wasScreen = !!this.remoteMedia.screen, wasPhase = this.snapshot.phase;
    if (snapshot.generation !== this.snapshot.generation) {
      this.earlyIce = []; this.localIce = []; this.confirmedGeneration = 0;
      clearTimeout(this.outageTimer); this.outageTimer = undefined;
      if (!this.value.stale) this.last.frameAt = Date.now();
    } else if (wasPhase !== 'reconnecting' && snapshot.phase === 'reconnecting') {
      this.confirmedGeneration = 0;
    }
    if ((!wasVideo && remoteMedia.video) || (!wasScreen && remoteMedia.screen)) this.last.frameAt = Date.now();
    this.snapshot = snapshot;
    this.remoteMedia = remoteMedia;
    if (snapshot.phase === 'failed') {
      this.fail('This participant’s media connection failed. Other working connections continue.', false);
      return;
    }
    if (!this.polite && this.offered < snapshot.generation) {
      this.offered = snapshot.generation;
      void this.serial(() => this.offer(snapshot.generation));
    }
    this.confirmConnected();
  }

  private async attachTracks(): Promise<void> {
    const screen = this.screenTransceiver();
    const camPrefs = preferredCameraCodecs();
    const screenPrefs = preferredScreenCodecs();
    for (const t of this.connection.getTransceivers()) {
      if (this.closed) return;
      t.direction = 'sendrecv';
      if (t.receiver.track.kind === 'video' && typeof t.setCodecPreferences === 'function') {
        const prefs = t === screen ? screenPrefs : camPrefs;
        if (prefs) try { t.setCodecPreferences(prefs); } catch { /* Keep default codec order. */ }
      }
      if (t === screen) continue;
      t.sender.setStreams(this.stream);
      const next = this.stream.getTracks().find((tr) => tr.kind === t.receiver.track.kind) ?? null;
      if (t.sender.track !== next) await t.sender.replaceTrack(next);
    }
  }

  setScreen(sharing: MediaPeer['sharing'], cameraMaxBitrate?: number): Promise<void> {
    if (this.sharing?.track === sharing?.track && this.sharing?.camera === sharing?.camera &&
      this.sharing?.screen === sharing?.screen && this.sharing?.degradation === sharing?.degradation &&
      this.cameraMaxBitrate === cameraMaxBitrate)
      return Promise.resolve();
    this.sharing = sharing;
    this.cameraMaxBitrate = cameraMaxBitrate;
    this.value.screenError = undefined;
    const op = this.queue.then(() => this.applyScreen());
    this.queue = op.catch(() => {});
    return op;
  }

  private async applyScreen(): Promise<void> {
    const screen = this.screenTransceiver()?.sender;
    if (this.closed || !screen || this.connection.signalingState !== 'stable' || !this.connection.remoteDescription) return;
    const camera = this.connection.getTransceivers().find((t) => t.receiver.track.kind === 'video')?.sender;
    const sharing = this.sharing;
    if (!sharing && screen.track) await screen.replaceTrack(null);
    if (camera) await this.limitVideo(camera, sharing ? (sharing.camera || undefined) : this.cameraMaxBitrate, sharing ? 15 : undefined, sharing ? 2 : undefined);
    if (sharing && sharing.track.readyState === 'live') {
      if (!this.closed && this.sharing === sharing && screen.track !== sharing.track) await screen.replaceTrack(sharing.track);
      if (!this.closed && this.sharing === sharing) await this.limitVideo(screen, sharing.screen, 30, undefined, sharing.degradation);
    }
  }

  private async limitVideo(
    sender: RTCRtpSender,
    bitrate?: number,
    fps?: number,
    scaleDown?: number,
    degradation?: RTCDegradationPreference,
  ): Promise<void> {
    const parameters = sender.getParameters?.(), encoding = parameters?.encodings?.[0];
    if (!encoding) return;
    const nextScale = scaleDown ?? (encoding.scaleResolutionDownBy !== undefined ? 1 : undefined);
    const nextDeg = degradation ?? parameters.degradationPreference;
    if (encoding.maxBitrate === bitrate && encoding.maxFramerate === fps &&
      encoding.scaleResolutionDownBy === nextScale && parameters.degradationPreference === nextDeg) return;
    if (bitrate === undefined) delete encoding.maxBitrate; else encoding.maxBitrate = bitrate;
    if (fps === undefined) delete encoding.maxFramerate; else encoding.maxFramerate = fps;
    if (nextScale === undefined) delete encoding.scaleResolutionDownBy; else encoding.scaleResolutionDownBy = nextScale;
    if (degradation !== undefined) parameters.degradationPreference = degradation;
    await sender.setParameters(parameters);
  }

  replaceTracks(stream: MediaStream): Promise<void> {
    this.stream = stream;
    return this.serial(() => this.attachTracks(), true);
  }

  replaceMicrophone(track: MediaStreamTrack, maxBitrate?: number): Promise<void> {
    const op = this.queue.then(async () => {
      if (this.closed) return;
      const sender = this.connection.getTransceivers().find((t) => t.receiver.track.kind === 'audio')?.sender;
      if (!sender) return;
      if (sender.track !== track) await sender.replaceTrack(track);
      const parameters = sender.getParameters?.(), encoding = parameters?.encodings?.[0];
      if (encoding && encoding.maxBitrate !== maxBitrate) {
        if (maxBitrate === undefined) delete encoding.maxBitrate;
        else encoding.maxBitrate = maxBitrate;
        await sender.setParameters(parameters);
      }
    });
    this.queue = op.catch(() => {});
    return op;
  }

  private async offer(generation: number): Promise<void> {
    const peer = this.connection;
    if (!peer.getTransceivers().length) {
      for (const kind of ['audio', 'video'] as const) peer.addTransceiver(kind, { direction: 'sendrecv', streams: [this.stream] });
      peer.addTransceiver('video', { direction: 'sendrecv' });
    }
    this.makingOffer = true;
    try {
      await this.attachTracks();
      if (!this.valid(generation)) return;
      const offer = await peer.createOffer({ iceRestart: generation > 1 });
      if (!this.valid(generation)) return;
      await this.setLocalTuned(offer);
      if (!this.valid(generation)) return;
      await this.options.send({ ...this.base(), type: 'description', description: { type: 'offer', sdp: peer.localDescription!.sdp } });
      if (this.valid(generation)) this.rememberLocal(generation);
    } finally {
      this.makingOffer = false;
    }
  }

  private rememberLocal(generation: number): void {
    this.localGeneration = generation;
    for (const match of this.connection.localDescription!.sdp.matchAll(/^a=ice-ufrag:(.+)$/gm)) this.ufrags.set(match[1].trim(), generation);
    while (this.ufrags.size > 8) this.ufrags.delete(this.ufrags.keys().next().value!);
    this.flushIce();
  }

  private flushIce(): void {
    if (!this.localGeneration || this.closed) return;
    const remaining: RTCIceCandidateInit[] = [];
    for (const candidate of this.localIce) {
      const gen = candidate.usernameFragment ? this.ufrags.get(candidate.usernameFragment) : this.localGeneration;
      if (!gen) remaining.push(candidate);
      else if (gen === this.snapshot.generation) void this.options.send({ ...this.base(), type: 'ice', candidate }).catch(() => {});
    }
    this.localIce = remaining;
  }

  private async addCandidateSafe(candidate: RTCIceCandidateInit | null): Promise<void> {
    try { await this.connection.addIceCandidate(candidate); } catch { /* Ignore late/incompatible ICE. */ }
  }

  async handleSignal(message: ServerMessage): Promise<void> {
    if ((message.type !== 'description' && message.type !== 'ice') || message.callId !== this.options.callId ||
      message.pairId !== this.snapshot.id || message.fromId !== this.remoteId || !this.valid(message.generation)) return;
    return this.serial(async () => {
      const gen = message.generation, peer = this.connection;
      if (message.type === 'ice') {
        if (this.remoteGeneration !== gen || !peer.remoteDescription) {
          if (this.earlyIce.length >= 100) throw new Error('Too many early candidates');
          this.earlyIce.push({ generation: gen, candidate: message.candidate });
          return;
        }
        await this.addCandidateSafe(message.candidate);
        return;
      }
      // W3C Perfect Negotiation role + glare handling while preserving deterministic pair offererId.
      const isOffer = message.description.type === 'offer';
      const collision = isOffer && (this.makingOffer || peer.signalingState !== 'stable');
      if (!this.polite && collision) return;
      if (this.polite !== isOffer) throw new Error('Wrong offerer');
      const tunedRemote = message.description.sdp
        ? { ...message.description, sdp: tuneSessionDescription(message.description.sdp, { stereoAudio: true, screenStartBitrateKbps: 2500 }) }
        : message.description;
      try {
        await peer.setRemoteDescription(tunedRemote);
      } catch {
        await peer.setRemoteDescription(message.description);
      }
      if (!this.valid(gen)) return;
      this.remoteGeneration = gen;
      if (isOffer) {
        await this.attachTracks();
        if (!this.valid(gen)) return;
      }
      const queued = this.earlyIce;
      this.earlyIce = [];
      for (const item of queued) {
        if (item.generation === gen) {
          await this.addCandidateSafe(item.candidate);
          if (!this.valid(gen)) return;
        }
      }
      if (isOffer) {
        await this.setLocalTuned(await peer.createAnswer());
        if (!this.valid(gen)) return;
        await this.options.send({ ...this.base(), type: 'description', description: { type: 'answer', sdp: peer.localDescription!.sdp } });
        if (!this.valid(gen)) return;
        this.rememberLocal(gen);
      }
      try {
        await this.applyScreen();
        if (!this.closed && this.value.screenError) { this.value.screenError = undefined; this.options.changed(); }
      } catch {
        if (!this.closed && this.sharing) { this.value.screenError = 'Screen sharing failed for this participant.'; this.options.changed(); }
      }
      this.confirmConnected();
    });
  }

  private confirmConnected(): void {
    const ice = this.connection.iceConnectionState;
    if (!this.closed && !this.value.stale && this.snapshot.phase !== 'connected' && this.confirmedGeneration !== this.snapshot.generation &&
      this.connection.connectionState === 'connected' && ice !== 'checking' && ice !== 'disconnected' && ice !== 'failed' &&
      this.localGeneration === this.snapshot.generation && this.remoteGeneration === this.snapshot.generation) {
      this.confirmedGeneration = this.snapshot.generation;
      void this.options.send({ ...this.base(), type: 'connected' }).catch(() => {
        if (this.confirmedGeneration === this.snapshot.generation) this.confirmedGeneration = 0;
      });
    }
  }

  private requestRecover(): void {
    if (this.closed || this.recoveryRequested) return;
    const gen = this.snapshot.generation;
    this.recoveryRequested = true;
    void this.options.send({ ...this.base(), type: 'recover' }).catch(() => { if (this.valid(gen)) this.recoveryRequested = false; });
  }

  private outage(immediate = false): void {
    if (this.closed) return;
    if (!this.recoveryTimer) {
      this.recoveryTimer = setTimeout(() => this.fail(
        this.embeddedMode ? 'Media recovery exceeded 30 seconds over built-in Tailscale.' : 'Media recovery exceeded 30 seconds. No STUN/TURN fallback is configured.',
      ), 30_000);
    }
    if (immediate) { clearTimeout(this.outageTimer); this.outageTimer = undefined; this.requestRecover(); return; }
    if (this.outageTimer || this.recoveryRequested) return;
    this.outageTimer = setTimeout(() => { this.outageTimer = undefined; this.requestRecover(); }, 5000);
  }

  private clearOutage(): void {
    clearTimeout(this.outageTimer); clearTimeout(this.recoveryTimer);
    this.outageTimer = undefined; this.recoveryTimer = undefined; this.recoveryRequested = false;
  }

  async pollStatistics(detailed = true): Promise<boolean> {
    if (this.closed || this.statsBusy) return false;
    this.statsBusy = true;
    try {
      const reports = await this.connection.getStats();
      if (this.closed) return false;
      const prevStale = this.value.stale, prevAudio = this.value.audioLevel, prevConn = this.value.connection;
      let sent = 0, received = 0, camSent = 0, screenSent = 0, camRecv = 0, screenRecv = 0, frames = 0, screenFrames = 0, screenEncoded = 0, decoded = 0, audioPackets = 0, lost = 0;
      let screenSendWidth = 0, screenSendHeight = 0, screenCodec = '';
      let localCandidates = 0, remoteCandidates = 0, checksSent = 0, repliesReceived = 0;
      let audioLevel: number | null = null, pair: RTCStats | undefined;
      const screenMid = this.screenTransceiver()?.mid;
      const trackScreenTelemetry = detailed || Boolean(this.sharing);
      reports.forEach((r) => {
        if (trackScreenTelemetry && r.type === 'outbound-rtp') {
          const bytes = r.bytesSent ?? 0;
          if (detailed) sent += bytes;
          if (r.kind === 'video') {
            if (screenMid && r.mid === screenMid) {
              screenSent += bytes;
              screenEncoded += r.framesEncoded ?? 0;
              if (r.frameWidth) screenSendWidth = r.frameWidth;
              if (r.frameHeight) screenSendHeight = r.frameHeight;
              if (r.codecId) {
                const c = reports.get(String(r.codecId)) as { mimeType?: string } | undefined;
                if (c?.mimeType) screenCodec = c.mimeType.replace(/^video\//i, '').toUpperCase();
              }
            } else if (detailed) {
              camSent += bytes;
            }
          }
        }
        if (r.type === 'inbound-rtp') {
          const bytes = r.bytesReceived ?? 0;
          if (detailed) { received += bytes; lost += r.packetsLost ?? 0; }
          if (r.kind === 'video') {
            if (screenMid && r.mid === screenMid) { screenFrames += r.framesReceived ?? r.framesDecoded ?? 0; if (detailed) screenRecv += bytes; }
            else { frames += r.framesReceived ?? r.framesDecoded ?? 0; if (detailed) { decoded += r.framesDecoded ?? 0; camRecv += bytes; } }
          } else if (r.kind === 'audio') {
            if (detailed) audioPackets += r.packetsReceived ?? 0;
            if (typeof r.audioLevel === 'number' && Number.isFinite(r.audioLevel) && r.audioLevel >= 0 && r.audioLevel <= 1) audioLevel = r.audioLevel;
          }
        }
        if (detailed) {
          if (r.type === 'transport' && r.selectedCandidatePairId) pair = reports.get(r.selectedCandidatePairId);
          if (r.type === 'local-candidate') localCandidates++;
          if (r.type === 'remote-candidate') remoteCandidates++;
          if (r.type === 'candidate-pair') { checksSent += r.requestsSent ?? 0; repliesReceived += r.responsesReceived ?? 0; }
        }
      });
      const now = Date.now(), sec = (now - this.last.at) / 1000;
      if (frames > this.last.frames || (!!this.remoteMedia.screen && screenFrames > this.last.screenFrames)) this.last.frameAt = now;
      const connected = this.connection.connectionState === 'connected';
      this.value.stale = (this.remoteMedia.video || !!this.remoteMedia.screen) && (connected || this.value.stale) && now - this.last.frameAt >= 5000;
      this.value.audioLevel = this.remoteMedia.audio && !this.value.stale && connected ? audioLevel : null;
      if (this.value.stale) this.outage();
      else if (connected) { this.clearOutage(); this.confirmConnected(); }
      const validWindow = this.last.at > 0 && sec > 0 && sec <= 5;
      const screenFps = validWindow && this.sharing ? Math.max(0, Math.round((screenEncoded - this.last.screenEncoded) / sec)) : 0;
      if (detailed) {
        const baseline = !this.wasDetailed || !validWindow;
        const kbps = (cur: number, prev: number) => (!baseline ? Math.max(0, Math.round(((cur - prev) * 8) / sec / 1000)) : 0);
        const sel = pair as Record<string, unknown> | undefined;
        const local = sel ? reports.get(String(sel.localCandidateId)) : null;
        const remote = sel ? reports.get(String(sel.remoteCandidateId)) : null;
        const addr = local?.address;
        const ts = typeof addr === 'string' && (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr) || addr.startsWith('fd7a:115c:a1e0:'));
        this.value.stats = {
          connection: this.connection.connectionState, ice: this.connection.iceConnectionState,
          route: ts ? (local?.candidateType === 'relay' ? 'Built-in Tailscale relay observed' : 'Tailscale candidate observed') : addr ? 'Other direct candidate observed' : 'Candidate address unavailable',
          localCandidate: local?.candidateType ?? 'unknown', remoteCandidate: remote?.candidateType ?? 'unknown', transport: local?.protocol ?? 'unknown',
          rttMs: Math.round(Number(sel?.currentRoundTripTime ?? 0) * 1000), localCandidates, remoteCandidates, checksSent, repliesReceived,
          receivedVideoFrames: frames, decodedVideoFrames: decoded, receivedAudioPackets: audioPackets, packetsLost: lost,
          sendKbps: kbps(sent, this.last.sent), receiveKbps: kbps(received, this.last.received),
          cameraSendKbps: kbps(camSent, this.last.camSent), screenSendKbps: kbps(screenSent, this.last.screenSent),
          cameraReceiveKbps: kbps(camRecv, this.last.camRecv), screenReceiveKbps: kbps(screenRecv, this.last.screenRecv),
          screenFps, screenSendWidth, screenSendHeight, ...(screenCodec ? { screenCodec } : {}),
        };
        this.wasDetailed = true;
        this.last = { ...this.last, at: now, sent, received, camSent, screenSent, camRecv, screenRecv, frames, screenFrames, screenEncoded };
        return true;
      }
      this.wasDetailed = false;
      const prevScreenFps = Number(this.value.stats.screenFps ?? 0);
      const prevScreenW = Number(this.value.stats.screenSendWidth ?? 0);
      if (this.sharing) {
        this.value.stats = {
          ...this.value.stats,
          screenFps,
          screenSendWidth,
          screenSendHeight,
          ...(screenCodec ? { screenCodec } : {}),
        };
      }
      this.last = { ...this.last, at: this.sharing ? now : this.last.at, frames, screenFrames, screenEncoded };
      const audioChanged = (prevAudio === null) !== (this.value.audioLevel === null) ||
        (prevAudio !== null && this.value.audioLevel !== null && (prevAudio > 0.02 || this.value.audioLevel > 0.02));
      const screenChanged = Boolean(this.sharing) && (prevScreenFps !== screenFps || prevScreenW !== screenSendWidth);
      return prevStale !== this.value.stale || prevConn !== this.value.connection || audioChanged || screenChanged;
    } catch { return false; }
    finally { this.statsBusy = false; }
  }

  async resumeAudio(): Promise<void> {
    if (this.closed) return;
    try {
      await this.options.remote.play();
      if (this.value.error === 'Click Resume audio to start participant playback.') { this.value.error = null; this.options.changed(); }
    } catch {
      if (!this.closed) { this.value.error = 'Click Resume audio to start participant playback.'; this.options.changed(); }
      throw new Error('Click Resume audio to start participant playback.');
    }
  }

  private fail(message: string, report = true): void {
    if (this.closed) return;
    if (report) void this.options.send({ ...this.base(), type: 'failed' }).catch(() => {});
    this.close();
    this.value.connection = 'failed';
    this.value.error = message;
    this.options.changed();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.initialTimer);
    this.clearOutage();
    this.connection.ontrack = this.connection.onicecandidate = this.connection.onconnectionstatechange = null;
    this.connection.close();
    this.options.remote.srcObject = null;
    this.options.remote.pause();
    if (this.shareVideo) { this.shareVideo.srcObject = null; this.shareVideo.pause(); }
    this.value.audioLevel = null;
    this.earlyIce = []; this.localIce = []; this.ufrags.clear();
  }
}
