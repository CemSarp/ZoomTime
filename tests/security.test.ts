import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedIpc, isWindowMode, assetPath, allowCallDisplay, allowCallMedia, isDisplayMediaRequest,
  PROBE_PERMISSIONS_POLICY, CALL_PERMISSIONS_POLICY } from '../src/security.ts';

const expected = 'zoomtime://app/main_window/index.html';
test('only the exact app main-frame URL can invoke window commands', () => {
  assert.equal(isTrustedIpc(expected, expected, true), true);
  for (const url of ['https://example.com', `${expected}?fake=1`, 'zoomtime://attacker/main_window/index.html',
    `${expected}#lookalike`, 'zoomtime://app/main_window/index.html.evil']) {
    assert.equal(isTrustedIpc(url, expected, true), false);
  }
  assert.equal(isTrustedIpc(expected, expected, false), false);
});
test('only the trusted main frame can use camera/microphone during explicit call authorization', () => {
  assert.equal(allowCallMedia('media', expected, expected, true, true, ['audio', 'video']), true);
  for (const args of [ ['media', expected, expected, true, false, ['audio']],
    ['media', expected, expected, false, true, ['video']], ['display-capture', expected, expected, true, true, ['video']],
    ['media', 'https://evil.test', expected, true, true, ['audio']], ['media', expected, expected, true, true, ['screen']],
    ['media', expected, expected, true, true, []] ] as [string, string, string, boolean, boolean, string[]][]) {
    assert.equal(allowCallMedia(...args), false);
  }
});
test('IPC accepts only the two supported modes', () => {
  assert.equal(isWindowMode('mini'), true);
  assert.equal(isWindowMode('normal'), true);
  for (const input of [true, null, {}, 'fullScreen', ['mini']]) assert.equal(isWindowMode(input), false);
});
test('in-call display capture requires the main frame, source authorization and a video gesture', () => {
  const display = { userGesture: true, videoRequested: true, audioRequested: false };
  assert.match(CALL_PERMISSIONS_POLICY, /display-capture=\(self\)/);
  assert.match(PROBE_PERMISSIONS_POLICY, /display-capture=\(\)/);
  assert.equal(isDisplayMediaRequest('media', []), true);
  assert.equal(isDisplayMediaRequest('media', ['audio', 'video']), false);
  assert.equal(isDisplayMediaRequest('media', undefined), false);
  assert.equal(allowCallDisplay(expected, expected, true, true, display), true);
  assert.equal(allowCallDisplay(expected, expected, true, true, { ...display, audioRequested: true }), true);
  assert.equal(allowCallDisplay(expected, expected, false, true, display), false);
  assert.equal(allowCallDisplay(expected, expected, true, false, display), false);
  assert.equal(allowCallDisplay('zoomtime://app/incoming_widget/index.html', expected, true, true, display), false);
  assert.equal(allowCallDisplay(expected, expected, true, true, { ...display, userGesture: false }), false);
  assert.equal(allowCallDisplay(expected, expected, true, true, { ...display, videoRequested: false }), false);
});
test('the packaged scheme serves only explicitly bundled assets', () => {
  assert.equal(assetPath(expected), 'main_window/index.html');
  assert.equal(assetPath('zoomtime://app/main_window/index.js'), 'main_window/index.js');
  assert.equal(assetPath('zoomtime://app/main_window/index.css'), 'main_window/index.css');
  assert.equal(assetPath('zoomtime://app/main_window/pcm-worklet.js'), 'main_window/pcm-worklet.js');
  assert.equal(assetPath('zoomtime://app/incoming_widget/index.html'), 'incoming_widget/index.html');
  assert.equal(assetPath('zoomtime://app/incoming_widget/index.js'), 'incoming_widget/index.js');
  assert.equal(assetPath('zoomtime://app/incoming_widget/index.css'), 'incoming_widget/index.css');
  for (const url of ['file:///etc/passwd', 'zoomtime://evil/main_window/index.js',
    'zoomtime://app/../../package.json', 'zoomtime://app/main_window/index.js.map',
    'zoomtime://app/incoming_widget/index.js.map',
    'zoomtime://app/main_window/index.html?file=secret', 'not-a-url']) {
    assert.equal(assetPath(url), null);
  }
});
