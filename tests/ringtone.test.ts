import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { RingtonePlayer } from '../src/ringtone.ts';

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
});
