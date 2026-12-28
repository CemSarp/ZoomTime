import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchStreamingBrowser, pickStreamingBrowser, STREAMING_BROWSERS } from '../src/streaming-browser.ts';
import { protectedContentDetected } from '../src/protected-content.ts';

test('streaming browser prefers Chrome and falls back through the supported list', () => {
  assert.equal(pickStreamingBrowser(() => false), null);
  assert.equal(pickStreamingBrowser((app) => app === 'Microsoft Edge'), 'Microsoft Edge');
  assert.equal(pickStreamingBrowser((app) => app === 'Brave Browser' || app === 'Chromium'), 'Brave Browser');
  assert.equal(pickStreamingBrowser((app) => (STREAMING_BROWSERS as readonly string[]).includes(app)), 'Google Chrome');
});

test('launching without a supported browser reports honestly without spawning', async () => {
  const result = await launchStreamingBrowser('/tmp/zt-test-userdata', 'auto', { isInstalled: () => false });
  assert.equal(result.launched, false);
  assert.equal(result.browser, null);
  assert.match(result.message, /No supported browser/);
});

test('the Safari target restarts Safari with software compositing and never touches Chromium', async () => {
  const spawned: Record<string, string>[] = [];
  let terminated = 0;
  const result = await launchStreamingBrowser('/tmp/zt-test-userdata', 'safari', {
    isInstalled: (app) => app === 'Safari',
    isRunning: async () => true,
    terminate: async () => { terminated += 1; },
    spawnSafari: (env) => { spawned.push(env); },
  });
  assert.equal(result.launched, true);
  assert.equal(result.browser, 'Safari');
  assert.equal(terminated, 1, 'a running Safari must be terminated before relaunch');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].WEBKIT_DISABLE_COMPOSITING_MODE, '1');
  assert.match(result.message, /software compositing/);
});

test('the Safari target without a running Safari skips termination', async () => {
  let terminated = 0;
  const result = await launchStreamingBrowser('/tmp/zt-test-userdata', 'safari', {
    isInstalled: (app) => app === 'Safari',
    isRunning: async () => false,
    terminate: async () => { terminated += 1; },
    spawnSafari: () => {},
  });
  assert.equal(result.launched, true);
  assert.equal(terminated, 0);
});

test('the Safari target reports spawn or termination failure honestly without throwing', async () => {
  const result = await launchStreamingBrowser('/tmp/zt-test-userdata', 'safari', {
    isInstalled: (app) => app === 'Safari',
    isRunning: async () => true,
    terminate: async () => { throw new Error('pkill denied'); },
    spawnSafari: () => {},
  });
  assert.equal(result.launched, false);
  assert.equal(result.browser, 'Safari');
  assert.match(result.message, /Could not restart Safari/);
});

test('the auto target opens a Chromium-family browser with its own profile', async () => {
  const opened: [string, string][] = [];
  const result = await launchStreamingBrowser('/tmp/zt-test-userdata', 'auto', {
    isInstalled: (app) => app === 'Google Chrome',
    openChromium: async (app, profile) => { opened.push([app, profile]); },
  });
  assert.equal(result.launched, true);
  assert.deepEqual(opened, [['Google Chrome', '/tmp/zt-test-userdata/stream-browser']]);
  assert.match(result.message, /software compositing/);
});

test('protected-content detection reads native helper statistics', () => {
  assert.equal(protectedContentDetected(undefined), false);
  assert.equal(protectedContentDetected({}), false);
  assert.equal(protectedContentDetected({ protectedContent: 'none-detected', sources: ['waiting', 'complete: unprotected'] }), false);
  assert.equal(protectedContentDetected({ protectedContent: 'detected: DRM-protected video regions may appear black' }), true);
  assert.equal(protectedContentDetected({ protectedContent: 'suspected: video region looks black (DRM protection)' }), true);
  assert.equal(protectedContentDetected({ sources: ['waiting', 'complete: protected'] }), true);
});