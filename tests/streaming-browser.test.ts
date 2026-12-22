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
  const result = await launchStreamingBrowser('/tmp/zt-test-userdata', () => false);
  assert.equal(result.launched, false);
  assert.equal(result.browser, null);
  assert.match(result.message, /No supported browser/);
});

test('protected-content detection reads native helper statistics', () => {
  assert.equal(protectedContentDetected(undefined), false);
  assert.equal(protectedContentDetected({}), false);
  assert.equal(protectedContentDetected({ protectedContent: 'none-detected', sources: ['waiting', 'complete: unprotected'] }), false);
  assert.equal(protectedContentDetected({ protectedContent: 'detected: DRM-protected video regions may appear black' }), true);
  assert.equal(protectedContentDetected({ sources: ['waiting', 'complete: protected'] }), true);
});