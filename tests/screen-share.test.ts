import test from 'node:test';
import assert from 'node:assert/strict';

import {
  splitAnnexB,
  extractParameterSets,
  avcCodecString,
  avccRecord,
  annexBToAvcc,
  FrameGate,
  ScreenShare,
} from '../src/screen-share.ts';

// Synthetic H.264 NAL units: SPS (nal 7, High@4.0), PPS (nal 8), IDR slice (nal 5).
const sps = Uint8Array.from([
  0x67, 0x64, 0x00, 0x28, 0x1e, 0xa9, 0x30, 0x50, 0x05, 0xbb, 0x01, 0x60,
]);
const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]);
const slice = Uint8Array.from([0x65, 0x88, 0x84, 0x21, 0xa0, 0x3d]);

function annexB(...nals: Uint8Array[]): Uint8Array {
  const parts: number[] = [];
  for (const nal of nals) parts.push(0, 0, 0, 1, ...nal);
  return Uint8Array.from(parts);
}

test('splitAnnexB separates NAL units across 4- and 3-byte start codes', () => {
  const nals = splitAnnexB(annexB(sps, pps, slice));
  assert.equal(nals.length, 3);
  assert.deepEqual(nals[0], sps);
  assert.deepEqual(nals[1], pps);
  assert.deepEqual(nals[2], slice);

  const three = Uint8Array.from([0, 0, 1, ...sps, 0, 0, 1, ...pps]);
  const nals3 = splitAnnexB(three);
  assert.equal(nals3.length, 2);
  assert.deepEqual(nals3[0], sps);
  assert.deepEqual(nals3[1], pps);

  assert.deepEqual(splitAnnexB(Uint8Array.from([])), []);
});

test('extractParameterSets pulls SPS and PPS from a keyframe only when both exist', () => {
  const sets = extractParameterSets(annexB(sps, pps, slice));
  assert.ok(sets);
  assert.deepEqual(sets!.sps, sps);
  assert.deepEqual(sets!.pps, pps);
  assert.equal(extractParameterSets(annexB(sps, slice)), null);
  assert.equal(extractParameterSets(annexB(pps, slice)), null);
  assert.equal(extractParameterSets(annexB(slice)), null);
});

test('avcCodecString derives avc1.PPCCTT from the SPS profile/compatibility/level', () => {
  assert.equal(avcCodecString(sps), 'avc1.640028');
  assert.equal(
    avcCodecString(Uint8Array.from([0x67, 0x42, 0xc0, 0x1e])),
    'avc1.42c01e',
  );
  assert.throws(() => avcCodecString(Uint8Array.from([0x67, 0x64])));
});

test('avccRecord builds a spec-compliant AVCDecoderConfigurationRecord for Main/Baseline and High profiles', () => {
  const record = avccRecord(sps, pps);
  const view = new DataView(
    record.buffer,
    record.byteOffset,
    record.byteLength,
  );
  assert.equal(record[0], 1); // configurationVersion
  assert.equal(record[1], 0x64); // AVCProfileIndication (High)
  assert.equal(record[2], 0x00); // profile_compatibility
  assert.equal(record[3], 0x28); // AVCLevelIndication
  assert.equal(record[4], 0xff); // reserved bits + lengthSizeMinusOne = 3
  assert.equal(record[5], 0xe1); // reserved bits + one SPS
  assert.equal(view.getUint16(6), sps.length);
  assert.deepEqual(record.subarray(8, 8 + sps.length), sps);
  const ppsOffset = 8 + sps.length;
  assert.equal(record[ppsOffset], 1); // one PPS
  assert.equal(view.getUint16(ppsOffset + 1), pps.length);
  assert.deepEqual(
    record.subarray(ppsOffset + 3, ppsOffset + 3 + pps.length),
    pps,
  );
  // High profile (profile_idc = 0x64) requires the 4 ISO 14496-15 extension bytes.
  assert.equal(record.length, 15 + sps.length + pps.length);
  assert.deepEqual([...record.subarray(record.length - 4)], [0xfd, 0xf8, 0xf8, 0x00]);

  const mainSps = Uint8Array.from([0x67, 0x4d, 0x00, 0x28, 0x1e, 0xa9]);
  const mainRecord = avccRecord(mainSps, pps);
  assert.equal(mainRecord.length, 11 + mainSps.length + pps.length);
});

test('annexBToAvcc reframes every NAL behind a 4-byte length prefix', () => {
  const avcc = annexBToAvcc(annexB(sps, pps, slice));
  const view = new DataView(avcc.buffer, avcc.byteOffset, avcc.byteLength);
  let offset = 0;
  for (const nal of [sps, pps, slice]) {
    assert.equal(view.getUint32(offset), nal.length);
    offset += 4;
    assert.deepEqual(avcc.subarray(offset, offset + nal.length), nal);
    offset += nal.length;
  }
  assert.equal(offset, avcc.length);
});

test('a synthetic keyframe yields a consistent codec string and description', () => {
  const sets = extractParameterSets(annexB(sps, pps, slice))!;
  const config = {
    codec: avcCodecString(sets.sps),
    description: avccRecord(sets.sps, sets.pps),
  };
  assert.equal(config.codec, 'avc1.640028');
  assert.equal(config.description[1], sets.sps[1]);
  assert.equal(config.description[3], sets.sps[3]);
});

test('FrameGate feeds to the bound, drops until a keyframe, then resets', () => {
  const gate = new FrameGate(2);
  assert.equal(gate.decide(false), 'feed');
  gate.markFed();
  assert.equal(gate.decide(false), 'feed');
  gate.markFed();
  assert.equal(gate.decide(false), 'drop'); // bound reached
  assert.equal(gate.isOverflowing, true);
  assert.equal(gate.decide(false), 'drop');
  assert.equal(gate.decide(true), 'reset'); // keyframe resynchronises
  assert.equal(gate.isOverflowing, false);
  assert.equal(gate.decide(false), 'feed'); // in-flight reset to zero
});

test('FrameGate drains reduce in-flight count and avoid overflow', () => {
  const gate = new FrameGate(1);
  assert.equal(gate.decide(false), 'feed');
  gate.markFed();
  gate.markDrained();
  assert.equal(gate.decide(false), 'feed');
  assert.equal(gate.isOverflowing, false);
});

test('splitAnnexB handles zero runs and trailing zero bytes accurately', () => {
  const payload = Uint8Array.from([0x65, 0x00, 0x00, 0x03, 0x00, 0x00]);
  const buf = Uint8Array.from([0, 0, 0, 0, 1, ...sps, 0, 0, 1, ...payload]);
  const nals = splitAnnexB(buf);
  assert.equal(nals.length, 2);
  assert.deepEqual(nals[0], sps);
  assert.deepEqual(nals[1], payload);
});

test('ScreenShare reconfigures on SPS/PPS change, resizes canvas, and stops cleanly on decoder error', (t) => {
  const configs: VideoDecoderConfig[] = [];
  let resets = 0;
  let decodedCount = 0;
  let outputCb!: (frame: VideoFrame) => void;
  let errorCb!: (error: Error) => void;
  class MockDecoder {
    state = 'unconfigured';
    constructor(init: { output: (frame: VideoFrame) => void; error: (error: Error) => void }) {
      outputCb = init.output;
      errorCb = init.error;
    }
    configure(config: VideoDecoderConfig) {
      configs.push(config);
      this.state = 'configured';
    }
    reset() {
      resets += 1;
    }
    decode() {
      decodedCount += 1;
    }
    close() {
      this.state = 'closed';
    }
  }
  class MockChunk {
    init: EncodedVideoChunkInit;
    constructor(init: EncodedVideoChunkInit) {
      this.init = init;
    }
  }
  const track = { readyState: 'live', stop() { this.readyState = 'ended'; } };
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
  };
  const origDecoder = globalThis.VideoDecoder;
  const origChunk = globalThis.EncodedVideoChunk;
  const origDoc = globalThis.document;
  (globalThis as Record<string, unknown>).VideoDecoder = MockDecoder;
  (globalThis as Record<string, unknown>).EncodedVideoChunk = MockChunk;
  (globalThis as Record<string, unknown>).document = { createElement: () => fakeCanvas };
  t.after(() => {
    (globalThis as Record<string, unknown>).VideoDecoder = origDecoder;
    (globalThis as Record<string, unknown>).EncodedVideoChunk = origChunk;
    (globalThis as Record<string, unknown>).document = origDoc;
  });

  const tracks: unknown[] = [];
  const errors: Error[] = [];
  const share = new ScreenShare({
    onTrack: (tr) => tracks.push(tr),
    onError: (err) => errors.push(err),
  });

  const kf1 = annexB(sps, pps, slice);
  share.push(kf1.buffer as ArrayBuffer, true);
  assert.equal(configs.length, 1);
  assert.equal(configs[0].hardwareAcceleration, 'prefer-hardware');
  assert.equal(configs[0].optimizeForLatency, true);

  let closedFrames = 0;
  outputCb({ displayWidth: 1280, displayHeight: 720, codedWidth: 1280, codedHeight: 720, close() { closedFrames += 1; } } as unknown as VideoFrame);
  assert.equal(tracks.length, 1);
  assert.equal(fakeCanvas.width, 1280);
  assert.equal(fakeCanvas.height, 720);

  // New keyframe with different SPS (level 4.1 -> 0x29) must trigger reconfigure.
  const sps2 = Uint8Array.from([0x67, 0x64, 0x00, 0x29, 0x1e, 0xa9]);
  const kf2 = annexB(sps2, pps, slice);
  share.push(kf2.buffer as ArrayBuffer, true);
  assert.equal(resets, 1);
  assert.equal(configs.length, 2);
  assert.equal(configs[1].codec, 'avc1.640029');

  // Resolution change updates canvas size without recreating track.
  outputCb({ displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080, close() { closedFrames += 1; } } as unknown as VideoFrame);
  assert.equal(tracks.length, 1);
  assert.equal(fakeCanvas.width, 1920);
  assert.equal(fakeCanvas.height, 1080);
  assert.equal(closedFrames, 2);

  // Fatal decoder error closes ScreenShare so subsequent frames are ignored.
  const beforeError = decodedCount;
  errorCb(new Error('decode failed'));
  assert.equal(errors.length, 1);
  assert.equal(track.readyState, 'ended');
  share.push(kf2.buffer as ArrayBuffer, true);
  assert.equal(decodedCount, beforeError);
});

test('ScreenShare uses zero-canvas MediaStreamTrackGenerator when available, drops on writer backpressure, and closes cleanly', async (t) => {
  let outputCb!: (frame: VideoFrame) => void;
  class MockDecoder {
    state = 'unconfigured';
    constructor(init: { output: (frame: VideoFrame) => void }) {
      outputCb = init.output;
    }
    configure() { this.state = 'configured'; }
    reset() {}
    decode() {}
    close() { this.state = 'closed'; }
  }
  class MockChunk {
    init: EncodedVideoChunkInit;
    constructor(init: EncodedVideoChunkInit) { this.init = init; }
  }
  const written: unknown[] = [];
  let desiredSize: number | null = 1;
  let writerClosed = false;
  let trackStopped = false;
  let canvasCreated = false;
  class MockGenerator {
    readyState = 'live';
    kind = 'video';
    writable = {
      getWriter: () => ({
        get desiredSize() { return desiredSize; },
        write: async (frame: { format: string | null; close(): void }) => {
          written.push(frame);
          frame.format = null;
        },
        close: async () => { writerClosed = true; },
      }),
    };
    stop() {
      trackStopped = true;
      this.readyState = 'ended';
    }
  }
  const origDecoder = globalThis.VideoDecoder;
  const origChunk = globalThis.EncodedVideoChunk;
  const origDoc = globalThis.document;
  const origGen = (globalThis as Record<string, unknown>).MediaStreamTrackGenerator;
  (globalThis as Record<string, unknown>).VideoDecoder = MockDecoder;
  (globalThis as Record<string, unknown>).EncodedVideoChunk = MockChunk;
  (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = MockGenerator;
  (globalThis as Record<string, unknown>).document = { createElement: () => { canvasCreated = true; throw new Error('must not create canvas'); } };
  t.after(() => {
    (globalThis as Record<string, unknown>).VideoDecoder = origDecoder;
    (globalThis as Record<string, unknown>).EncodedVideoChunk = origChunk;
    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = origGen;
    (globalThis as Record<string, unknown>).document = origDoc;
  });

  const tracks: MediaStreamTrack[] = [];
  const share = new ScreenShare({ onTrack: (tr) => tracks.push(tr) });
  const kf = annexB(sps, pps, slice);
  share.push(kf.buffer as ArrayBuffer, true);

  let closedCount = 0;
  const makeFrame = () => ({
    format: 'NV12' as string | null,
    displayWidth: 1280,
    displayHeight: 720,
    codedWidth: 1280,
    codedHeight: 720,
    close() { this.format = null; closedCount += 1; },
  });

  // First frame creates the generator track with zero canvas allocation and writes directly.
  outputCb(makeFrame() as unknown as VideoFrame);
  assert.equal(canvasCreated, false);
  assert.equal(tracks.length, 1);
  assert.equal(written.length, 1);

  // When writer backpressures (desiredSize <= 0), incoming frame is dropped and closed immediately.
  desiredSize = 0;
  outputCb(makeFrame() as unknown as VideoFrame);
  assert.equal(written.length, 1);
  assert.equal(closedCount, 1);

  share.stop();
  await Promise.resolve();
  assert.equal(writerClosed, true);
  assert.equal(trackStopped, true);
});