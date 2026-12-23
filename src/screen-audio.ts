// Stealth media audio decoding (CoreAudio Process Tap Float32 PCM over IPC) and
// echo-free microphone + shared media audio mixing for WebRTC calls.
//
// Uses pure Web Audio API (AudioBufferSourceNode -> GainNode -> MediaStreamAudioDestinationNode)
// so it operates cleanly under ZoomTime's strict `default-src 'none'; script-src 'self'` CSP
// with zero blob scripts, zero workers, and zero extra protocol versions.

export interface ParsedPcmAudio {
  sampleRate: number;
  channels: number;
  frames: number;
  samples: Float32Array;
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

// Converts incoming CoreAudio Process Tap PCM chunks into a live stereo MediaStreamTrack.
// Schedules short AudioBufferSourceNodes back-to-back with a tight 40–220 ms jitter window
// so lip-sync stays crisp while avoiding clicks or runaway drift.
export class PcmAudioPlayer {
  private readonly context: AudioContext;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly gain: GainNode;
  private nextTime = 0;
  private closed = false;

  constructor(sampleRate = 48_000) {
    this.context = new AudioContext({ sampleRate });
    this.destination = this.context.createMediaStreamDestination();
    this.gain = this.context.createGain();
    this.gain.gain.value = 1;
    this.gain.connect(this.destination);
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
  }

  get track(): MediaStreamTrack {
    return this.destination.stream.getAudioTracks()[0];
  }

  push(packet: ArrayBuffer): void {
    if (this.closed) return;
    const parsed = parsePcmAudioPacket(packet);
    if (!parsed) return;
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
    const now = this.context.currentTime;
    // Drop excess queued audio if the tab stalled so lip-sync never drifts >220 ms.
    if (this.nextTime > now + 0.22) return;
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
    source.connect(this.gain);
    source.start(this.nextTime);
    this.nextTime += parsed.frames / parsed.sampleRate;
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const track of this.destination.stream.getTracks()) track.stop();
    try { this.gain.disconnect(); } catch { /* Already disconnected. */ }
    void this.context.close().catch(() => {});
  }
}

// Mixes the caller's microphone with shared media audio onto a single WebRTC audio track.
// Muting the microphone zeros only `micGain` so shared movie/media audio continues cleanly.
export class CallAudioMixer {
  private readonly context: AudioContext;
  private readonly destination: MediaStreamAudioDestinationNode;
  private readonly micGain: GainNode;
  private readonly mediaGain: GainNode;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private mediaSource: MediaStreamAudioSourceNode | null = null;
  private closed = false;

  constructor(micTrack: MediaStreamTrack, mediaTrack: MediaStreamTrack, muted: boolean) {
    this.context = new AudioContext({ sampleRate: 48_000 });
    this.destination = this.context.createMediaStreamDestination();
    this.micGain = this.context.createGain();
    this.micGain.gain.value = muted ? 0 : 1;
    this.micGain.connect(this.destination);

    this.mediaGain = this.context.createGain();
    this.mediaGain.gain.value = 1;
    this.mediaGain.connect(this.destination);

    this.replaceMic(micTrack);
    this.mediaSource = this.context.createMediaStreamSource(new MediaStream([mediaTrack]));
    this.mediaSource.connect(this.mediaGain);
    if (this.context.state === 'suspended') {
      void this.context.resume().catch(() => {});
    }
  }

  get track(): MediaStreamTrack {
    return this.destination.stream.getAudioTracks()[0];
  }

  setMuted(muted: boolean): void {
    if (this.closed) return;
    this.micGain.gain.value = muted ? 0 : 1;
  }

  replaceMic(micTrack: MediaStreamTrack): void {
    if (this.closed) return;
    if (this.micSource) {
      try { this.micSource.disconnect(); } catch { /* Already disconnected. */ }
      this.micSource = null;
    }
    this.micSource = this.context.createMediaStreamSource(new MediaStream([micTrack]));
    this.micSource.connect(this.micGain);
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.micSource?.disconnect(); } catch { /* Ignore. */ }
    try { this.mediaSource?.disconnect(); } catch { /* Ignore. */ }
    try { this.micGain.disconnect(); } catch { /* Ignore. */ }
    try { this.mediaGain.disconnect(); } catch { /* Ignore. */ }
    this.micSource = null;
    this.mediaSource = null;
    for (const track of this.destination.stream.getTracks()) track.stop();
    void this.context.close().catch(() => {});
  }
}
