import {
  validLoopbackTurnUrl,
  type LoopbackIceConfig,
} from './calling-state.ts';
import { CALL_PROTOCOL_VERSION } from './protocol.ts';
import type {
  ClientMessage,
  MediaStatus,
  PeerSnapshot,
  ServerMessage,
} from './protocol.ts';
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
export class MediaPeer {
  readonly connection: RTCPeerConnection;
  readonly remoteId: string;
  private options: PeerOptions;
  private snapshot: PeerSnapshot;
  private stream: MediaStream;
  private sharing: {
    track: MediaStreamTrack;
    camera: number;
    screen: number;
  } | null = null;
  private shareVideo: HTMLVideoElement | null = null;
  private remoteMedia: MediaStatus = { audio: false, video: false };
  private value: MediaPeerState = {
    connection: 'new',
    stale: false,
    error: null,
    audioLevel: null,
    stats: {},
  };
  private readonly embeddedMode: boolean;
  private closed = false;
  private queue = Promise.resolve();
  private offered = 0;
  private remoteGeneration = 0;
  private localGeneration = 0;
  private confirmedGeneration = 0;
  private earlyIce: {
    generation: number;
    candidate: RTCIceCandidateInit | null;
  }[] = [];
  private localIce: RTCIceCandidateInit[] = [];
  private ufrags = new Map<string, number>();
  private initialTimer: ReturnType<typeof setTimeout> | undefined;
  private outageTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryRequested = false;
  private statsBusy = false;
  private last = {
    at: 0,
    sent: 0,
    received: 0,
    frames: 0,
    screenFrames: 0,
    frameAt: Date.now(),
  };
  constructor(options: PeerOptions) {
    this.options = options;
    this.snapshot = options.snapshot;
    this.stream = options.stream;
    this.remoteId =
      options.snapshot.a === options.selfId
        ? options.snapshot.b
        : options.snapshot.a;
    const useEmbeddedTurn =
      options.iceConfig?.mode === 'embedded' &&
      options.iceConfig.turn !== undefined &&
      validLoopbackTurnUrl(options.iceConfig.turn.url);
    this.embeddedMode = useEmbeddedTurn;
    const peer = new RTCPeerConnection(
      useEmbeddedTurn
        ? {
            iceServers: [
              {
                urls: options.iceConfig!.turn!.url,
                username: options.iceConfig!.turn!.username,
                credential: options.iceConfig!.turn!.credential,
              },
            ],
            // Embedded tsnet has no kernel utun interface: skip unreachable LAN/mDNS probing
            // and allocate the Tailscale-CGNAT-only loopback relay in 1 RTT.
            iceTransportPolicy: 'relay',
            bundlePolicy: 'max-bundle',
            rtcpMuxPolicy: 'require',
          }
        : {
            iceServers: [],
            bundlePolicy: 'max-bundle',
            rtcpMuxPolicy: 'require',
          },
    );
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
      const stream =
        remote.srcObject instanceof MediaStream
          ? remote.srcObject
          : new MediaStream();
      if (!stream.getTracks().includes(event.track))
        stream.addTrack(event.track);
      if (remote.srcObject !== stream) remote.srcObject = stream;
      void this.resumeAudio().catch(() => {});
    };
    peer.onicecandidate = (event) => {
      if (this.closed || !event.candidate) return;
      if (this.localIce.length >= 100) {
        this.fail('Too many pending ICE candidates.');
        return;
      }
      this.localIce.push(event.candidate.toJSON());
      this.flushIce();
    };
    peer.onconnectionstatechange = () => {
      if (this.closed) return;
      this.value.connection = peer.connectionState;
      if (peer.connectionState === 'connected') {
        clearTimeout(this.initialTimer);
        this.initialTimer = undefined;
        if (!this.value.stale) {
          this.last.frameAt = Date.now();
          this.clearOutage();
        }
        this.confirmConnected();
      } else if (peer.connectionState === 'failed') this.outage(true);
      else if (peer.connectionState === 'disconnected') this.outage(false);
      this.changed();
    };
    this.initialTimer = setTimeout(
      () =>
        this.fail(
          this.embeddedMode
            ? 'Media did not connect within 30 seconds over built-in Tailscale. Check that both Macs are signed in to the same tailnet.'
            : 'Media did not connect within 30 seconds. No STUN/TURN fallback is configured.',
        ),
      30_000,
    );
  }
  get state(): MediaPeerState {
    return { ...this.value, stats: { ...this.value.stats } };
  }
  get pairId(): string {
    return this.snapshot.id;
  }
  private changed(): void {
    this.options.changed();
  }
  private valid(generation: number): boolean {
    return !this.closed && this.snapshot.generation === generation;
  }
  private base(): {
    v: typeof CALL_PROTOCOL_VERSION;
    callId: string;
    pairId: string;
    generation: number;
  } {
    return {
      v: CALL_PROTOCOL_VERSION,
      callId: this.options.callId,
      pairId: this.snapshot.id,
      generation: this.snapshot.generation,
    };
  }
  private serial(
    operation: () => Promise<void>,
    captureUpdate = false,
  ): Promise<void> {
    const generation = this.snapshot.generation;
    this.queue = this.queue
      .then(async () => {
        if (!this.closed && (captureUpdate || this.valid(generation)))
          await operation();
      })
      .catch(() => {
        if (!this.closed && (captureUpdate || this.valid(generation)))
          this.fail(
            'Media negotiation failed for this participant. Check devices and the private network.',
          );
      });
    return this.queue;
  }
  apply(snapshot: PeerSnapshot, remoteMedia: MediaStatus): void {
    if (this.closed) return;
    const wasVideo = this.remoteMedia.video,
      wasScreen = !!this.remoteMedia.screen,
      wasPhase = this.snapshot.phase;
    if (snapshot.generation !== this.snapshot.generation) {
      this.earlyIce = [];
      this.localIce = [];
      this.confirmedGeneration = 0;
      clearTimeout(this.outageTimer);
      this.outageTimer = undefined;
      if (!this.value.stale) this.last.frameAt = Date.now();
    } else if (
      wasPhase !== 'reconnecting' &&
      snapshot.phase === 'reconnecting'
    ) {
      this.confirmedGeneration = 0;
    }
    if ((!wasVideo && remoteMedia.video) || (!wasScreen && remoteMedia.screen))
      this.last.frameAt = Date.now();
    this.snapshot = snapshot;
    this.remoteMedia = remoteMedia;
    if (snapshot.phase === 'failed') {
      this.fail(
        'This participant’s media connection failed. Other working connections continue.',
        false,
      );
      return;
    }
    if (
      this.options.selfId === snapshot.offererId &&
      this.offered < snapshot.generation
    ) {
      this.offered = snapshot.generation;
      void this.serial(() => this.offer(snapshot.generation));
    }
    this.confirmConnected();
  }
  private preferHardwareH264(transceiver: RTCRtpTransceiver): void {
    if (
      typeof transceiver.setCodecPreferences !== 'function' ||
      typeof RTCRtpReceiver === 'undefined' ||
      typeof RTCRtpReceiver.getCapabilities !== 'function'
    )
      return;
    const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs;
    if (!codecs?.length) return;
    const h264 = codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
    if (!h264.length) return;
    const support = codecs.filter((c) => {
      const mime = c.mimeType.toLowerCase();
      return mime === 'video/rtx' || mime === 'video/red' || mime === 'video/ulpfec';
    });
    const other = codecs.filter(
      (c) => !h264.includes(c) && !support.includes(c),
    );
    try {
      transceiver.setCodecPreferences([...h264, ...support, ...other]);
    } catch {
      /* Keep default codec order when the browser rejects preferences. */
    }
  }
  private async attachTracks(): Promise<void> {
    const screen = this.screenTransceiver();
    for (const transceiver of this.connection.getTransceivers()) {
      if (this.closed) return;
      transceiver.direction = 'sendrecv';
      if (transceiver.receiver.track.kind === 'video')
        this.preferHardwareH264(transceiver);
      if (transceiver === screen) continue;
      transceiver.sender.setStreams(this.stream);
      const next =
        this.stream
          .getTracks()
          .find((t) => t.kind === transceiver.receiver.track.kind) ?? null;
      if (transceiver.sender.track !== next)
        await transceiver.sender.replaceTrack(next);
    }
  }
  private screenTransceiver(): RTCRtpTransceiver | undefined {
    return this.connection
      .getTransceivers()
      .filter((t) => t.receiver.track.kind === 'video')[1];
  }
  setScreen(sharing: MediaPeer['sharing']): Promise<void> {
    if (
      this.sharing?.track === sharing?.track &&
      this.sharing?.camera === sharing?.camera &&
      this.sharing?.screen === sharing?.screen
    )
      return Promise.resolve();
    this.sharing = sharing;
    this.value.screenError = undefined;
    const operation = this.queue.then(() => this.applyScreen());
    this.queue = operation.catch(() => {});
    return operation;
  }
  private async applyScreen(): Promise<void> {
    const screen = this.screenTransceiver()?.sender;
    if (
      this.closed ||
      !screen ||
      this.connection.signalingState !== 'stable' ||
      !this.connection.remoteDescription
    )
      return;
    const camera = this.connection
      .getTransceivers()
      .find((t) => t.receiver.track.kind === 'video')?.sender;
    const sharing = this.sharing;
    if (!sharing && screen.track) await screen.replaceTrack(null);
    if (camera)
      await this.limitVideo(
        camera,
        sharing?.camera || undefined,
        sharing ? 15 : undefined,
        sharing ? 2 : undefined,
      );
    if (sharing && sharing.track.readyState === 'live') {
      if (
        !this.closed &&
        this.sharing === sharing &&
        screen.track !== sharing.track
      )
        await screen.replaceTrack(sharing.track);
      if (!this.closed && this.sharing === sharing)
        await this.limitVideo(screen, sharing.screen, 30);
    }
  }
  private async limitVideo(
    sender: RTCRtpSender,
    bitrate?: number,
    fps?: number,
    scaleDown?: number,
  ): Promise<void> {
    const parameters = sender.getParameters?.();
    const encoding = parameters?.encodings?.[0];
    if (!encoding) return;
    const nextScale =
      scaleDown ?? (encoding.scaleResolutionDownBy !== undefined ? 1 : undefined);
    if (
      encoding.maxBitrate === bitrate &&
      encoding.maxFramerate === fps &&
      encoding.scaleResolutionDownBy === nextScale
    )
      return;
    if (bitrate === undefined) delete encoding.maxBitrate;
    else encoding.maxBitrate = bitrate;
    if (fps === undefined) delete encoding.maxFramerate;
    else encoding.maxFramerate = fps;
    if (nextScale === undefined) delete encoding.scaleResolutionDownBy;
    else encoding.scaleResolutionDownBy = nextScale;
    await sender.setParameters(parameters);
  }
  async replaceTracks(stream: MediaStream): Promise<void> {
    this.stream = stream;
    return this.serial(() => this.attachTracks(), true);
  }
  replaceMicrophone(track: MediaStreamTrack): Promise<void> {
    const operation = this.queue.then(async () => {
      if (this.closed) return;
      const sender = this.connection
        .getTransceivers()
        .find((t) => t.receiver.track.kind === 'audio')?.sender;
      if (sender && sender.track !== track) await sender.replaceTrack(track);
    });
    // An optional audio-setting failure is recoverable and must not close the peer.
    this.queue = operation.catch(() => {});
    return operation;
  }
  private async offer(generation: number): Promise<void> {
    const peer = this.connection;
    if (!peer.getTransceivers().length) {
      for (const kind of ['audio', 'video'] as const)
        peer.addTransceiver(kind, {
          direction: 'sendrecv',
          streams: [this.stream],
        });
      peer.addTransceiver('video', { direction: 'sendrecv' });
    }
    await this.attachTracks();
    if (!this.valid(generation)) return;
    const offer = await peer.createOffer({ iceRestart: generation > 1 });
    if (!this.valid(generation)) return;
    await peer.setLocalDescription(offer);
    if (!this.valid(generation)) return;
    await this.options.send({
      ...this.base(),
      type: 'description',
      description: { type: 'offer', sdp: peer.localDescription!.sdp },
    });
    if (this.valid(generation)) this.rememberLocal(generation);
  }
  private rememberLocal(generation: number): void {
    this.localGeneration = generation;
    for (const match of this.connection.localDescription!.sdp.matchAll(
      /^a=ice-ufrag:(.+)$/gm,
    ))
      this.ufrags.set(match[1].trim(), generation);
    while (this.ufrags.size > 8)
      this.ufrags.delete(this.ufrags.keys().next().value!);
    this.flushIce();
  }
  private flushIce(): void {
    if (!this.localGeneration || this.closed) return;
    const remaining: RTCIceCandidateInit[] = [];
    for (const candidate of this.localIce) {
      const generation = candidate.usernameFragment
        ? this.ufrags.get(candidate.usernameFragment)
        : this.localGeneration;
      if (!generation) remaining.push(candidate);
      else if (generation === this.snapshot.generation)
        void this.options
          .send({ ...this.base(), type: 'ice', candidate })
          .catch(() => {});
    }
    this.localIce = remaining;
  }
  async handleSignal(message: ServerMessage): Promise<void> {
    if (
      (message.type !== 'description' && message.type !== 'ice') ||
      message.callId !== this.options.callId ||
      message.pairId !== this.snapshot.id ||
      message.fromId !== this.remoteId ||
      !this.valid(message.generation)
    )
      return;
    return this.serial(async () => {
      const generation = message.generation,
        peer = this.connection;
      if (message.type === 'ice') {
        if (this.remoteGeneration !== generation || !peer.remoteDescription) {
          if (this.earlyIce.length >= 100)
            throw new Error('Too many early candidates');
          this.earlyIce.push({ generation, candidate: message.candidate });
          return;
        }
        try {
          await peer.addIceCandidate(message.candidate);
        } catch {
          /* Ignore incompatible or late ICE candidates without dropping the peer. */
        }
        return;
      }
      if (
        (this.options.selfId === this.snapshot.offererId) !==
        (message.description.type === 'answer')
      )
        throw new Error('Wrong offerer');
      await peer.setRemoteDescription(message.description);
      if (!this.valid(generation)) return;
      this.remoteGeneration = generation;
      if (message.description.type === 'offer') {
        await this.attachTracks();
        if (!this.valid(generation)) return;
      }
      const candidates = this.earlyIce;
      this.earlyIce = [];
      for (const item of candidates)
        if (item.generation === generation) {
          try {
            await peer.addIceCandidate(item.candidate);
          } catch {
            /* Ignore incompatible or late ICE candidates without dropping the peer. */
          }
          if (!this.valid(generation)) return;
        }
      if (message.description.type === 'offer') {
        const answer = await peer.createAnswer();
        if (!this.valid(generation)) return;
        await peer.setLocalDescription(answer);
        if (!this.valid(generation)) return;
        await this.options.send({
          ...this.base(),
          type: 'description',
          description: { type: 'answer', sdp: peer.localDescription!.sdp },
        });
        if (!this.valid(generation)) return;
        this.rememberLocal(generation);
      }
      try {
        await this.applyScreen();
        if (!this.closed && this.value.screenError) {
          this.value.screenError = undefined;
          this.changed();
        }
      } catch {
        if (!this.closed && this.sharing) {
          this.value.screenError =
            'Screen sharing failed for this participant.';
          this.changed();
        }
      }
      this.confirmConnected();
    });
  }
  private confirmConnected(): void {
    const ice = this.connection.iceConnectionState;
    if (
      !this.closed &&
      !this.value.stale &&
      this.snapshot.phase !== 'connected' &&
      this.confirmedGeneration !== this.snapshot.generation &&
      this.connection.connectionState === 'connected' &&
      ice !== 'checking' &&
      ice !== 'disconnected' &&
      ice !== 'failed' &&
      this.localGeneration === this.snapshot.generation &&
      this.remoteGeneration === this.snapshot.generation
    ) {
      this.confirmedGeneration = this.snapshot.generation;
      void this.options
        .send({ ...this.base(), type: 'connected' })
        .catch(() => {
          if (this.confirmedGeneration === this.snapshot.generation)
            this.confirmedGeneration = 0;
        });
    }
  }
  private requestRecover(): void {
    if (this.closed || this.recoveryRequested) return;
    const generation = this.snapshot.generation;
    this.recoveryRequested = true;
    void this.options.send({ ...this.base(), type: 'recover' }).catch(() => {
      if (this.valid(generation)) this.recoveryRequested = false;
    });
  }
  private outage(immediate = false): void {
    if (this.closed) return;
    if (!this.recoveryTimer) {
      this.recoveryTimer = setTimeout(
        () =>
          this.fail(
            this.embeddedMode
              ? 'Media recovery exceeded 30 seconds over built-in Tailscale.'
              : 'Media recovery exceeded 30 seconds. No STUN/TURN fallback is configured.',
          ),
        30_000,
      );
    }
    if (immediate) {
      clearTimeout(this.outageTimer);
      this.outageTimer = undefined;
      this.requestRecover();
      return;
    }
    if (this.outageTimer || this.recoveryRequested) return;
    this.outageTimer = setTimeout(() => {
      this.outageTimer = undefined;
      this.requestRecover();
    }, 5000);
  }
  private clearOutage(): void {
    clearTimeout(this.outageTimer);
    clearTimeout(this.recoveryTimer);
    this.outageTimer = undefined;
    this.recoveryTimer = undefined;
    this.recoveryRequested = false;
  }
  async pollStatistics(detailed = true): Promise<boolean> {
    if (this.closed || this.statsBusy) return false;
    this.statsBusy = true;
    try {
      const reports = await this.connection.getStats();
      if (this.closed) return false;
      const previousStale = this.value.stale,
        previousAudioLevel = this.value.audioLevel,
        previousConnection = this.value.connection;
      let sent = 0,
        received = 0,
        frames = 0,
        screenFrames = 0,
        decoded = 0,
        audioPackets = 0,
        lost = 0,
        localCandidates = 0,
        remoteCandidates = 0,
        checksSent = 0,
        repliesReceived = 0,
        audioLevel: number | null = null,
        pair: RTCStats | undefined;
      const screenMid = this.screenTransceiver()?.mid;
      reports.forEach((report) => {
        if (detailed && report.type === 'outbound-rtp')
          sent += report.bytesSent ?? 0;
        if (report.type === 'inbound-rtp') {
          if (detailed) {
            received += report.bytesReceived ?? 0;
            lost += report.packetsLost ?? 0;
          }
          if (report.kind === 'video') {
            if (screenMid && report.mid === screenMid) {
              screenFrames += report.framesReceived ?? report.framesDecoded ?? 0;
            } else {
              frames += report.framesReceived ?? report.framesDecoded ?? 0;
              if (detailed) decoded += report.framesDecoded ?? 0;
            }
          }
          if (report.kind === 'audio') {
            if (detailed) audioPackets += report.packetsReceived ?? 0;
            if (
              typeof report.audioLevel === 'number' &&
              Number.isFinite(report.audioLevel) &&
              report.audioLevel >= 0 &&
              report.audioLevel <= 1
            )
              audioLevel = report.audioLevel;
          }
        }
        if (detailed) {
          if (report.type === 'transport' && report.selectedCandidatePairId)
            pair = reports.get(report.selectedCandidatePairId);
          if (report.type === 'local-candidate') localCandidates++;
          if (report.type === 'remote-candidate') remoteCandidates++;
          if (report.type === 'candidate-pair') {
            checksSent += report.requestsSent ?? 0;
            repliesReceived += report.responsesReceived ?? 0;
          }
        }
      });
      const now = Date.now(),
        seconds = (now - this.last.at) / 1000;
      const progressed =
        frames > this.last.frames ||
        (!!this.remoteMedia.screen && screenFrames > this.last.screenFrames);
      if (progressed) this.last.frameAt = now;
      const expectingVideo =
        this.remoteMedia.video || !!this.remoteMedia.screen;
      this.value.stale =
        expectingVideo &&
        (this.connection.connectionState === 'connected' || this.value.stale) &&
        now - this.last.frameAt >= 5000;
      this.value.audioLevel =
        this.remoteMedia.audio &&
        !this.value.stale &&
        this.connection.connectionState === 'connected'
          ? audioLevel
          : null;
      if (this.value.stale) this.outage();
      else if (this.connection.connectionState === 'connected') {
        this.clearOutage();
        this.confirmConnected();
      }
      if (detailed) {
        const selected = pair as Record<string, unknown> | undefined;
        const local = selected
            ? reports.get(String(selected.localCandidateId))
            : null,
          remote = selected
            ? reports.get(String(selected.remoteCandidateId))
            : null;
        const address = local?.address;
        const tailscale =
          typeof address === 'string' &&
          (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address) ||
            address.startsWith('fd7a:115c:a1e0:'));
        this.value.stats = {
          connection: this.connection.connectionState,
          ice: this.connection.iceConnectionState,
          route: tailscale
            ? local?.candidateType === 'relay'
              ? 'Built-in Tailscale relay observed'
              : 'Tailscale candidate observed'
            : address
              ? 'Other direct candidate observed'
              : 'Candidate address unavailable',
          localCandidate: local?.candidateType ?? 'unknown',
          remoteCandidate: remote?.candidateType ?? 'unknown',
          transport: local?.protocol ?? 'unknown',
          rttMs: Math.round(Number(selected?.currentRoundTripTime ?? 0) * 1000),
          localCandidates,
          remoteCandidates,
          checksSent,
          repliesReceived,
          receivedVideoFrames: frames,
          decodedVideoFrames: decoded,
          receivedAudioPackets: audioPackets,
          packetsLost: lost,
          sendKbps:
            this.last.at && seconds > 0
              ? Math.max(
                  0,
                  Math.round(((sent - this.last.sent) * 8) / seconds / 1000),
                )
              : 0,
          receiveKbps:
            this.last.at && seconds > 0
              ? Math.max(
                  0,
                  Math.round(
                    ((received - this.last.received) * 8) / seconds / 1000,
                  ),
                )
              : 0,
        };
        this.last = {
          ...this.last,
          at: now,
          sent,
          received,
          frames,
          screenFrames,
        };
        return true;
      }
      this.last = { ...this.last, frames, screenFrames };
      const audioChanged =
        (previousAudioLevel === null) !== (this.value.audioLevel === null) ||
        (previousAudioLevel !== null &&
          this.value.audioLevel !== null &&
          (previousAudioLevel > 0.02 || this.value.audioLevel > 0.02));
      return (
        previousStale !== this.value.stale ||
        previousConnection !== this.value.connection ||
        audioChanged
      );
    } catch {
      /* A pending stats request can finish after close. */ return false;
    } finally {
      this.statsBusy = false;
    }
  }
  async resumeAudio(): Promise<void> {
    if (this.closed) return;
    try {
      await this.options.remote.play();
      if (
        this.value.error === 'Click Resume audio to start participant playback.'
      ) {
        this.value.error = null;
        this.changed();
      }
    } catch {
      if (!this.closed) {
        this.value.error = 'Click Resume audio to start participant playback.';
        this.changed();
      }
      throw new Error('Click Resume audio to start participant playback.');
    }
  }
  private fail(message: string, report = true): void {
    if (this.closed) return;
    if (report)
      void this.options
        .send({ ...this.base(), type: 'failed' })
        .catch(() => {});
    this.close();
    this.value.connection = 'failed';
    this.value.error = message;
    this.changed();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.initialTimer);
    this.clearOutage();
    this.connection.ontrack = null;
    this.connection.onicecandidate = null;
    this.connection.onconnectionstatechange = null;
    this.connection.close();
    this.options.remote.srcObject = null;
    this.options.remote.pause();
    if (this.shareVideo) {
      this.shareVideo.srcObject = null;
      this.shareVideo.pause();
    }
    this.value.audioLevel = null;
    this.earlyIce = [];
    this.localIce = [];
    this.ufrags.clear();
  }
}
