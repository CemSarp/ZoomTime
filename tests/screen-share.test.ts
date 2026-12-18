import test from 'node:test';
import assert from 'node:assert/strict';

import {
  splitAnnexB,
  extractParameterSets,
  avcCodecString,
  avccRecord,
  annexBToAvcc,
  FrameGate,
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

test('avccRecord builds a well-formed AVCDecoderConfigurationRecord', () => {
  const record = avccRecord(sps, pps);
  const view = new DataView(
    record.buffer,
    record.byteOffset,
    record.byteLength,
  );
  assert.equal(record[0], 1); // configurationVersion
  assert.equal(record[1], 0x64); // AVCProfileIndication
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
  assert.equal(record.length, 11 + sps.length + pps.length);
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