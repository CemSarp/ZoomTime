import test from 'node:test';
import assert from 'node:assert/strict';
import { CallAudioMixer, parsePcmAudioPacket } from '../src/screen-audio.ts';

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

test('CallAudioMixer routes mic + direct PCM through a single AudioContext + soft limiter with live volume & mute', () => {
  const prevCtx = globalThis.AudioContext;
  const prevStream = globalThis.MediaStream;
  let contextsCreated = 0;
  let compressorConnected = false;
  let scheduledBuffers = 0;
  const gains: { value: number }[] = [];
  const fakeTrack = { kind: 'audio', readyState: 'live', stop() {} } as unknown as MediaStreamTrack;

  class FakeMediaStream {
    private tracks: MediaStreamTrack[];
    constructor(tracks: MediaStreamTrack[]) { this.tracks = tracks; }
    getAudioTracks() { return this.tracks; }
    getTracks() { return this.tracks; }
  }
  class FakeAudioContext {
    currentTime = 0;
    state = 'running';
    sampleRate = 48_000;
    constructor() { contextsCreated += 1; }
    createMediaStreamDestination() { return { stream: new FakeMediaStream([fakeTrack]) }; }
    createDynamicsCompressor() {
      return {
        threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 },
        attack: { value: 0 }, release: { value: 0 },
        connect() { compressorConnected = true; },
        disconnect() {},
      };
    }
    createGain() {
      const g = { value: 1 };
      gains.push(g);
      return { gain: g, connect() {}, disconnect() {} };
    }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createBuffer(channels: number, frames: number) {
      const chData = Array.from({ length: channels }, () => new Float32Array(frames));
      return { getChannelData: (i: number) => chData[i] };
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() { scheduledBuffers += 1; } };
    }
    async close() {}
  }

  (globalThis as unknown as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as unknown as Record<string, unknown>).MediaStream = FakeMediaStream;
  try {
    const mixer = new CallAudioMixer(fakeTrack, { muted: false, directPcm: true, mediaVolume: 70 });
    assert.equal(contextsCreated, 1, 'unified direct-PCM mixer must use a single AudioContext');
    assert.equal(compressorConnected, true, 'mixer must wire a DynamicsCompressorNode soft limiter');
    assert.equal(gains[0].value, 1, 'mic unmuted');
    assert.ok(Math.abs(gains[1].value - 0.7) < 1e-6, 'initial media volume applied');

    mixer.pushPcm(makePacket(48_000, 2, [0.2, -0.2, 0.3, -0.3]));
    assert.equal(scheduledBuffers, 1, 'direct PCM chunk scheduled immediately');

    mixer.setMuted(true);
    assert.equal(gains[0].value, 0, 'mic mute zeroes only micGain');
    assert.ok(Math.abs(gains[1].value - 0.7) < 1e-6, 'mediaGain unaffected by mic mute');

    mixer.setMediaVolume(40);
    assert.ok(Math.abs(gains[1].value - 0.4) < 1e-6, 'live media volume updates cleanly');

    mixer.setMediaEnabled(false);
    assert.equal(gains[1].value, 0, 'disabling media zeroes mediaGain');
    mixer.pushPcm(makePacket(48_000, 2, [0.5, -0.5]));
    assert.equal(scheduledBuffers, 1, 'disabled media ignores incoming PCM chunks');

    mixer.stop();
  } finally {
    (globalThis as unknown as Record<string, unknown>).AudioContext = prevCtx;
    (globalThis as unknown as Record<string, unknown>).MediaStream = prevStream;
  }
});
