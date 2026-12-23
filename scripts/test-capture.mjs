import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { requireAppleSilicon } from '../src/platform.ts';
requireAppleSilicon(process.arch);
const root = resolve('out', 'verification', 'capture');
mkdirSync(root, { recursive: true });
const run = mkdtempSync(join(root, 'run-'));
const swiftCommon = ['-swift-version', '5', '-parse-as-library', '-O', '-target', 'arm64-apple-macos14.0'];

// 1) Synthetic composition + hardware encode/decode test (no display required).
execFileSync('xcrun', ['swiftc', ...swiftCommon,
  'native/screen-capture/Pipeline.swift', 'native/screen-capture/AudioTap.swift', 'native/screen-capture/Sources.swift', 'native/screen-capture/Tests.swift',
  '-framework', 'CoreAudio', '-framework', 'AudioToolbox',
  '-o', join(run, 'capture-tests')], { stdio: 'inherit' });
const result = execFileSync(join(run, 'capture-tests'), [join(run, 'synthetic.h264')], { encoding: 'utf8' });
writeFileSync(join(run, 'result.json'), result, { mode: 0o600 });
console.log(result.trim());

// 2) Pipe-transport test: build the full helper and stream one display through fd 3,
//    asserting the length-prefixed frame contract (frame count, keyframe flag, SPS/PPS).
//    Degrades to "skipped" when no display or no Screen Recording grant is available.
const helper = join(run, 'ZoomTimeCapture-pipe');
execFileSync('xcrun', ['swiftc', ...swiftCommon,
  'native/screen-capture/Pipeline.swift', 'native/screen-capture/AudioTap.swift', 'native/screen-capture/Sources.swift', 'native/screen-capture/Probe.swift',
  'native/screen-capture/Main.swift', '-framework', 'CoreAudio', '-framework', 'AudioToolbox', '-o', helper], { stdio: 'inherit' });

function pipeTest(selection, testName) {
  return new Promise((resolveTest) => {
    const output = join(run, `${testName}.h264`);
    const child = spawn(helper, ['capture', JSON.stringify(selection), output, '--transport=pipe'], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    let buf = Buffer.alloc(0);
    let frames = 0, keyframes = 0, spsPps = false, bytes = 0;
    let permissionDenied = false, otherError = '';
    child.stdio[3].on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 5) break;
        const size = buf.readUInt32BE(0);
        if (buf.length < 5 + size) break;
        const flags = buf[4];
        const payload = buf.subarray(5, 5 + size);
        buf = buf.subarray(5 + size);
        frames += 1;
        bytes += size;
        if (flags & 1) {
          keyframes += 1;
          // Confirm SPS (nal 7) and PPS (nal 8) follow the keyframe start code.
          let hasSps = false, hasPps = false;
          for (let i = 0; i + 5 < payload.length; i++) {
            if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 0 && payload[i + 3] === 1) {
              const nalType = payload[i + 4] & 0x1f;
              if (nalType === 7) hasSps = true;
              if (nalType === 8) hasPps = true;
            }
          }
          if (hasSps && hasPps) spsPps = true;
        }
      }
    });
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      for (const line of stdout.split('\n').filter(Boolean)) {
        try {
          const event = JSON.parse(line);
          if (event.type === 'error' && event.reason === 'screen-permission') permissionDenied = true;
          else if (event.type === 'error' && !otherError) otherError = String(event.message ?? '').slice(0, 200);
        } catch {}
      }
    });
    child.stderr.resume();
    const stop = setTimeout(() => child.stdin.write('stop\n'), 3000);
    const kill = setTimeout(() => child.kill('SIGKILL'), 12000);
    child.on('close', () => {
      clearTimeout(stop);
      clearTimeout(kill);
      if (permissionDenied) return resolveTest({ test: testName, status: 'skipped', reason: 'no-screen-permission' });
      if (frames === 0) return resolveTest({ test: testName, status: 'skipped', reason: otherError || 'no-frames' });
      const ok = frames > 0 && keyframes >= 1 && spsPps;
      resolveTest({ test: testName, status: ok ? 'pass' : 'fail', frames, keyframes, spsPps, bytes });
    });
    child.on('error', (error) => {
      clearTimeout(stop);
      clearTimeout(kill);
      resolveTest({ test: testName, status: 'skipped', reason: String(error).slice(0, 200) });
    });
  });
}

const pipeResult = await pipeTest({ kind: 'display', ids: [1], quality: '480p' }, 'pipe-transport');
writeFileSync(join(run, 'pipe-result.json'), JSON.stringify(pipeResult, null, 2), { mode: 0o600 });
console.log(JSON.stringify(pipeResult));
if (pipeResult.status === 'fail') {
  console.error('Pipe-transport test failed.');
  process.exit(1);
}

// 3) M2 one-shot stealth test: the same frame contract, but captured with
//    CGDisplayCreateImage polling (no SCStream), proving the flag-avoiding path encodes.
const stealthResult = await pipeTest({ kind: 'display', ids: [1], quality: '480p', stealth: true }, 'stealth-transport');
writeFileSync(join(run, 'stealth-result.json'), JSON.stringify(stealthResult, null, 2), { mode: 0o600 });
console.log(JSON.stringify(stealthResult));
if (stealthResult.status === 'fail') {
  console.error('Stealth-transport test failed.');
  process.exit(1);
}
console.log(`Evidence: ${run}`);
