import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as preferences from '../src/preferences.ts';

test('untrusted preferences normalize and quality requests remain adaptable', () => {
  assert.deepEqual(preferences.decodePreferences({ mirror: false, miniSelf: true, quality: '1080p', previewSize: 35 }),
    { mirror: false, miniSelf: true, quality: '1080p', screenQuality: '720p', screenContentType: 'video', screenShowCursor: true, screenShareAudio: true, mediaAudioVolume: 85, screenViewerFit: 'fit', bandwidthLimitKbps: 0, cameraBitrateKbps: 0, screenBitrateKbps: 0, previewSize: 35, normalAlwaysOnTop: false, miniAlwaysOnTop: true, speakerEchoReduction: false, outputVolume: 100, theme: 'system', ringtone: true, ringtoneName: null, networkMode: 'embedded' });
  assert.deepEqual(preferences.decodePreferences({ mirror: 'yes', miniSelf: 1, quality: '4k', previewSize: Infinity }),
    { mirror: true, miniSelf: false, quality: '720p', screenQuality: '720p', screenContentType: 'video', screenShowCursor: true, screenShareAudio: true, mediaAudioVolume: 85, screenViewerFit: 'fit', bandwidthLimitKbps: 0, cameraBitrateKbps: 0, screenBitrateKbps: 0, previewSize: 24, normalAlwaysOnTop: false, miniAlwaysOnTop: true, speakerEchoReduction: false, outputVolume: 100, theme: 'system', ringtone: true, ringtoneName: null, networkMode: 'embedded' });
  assert.equal(preferences.decodePreferences({ previewSize: 100 }).previewSize, 45);
  assert.deepEqual(preferences.videoConstraints('1080p'), { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } });
  assert.deepEqual(preferences.videoConstraints('360p'), { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 24 } });
});

test('normal and mini always-on-top choices migrate independently and reject non-booleans', () => {
  const old = preferences.decodePreferences({ mirror: false });
  assert.equal(old.normalAlwaysOnTop, false);
  assert.equal(old.miniAlwaysOnTop, true);
  for (const normalAlwaysOnTop of [false, true]) for (const miniAlwaysOnTop of [false, true]) {
    const value = preferences.decodePreferences({ normalAlwaysOnTop, miniAlwaysOnTop });
    assert.equal(value.normalAlwaysOnTop, normalAlwaysOnTop);
    assert.equal(value.miniAlwaysOnTop, miniAlwaysOnTop);
  }
  const invalid = preferences.decodePreferences({ normalAlwaysOnTop: 'true', miniAlwaysOnTop: 0 });
  assert.equal(invalid.normalAlwaysOnTop, false);
  assert.equal(invalid.miniAlwaysOnTop, true);
});

test('speaker echo reduction is explicitly opt-in and ignores invalid values', () => {
  assert.equal(preferences.decodePreferences(null).speakerEchoReduction, false);
  assert.equal(preferences.decodePreferences({ speakerEchoReduction: 'true' }).speakerEchoReduction, false);
  assert.equal(preferences.decodePreferences({ speakerEchoReduction: true }).speakerEchoReduction, true);
});

test('call output volume migrates at full level and validates bounded saved values',()=>{
  assert.equal(preferences.decodePreferences(null).outputVolume,100);
  for(const outputVolume of [0,25,100])assert.equal(preferences.decodePreferences({outputVolume}).outputVolume,outputVolume);
  assert.equal(preferences.decodePreferences({outputVolume:-1}).outputVolume,0);
  assert.equal(preferences.decodePreferences({outputVolume:200}).outputVolume,100);
  for(const outputVolume of [NaN,Infinity,'50',null])assert.equal(preferences.decodePreferences({outputVolume}).outputVolume,100);
});
test('theme and ringtone preferences validate and migrate safely', () => {
  assert.equal(preferences.decodePreferences(null).theme, 'system');
  assert.equal(preferences.decodePreferences({ theme: 'light' }).theme, 'light');
  assert.equal(preferences.decodePreferences({ theme: 'dark' }).theme, 'dark');
  assert.equal(preferences.decodePreferences({ theme: 'neon' }).theme, 'system');
  assert.equal(preferences.decodePreferences(null).ringtone, true);
  assert.equal(preferences.decodePreferences({ ringtone: false }).ringtone, false);
  assert.equal(preferences.decodePreferences({ ringtone: 'yes' }).ringtone, true);
  assert.equal(preferences.decodePreferences(null).ringtoneName, null);
  assert.equal(preferences.decodePreferences({ ringtoneName: 'bell.mp3' }).ringtoneName, 'bell.mp3');
  assert.equal(preferences.decodePreferences({ ringtoneName: 'a/b\\c\n.mp3' }).ringtoneName, 'abc.mp3');
  assert.equal(preferences.decodePreferences({ ringtoneName: '   ' }).ringtoneName, null);
  for (const screenQuality of ['480p', '720p', '1080p', '1440p'] as const) {
    assert.equal(preferences.decodePreferences({ screenQuality }).screenQuality, screenQuality);
  }
  assert.equal(preferences.decodePreferences({ screenQuality: '8k' }).screenQuality, '720p');
  assert.equal(preferences.decodePreferences(null).networkMode, 'embedded');
  assert.equal(preferences.decodePreferences({ networkMode: 'system' }).networkMode, 'system');
  assert.equal(preferences.decodePreferences({ networkMode: 'cloud' }).networkMode, 'embedded');
});

test('bitrate and bandwidth limit preferences default to adaptive/auto and clamp valid bounds', () => {
  const def = preferences.decodePreferences(null);
  assert.equal(def.bandwidthLimitKbps, 0);
  assert.equal(def.cameraBitrateKbps, 0);
  assert.equal(def.screenBitrateKbps, 0);
  const custom = preferences.decodePreferences({ bandwidthLimitKbps: 6000, cameraBitrateKbps: 1000, screenBitrateKbps: 4000 });
  assert.equal(custom.bandwidthLimitKbps, 6000);
  assert.equal(custom.cameraBitrateKbps, 1000);
  assert.equal(custom.screenBitrateKbps, 4000);
  const clamped = preferences.decodePreferences({ bandwidthLimitKbps: 999999, cameraBitrateKbps: 50, screenBitrateKbps: 999999 });
  assert.equal(clamped.bandwidthLimitKbps, 50_000);
  assert.equal(clamped.cameraBitrateKbps, 150);
  assert.equal(clamped.screenBitrateKbps, 25_000);
  const invalid = preferences.decodePreferences({ bandwidthLimitKbps: -10, cameraBitrateKbps: 'fast', screenBitrateKbps: NaN });
  assert.equal(invalid.bandwidthLimitKbps, 0);
  assert.equal(invalid.cameraBitrateKbps, 0);
  assert.equal(invalid.screenBitrateKbps, 0);
});

test('stealth screen share preferences default cleanly and clamp/validate values', () => {
  const def = preferences.decodePreferences(null);
  assert.equal(def.screenContentType, 'video');
  assert.equal(def.screenShowCursor, true);
  assert.equal(def.screenShareAudio, true);
  assert.equal(def.mediaAudioVolume, 85);
  assert.equal(def.screenViewerFit, 'fit');
  const custom = preferences.decodePreferences({
    screenContentType: 'text', screenShowCursor: false, screenShareAudio: false,
    mediaAudioVolume: 42, screenViewerFit: 'fill',
  });
  assert.equal(custom.screenContentType, 'text');
  assert.equal(custom.screenShowCursor, false);
  assert.equal(custom.screenShareAudio, false);
  assert.equal(custom.mediaAudioVolume, 42);
  assert.equal(custom.screenViewerFit, 'fill');
  assert.equal(preferences.decodePreferences({ mediaAudioVolume: -20 }).mediaAudioVolume, 0);
  assert.equal(preferences.decodePreferences({ mediaAudioVolume: 500 }).mediaAudioVolume, 100);
  assert.equal(preferences.decodePreferences({ screenContentType: 'cinema', screenViewerFit: 'stretch' }).screenContentType, 'video');
  assert.equal(preferences.decodePreferences({ screenViewerFit: 'stretch' }).screenViewerFit, 'fit');
});
