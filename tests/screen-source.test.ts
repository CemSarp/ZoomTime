import test from 'node:test';
import assert from 'node:assert/strict';

import { desktopSourceToSelection } from '../src/screen-source.ts';

// desktopCapturer ids observed on this Mac: screen `screen:1:0` (CGMainDisplayID == 1) and
// windows `window:13964:0` / `window:13412:0` (CGWindowIDs matching the helper's discover).
test('maps a desktopCapturer screen id to a single-display selection', () => {
  assert.deepEqual(desktopSourceToSelection('screen:1:0'), { kind: 'display', ids: [1] });
  assert.deepEqual(desktopSourceToSelection('screen:2:0'), { kind: 'display', ids: [2] });
});

test('maps a desktopCapturer window id to a single-window selection', () => {
  assert.deepEqual(desktopSourceToSelection('window:13964:0'), { kind: 'window', ids: [13964] });
  assert.deepEqual(desktopSourceToSelection('window:13412:4242'), { kind: 'window', ids: [13412] });
});

test('returns null for ids that are neither a screen nor a window', () => {
  assert.equal(desktopSourceToSelection(''), null);
  assert.equal(desktopSourceToSelection('audio:123:0'), null);
  assert.equal(desktopSourceToSelection('screen:abc:0'), null);
  assert.equal(desktopSourceToSelection('window:'), null);
});
