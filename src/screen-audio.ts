// Stealth media audio decoding (CoreAudio Process Tap Float32 PCM over IPC) and
// echo-free microphone + shared media audio mixing for WebRTC calls.
//
// Runs inside ONE single 48 kHz AudioContext with a CSP-compliant static AudioWorkletNode
// (`zoomtime://app/main_window/pcm-worklet.js`, strict `script-src 'self'`, zero blob: URLs)
// feeding a DynamicsCompressorNode soft limiter so loud movies + talking never clip or distort.
// Automatically falls back to AudioBufferSourceNode if AudioWorklet is unavailable.

export interface ParsedPcmAudio {
  sampleRate: number;
  channels: number;
  frames: number;
  samples: Float32Array;
}

let registeredWorkletUrl: string | null = null;
export function setPcmWorkletUrl(url: string): void {
  registeredWorkletUrl = url;
}

function clampVolumePercent(percent: number): number {
  if (!Number.isFinite(percent)) return 85;
  return Math.max(0, Math.min(100, percent));
}

// Parse one multiplexed fd 3 PCM audio payload:
//   [u32 BE sampleRate][u16 BE channels][u16 reserved][Float32 little-endian interleaved samples]
export function parsePcmAudioPacket(buffer: ArrayBuffer): ParsedPcmAudio | null {
  if (buffer.byteLength <= 8) return null;
  const view = new DataView(buffer);
  const sampleRate = view.getUint32(0, false);
  const channels = view.getUint16(4, false);
  if (sampleRate < 8_000 || sampleRate > 192_000) return null;
  if (channels !== 1 && channels !== 2) return null;
  const payloadBytes = buffer.byteLength - 8;
  const bytesPerFrame = channels * 4;
  if (payloadBytes < bytesPerFrame || payloadBytes % bytesPerFrame !== 0) return null;
  const samples = new Float32Array(buffer, 8, payloadBytes / 4);
  return {
    sampleRate,
    channels,
    frames: samples.length / channels,
    samples,
  };
}

// Internal PCM playback engine bound to an existing AudioContext + target GainNode.
// Uses AudioWorkletNode when available (zero main-thread GC, smooth underrun fades, <=180 ms
// lip-sync cap) and falls back cleanly to AudioBufferSourceNode scheduling otherwise.
class PcmFeed {
  private readonly context: AudioContext;
  private readonly target: AudioNode;
  private worklet: AudioWorkletNode | null = null;
  private workletLoading = false;
  private nextTime = 0;
  private closed = false;

  constructor(context: AudioContext, target: AudioNode) {
    this.context = context;
    this.target = target;
    this.initWorklet();
  }

  private initWorklet(): void {
    const url = registeredWorkletUrl;
    if (
      !url ||
      typeof AudioWorkletNode === 'undefined' ||
      !this.context.audioWorklet ||
      typeof this.context.audioWorklet.addModule !== 'function'
    ) {
      return;
    }
    this.workletLoading = true;
    void this.context.audioWorklet
      .addModule(url)
      .then(() => {
        if (this.closed) return;
        const node = new AudioWorkletNode(this.context, 'zoomtime-pcm-player', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(this.target);
        this.worklet = node;
      })
      .catch(() => {
        // Silently stay on AudioBufferSourceNode fallback if worklet cannot load.
      })
      .finally(() => {
        this.workletLoading = false;
      });
  }

  push(packet: ArrayBuffer): void {
    if (this.closed) return;
    const parsed = parsePcmAudioPacket(packet);
    if (!parsed) return;
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
    // Worklet fast path (requires matching context sampleRate; otherwise AudioBuffer resamples cleanly).
    if (this.worklet && parsed.sampleRate === this.context.sampleRate) {
      const copy = new Float32Array(parsed.samples.length);
      copy.set(parsed.samples);
      this.worklet.port.postMessage(
        { samples: copy, channels: parsed.channels },
        [copy.buffer],
      );
      return;
    }
    // Wait briefly if worklet is mid-load only for non-critical startup? No — fall through to
    // AudioBufferSourceNode immediately so the first 50 ms of audio is never dropped!
    if (this.workletLoading && this.nextTime === 0) {
      // Buffer-schedule initial packets until worklet connects smoothly.
    }
    const now = this.context.currentTime;
    if (this.nextTime > now + 0.2) return;
    if (this.nextTime < now + 0.01) this.nextTime = now + 0.04;

    const audioBuffer = this.context.createBuffer(
      parsed.channels,
      parsed.frames,
      parsed.sampleRate,
    );
    if (parsed.channels === 1) {
      audioBuffer.getChannelData(0).set(parsed.samples);
    } else {
      const left = audioBuffer.getChannelData(0);
      const right = audioBuffer.getChannelData(1);
      const src = parsed.samples;
      for (let i = 0, j = 0; i < parsed.frames; i++, j += 2) {
        left[i] = src[j];
        right[i] = src[j + 1];
      }
    }
    const source = this.context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.target);
    source.start(this.nextTime);
    this.nextTime += parsed.frames / parsed.sampleRate;
  }

  reset(): void {
    this.nextTime = 0;
    try {
      this.worklet?.port.postMessage({ type: 'reset' });
    } catch {
      /* Ignore closed port. */
    }
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.worklet) {
      try {
        this.worklet.port.postMessage({ type: 'reset' });
        this.worklet.disconnect();
      } catch {
        /* Already disconnected. */
      }
      this.worklet = null;
    }
  }
}

// Standalone PCM player returning a MediaStreamTrack (kept for backward compatibility / tests).
export class PcmAudioPlayer {
  private readonly context: AudioContext;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly gain: GainNode;
  private readonly feed: PcmFeed;
  private closed = false;

  constructor(sampleRate = 48_000) {
    this.context = new AudioContext({ sampleRate });
    this.destination = this.context.createMediaStreamDestination();
    this.gain = this.context.createGain();
    this.gain.gain.value = 1;
    this.gain.connect(this.destination);
    this.feed = new PcmFeed(this.context, this.gain);
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
  }

  get track(): MediaStreamTrack {
    return this.destination.stream.getAudioTracks()[0];
  }

  push(packet: ArrayBuffer): void {
    if (!this.closed) this.feed.push(packet);
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.feed.stop();
    for (const track of this.destination.stream.getTracks()) track.stop();
    try {
      this.gain.disconnect();
    } catch {
      /* Already disconnected. */
    }
    void this.context.close().catch(() => {});
  }
}

export interface CallAudioMixerOptions {
  muted: boolean;
  mediaVolume?: number;
  mediaEnabled?: boolean;
  mediaTrack?: MediaStreamTrack;
  directPcm?: boolean;
}

// Unified single-AudioContext mixer combining the caller's microphone with shared media audio
// (either direct CoreAudio Process Tap Float32 PCM via AudioWorklet OR a MediaStreamTrack)
// through a soft limiter onto one stereo WebRTC audio track.
// - Muting the microphone zeros only `micGain` so shared movie/media audio continues cleanly.
// - Adjusting `mediaVolume` (0-100%) or `mediaEnabled` balances movie loudness vs voice live.
export class CallAudioMixer {
  private readonly context: AudioContext;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly limiter: DynamicsCompressorNode | null;
  private readonly micGain: GainNode;
  private readonly mediaGain: GainNode;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private mediaSource: MediaStreamAudioSourceNode | null = null;
  private pcmFeed: PcmFeed | null = null;
  private mediaVolume: number;
  private mediaEnabled: boolean;
  private closed = false;

  constructor(micTrack: MediaStreamTrack, mediaOrOpts: MediaStreamTrack | CallAudioMixerOptions, mutedArg = false) {
    const opts: CallAudioMixerOptions =
      mediaOrOpts && typeof (mediaOrOpts as MediaStreamTrack).stop === 'function'
        ? { muted: mutedArg, mediaTrack: mediaOrOpts as MediaStreamTrack }
        : (mediaOrOpts as CallAudioMixerOptions);

    this.mediaVolume = clampVolumePercent(opts.mediaVolume ?? 85);
    this.mediaEnabled = opts.mediaEnabled !== false;

    this.context = new AudioContext({ sampleRate: 48_000 });
    this.destination = this.context.createMediaStreamDestination();

    // Soft limiter prevents hard digital clipping when loud movie explosions overlap speech.
    if (typeof this.context.createDynamicsCompressor === 'function') {
      const comp = this.context.createDynamicsCompressor();
      comp.threshold.value = -3;
      comp.knee.value = 6;
      comp.ratio.value = 12;
      comp.attack.value = 0.003;
      comp.release.value = 0.08;
      comp.connect(this.destination);
      this.limiter = comp;
    } else {
      this.limiter = null;
    }
    const bus: AudioNode = this.limiter ?? this.destination;

    this.micGain = this.context.createGain();
    this.micGain.gain.value = opts.muted ? 0 : 1;
    this.micGain.connect(bus);

    this.mediaGain = this.context.createGain();
    this.mediaGain.gain.value = this.mediaEnabled ? this.mediaVolume / 100 : 0;
    this.mediaGain.connect(bus);

    this.replaceMic(micTrack);
    if (opts.directPcm) {
      this.pcmFeed = new PcmFeed(this.context, this.mediaGain);
    } else if (opts.mediaTrack) {
      this.mediaSource = this.context.createMediaStreamSource(new MediaStream([opts.mediaTrack]));
      this.mediaSource.connect(this.mediaGain);
    }
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
  }

  get track(): MediaStreamTrack {
    return this.destination.stream.getAudioTracks()[0];
  }

  get hasMediaInput(): boolean {
    return this.mediaEnabled && (this.pcmFeed !== null || this.mediaSource !== null);
  }

  private applyMediaGain(): void {
    const target = this.mediaEnabled ? this.mediaVolume / 100 : 0;
    if (typeof this.mediaGain.gain.setTargetAtTime === 'function') {
      this.mediaGain.gain.setTargetAtTime(target, this.context.currentTime, 0.015);
    } else {
      this.mediaGain.gain.value = target;
    }
  }

  pushPcm(packet: ArrayBuffer): void {
    if (this.closed || !this.mediaEnabled) return;
    if (!this.pcmFeed) {
      this.pcmFeed = new PcmFeed(this.context, this.mediaGain);
    }
    this.pcmFeed.push(packet);
  }

  setMuted(muted: boolean): void {
    if (this.closed) return;
    this.micGain.gain.value = muted ? 0 : 1;
  }

  setMediaVolume(percent: number): void {
    if (this.closed) return;
    this.mediaVolume = clampVolumePercent(percent);
    this.applyMediaGain();
  }

  setMediaEnabled(enabled: boolean): void {
    if (this.closed) return;
    this.mediaEnabled = enabled;
    if (!enabled) this.pcmFeed?.reset();
    this.applyMediaGain();
  }

  replaceMic(micTrack: MediaStreamTrack): void {
    if (this.closed) return;
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        /* Already disconnected. */
      }
      this.micSource = null;
    }
    this.micSource = this.context.createMediaStreamSource(new MediaStream([micTrack]));
    this.micSource.connect(this.micGain);
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.pcmFeed?.stop();
    this.pcmFeed = null;
    try { this.micSource?.disconnect(); } catch { /* Ignore. */ }
    try { this.mediaSource?.disconnect(); } catch { /* Ignore. */ }
    try { this.micGain.disconnect(); } catch { /* Ignore. */ }
    try { this.mediaGain.disconnect(); } catch { /* Ignore. */ }
    try { this.limiter?.disconnect(); } catch { /* Ignore. */ }
    this.micSource = null;
    this.mediaSource = null;
    for (const track of this.destination.stream.getTracks()) track.stop();
    void this.context.close().catch(() => {});
  }
}
