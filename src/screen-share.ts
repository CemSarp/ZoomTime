// Decode the native helper's H.264 screen-share frames into a MediaStreamTrack.
//
// The helper (native/screen-capture) streams length-prefixed Annex-B H.264 frames over
// fd 3; the main process relays each frame here as (ArrayBuffer, keyframe). This module
// parses the first keyframe's SPS/PPS, configures a WebCodecs VideoDecoder, draws decoded
// VideoFrames to a canvas, and exposes canvas.captureStream()'s track so the existing
// replaceTrack path can carry the screen like a camera.
//
// The pure helpers below (splitAnnexB, extractParameterSets, avcCodecString, avccRecord,
// annexBToAvcc, FrameGate) are environment-free and unit-tested in Node; the ScreenShare
// class touches browser globals (VideoDecoder, canvas) only inside its methods.

export interface H264ParameterSets {
  /** SPS NAL unit, including its one-byte NAL header, without the start code. */
  sps: Uint8Array;
  /** PPS NAL unit, including its one-byte NAL header, without the start code. */
  pps: Uint8Array;
}

// Split an Annex-B buffer into NAL units (start codes removed). Handles both 3-byte
// (00 00 01) and 4-byte (00 00 00 01) start codes. Returned units are views into `data`.
export function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  const n = data.length;
  let start = -1;
  for (let i = 0; i + 2 < n; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    let codeLength = 0;
    if (data[i + 2] === 1) codeLength = 3;
    else if (i + 3 < n && data[i + 2] === 0 && data[i + 3] === 1) codeLength = 4;
    else continue;
    if (start >= 0) nals.push(data.subarray(start, i));
    start = i + codeLength;
    i += codeLength - 1;
  }
  if (start >= 0 && start < n) nals.push(data.subarray(start, n));
  return nals;
}

// Extract the SPS (nal_unit_type 7) and PPS (nal_unit_type 8) from an Annex-B keyframe.
export function extractParameterSets(keyframe: Uint8Array): H264ParameterSets | null {
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  for (const nal of splitAnnexB(keyframe)) {
    if (nal.length === 0) continue;
    const type = nal[0] & 0x1f;
    if (type === 7) sps = nal;
    else if (type === 8) pps = nal;
  }
  return sps && pps ? { sps, pps } : null;
}

// Derive the 'avc1.PPCCTT' codec string from an SPS NAL unit. sps[0] is the NAL header;
// sps[1] profile_idc, sps[2] constraint flags, sps[3] level_idc (e.g. avc1.640028).
export function avcCodecString(sps: Uint8Array): string {
  if (sps.length < 4) throw new Error('SPS is too short to describe a profile.');
  const hex = (byte: number) => byte.toString(16).padStart(2, '0');
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

// Build an AVCDecoderConfigurationRecord (the WebCodecs `description` for H.264) from the
// SPS and PPS. lengthSizeMinusOne is 3, so AVCC chunks use 4-byte length prefixes.
export function avccRecord(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const record = new Uint8Array(11 + sps.length + pps.length);
  let o = 0;
  record[o++] = 1; // configurationVersion
  record[o++] = sps[1]; // AVCProfileIndication
  record[o++] = sps[2]; // profile_compatibility
  record[o++] = sps[3]; // AVCLevelIndication
  record[o++] = 0xff; // 6 reserved bits set + lengthSizeMinusOne = 3
  record[o++] = 0xe1; // 3 reserved bits set + numOfSequenceParameterSets = 1
  record[o++] = (sps.length >> 8) & 0xff;
  record[o++] = sps.length & 0xff;
  record.set(sps, o);
  o += sps.length;
  record[o++] = 1; // numOfPictureParameterSets
  record[o++] = (pps.length >> 8) & 0xff;
  record[o++] = pps.length & 0xff;
  record.set(pps, o);
  return record;
}

// Reframe an Annex-B chunk as AVCC: each NAL becomes a 4-byte big-endian length prefix
// followed by the NAL bytes, matching the description's lengthSizeMinusOne of 3.
export function annexBToAvcc(data: Uint8Array): Uint8Array {
  const nals = splitAnnexB(data);
  let total = 0;
  for (const nal of nals) total += 4 + nal.length;
  const avcc = new Uint8Array(total);
  const view = new DataView(avcc.buffer);
  let offset = 0;
  for (const nal of nals) {
    view.setUint32(offset, nal.length);
    offset += 4;
    avcc.set(nal, offset);
    offset += nal.length;
  }
  return avcc;
}

export type GateDecision = 'feed' | 'drop' | 'reset';

// Bounds how many frames may be in flight (fed to the decoder but not yet emitted). When the
// bound is exceeded, frames are dropped until the next keyframe, which resets the decoder so
// it resynchronises cleanly — mirroring the helper encoder's drop-to-keyframe contract.
export class FrameGate {
  private inFlight = 0;
  private overflowing = false;
  readonly maxInFlight: number;
  constructor(maxInFlight: number) {
    this.maxInFlight = maxInFlight;
  }
  get isOverflowing(): boolean {
    return this.overflowing;
  }
  decide(keyframe: boolean): GateDecision {
    if (this.overflowing) {
      if (keyframe) {
        this.overflowing = false;
        this.inFlight = 0;
        return 'reset';
      }
      return 'drop';
    }
    if (this.inFlight >= this.maxInFlight) {
      this.overflowing = true;
      return 'drop';
    }
    return 'feed';
  }
  markFed(): void {
    this.inFlight += 1;
  }
  markDrained(): void {
    if (this.inFlight > 0) this.inFlight -= 1;
  }
}

export interface ScreenShareHandlers {
  /** Called once the decoded track is available, ready to join the shared stream. */
  onTrack: (track: MediaStreamTrack) => void;
  onError?: (error: Error) => void;
}

const MAX_IN_FLIGHT = 8;
const FRAME_RATE = 30;

// Decode helper H.264 frames into a canvas-backed MediaStreamTrack. Idempotent teardown.
export class ScreenShare {
  private readonly handlers: ScreenShareHandlers;
  private readonly gate: FrameGate;
  private decoder: VideoDecoder | null = null;
  private config: VideoDecoderConfig | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private stream: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private lastTimestamp = 0;
  private closed = false;

  constructor(handlers: ScreenShareHandlers, maxInFlight = MAX_IN_FLIGHT) {
    this.handlers = handlers;
    this.gate = new FrameGate(maxInFlight);
  }

  get active(): boolean {
    return this.decoder !== null;
  }

  // Accept one relayed frame. Frames before the first decodable keyframe are ignored.
  push(frame: ArrayBuffer, keyframe: boolean): void {
    if (this.closed) return;
    const decision = this.gate.decide(keyframe);
    if (decision === 'drop') return;
    if (decision === 'reset') this.resetDecoder();
    const data = new Uint8Array(frame);
    if (!this.decoder) {
      if (!keyframe) return;
      const sets = extractParameterSets(data);
      if (!sets) return;
      try {
        this.config = {
          codec: avcCodecString(sets.sps),
          description: avccRecord(sets.sps, sets.pps),
        };
        this.decoder = new VideoDecoder({
          output: (videoFrame) => this.render(videoFrame),
          error: (error) => this.fail(error),
        });
        this.decoder.configure(this.config);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: keyframe ? 'key' : 'delta',
          timestamp: this.timestamp(),
          data: annexBToAvcc(data),
        }),
      );
      this.gate.markFed();
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private timestamp(): number {
    const now = Math.round((typeof performance === 'undefined' ? 0 : performance.now()) * 1000);
    this.lastTimestamp = now > this.lastTimestamp ? now : this.lastTimestamp + 1;
    return this.lastTimestamp;
  }

  private render(videoFrame: VideoFrame): void {
    this.gate.markDrained();
    if (this.closed) {
      videoFrame.close();
      return;
    }
    try {
      if (!this.canvas) {
        const width = videoFrame.displayWidth || videoFrame.codedWidth;
        const height = videoFrame.displayHeight || videoFrame.codedHeight;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('The screen-share canvas has no 2D context.');
        this.canvas = canvas;
        this.context = context;
        this.stream = canvas.captureStream(FRAME_RATE);
        this.track = this.stream.getVideoTracks()[0] ?? null;
        if (this.track) this.handlers.onTrack(this.track);
      }
      this.context!.drawImage(
        videoFrame,
        0,
        0,
        this.canvas!.width,
        this.canvas!.height,
      );
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    } finally {
      videoFrame.close();
    }
  }

  private resetDecoder(): void {
    if (!this.decoder || !this.config) return;
    try {
      this.decoder.reset();
      this.decoder.configure(this.config);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private fail(error: Error): void {
    this.handlers.onError?.(error);
  }

  // Stop decoding and release the track. Safe to call more than once.
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    const decoder = this.decoder;
    this.decoder = null;
    if (decoder) {
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {
        // Closing an already-closed or errored decoder is not fatal.
      }
    }
    if (this.track) {
      this.track.stop();
      this.track = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    this.canvas = null;
    this.context = null;
  }
}