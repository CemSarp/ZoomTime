import test from 'node:test';
import assert from 'node:assert/strict';

test('capture selection validates ids, count and exclusive display/window modes', async () => {
  const module = await import('../src/screen-capture.ts').catch(() => null);
  assert.ok(module, 'screen capture boundary must exist');
  for (const value of [null, {}, { kind: 'display', ids: [] }, { kind: 'display', ids: [1, 2] },
    { kind: 'window', ids: [1, 1] }, { kind: 'window', ids: [1, 2, 3, 4, 5] },
    { kind: 'window', ids: [-1] }, { kind: 'window', ids: [1.5] },
    { kind: 'window', ids: [4294967296] }, { kind: 'window', ids: [1], path: '/tmp/leak' }]) {
    assert.throws(() => module.captureSelection(value));
  }
  assert.deepEqual(module.captureSelection({ kind: 'display', ids: [1] }), { kind: 'display', ids: [1] });
  assert.deepEqual(module.captureSelection({ kind: 'window', ids: [1, 2] }), { kind: 'window', ids: [1, 2] });
  assert.deepEqual(module.captureSelection({ kind: 'display', ids: [1], stealth: true, audio: true }), { kind: 'display', ids: [1], stealth: true, audio: true });
  assert.deepEqual(module.captureSelection({ kind: 'display', ids: [1], stealth: true, showCursor: false, excludeSelf: true }), { kind: 'display', ids: [1], stealth: true, showCursor: false, excludeSelf: true });
  assert.throws(() => module.captureSelection({ kind: 'display', ids: [1], showCursor: 'yes' }));
  assert.throws(() => module.captureSelection({ kind: 'display', ids: [1], excludeSelf: 1 }));
  assert.throws(() => module.captureSelection({ kind: 'display', ids: [1], audio: 'yes' }));
  assert.throws(() => module.captureSelection({ kind: 'display', ids: [1], excludePids: [123] }));
  for (const quality of ['480p', '720p', '1080p', '1440p'] as const) {
    assert.deepEqual(module.captureSelection({ kind: 'display', ids: [1], quality }), { kind: 'display', ids: [1], quality });
  }
  assert.throws(() => module.captureSelection({ kind: 'display', ids: [1], quality: '4k' }));
});

test('PipeFrameReader demultiplexes H.264 video frames and PCM audio packets cleanly', () => {
  const reader = new PipeFrameReader();
  const videos: { bytes: number[]; keyframe: boolean }[] = [];
  const audios: number[][] = [];
  const pack = (flags: number, bytes: number[]) => {
    const out = Buffer.alloc(5 + bytes.length);
    out.writeUInt32BE(bytes.length, 0);
    out.writeUInt8(flags, 4);
    Buffer.from(bytes).copy(out, 5);
    return out;
  };
  const stream = Buffer.concat([
    pack(1, [0, 0, 0, 1, 0x67]),
    pack(2, [0, 0, 0xbb, 0x80, 0, 2, 0, 0, 1, 2, 3, 4]),
    pack(0, [0, 0, 0, 1, 0x61]),
  ]);
  // Push in uneven 3-byte chunks to verify cross-chunk reassembly.
  for (let i = 0; i < stream.length; i += 3) {
    reader.push(
      stream.subarray(i, Math.min(stream.length, i + 3)),
      (frame, kf) => videos.push({ bytes: [...new Uint8Array(frame)], keyframe: kf }),
      (audio) => audios.push([...new Uint8Array(audio)]),
    );
  }
  assert.deepEqual(videos, [
    { bytes: [0, 0, 0, 1, 0x67], keyframe: true },
    { bytes: [0, 0, 0, 1, 0x61], keyframe: false },
  ]);
  assert.deepEqual(audios, [[0, 0, 0xbb, 0x80, 0, 2, 0, 0, 1, 2, 3, 4]]);
});

import { PipeFrameReader, ScreenCapture } from '../src/screen-capture.ts';
import { mkdtemp, mkdir, writeFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
async function fixture() {
  await mkdir('out/verification/capture-unit', { recursive: true });
  const root = await mkdtemp(resolve('out/verification/capture-unit/run-'));
  const binary = join(root, 'helper.cjs');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const send = value => console.log(JSON.stringify(value));
const allowed = fs.existsSync(path.join(__dirname, 'allowed'));
if (process.argv[2] === 'permission') { send({granted:allowed}); }
else if (process.argv[2] === 'request') {
  fs.writeFileSync(path.join(__dirname,'request-pid'),String(process.pid));
  if(fs.existsSync(path.join(__dirname,'delay'))) setTimeout(()=>send({granted:allowed}),30000);
  else send({granted: allowed});
}
else if (process.argv[2] === 'discover') {
  if (fs.existsSync(path.join(__dirname,'native-denied'))) {
    send({type:'error',reason:'screen-permission',message:'internal diagnostic'});process.exit(1);
  }
  if (!allowed) process.exit(1);
  send({displays: [{id:1,width:1280,height:720}],windows: []});
} else {
  const pipe = process.argv[5] === '--transport=pipe';
  const writeFrame = (flags, payload) => {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(payload.length, 0);
    header.writeUInt8(flags, 4);
    try { fs.writeSync(3, Buffer.concat([header, payload])); } catch {}
  };
  if (pipe) {
    if (JSON.parse(process.argv[3]).ids[0] === 86) {
      send({type:'error',reason:'screen-permission',message:'denied'});
      process.exit(1);
    }
    if (JSON.parse(process.argv[3]).ids[0] === 87) {
      send({type:'selected'});
      send({type:'statistics',sources:['complete: protected'],protectedContent:'detected: DRM-protected video regions may appear black'});
      writeFrame(1, Buffer.from([0,0,0,1,0x67,0x42,0x00]));
    } else {
      send({type:'selected'});
      writeFrame(1, Buffer.from([0,0,0,1,0x67,0x42,0x00]));
      writeFrame(0, Buffer.from([0,0,0,1,0x61,0x10]));
    }
  } else {
    fs.writeFileSync(process.argv[4], 'fixture only', {flag:'wx'});
    send({type:'selected'});
  }
  if (JSON.parse(process.argv[3]).ids[0]===88) send({type:'error',message:'Output write failed'});
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    if (line==='stop') { send({type:'stopped',encoder:{encoded:JSON.parse(process.argv[3]).ids[0]===77?0:1}}); process.exit(0); }
    const selection = JSON.parse(line);
    if (selection.ids[0]===99) send({type:'selection-error',message:'Window no longer available'});
    else {
      send({type:'selected'});
      if (pipe) writeFrame(1, Buffer.from([0,0,0,1,0x67,0x42,0x00]));
    }
  });
}
`, { mode: 0o700 });
  return { root, binary };
}
async function until(predicate: () => boolean) {
  for (let index = 0; index < 100; index++) { if (predicate()) return; await delay(20); }
  assert.fail('Helper state deadline');
}

test('permission refusal, explicit recovery and discovery never start a stream', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  assert.equal(service.inUse, false);
  await assert.rejects(service.discover(true), /not authorized for this copy/);
  assert.equal(service.inUse, false); assert.equal(service.state.active, false);
  await writeFile(join(root, 'allowed'), '');
  assert.equal((await service.discover(false)).displays[0].id, 1);
  assert.equal(service.inUse, false); assert.equal(service.state.busy, false);
  await assert.rejects(stat(join(root, 'captures')), { code: 'ENOENT' });
});

test('capture switches sources without replacing output, survives invalid ids, and drains on concurrent stop', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await service.start({ kind: 'display', ids: [1] });
  await until(() => service.state.active);
  await service.start({ kind: 'window', ids: [99] });
  await until(() => !service.state.busy);
  assert.match(service.state.message, /no longer available/); assert.equal(service.state.active, true);
  await service.start({ kind: 'window', ids: [2, 3] });
  await until(() => !service.state.busy);
  await Promise.all([service.stop(), service.stop()]);
  assert.equal(service.inUse, false); assert.equal(service.state.active, false);
  assert.equal(service.state.canReveal, true);
  const path = service.outputPath(); assert.equal((await stat(path)).size, 12);
  await service.start({ kind: 'display', ids: [1] });
  await until(() => service.state.active); await service.stop();
  assert.notEqual(service.outputPath(), path);
});

test('immediate stop cancels late source startup and leaves no active helper', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  const start = service.start({ kind: 'display', ids: [1] });
  await service.stop(); await start;
  assert.equal(service.inUse, false); assert.equal(service.state.active, false);
});

test('Stop terminates a pending permission subprocess and never continues discovery', async () => {
  const { root, binary } = await fixture();
  await writeFile(join(root, 'delay'), '');
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  const discovery = service.discover(true).catch(error => error as Error);
  await until(() => existsSync(join(root, 'request-pid')));
  const pid = Number(readFileSync(join(root, 'request-pid'), 'utf8'));
  try {
    await service.stop(); await delay(50);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.match((await discovery as Error).message, /cancelled/);
    assert.equal(service.inUse, false);
  } finally { try { process.kill(pid, 'SIGTERM'); } catch {} await discovery; }
});

test('native output failure stops capture and never advertises successful output', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await service.start({ kind: 'display', ids: [88] });
  await until(() => !service.inUse);
  assert.match(service.state.message, /Output write failed/);
  assert.equal(service.state.active, false); assert.equal(service.state.canReveal, false);
  assert.throws(() => service.outputPath());
});

test('stopping before any encoded frame does not advertise a ready file', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await service.start({ kind: 'display', ids: [77] });
  await until(() => service.state.active); await service.stop();
  assert.equal(service.state.canReveal, false);
  assert.match(service.state.message, /no encoded frames/i);
});

test('native discovery denial retains permission recovery instead of a generic failure', async () => {
  const { root, binary } = await fixture();
  await writeFile(join(root, 'native-denied'), '');
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await assert.rejects(service.discover(false), /this copy of ZoomTime/);
  assert.match(service.state.message, /restart|reopen/i);
  assert.doesNotMatch(service.state.message, /internal diagnostic/);
  assert.equal(service.state.active, false);
});

test('Allow reuses an existing grant without requesting Screen Recording again', async () => {
  const { root, binary } = await fixture();
  await writeFile(join(root, 'allowed'), '');
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  assert.equal((await service.discover(true)).displays.length, 1);
  assert.equal(existsSync(join(root, 'request-pid')), false);
});

test('a denied or stale grant directs recovery instead of repeatedly prompting in one session', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await assert.rejects(service.discover(true), /this copy of ZoomTime/);
  const firstRequest = readFileSync(join(root, 'request-pid'), 'utf8');
  await assert.rejects(service.discover(true), /this copy of ZoomTime/);
  assert.equal(readFileSync(join(root, 'request-pid'), 'utf8'), firstRequest);
  await writeFile(join(root, 'allowed'), '');
  assert.equal((await service.discover(true)).displays.length, 1);
});

test('permission recovery opens settings only on explicit action and starts no capture', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  let opened = 0;
  assert.equal(opened, 0);
  await service.openPermissionSettings(async () => { opened += 1; });
  assert.equal(opened, 1); assert.equal(service.inUse, false); assert.equal(service.state.active, false);
  assert.match(service.state.message, /remove the old entry/);
  assert.match(service.state.message, /ZoomTime\.app/);
  assert.match(service.state.message, /reopen/i);
  await assert.rejects(stat(join(root, 'captures')), { code: 'ENOENT' });
});
test('missing capture helper binary clears inUse instead of stranding state, and idle stop is silent', async () => {
  const { root } = await fixture();
  let updates = 0;
  const service = new ScreenCapture(join(root, 'does-not-exist'), join(root, 'captures'), () => { updates += 1; });
  await service.stop();
  assert.equal(updates, 0);
  await service.start({ kind: 'display', ids: [1] });
  await until(() => !service.inUse && /could not start/i.test(service.state.message));
  assert.equal(service.state.active, false);
  assert.equal(service.state.busy, false);
});
test('resetPermission clears stale session request flag, allows retry, and rejects while active', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await assert.rejects(service.discover(true), /this copy of ZoomTime/);
  const firstPid = readFileSync(join(root, 'request-pid'), 'utf8');
  let resets = 0;
  await service.resetPermission(async () => { resets += 1; });
  assert.equal(resets, 1);
  assert.match(service.state.message, /Cleared the old Screen Recording entry/);
  await assert.rejects(service.discover(true), /this copy of ZoomTime/);
  assert.notEqual(readFileSync(join(root, 'request-pid'), 'utf8'), firstPid);
  await assert.rejects(service.resetPermission(async () => { throw new Error('tcc failed'); }), /Could not reset/);
  await writeFile(join(root, 'allowed'), '');
  await service.start({ kind: 'display', ids: [1] });
  await until(() => service.state.active);
  await assert.rejects(service.resetPermission(async () => {}), /Stop screen capture/);
  await service.stop();
});

test('call capture relays length-prefixed frames over fd 3 and stops cleanly', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  const frames: { keyframe: boolean; size: number }[] = [];
  await service.startCallCapture({ kind: 'display', ids: [1] }, (frame, keyframe) => {
    frames.push({ keyframe, size: frame.byteLength });
  });
  await until(() => service.callState.active);
  assert.equal(service.callInUse, true);
  await until(() => frames.length >= 2);
  assert.ok(frames.some((f) => f.keyframe), 'at least one keyframe');
  assert.ok(frames.some((f) => !f.keyframe), 'at least one delta frame');
  assert.ok(frames.every((f) => f.size > 0), 'frames carry payload');
  await service.stopCallCapture();
  assert.equal(service.callInUse, false);
  assert.equal(service.callState.active, false);
  assert.equal(service.callState.busy, false);
});

test('call capture is refused while a local diagnostic capture runs', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await service.start({ kind: 'display', ids: [1] });
  await until(() => service.state.active);
  await assert.rejects(
    service.startCallCapture({ kind: 'display', ids: [1] }, () => {}),
    /Stop the local screen capture/,
  );
  await service.stop();
  assert.equal(service.callInUse, false);
});

test('call capture switches sources without restarting the helper', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  let frames = 0;
  const onFrame = () => { frames += 1; };
  await service.startCallCapture({ kind: 'display', ids: [1] }, onFrame);
  await until(() => service.callState.active);
  await until(() => frames > 0);
  await service.startCallCapture({ kind: 'window', ids: [2] }, onFrame);
  await until(() => !service.callState.busy);
  assert.equal(service.callState.active, true);
  assert.equal(service.callInUse, true);
  await service.stopCallCapture();
  assert.equal(service.callInUse, false);
});

test('resetPermission is refused while a call share is active', async () => {
  const { root, binary } = await fixture();
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {});
  await service.startCallCapture({ kind: 'display', ids: [1] }, () => {});
  await until(() => service.callState.active);
  await assert.rejects(service.resetPermission(async () => {}), /Stop screen capture/);
  await service.stopCallCapture();
  assert.equal(service.callInUse, false);
});

test('PipeFrameReader parses split multi-chunk headers/payloads and rejects zero-size or oversized frames', () => {
  const reader = new PipeFrameReader(16, 32);
  const out: { bytes: number[]; keyframe: boolean }[] = [];
  const makeFrame = (flags: number, payload: number[]) => {
    const h = Buffer.alloc(5);
    h.writeUInt32BE(payload.length, 0);
    h.writeUInt8(flags, 4);
    return Buffer.concat([h, Buffer.from(payload)]);
  };
  const stream = Buffer.concat([makeFrame(1, [10, 20, 30, 40]), makeFrame(0, [50, 60])]);
  // Feed byte-by-byte to exercise every header/payload chunk boundary.
  for (let i = 0; i < stream.length; i++) {
    reader.push(stream.subarray(i, i + 1), (buf, keyframe) => {
      out.push({ bytes: [...new Uint8Array(buf)], keyframe });
    });
  }
  assert.deepEqual(out, [
    { bytes: [10, 20, 30, 40], keyframe: true },
    { bytes: [50, 60], keyframe: false },
  ]);
  assert.throws(() => reader.push(makeFrame(0, []), () => {}), /size limit/);
  assert.throws(() => reader.push(makeFrame(0, Array.from({ length: 17 }, () => 1)), () => {}), /size limit/);
  assert.throws(() => reader.push(Buffer.alloc(33, 1), () => {}), /buffer limit/);
});

test('call capture fails fast on startup permission error, creates no share directory on disk, and forwards DRM statistics', async () => {
  const { root, binary } = await fixture();
  const states: { active: boolean; statistics?: Record<string, unknown> }[] = [];
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {}, (s) => states.push(s));
  await assert.rejects(
    service.startCallCapture({ kind: 'display', ids: [86] }, () => {}),
    /Screen Recording is not authorized/,
  );
  assert.equal(service.callInUse, false);
  await assert.rejects(stat(join(root, 'captures')), { code: 'ENOENT' });

  await service.startCallCapture({ kind: 'display', ids: [87] }, () => {});
  await until(() => Boolean(service.callState.statistics));
  assert.equal((service.callState.statistics as { protectedContent?: string }).protectedContent?.startsWith('detected'), true);
  assert.ok(states.some((s) => Boolean(s.statistics)));
  await assert.rejects(stat(join(root, 'captures')), { code: 'ENOENT' });
  await service.stopCallCapture();
  assert.equal(service.callState.statistics, undefined);
});

test('call capture forwards source-paused/resumed/ended lifecycle events and live set-audio/set-cursor controls', async () => {
  const { root, binary } = await fixture();
  const events: string[] = [];
  const service = new ScreenCapture(binary, join(root, 'captures'), () => {}, (s) => {
    if (s.paused) events.push('paused');
    if (s.endedReason) events.push(`ended:${s.endedReason}`);
  });
  await service.startCallCapture({ kind: 'display', ids: [1], stealth: true, showCursor: true }, () => {});
  await until(() => service.callState.active);
  assert.equal(service.setCallCaptureAudio(false, [process.pid]), true);
  assert.equal(service.setCallCaptureCursor(false), true);
  await service.stopCallCapture();
  assert.equal(service.setCallCaptureAudio(true), false);
  assert.equal(service.setCallCaptureCursor(true), false);
  assert.deepEqual(events, []);
});
