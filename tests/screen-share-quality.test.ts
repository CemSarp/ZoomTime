import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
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
