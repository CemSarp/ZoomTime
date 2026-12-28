// Decode the native helper's H.264 screen-share frames into a MediaStreamTrack.
//
// The helper (native/screen-capture) streams length-prefixed Annex-B H.264 frames over
// fd 3; the main process relays each frame here as (ArrayBuffer, keyframe). This module
// parses the first keyframe's SPS/PPS, configures a hardware-preferred WebCodecs
// VideoDecoder, and feeds decoded GPU VideoFrames directly into MediaStreamTrackGenerator
// (zero <canvas>, zero NV12->RGBA->NV12 conversion, zero readback) with an automatic
// canvas.captureStream() fallback when MediaStreamTrackGenerator is unavailable.
//
// The pure helpers below (splitAnnexB, extractParameterSets, avcCodecString, avccRecord,
// annexBToAvcc, FrameGate) are environment-free and unit-tested in Node; the ScreenShare
// class touches browser globals (VideoDecoder, MediaStreamTrackGenerator, canvas) only
// inside its methods.

interface VideoTrackGenerator extends MediaStreamTrack {
  readonly writable: WritableStream<VideoFrame>;
}
type VideoTrackGeneratorCtor = new (init: { kind: 'video' }) => VideoTrackGenerator;

export interface H264ParameterSets {
  /** SPS NAL unit, including its one-byte NAL header, without the start code. */
  sps: Uint8Array;
  /** PPS NAL unit, including its one-byte NAL header, without the start code. */
  pps: Uint8Array;
}

// Split an Annex-B buffer into NAL units (start codes removed). Handles both 3-byte
// (00 00 01) and 4-byte (00 00 00 01) start codes. Uses native TypedArray.indexOf(0)
// scanning so large HD/QHD frames scan at SIMD speed. Returned units are views into `data`.
export function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  const n = data.length;
  let start = -1;
  let i = 0;
  while (i + 2 < n) {
    const z = data.indexOf(0, i);
    if (z === -1 || z + 2 >= n) break;
    if (data[z + 1] !== 0) {
      i = z + 2;
      continue;
    }
    let codeLength = 0;
    if (data[z + 2] === 1) codeLength = 3;
    else if (z + 3 < n && data[z + 2] === 0 && data[z + 3] === 1) codeLength = 4;
    else {
      i = z + 1;
      continue;
    }
    if (start >= 0) nals.push(data.subarray(start, z));
    start = z + codeLength;
    i = start;
  }
  if (start >= 0 && start < n) nals.push(data.subarray(start, n));
  return nals;
}

// Extract the SPS (nal_unit_type 7) and PPS (nal_unit_type 8) from NAL units or an Annex-B keyframe.
export function extractParameterSetsFromNals(nals: readonly Uint8Array[]): H264ParameterSets | null {
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  for (const nal of nals) {
    if (nal.length === 0) continue;
    const type = nal[0] & 0x1f;
    if (type === 7) sps = nal;
    else if (type === 8) pps = nal;
  }
  return sps && pps ? { sps, pps } : null;
}

export function extractParameterSets(keyframe: Uint8Array): H264ParameterSets | null {
  return extractParameterSetsFromNals(splitAnnexB(keyframe));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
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
// Per ISO/IEC 14496-15 §5.3.3.1.2, High-family profiles (profile_idc 100/110/122/144) require
// 4 trailing bytes (chroma_format=1 (4:2:0), bit_depth_luma_minus8=0, bit_depth_chroma_minus8=0,
// numOfSequenceParameterSetExt=0); omitting them causes macOS VideoToolbox WebCodecs to stall.
const HIGH_PROFILES = new Set([100, 110, 122, 144]);
export function avccRecord(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const highExt = HIGH_PROFILES.has(sps[1]) ? 4 : 0;
  const record = new Uint8Array(11 + sps.length + pps.length + highExt);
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
  o += pps.length;
  if (highExt) {
    record[o++] = 0xfd; // 6 reserved 1-bits + chroma_format = 1 (4:2:0)
    record[o++] = 0xf8; // 5 reserved 1-bits + bit_depth_luma_minus8 = 0
    record[o++] = 0xf8; // 5 reserved 1-bits + bit_depth_chroma_minus8 = 0
    record[o++] = 0x00; // numOfSequenceParameterSetExt = 0
  }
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

const MAX_IN_FLIGHT = 16;

// Decode helper H.264 frames into a direct VideoFrame MediaStreamTrack (with canvas fallback).
// Idempotent teardown.
export class ScreenShare {
  private readonly handlers: ScreenShareHandlers;
  private readonly gate: FrameGate;
  private decoder: VideoDecoder | null = null;
  private config: VideoDecoderConfig | null = null;
  private currentDescription: Uint8Array | null = null;
  private scratch = new Uint8Array(0);
  private scratchView: DataView | null = null;
  private generator: VideoTrackGenerator | null = null;
  private writer: WritableStreamDefaultWriter<VideoFrame> | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private context: CanvasRenderingContext2D | null = null;
  private stream: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private firstFramePending = true;
  private pendingInitialFrame: VideoFrame | null = null;
  private initialPushTimer: ReturnType<typeof setTimeout> | undefined;
  private lastTimestamp = 0;
  private closed = false;

  constructor(handlers: ScreenShareHandlers, maxInFlight = MAX_IN_FLIGHT) {
    this.handlers = handlers;
    this.gate = new FrameGate(maxInFlight);
  }

  get active(): boolean {
    return this.decoder !== null;
  }

  private packAvcc(nals: readonly Uint8Array[]): Uint8Array {
    let total = 0;
    for (const nal of nals) total += 4 + nal.length;
    if (this.scratch.length < total) {
      let nextSize = Math.max(65_536, this.scratch.length * 2);
      while (nextSize < total) nextSize *= 2;
      this.scratch = new Uint8Array(nextSize);
      this.scratchView = new DataView(this.scratch.buffer);
    }
    const view = this.scratchView!;
    let offset = 0;
    for (const nal of nals) {
      view.setUint32(offset, nal.length);
      offset += 4;
      this.scratch.set(nal, offset);
      offset += nal.length;
    }
    return this.scratch.subarray(0, total);
  }

  // Accept one relayed frame. Frames before the first decodable keyframe are ignored.
  push(frame: ArrayBuffer, keyframe: boolean): void {
    if (this.closed) return;
    const decision = this.gate.decide(keyframe);
    if (decision === 'drop') return;
    const data = new Uint8Array(frame);
    const nals = splitAnnexB(data);
    if (!nals.length) return;
    if (keyframe) {
      const sets = extractParameterSetsFromNals(nals);
      if (!this.decoder) {
        if (!sets) return;
        try {
          const description = avccRecord(sets.sps, sets.pps);
          this.currentDescription = description;
          this.config = {
            codec: avcCodecString(sets.sps),
            description,
            hardwareAcceleration: 'prefer-hardware',
            optimizeForLatency: true,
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
      } else {
        const nextDesc = sets ? avccRecord(sets.sps, sets.pps) : null;
        const paramsChanged = Boolean(
          sets && nextDesc && (!this.currentDescription || !bytesEqual(nextDesc, this.currentDescription)),
        );
        if (paramsChanged && sets && nextDesc) {
          this.currentDescription = nextDesc;
          this.config = {
            codec: avcCodecString(sets.sps),
            description: nextDesc,
            hardwareAcceleration: 'prefer-hardware',
            optimizeForLatency: true,
          };
          this.resetDecoder();
          if (this.closed) return;
        } else if (decision === 'reset') {
          this.resetDecoder();
          if (this.closed) return;
        }
      }
    } else if (!this.decoder) {
      return;
    } else if (decision === 'reset') {
      this.resetDecoder();
      if (this.closed) return;
    }
    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: keyframe ? 'key' : 'delta',
          timestamp: this.timestamp(),
          data: this.packAvcc(nals),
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
      if (!this.track) {
        const Generator = (globalThis as { MediaStreamTrackGenerator?: VideoTrackGeneratorCtor })
          .MediaStreamTrackGenerator;
        if (typeof Generator === 'function') {
          // Zero-canvas fast path: feed hardware-decoded NV12 VideoFrames directly into WebRTC.
          const generator = new Generator({ kind: 'video' });
          this.generator = generator;
          this.writer = generator.writable.getWriter();
          this.track = generator;
          this.handlers.onTrack(generator);
        } else {
          const width = videoFrame.displayWidth || videoFrame.codedWidth;
          const height = videoFrame.displayHeight || videoFrame.codedHeight;
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const context =
            canvas.getContext('2d', { alpha: false, desynchronized: true }) ??
            canvas.getContext('2d');
          if (!context) throw new Error('The screen-share canvas has no 2D context.');
          this.canvas = canvas;
          this.context = context;
          this.stream = canvas.captureStream();
          this.track = this.stream.getVideoTracks()[0] ?? null;
          if (this.track) this.handlers.onTrack(this.track);
        }
      }
      if (this.writer) {
        if (this.initialPushTimer !== undefined) {
          clearTimeout(this.initialPushTimer);
          this.initialPushTimer = undefined;
          if (this.pendingInitialFrame) {
            try { if (this.pendingInitialFrame.format !== null) this.pendingInitialFrame.close(); } catch { /* Closed. */ }
            this.pendingInitialFrame = null;
          }
        }
        // Bound GPU VideoFrame queuing if the downstream WebRTC encoder temporarily stalls.
        if (this.writer.desiredSize !== null && this.writer.desiredSize <= 0) {
          videoFrame.close();
          return;
        }
        // On the very first frame, RTCRtpSender.replaceTrack() has not attached yet because
        // onTrack() resolves a promise on the next microtask. Clone the first frame and push
        // a single replay 80 ms later if no newer frame arrives, guaranteeing instant paint on
        // static screens without dropping frame #1 on the floor.
        if (this.pendingInitialFrame === null && typeof videoFrame.clone === 'function' && this.initialPushTimer === undefined && this.lastTimestamp > 0 && !this.canvas) {
          const isFirst = this.firstFramePending;
          if (isFirst) {
            this.firstFramePending = false;
            try {
              const replay = videoFrame.clone();
              this.pendingInitialFrame = replay;
              this.initialPushTimer = setTimeout(() => {
                this.initialPushTimer = undefined;
                const frame = this.pendingInitialFrame;
                this.pendingInitialFrame = null;
                if (!frame) return;
                if (this.closed || !this.writer || (this.writer.desiredSize !== null && this.writer.desiredSize <= 0)) {
                  try { if (frame.format !== null) frame.close(); } catch { /* Closed. */ }
                  return;
                }
                void this.writer.write(frame).catch(() => {}).finally(() => {
                  try { if (frame.format !== null) frame.close(); } catch { /* Closed. */ }
                });
              }, 80);
            } catch {
              // Clone unsupported on fake test frames; primary frame still writes immediately.
            }
          }
        }
        void this.writer
          .write(videoFrame)
          .catch(() => {})
          .finally(() => {
            try {
              if (videoFrame.format !== null) videoFrame.close();
            } catch {
              // Already transferred/closed by Chromium's MediaStreamTrackGenerator writer.
            }
          });
        return;
      }
      const width = videoFrame.displayWidth || videoFrame.codedWidth;
      const height = videoFrame.displayHeight || videoFrame.codedHeight;
      if (this.canvas && width > 0 && height > 0 && (this.canvas.width !== width || this.canvas.height !== height)) {
        this.canvas.width = width;
        this.canvas.height = height;
      }
      this.context!.drawImage(
        videoFrame,
        0,
        0,
        this.canvas!.width,
        this.canvas!.height,
      );
      videoFrame.close();
    } catch (error) {
      try {
        if (videoFrame.format !== null) videoFrame.close();
      } catch {
        // Already closed.
      }
      this.fail(error instanceof Error ? error : new Error(String(error)));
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
    if (this.closed) return;
    this.stop();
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
    const writer = this.writer;
    this.writer = null;
    if (this.initialPushTimer !== undefined) {
      clearTimeout(this.initialPushTimer);
      this.initialPushTimer = undefined;
    }
    if (this.pendingInitialFrame) {
      try { if (this.pendingInitialFrame.format !== null) this.pendingInitialFrame.close(); } catch { /* Closed. */ }
      this.pendingInitialFrame = null;
    }
    if (writer) {
      void writer.close().catch(() => {});
    }
    this.generator = null;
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
    this.currentDescription = null;
    this.scratch = new Uint8Array(0);
    this.scratchView = null;
  }
}