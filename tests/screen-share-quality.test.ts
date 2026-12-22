import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cameraBitrate,
  screenShareConstraints,
  shareBitrates,
} from '../src/screen-share-quality.ts';

test('screen and camera split a 12 Mb/s video budget across the mesh', () => {
  for (const screen of ['480p', '720p', '1080p', '1440p'] as const) {
    for (const camera of [null, '360p', '720p', '1080p'] as const) {
      for (const peers of [1, 2, 3, 4]) {
        const caps = shareBitrates(screen, camera, peers);
        assert.ok((caps.screen + caps.camera) * peers <= 12_000_000);
        assert.ok(caps.screen >= 900_000);
        if (camera) assert.ok(caps.camera > 0);
        else assert.equal(caps.camera, 0);
      }
    }
  }
  assert.deepEqual(shareBitrates('1440p', '1080p', 4), {
    camera: 750_000,
    screen: 2_250_000,
  });
  assert.deepEqual(shareBitrates('1440p', null, 4), {
    camera: 0,
    screen: 3_000_000,
  });
  assert.deepEqual(screenShareConstraints('480p'), {
    audio: false,
    video: {
      width: { max: 854 },
      height: { max: 480 },
      frameRate: { ideal: 24, max: 30 },
    },
  });
});

test('custom upload bandwidth limit and manual camera/screen bitrates stay bounded across peers', () => {
  assert.equal(cameraBitrate('720p', 2), undefined);
  assert.equal(cameraBitrate(null, 2, { bandwidthLimitKbps: 3000 }), undefined);
  assert.equal(cameraBitrate('720p', 1, { cameraBitrateKbps: 1000 }), 1_000_000);
  assert.equal(cameraBitrate('720p', 4, { bandwidthLimitKbps: 3000 }), 750_000);
  assert.equal(cameraBitrate('720p', 4, { bandwidthLimitKbps: 3000, cameraBitrateKbps: 1500 }), 750_000);
  assert.equal(cameraBitrate('720p', 2, { bandwidthLimitKbps: 6000, cameraBitrateKbps: 600 }), 600_000);
  const tight = shareBitrates('1440p', '1080p', 2, { bandwidthLimitKbps: 3000, screenBitrateKbps: 6000 });
  assert.ok((tight.camera + tight.screen) * 2 <= 3_000_000);
  assert.deepEqual(tight, { camera: 375_000, screen: 1_125_000 });
  const generous = shareBitrates('1080p', '720p', 1, { bandwidthLimitKbps: 20_000, cameraBitrateKbps: 1500, screenBitrateKbps: 8000 });
  assert.deepEqual(generous, { camera: 1_500_000, screen: 8_000_000 });
});
