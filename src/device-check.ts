import { microphoneConstraints, speakerEchoStatus, type SpeakerEchoStatus } from './audio-processing.ts';
import { stopStream, swapStreamMicrophone } from './media-devices.ts';
import { videoConstraints, type VideoQuality } from './preferences.ts';

export interface DeviceCheckState {
  active: boolean;
  speakerEcho: SpeakerEchoStatus;
  capturing: boolean;
  listening: boolean;
  level: number;
  error: string;
}
interface CheckBridge {
  authorizeDeviceCheck(): Promise<void>;
  releaseDeviceCheck(): Promise<void>;
}

const emptyCheck = (error = ''): DeviceCheckState => ({
  active: false, speakerEcho: 'standard', capturing: false, listening: false, level: 0, error,
});

export class DeviceCheck {
  private bridge: CheckBridge;
  private video: HTMLVideoElement;
  private changed: (state: DeviceCheckState) => void;
  private onLevel?: (level: number) => void;
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private monitor: GainNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private speakerEchoReduction = false;
  private epoch = 0;
  private listenRequest = 0;
  private meterTimer: ReturnType<typeof setInterval> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private value: DeviceCheckState = emptyCheck();

  constructor(bridge: CheckBridge, video: HTMLVideoElement, changed: (state: DeviceCheckState) => void, onLevel?: (level: number) => void) {
    this.bridge = bridge;
    this.video = video;
    this.changed = changed;
    this.onLevel = onLevel;
  }

  get state(): DeviceCheckState { return { ...this.value }; }

  async setSpeakerEchoReduction(enabled: boolean): Promise<void> {
    if (enabled === this.speakerEchoReduction) return;
    if (!this.stream) { this.speakerEchoReduction = enabled; return; }
    if (this.value.capturing) throw new Error('Wait for the device check microphone operation to finish.');
    const epoch = this.epoch, ctx = this.context!, analyser = this.analyser!, prevSetting = this.speakerEchoReduction;
    this.speakerEchoReduction = enabled;
    this.value.capturing = true;
    this.changed(this.state);
    try {
      const status = await swapStreamMicrophone({
        stream: this.stream,
        enabled,
        isValid: () => epoch === this.epoch,
        apply: async (mic) => {
          const source = ctx.createMediaStreamSource(new MediaStream([mic]));
          source.connect(analyser);
          this.source?.disconnect();
          this.source = source;
          mic.onended = () => { void this.stop('A device disconnected. Start a new check to retry.'); };
        },
      });
      if (status && epoch === this.epoch) this.value.speakerEcho = status;
    } catch {
      if (epoch === this.epoch) {
        this.speakerEchoReduction = prevSetting;
        throw new Error('Speaker echo reduction could not change. Your current device check is kept.');
      }
    } finally {
      if (epoch === this.epoch) { this.value.capturing = false; this.changed(this.state); }
    }
  }

  async start(quality: VideoQuality, speakerEchoReduction = false): Promise<void> {
    if (this.value.active || this.value.capturing) return;
    this.speakerEchoReduction = speakerEchoReduction;
    const epoch = ++this.epoch;
    this.value = { ...emptyCheck(), capturing: true };
    this.changed(this.state);
    this.timer = setTimeout(() => { void this.stop('Device check stopped after two minutes.'); }, 120_000);
    try {
      await this.bridge.authorizeDeviceCheck();
      if (epoch !== this.epoch) return;
      const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(quality), audio: microphoneConstraints(speakerEchoReduction) });
      if (epoch !== this.epoch) { stopStream(stream); return; }
      this.stream = stream;
      if (!stream.getAudioTracks().length || !stream.getVideoTracks().length) throw new Error('Missing device');
      this.value.speakerEcho = speakerEchoStatus(stream.getAudioTracks()[0], speakerEchoReduction);
      for (const track of stream.getTracks()) track.onended = () => { void this.stop('A device disconnected. Start a new check to retry.'); };
      this.video.muted = true;
      this.video.srcObject = stream;
      const context = new AudioContext();
      const source = context.createMediaStreamSource(stream), analyser = context.createAnalyser(), monitor = context.createGain();
      analyser.fftSize = 256;
      monitor.gain.value = 0;
      source.connect(analyser);
      analyser.connect(monitor);
      monitor.connect(context.destination);
      this.context = context; this.source = source; this.analyser = analyser; this.monitor = monitor;
      await context.resume();
      if (epoch !== this.epoch) return;
      await this.video.play();
      if (epoch !== this.epoch) return;
      this.value.active = true; this.value.capturing = false;
      const samples = new Uint8Array(analyser.fftSize);
      const sampleLevel = () => {
        if (epoch !== this.epoch) return;
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) { const d = (samples[i] - 128) / 128; sum += d * d; }
        const level = Math.min(100, Math.round(Math.sqrt(sum / samples.length) * 140));
        if (level !== this.value.level) {
          this.value.level = level;
          if (this.onLevel) this.onLevel(level); else this.changed(this.state);
        }
      };
      this.changed(this.state);
      sampleLevel();
      this.meterTimer = setInterval(sampleLevel, 80);
    } catch {
      if (epoch === this.epoch) await this.stop('Camera/microphone check failed. Check macOS camera and microphone permissions, close other camera apps, then retry.');
    }
  }

  async listen(enabled: boolean): Promise<void> {
    const { context, monitor, epoch } = this, request = ++this.listenRequest;
    if (!this.value.active || !context || !monitor) return;
    try {
      if (enabled) {
        await context.resume();
        if (epoch !== this.epoch || request !== this.listenRequest) return;
      }
      monitor.gain.value = enabled ? 0.6 : 0;
      this.value.listening = enabled;
      this.changed(this.state);
    } catch {
      if (epoch === this.epoch && request === this.listenRequest)
        await this.stop('Audio monitoring could not start. Check your macOS output device and retry.');
    }
  }

  async stop(reason = ''): Promise<void> {
    if (!this.value.active && !this.value.capturing && !this.stream && !this.context && !this.timer && !this.meterTimer && !reason && !this.value.error) return;
    this.epoch++;
    clearTimeout(this.timer); clearInterval(this.meterTimer);
    this.timer = this.meterTimer = undefined;
    this.monitor?.disconnect(); this.source?.disconnect();
    this.monitor = this.source = this.analyser = null;
    stopStream(this.stream); this.stream = null;
    const context = this.context; this.context = null;
    this.video.pause(); this.video.srcObject = null;
    this.value = emptyCheck(reason);
    this.changed(this.state);
    if (context && context.state !== 'closed') await context.close().catch(() => {});
    await this.bridge.releaseDeviceCheck().catch(() => {});
  }
}
