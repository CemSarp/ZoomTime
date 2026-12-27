import { CALL_PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from './protocol.ts';
import { appliedAudioProcessing, microphoneConstraints, speakerEchoStatus, type SpeakerEchoStatus } from './audio-processing.ts';
import { videoConstraints, type ScreenContentType, type ScreenQuality, type VideoQuality } from './preferences.ts';
import { cameraBitrate, shareBitrates, type BitrateLimits } from './screen-share-quality.ts';
import type { CallingState, CaptureAction, LoopbackIceConfig, StartCall } from './calling-state.ts';
import { MediaPeer, type MediaPeerState } from './media-peer.ts';
import { stopStream, swapStreamMicrophone } from './media-devices.ts';
import { CallAudioMixer } from './screen-audio.ts';

const MEDIA_AUDIO_BITRATE = 128_000;

export interface StartScreenShareOptions {
  contentType?: ScreenContentType;
  directPcmAudio?: boolean | (() => boolean);
  mediaVolume?: number;
}

export interface MediaState {
  capturing: boolean;
  speakerEcho: SpeakerEchoStatus;
  muted: boolean;
  cameraOn: boolean;
  sharing?: boolean;
  choosingScreen?: boolean;
  screenError?: string;
  error: string | null;
  audioOnlyOffered: boolean;
  connection: string;
  stale: boolean;
  stats: Record<string, string | number | boolean>;
  peers: Record<string, MediaPeerState>;
}
export interface MediaBridge {
  authorizeCapture(action: CaptureAction): Promise<void>;
  releaseCapture(): Promise<void>;
  sendSignal(message: ClientMessage): Promise<void>;
  getIceConfig?(): Promise<LoopbackIceConfig>;
}
export interface MediaView {
  local: HTMLVideoElement;
  remote(id: string): HTMLVideoElement;
  remoteScreen?(id: string): HTMLVideoElement;
  removeRemote(id: string): void;
  onScreenShareStopped?(): void;
  changed(state: MediaState): void;
}
const initial = (): MediaState => ({
  capturing: false, speakerEcho: 'standard', muted: false, cameraOn: false,
  error: null, audioOnlyOffered: false, connection: 'idle', stale: false, stats: {}, peers: {},
});

export class MediaCall {
  private bridge: MediaBridge;
  private view: MediaView;
  private latest: CallingState | null = null;
  private stream: MediaStream | null = null;
  private retiringStream: MediaStream | null = null;
  private peers = new Map<string, MediaPeer>();
  private iceConfig: LoopbackIceConfig | undefined;
  private wantedCamera = false;
  private speakerEchoReduction = false;
  private quality: VideoQuality = '720p';
  private screenContentType: ScreenContentType = 'video';
  private mediaAudioVolume = 85;
  private bitrateLimits: BitrateLimits = {};
  private screen: { track: MediaStreamTrack; audioTrack?: MediaStreamTrack; directPcm?: boolean; quality: ScreenQuality } | null = null;
  private audioMixer: CallAudioMixer | null = null;
  private screenRequest = 0;
  private qualityBusy = false;
  private detailedStats = true;
  private epoch = 0;
  private operationId: string | null = null;
  private captureTimer: ReturnType<typeof setTimeout> | undefined;
  private requestTimer: ReturnType<typeof setTimeout> | undefined;
  private statsTimer: ReturnType<typeof setInterval> | undefined;
  private deviceTimer: ReturnType<typeof setTimeout> | undefined;
  private value = initial();

  constructor(bridge: MediaBridge, view: MediaView) {
    this.bridge = bridge;
    this.view = view;
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (!this.stream) return;
      clearTimeout(this.deviceTimer);
      this.deviceTimer = setTimeout(() => { this.deviceTimer = undefined; this.checkDevices(); }, 250);
    });
  }

  get active(): boolean { return this.stream !== null; }
  get connections(): ReadonlyMap<string, RTCPeerConnection> { return new Map([...this.peers].map(([id, p]) => [id, p.connection])); }
  get connection(): RTCPeerConnection | null { return this.peers.values().next().value?.connection ?? null; }
  get state(): MediaState {
    return { ...this.value, stats: { ...this.value.stats }, peers: Object.fromEntries([...this.peers].map(([id, p]) => [id, p.state])) };
  }
  private valid(epoch: number): boolean { return epoch === this.epoch; }
  private constraints(camera: boolean, echo = this.speakerEchoReduction): MediaStreamConstraints {
    return { audio: microphoneConstraints(echo), video: camera ? videoConstraints(this.quality) : false };
  }

  setDetailedStats(enabled: boolean): void {
    if (this.detailedStats === enabled) return;
    this.detailedStats = enabled;
    if (enabled && this.peers.size > 0) void this.pollStatistics();
  }

  setScreenQuality(quality: ScreenQuality): void {
    if (!this.screen || this.screen.quality === quality) return;
    this.screen = { ...this.screen, quality };
    this.syncScreen();
  }

  setScreenContentType(contentType: ScreenContentType): void {
    this.screenContentType = contentType;
    if (!this.screen) return;
    this.screen.track.contentHint = contentType === 'video' ? 'motion' : 'detail';
    this.syncScreen();
  }

  setMediaAudioVolume(percent: number): void {
    this.mediaAudioVolume = Math.max(0, Math.min(100, Math.round(percent)));
    this.audioMixer?.setMediaVolume(this.mediaAudioVolume);
  }

  pushScreenAudio(chunk: ArrayBuffer): void {
    this.audioMixer?.pushPcm(chunk);
  }

  // Toggle shared media audio live without interrupting the active screen video track.
  setScreenAudioEnabled(enabled: boolean): void {
    if (!this.screen || !this.stream) return;
    if (enabled) {
      if (this.audioMixer) {
        this.audioMixer.setMediaEnabled(true);
      } else {
        const mic = this.stream.getAudioTracks().find((t) => t.readyState === 'live');
        if (mic && typeof AudioContext !== 'undefined') {
          try {
            mic.enabled = true;
            this.audioMixer = new CallAudioMixer(mic, {
              muted: this.value.muted,
              directPcm: true,
              mediaVolume: this.mediaAudioVolume,
              mediaEnabled: true,
            });
            this.screen = { ...this.screen, directPcm: true };
          } catch {
            /* Keep raw mic if AudioContext unavailable. */
          }
        }
      }
    } else if (this.audioMixer) {
      this.audioMixer.setMediaEnabled(false);
    }
    this.syncScreen();
    this.mediaStatus();
    this.changed();
  }

  setBitrateLimits(limits: BitrateLimits): void {
    if (this.bitrateLimits.bandwidthLimitKbps === limits.bandwidthLimitKbps &&
      this.bitrateLimits.cameraBitrateKbps === limits.cameraBitrateKbps &&
      this.bitrateLimits.screenBitrateKbps === limits.screenBitrateKbps) return;
    this.bitrateLimits = { ...limits };
    this.syncScreen();
  }

  async setSpeakerEchoReduction(enabled: boolean): Promise<void> {
    if (enabled === this.speakerEchoReduction) return;
    if (!this.stream) { this.speakerEchoReduction = enabled; return; }
    const callId = this.latest?.call?.id;
    if (this.value.capturing || this.qualityBusy || !callId)
      throw new Error('Wait for the microphone operation to finish, then retry speaker echo reduction.');
    const epoch = this.epoch, prevSetting = this.speakerEchoReduction;
    let rollbackFailed = false;
    this.speakerEchoReduction = enabled;
    this.value.capturing = true;
    this.changed();
    try {
      const status = await swapStreamMicrophone({
        stream: this.stream,
        enabled,
        muted: this.value.muted,
        isValid: () => this.valid(epoch),
        authorize: () => this.bridge.authorizeCapture({ action: 'devices', callId }),
        onRetiring: (s) => { this.retiringStream = s; },
        apply: async (mic) => {
          if (this.audioMixer) {
            this.audioMixer.replaceMic(mic);
            return;
          }
          const res = await Promise.allSettled([...this.peers.values()].map((p) => p.replaceMicrophone(mic)));
          if (res.some((r) => r.status === 'rejected')) throw new Error('Speaker echo sender replacement failed.');
        },
        rollback: async (orig) => {
          if (this.audioMixer) {
            this.audioMixer.replaceMic(orig);
            return;
          }
          const res = await Promise.allSettled([...this.peers.values()].map((p) => p.replaceMicrophone(orig)));
          if (res.some((r) => r.status === 'rejected')) throw new Error('Rollback failed');
        },
        onRollbackFailed: () => {
          rollbackFailed = true;
          this.value.error = 'Some microphone senders could not recover. Use Recover devices; your call remains open.';
        },
      });
      if (status && this.valid(epoch)) {
        this.value.speakerEcho = status;
        this.attachPreview();
        this.mediaStatus();
      }
    } catch {
      if (this.valid(epoch)) {
        this.speakerEchoReduction = prevSetting;
        throw new Error(rollbackFailed ? this.value.error! : 'Speaker echo reduction could not change. Your current microphone and call are kept. Retry when ready.');
      }
    } finally {
      if (this.valid(epoch)) { this.value.capturing = false; this.changed(); }
    }
  }

  private changed(): void {
    const peers: Record<string, MediaPeerState> = {};
    const states: MediaPeerState[] = [];
    for (const [id, peer] of this.peers) {
      const s = peer.state;
      peers[id] = s;
      states.push(s);
    }
    if (states.length) {
      const connected = states.filter((p) => p.connection === 'connected' && !p.stale).length;
      this.value.connection = connected === states.length ? 'connected' : connected ? 'degraded' : states.every((p) => p.connection === 'failed') ? 'failed' : 'connecting';
      this.value.stale = states.some((p) => p.stale);
    } else this.value.stale = false;
    const cap = this.stream?.getVideoTracks()[0]?.getSettings();
    const sum = (k: string) => states.reduce((acc, p) => acc + Number(p.stats[k] ?? 0), 0);
    const maxNum = (k: string) => states.reduce((acc, p) => Math.max(acc, Number(p.stats[k] ?? 0)), 0);
    const firstCodec = states.map((p) => p.stats.screenCodec).find((c) => typeof c === 'string' && c.length > 0);
    this.value.stats = {
      captureWidth: cap?.width ?? 0, captureHeight: cap?.height ?? 0, captureFps: Math.round(cap?.frameRate ?? 0),
      ...appliedAudioProcessing(this.stream?.getAudioTracks()[0]), peers: states.length,
      receivedVideoFrames: sum('receivedVideoFrames'), receivedAudioPackets: sum('receivedAudioPackets'),
      sendKbps: sum('sendKbps'), receiveKbps: sum('receiveKbps'),
      cameraSendKbps: sum('cameraSendKbps'), screenSendKbps: sum('screenSendKbps'),
      cameraReceiveKbps: sum('cameraReceiveKbps'), screenReceiveKbps: sum('screenReceiveKbps'),
      screenWidth: maxNum('screenSendWidth') || (this.screen?.track.getSettings().width ?? 0),
      screenHeight: maxNum('screenSendHeight') || (this.screen?.track.getSettings().height ?? 0),
      screenFps: maxNum('screenFps'),
      ...(firstCodec ? { screenCodec: firstCodec } : {}),
    };
    this.view.changed({ ...this.value, stats: { ...this.value.stats }, peers });
  }

  private hasActiveSharedAudio(): boolean {
    if (!this.audioMixer || !this.audioMixer.hasMediaInput) return false;
    if (this.screen?.directPcm) return true;
    return this.screen?.audioTrack?.readyState === 'live';
  }

  private mediaStatus(): void {
    const call = this.latest?.call, own = call?.members.find((m) => m.id === this.latest?.selfId);
    if (call && this.stream && own?.status === 'joined') {
      const hasSharedAudio = this.hasActiveSharedAudio();
      void this.bridge.sendSignal({
        v: CALL_PROTOCOL_VERSION, type: 'media', callId: call.id,
        audio: hasSharedAudio || (!this.value.muted && this.stream.getAudioTracks().some((t) => t.readyState === 'live')),
        video: this.value.cameraOn, ...(this.value.sharing ? { screen: true } : {}),
      }).catch(() => {});
    }
  }

  handleState(state: CallingState): void {
    const previous = this.latest?.call;
    this.latest = state;
    if (previous && previous.id !== state.call?.id && (this.stream || this.value.capturing || this.peers.size > 0)) this.stop('Call ended');
    const call = state.call, own = call?.members.find((m) => m.id === state.selfId);
    if (!call || !this.stream || own?.status !== 'joined') { this.changed(); return; }
    if (own.operationId === this.operationId) { clearTimeout(this.requestTimer); this.requestTimer = undefined; }
    const hasSharedAudio = this.hasActiveSharedAudio();
    const audio = hasSharedAudio || (!this.value.muted && this.stream.getAudioTracks().some((t) => t.readyState === 'live'));
    if (own.media.audio !== audio || own.media.video !== this.value.cameraOn || !!own.media.screen !== !!this.value.sharing) this.mediaStatus();
    const active = call.pairs.filter((p) => p.a === state.selfId || p.b === state.selfId);
    for (const [id, peer] of this.peers) {
      if (!active.some((p) => p.id === peer.pairId)) { peer.close(); this.peers.delete(id); this.view.removeRemote(id); }
    }
    for (const snapshot of active) {
      const remoteId = snapshot.a === state.selfId ? snapshot.b : snapshot.a;
      let peer = this.peers.get(remoteId);
      if (!peer) {
        let lastFailed = false;
        peer = new MediaPeer({
          selfId: state.selfId!, callId: call.id, snapshot, stream: this.stream,
          remote: this.view.remote(remoteId), iceConfig: this.iceConfig,
          remoteScreen: this.view.remoteScreen && (() => this.view.remoteScreen!(remoteId)),
          send: (m) => this.bridge.sendSignal(m),
          changed: () => {
            if (peer?.state.connection === 'failed' && !lastFailed) { lastFailed = true; this.syncScreen(); }
            this.changed();
          },
        });
        this.peers.set(remoteId, peer);
      }
      peer.apply(snapshot, call.members.find((m) => m.id === remoteId)!.media);
    }
    this.syncScreen();
    if (!active.length) this.value.connection = 'ringing';
    if (this.peers.size > 0 && !this.statsTimer) this.statsTimer = setInterval(() => { void this.pollStatistics(); }, 500);
    else if (this.peers.size === 0 && this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = undefined; }
    this.changed();
  }

  private async pollStatistics(): Promise<void> {
    const epoch = this.epoch, peers = [...this.peers.values()];
    if (!peers.length) return;
    const updated = await Promise.all(peers.map((p) => p.pollStatistics(this.detailedStats)));
    if (this.valid(epoch) && this.peers.size > 0 && updated.some(Boolean)) this.changed();
  }

  async setQuality(quality: VideoQuality): Promise<void> {
    if (quality !== '360p' && quality !== '720p' && quality !== '1080p') throw new Error('Unsupported camera quality.');
    if (quality === this.quality) return;
    if (this.qualityBusy || this.value.capturing) throw new Error('Wait for the camera operation to finish, then retry quality.');
    const track = this.stream?.getVideoTracks().find((t) => t.readyState === 'live'), epoch = this.epoch;
    if (!track) { this.quality = quality; return; }
    this.qualityBusy = true;
    try {
      await track.applyConstraints(videoConstraints(quality));
      if (this.valid(epoch)) { this.quality = quality; this.syncScreen(); this.changed(); }
    } catch {
      if (this.valid(epoch)) throw new Error('Camera quality could not change. Your previous setting is kept. Try a lower resolution.');
    } finally { this.qualityBusy = false; }
  }

  private boundCapture(epoch: number): void {
    this.captureTimer = setTimeout(() => {
      if (this.valid(epoch)) this.hangup('Device permission request timed out. Retry explicitly.');
    }, 60_000);
  }

  async start(request: StartCall, audioOnly = false): Promise<void> {
    if (this.value.capturing || this.stream) return;
    const epoch = ++this.epoch, echo = this.speakerEchoReduction, operationId = crypto.randomUUID();
    let stage: 'authorize' | 'capture' | 'signal' = 'authorize';
    this.operationId = operationId;
    this.value = { ...initial(), capturing: true, connection: 'requesting devices' };
    this.changed();
    this.boundCapture(epoch);
    try {
      await this.bridge.authorizeCapture({ ...request, operationId });
      if (!this.valid(epoch)) return;
      stage = 'capture';
      const [stream, iceConfig] = await Promise.all([
        navigator.mediaDevices.getUserMedia(this.constraints(!audioOnly, echo)),
        this.bridge.getIceConfig ? this.bridge.getIceConfig().catch((): LoopbackIceConfig => ({ mode: 'system' })) : Promise.resolve<LoopbackIceConfig>({ mode: 'system' }),
      ]);
      if (!this.valid(epoch)) { stopStream(stream); return; }
      this.iceConfig = iceConfig;
      if (!stream.getAudioTracks().length) { stopStream(stream); throw new Error('No microphone'); }
      this.stream = stream;
      this.value.speakerEcho = speakerEchoStatus(stream.getAudioTracks()[0], echo);
      this.value.cameraOn = this.wantedCamera = stream.getVideoTracks().length > 0;
      this.attachPreview();
      this.value.capturing = false;
      this.value.connection = 'ringing';
      stage = 'signal';
      this.requestTimer = setTimeout(() => {
        if (this.valid(epoch)) this.hangup('Call setup was not acknowledged within 30 seconds. Check the host and Tailscale.');
      }, 30_000);
      await this.bridge.sendSignal(request.action === 'accept'
        ? { v: CALL_PROTOCOL_VERSION, type: 'accept', callId: request.callId, invitationId: request.invitationId, operationId }
        : { v: CALL_PROTOCOL_VERSION, type: 'request', operationId, targetIds: request.targetIds });
      if (this.valid(epoch)) { this.mediaStatus(); this.changed(); }
    } catch (error) {
      if (!this.valid(epoch)) return;
      clearTimeout(this.requestTimer); this.requestTimer = undefined;
      stopStream(this.stream); this.stream = null; this.iceConfig = undefined; this.wantedCamera = false; this.operationId = null;
      this.view.local.srcObject = null;
      this.value = {
        ...this.value, capturing: false, speakerEcho: 'standard', cameraOn: false, connection: 'error',
        audioOnlyOffered: stage === 'capture' && !audioOnly,
        error: stage !== 'capture' ? 'Call setup is no longer available. Check the host and retry.'
          : audioOnly ? 'Microphone unavailable or permission denied. Check macOS Privacy & Security and retry.'
          : (error as Error).name === 'NotReadableError' ? 'The camera or microphone is busy. Close the other app, retry, or explicitly continue with microphone only.'
          : 'Camera/microphone access failed. Check macOS Privacy & Security, retry, or explicitly try microphone only.',
      };
      void this.bridge.releaseCapture();
      this.changed();
    } finally {
      if (this.valid(epoch)) { clearTimeout(this.captureTimer); this.captureTimer = undefined; }
    }
  }

  private attachPreview(): void {
    this.view.local.muted = true;
    if (this.view.local.srcObject !== this.stream) this.view.local.srcObject = this.stream;
    if (this.stream) void this.view.local.play().catch(() => {});
    for (const track of this.stream?.getTracks() ?? []) track.onended = () => this.checkDevices();
  }

  private checkDevices(): void {
    const ended = this.stream?.getTracks().filter((t) => t.readyState === 'ended') ?? [];
    if (!ended.length || !this.stream) return;
    for (const track of ended) this.stream.removeTrack(track);
    this.value.cameraOn = this.stream.getVideoTracks().some((t) => t.readyState === 'live');
    this.syncScreen();
    this.mediaStatus();
    this.value.error = 'A camera or microphone disconnected. Use Recover devices to acquire the current macOS defaults.';
    this.changed();
  }

  async handleSignal(message: ServerMessage): Promise<void> {
    if (message.type !== 'description' && message.type !== 'ice') return;
    const direct = this.peers.get(message.fromId);
    const peer = direct?.pairId === message.pairId ? direct : [...this.peers.values()].find((p) => p.pairId === message.pairId);
    await peer?.handleSignal(message);
  }

  toggleMute(): void {
    if (!this.stream) return;
    this.value.muted = !this.value.muted;
    if (this.audioMixer) {
      // Keep raw mic enabled into Web Audio mixer so mute only zeroes micGain while
      // shared movie/app media audio continues uninterrupted for remote viewers.
      this.audioMixer.setMuted(this.value.muted);
    } else {
      for (const track of this.stream.getAudioTracks()) track.enabled = !this.value.muted;
    }
    this.mediaStatus();
    this.changed();
  }

  private async replaceAll(stream: MediaStream): Promise<void> {
    await Promise.allSettled([...this.peers.values()].map((p) => p.replaceTracks(stream)));
  }

  private syncScreen(): void {
    const peers = [...this.peers.values()].filter((p) => p.state.connection !== 'failed');
    const camQuality = this.value.cameraOn ? this.quality : null;
    const degradation: RTCDegradationPreference = this.screenContentType === 'video' ? 'balanced' : 'maintain-resolution';
    const sharing = this.screen && {
      track: this.screen.track,
      degradation,
      ...shareBitrates(this.screen.quality, camQuality, peers.length, this.bitrateLimits),
    };
    const camLimit = cameraBitrate(camQuality, peers.length, this.bitrateLimits);
    const mixedAudio = this.audioMixer?.hasMediaInput ? this.audioMixer.track : undefined;
    const rawMic = this.stream?.getAudioTracks().find((t) => t.readyState === 'live');
    for (const peer of peers) {
      void peer.setScreen(sharing, camLimit).catch(() => {
        if (this.screen?.track === sharing?.track && sharing)
          this.stopScreenShare('Screen sharing could not start on every connection. Try a lower screen quality.');
      });
      if (mixedAudio && mixedAudio.readyState === 'live') {
        void peer.replaceMicrophone(mixedAudio, MEDIA_AUDIO_BITRATE).catch(() => {});
      } else if (rawMic) {
        void peer.replaceMicrophone(rawMic).catch(() => {});
      }
    }
  }

  private teardownAudioMixer(): void {
    const hadMixer = this.audioMixer !== null;
    if (this.audioMixer) {
      this.audioMixer.stop();
      this.audioMixer = null;
    }
    if (this.screen?.audioTrack) {
      this.screen.audioTrack.stop();
      this.screen = { ...this.screen, audioTrack: undefined };
    }
    if (hadMixer && this.stream) {
      for (const track of this.stream.getAudioTracks()) track.enabled = !this.value.muted;
    }
  }

  async startScreenShare(
    quality: ScreenQuality,
    capture: (callId: string) => Promise<MediaStream>,
    options?: StartScreenShareOptions,
  ): Promise<void> {
    const call = this.latest?.call;
    if (this.screen || this.value.choosingScreen || !this.stream || !call ||
      !call.members.some((m) => m.id === this.latest?.selfId && m.status === 'joined') ||
      ![...this.peers.values()].some((p) => p.state.connection === 'connected'))
      throw new Error('Connect to someone in the call before sharing your screen.');
    const request = ++this.screenRequest;
    if (options?.contentType) this.screenContentType = options.contentType;
    if (options?.mediaVolume !== undefined) this.mediaAudioVolume = Math.max(0, Math.min(100, Math.round(options.mediaVolume)));
    this.value.choosingScreen = true;
    this.value.screenError = undefined;
    this.changed();
    let acquired: MediaStream | undefined;
    try {
      acquired = await capture(call.id);
      if (request !== this.screenRequest) return;
      const videoTracks = acquired.getVideoTracks();
      const audioTracks = acquired.getAudioTracks();
      const track = videoTracks[0];
      if (!track || track.readyState !== 'live' || videoTracks.length !== 1 || audioTracks.length > 1) {
        throw new Error('No screen video was available.');
      }
      const screenAudio = audioTracks[0]?.readyState === 'live' ? audioTracks[0] : undefined;
      const wantsDirectPcm = typeof options?.directPcmAudio === 'function'
        ? options.directPcmAudio()
        : Boolean(options?.directPcmAudio);
      const useDirectPcm = Boolean(wantsDirectPcm && !screenAudio);
      track.contentHint = this.screenContentType === 'video' ? 'motion' : 'detail';
      track.addEventListener('ended', () => { if (this.screen?.track === track) this.stopScreenShare(); }, { once: true });
      if (screenAudio || useDirectPcm) {
        const mic = this.stream.getAudioTracks().find((t) => t.readyState === 'live');
        if (mic && typeof AudioContext !== 'undefined') {
          try {
            // Keep mic enabled into the single-context mixer; mixer.setMuted handles mic mute cleanly.
            mic.enabled = true;
            this.audioMixer = new CallAudioMixer(mic, {
              muted: this.value.muted,
              mediaVolume: this.mediaAudioVolume,
              mediaEnabled: true,
              ...(useDirectPcm ? { directPcm: true } : { mediaTrack: screenAudio }),
            });
          } catch {
            screenAudio?.stop();
          }
        } else {
          screenAudio?.stop();
        }
      }
      this.screen = {
        track,
        audioTrack: this.audioMixer && !useDirectPcm ? screenAudio : undefined,
        directPcm: Boolean(this.audioMixer && useDirectPcm),
        quality,
      };
      acquired = undefined;
      this.value.sharing = true;
      this.syncScreen();
      this.mediaStatus();
    } catch (error) {
      this.teardownAudioMixer();
      if (request === this.screenRequest) throw error;
    } finally {
      stopStream(acquired);
      if (request === this.screenRequest) { this.value.choosingScreen = false; this.changed(); }
    }
  }

  stopScreenShare(message?: string): void {
    const hadShare = Boolean(this.screen || this.value.choosingScreen || this.value.sharing);
    this.screenRequest++;
    this.teardownAudioMixer();
    this.screen?.track.stop();
    this.screen = null;
    this.value.choosingScreen = false;
    this.value.sharing = false;
    this.value.screenError = message;
    if (hadShare) this.view.onScreenShareStopped?.();
    this.syncScreen();
    this.mediaStatus();
    this.changed();
  }

  async toggleCamera(): Promise<void> {
    if (!this.stream || this.value.capturing || this.qualityBusy) return;
    const epoch = this.epoch, callId = this.latest?.call?.id;
    if (!callId) return;
    if (this.value.cameraOn) {
      this.value.capturing = true; this.value.cameraOn = false; this.wantedCamera = false;
      for (const track of this.stream.getVideoTracks()) { this.stream.removeTrack(track); track.stop(); }
      await this.replaceAll(this.stream);
      if (this.valid(epoch)) { this.value.capturing = false; this.syncScreen(); this.mediaStatus(); this.changed(); }
      return;
    }
    this.value.capturing = true; this.boundCapture(epoch); this.changed();
    let acquired: MediaStream | null = null;
    try {
      await this.bridge.authorizeCapture({ action: 'camera', callId });
      if (!this.valid(epoch)) return;
      acquired = await navigator.mediaDevices.getUserMedia({ video: this.constraints(true).video, audio: false });
      if (!this.valid(epoch)) return;
      const track = acquired.getVideoTracks()[0];
      if (!track) throw new Error('No camera');
      this.stream.addTrack(track);
      await this.replaceAll(this.stream);
      if (!this.valid(epoch)) return;
      this.value.cameraOn = this.wantedCamera = true;
      this.value.error = null;
      acquired = null;
      this.syncScreen();
      this.attachPreview();
      this.mediaStatus();
    } catch {
      if (this.valid(epoch)) this.value.error = 'Camera unavailable. Check permission or close the other camera app, then retry Camera.';
    } finally {
      stopStream(acquired);
      if (this.valid(epoch)) { clearTimeout(this.captureTimer); this.captureTimer = undefined; this.value.capturing = false; this.changed(); }
    }
  }

  async retryDevices(): Promise<void> {
    if (!this.stream || this.value.capturing || this.qualityBusy) return;
    const epoch = this.epoch, callId = this.latest?.call?.id, echo = this.speakerEchoReduction;
    if (!callId) return;
    this.value.capturing = true; this.boundCapture(epoch); this.changed();
    let acquired: MediaStream | null = null, previous: MediaStream | null = null;
    try {
      await this.bridge.authorizeCapture({ action: 'devices', callId });
      if (!this.valid(epoch)) return;
      acquired = await navigator.mediaDevices.getUserMedia(this.constraints(this.wantedCamera, echo));
      if (!this.valid(epoch)) return;
      const mic = acquired.getAudioTracks()[0];
      if (!mic) throw new Error('No microphone');
      for (const track of acquired.getAudioTracks()) track.enabled = this.audioMixer ? true : !this.value.muted;
      previous = this.stream;
      this.retiringStream = previous;
      this.stream = acquired;
      acquired = null;
      if (this.audioMixer) this.audioMixer.replaceMic(mic);
      await this.replaceAll(this.stream);
      if (!this.valid(epoch)) return;
      this.value.speakerEcho = speakerEchoStatus(mic, echo);
      this.value.cameraOn = this.stream.getVideoTracks().length > 0;
      this.value.error = null;
      this.syncScreen();
      this.attachPreview();
      this.mediaStatus();
    } catch {
      if (this.valid(epoch)) this.value.error = 'Default devices could not be recovered. Check macOS settings and retry, or leave this call.';
    } finally {
      stopStream(acquired); stopStream(previous);
      if (this.retiringStream === previous) this.retiringStream = null;
      if (this.valid(epoch)) { clearTimeout(this.captureTimer); this.captureTimer = undefined; this.value.capturing = false; this.changed(); }
    }
  }

  async resumeAudio(): Promise<void> {
    await Promise.all([...this.peers.values()].map((p) => p.resumeAudio()));
  }

  hangup(reason = 'Call ended'): void {
    const call = this.latest?.call, own = call?.members.find((m) => m.id === this.latest?.selfId);
    if (call && own?.status === 'invited' && own.invitationId)
      void this.bridge.sendSignal({ v: CALL_PROTOCOL_VERSION, type: 'reject', callId: call.id, invitationId: own.invitationId }).catch(() => {});
    else if (call && own?.status === 'joined')
      void this.bridge.sendSignal({ v: CALL_PROTOCOL_VERSION, type: call.pairs.length === 0 && call.callerId === own.id ? 'cancel' : 'hangup', callId: call.id }).catch(() => {});
    this.stop(reason);
  }

  stop(reason = ''): void {
    this.epoch++;
    this.screenRequest++;
    clearTimeout(this.captureTimer); clearTimeout(this.requestTimer); clearInterval(this.statsTimer); clearTimeout(this.deviceTimer);
    this.captureTimer = this.requestTimer = this.statsTimer = this.deviceTimer = undefined;
    if (this.latest?.call) this.latest = { ...this.latest, call: null };
    for (const [id, peer] of this.peers) { peer.close(); this.view.removeRemote(id); }
    this.peers.clear();
    const hadShare = Boolean(this.screen || this.value.choosingScreen || this.value.sharing);
    this.teardownAudioMixer();
    this.screen?.track.stop(); this.screen = null;
    if (hadShare) this.view.onScreenShareStopped?.();
    stopStream(this.stream); this.stream = null;
    stopStream(this.retiringStream); this.retiringStream = null;
    this.iceConfig = undefined; this.wantedCamera = false; this.operationId = null;
    this.view.local.srcObject = null;
    this.view.local.pause();
    this.value = { ...initial(), error: reason || null, connection: 'ended' };
    void this.bridge.releaseCapture();
    this.changed();
  }
}
