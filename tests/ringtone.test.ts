import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  clearCustomRingtone,
  installCustomRingtone,
  resolveRingtoneFile,
  RingtonePlayer,
} from '../src/ringtone.ts';

class FakeChild extends EventEmitter {
  killed = 0;
  kill(): boolean {
    this.killed += 1;
    return true;
  }
}

test('RingtonePlayer loops when enabled, stops on demand, and supports mute and single-play', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'zoomtime-ring-')), 'ring.wav');
  writeFileSync(file, 'RIFF');
  const spawned: FakeChild[] = [];
  const player = new RingtonePlayer(file, () => {
    const child = new FakeChild();
    spawned.push(child);
    return child as unknown as ChildProcess;
  });

  player.start({ loop: true, volume: 0.7 });
  assert.equal(player.isRinging, true);
  assert.equal(spawned.length, 1);

  spawned[0].emit('exit', 0);
  assert.equal(spawned.length, 2, 'Looping player restarts after exit');

  player.setMuted(true);
  assert.equal(player.isMuted, true);
  assert.equal(spawned[1].killed, 1);
  spawned[1].emit('exit', 0);
  assert.equal(spawned.length, 2, 'Muted player does not restart');

  player.setMuted(false);
  assert.equal(spawned.length, 3, 'Unmuting while active resumes playback');

  player.stop();
  assert.equal(player.isRinging, false);
  assert.equal(spawned[2].killed, 1);
  spawned[2].emit('exit', 0);
  assert.equal(spawned.length, 3);

  player.start({ loop: false });
  assert.equal(spawned.length, 4);
  spawned[3].emit('exit', 0);
  assert.equal(spawned.length, 4, 'Non-looping preview plays once');

  const other = join(mkdtempSync(join(tmpdir(), 'zoomtime-ring-2-')), 'alt.mp3');
  writeFileSync(other, 'ID3');
  player.setFile(other);
  assert.equal(player.currentFile, other);
});

test('custom ringtone installation validates, stores privately, replaces prior extension, and resets cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'zoomtime-ring-store-'));
  const storage = join(root, 'custom-ringtone');
  const defaultFile = join(root, 'default.mp3');
  writeFileSync(defaultFile, 'default');

  assert.deepEqual(resolveRingtoneFile(defaultFile, storage), {
    file: defaultFile,
    custom: false,
  });

  const badExt = join(root, 'script.txt');
  writeFileSync(badExt, 'hello');
  await assert.rejects(
    installCustomRingtone(badExt, storage, async () => {}),
    /Unsupported audio format/,
  );

  const empty = join(root, 'empty.mp3');
  writeFileSync(empty, '');
  await assert.rejects(
    installCustomRingtone(empty, storage, async () => {}),
    /empty/i,
  );

  const sourceMp3 = join(root, 'My Chime.mp3');
  writeFileSync(sourceMp3, 'ID3-sample-audio');
  await assert.rejects(
    installCustomRingtone(sourceMp3, storage, async () => {
      throw new Error('Could not read that audio file.');
    }),
    /Could not read/,
  );

  const installed = await installCustomRingtone(sourceMp3, storage, async () => {});
  assert.equal(installed.name, 'My Chime.mp3');
  assert.equal(statSync(installed.file).mode & 0o777, 0o600);
  assert.deepEqual(resolveRingtoneFile(defaultFile, storage), {
    file: installed.file,
    custom: true,
  });

  const sourceWav = join(root, 'Bell.wav');
  writeFileSync(sourceWav, 'RIFF-sample');
  const replaced = await installCustomRingtone(sourceWav, storage, async () => {});
  assert.equal(replaced.name, 'Bell.wav');
  assert.deepEqual(resolveRingtoneFile(defaultFile, storage), {
    file: replaced.file,
    custom: true,
  });

  await clearCustomRingtone(storage);
  assert.deepEqual(resolveRingtoneFile(defaultFile, storage), {
    file: defaultFile,
    custom: false,
  });
});

test('RingtonePlayer halts on non-zero exit or repeated rapid exits, and resolveRingtoneFile ignores staging files', () => {
  const root = mkdtempSync(join(tmpdir(), 'zoomtime-ring-guard-'));
  const defaultFile = join(root, 'default.mp3');
  writeFileSync(defaultFile, 'default');
  const file = join(root, 'broken.mp3');
  writeFileSync(file, 'bad');

  const spawned: FakeChild[] = [];
  const player = new RingtonePlayer(file, () => {
    const child = new FakeChild();
    spawned.push(child);
    return child as unknown as ChildProcess;
  });

  player.start({ loop: true });
  spawned[0].emit('exit', 1);
  assert.equal(spawned.length, 1, 'Non-zero exit stops looping immediately');
  assert.equal(player.isRinging, false);

  player.start({ loop: true });
  spawned[1].emit('exit', 0);
  spawned[2].emit('exit', 0);
  assert.equal(spawned.length, 3, 'Two consecutive rapid exits halt loop instead of fork-bombing');
  assert.equal(player.isRinging, false);

  const stagingDir = join(root, 'staging-only');
  writeFileSync(defaultFile, 'default');
  assert.equal(resolveRingtoneFile(defaultFile, stagingDir).custom, false);
  mkdirSync(stagingDir, { recursive: true });
  writeFileSync(join(stagingDir, 'ringtone.staging.abc.mp3'), 'tmp');
  writeFileSync(join(stagingDir, 'ringtone.tmp.mp3'), 'tmp');
  assert.deepEqual(resolveRingtoneFile(defaultFile, stagingDir), {
    file: defaultFile,
    custom: false,
  });
});
