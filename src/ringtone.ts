import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';

export type SpawnPlayer = (file: string, volume: number) => ChildProcess;

export class RingtonePlayer {
  private child: ChildProcess | null = null;
  private active = false;
  private loop = true;
  private muted = false;
  private volume = 1;
  private file: string;
  private spawnPlayer: SpawnPlayer;

  constructor(
    file: string,
    spawnPlayer: SpawnPlayer = (audioFile, volume) =>
      spawn(
        '/usr/bin/afplay',
        ['-v', String(Math.max(0.05, Math.min(1, volume))), audioFile],
        { stdio: 'ignore' },
      ),
  ) {
    this.file = file;
    this.spawnPlayer = spawnPlayer;
  }

  get isRinging(): boolean {
    return this.active;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  start(options: { loop?: boolean; volume?: number } = {}): void {
    this.stop();
    this.active = true;
    this.muted = false;
    this.loop = options.loop ?? true;
    this.volume = options.volume ?? 0.8;
    this.playOnce();
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (muted) this.killChild();
    else if (this.active) this.playOnce();
  }

  stop(): void {
    this.active = false;
    this.muted = false;
    this.killChild();
  }

  private playOnce(): void {
    if (!this.active || this.muted || this.child) return;
    if (!existsSync(this.file)) return;
    try {
      const child = this.spawnPlayer(this.file, this.volume);
      this.child = child;
      child.once('error', () => {
        if (this.child === child) this.child = null;
      });
      child.once('exit', () => {
        if (this.child !== child) return;
        this.child = null;
        if (this.active && !this.muted && this.loop) this.playOnce();
      });
    } catch {
      this.child = null;
    }
  }

  private killChild(): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.kill('SIGTERM');
    } catch {
      /* Process may already have exited. */
    }
  }
}
