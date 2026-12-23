import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePcmAudioPacket } from '../src/screen-audio.ts';

function makePacket(sampleRate: number, channels: number, floats: number[]): ArrayBuffer {
  const buf = new ArrayBuffer(8 + floats.length * 4);
  const view = new DataView(buf);
  view.setUint32(0, sampleRate, false);
  view.setUint16(4, channels, false);
  view.setUint16(6, 0, false);
  new Float32Array(buf, 8).set(floats);
  return buf;
}

test('parsePcmAudioPacket parses valid stereo and mono Float32 PCM headers', () => {
  const stereo = parsePcmAudioPacket(makePacket(48_000, 2, [0.25, -0.25, 0.5, -0.5]));
  assert.ok(stereo);
  assert.equal(stereo.sampleRate, 48_000);
  assert.equal(stereo.channels, 2);
  assert.equal(stereo.frames, 2);
  assert.deepEqual([...stereo.samples], [0.25, -0.25, 0.5, -0.5]);

  const mono = parsePcmAudioPacket(makePacket(44_100, 1, [0.1, 0.2, 0.3]));
  assert.ok(mono);
  assert.equal(mono.sampleRate, 44_100);
  assert.equal(mono.channels, 1);
  assert.equal(mono.frames, 3);
});

test('parsePcmAudioPacket rejects malformed, out-of-range, or misaligned packets', () => {
  assert.equal(parsePcmAudioPacket(new ArrayBuffer(0)), null);
  assert.equal(parsePcmAudioPacket(new ArrayBuffer(8)), null);
  assert.equal(parsePcmAudioPacket(makePacket(4_000, 2, [0, 0])), null);
  assert.equal(parsePcmAudioPacket(makePacket(384_000, 2, [0, 0])), null);
  assert.equal(parsePcmAudioPacket(makePacket(48_000, 0, [0, 0])), null);
  assert.equal(parsePcmAudioPacket(makePacket(48_000, 6, [0, 0, 0, 0, 0, 0])), null);
  // Misaligned stereo payload (3 floats = 1.5 frames)
  assert.equal(parsePcmAudioPacket(makePacket(48_000, 2, [0.1, 0.2, 0.3])), null);
});
