import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const RINGTONE_EXTENSIONS = [
  'mp3',
  'wav',
  'm4a',
  'aac',
  'aiff',
  'aif',
  'caf',
] as const;
export const MAX_RINGTONE_BYTES = 15 * 1024 * 1024;

export type SpawnPlayer = (file: string, volume: number) => ChildProcess;
export type ValidateAudio = (file: string) => Promise<void>;

export function sanitizeRingtoneName(name: string): string {
  const cleaned = Array.from(basename(name))
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127 && ch !== '/' && ch !== '\\';
    })
    .join('')
    .trim()
    .slice(0, 80);
  return cleaned || 'Custom ringtone';
}

export async function validateAudioFile(file: string): Promise<void> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/afinfo', [file], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    if (!/Data format:/i.test(stdout)) {
      throw new Error('Selected file is not a supported audio recording.');
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'Selected file is not a supported audio recording.'
    ) {
      throw error;
    }
    throw new Error(
      'Could not read that audio file. Choose an MP3, WAV, M4A, AAC, AIFF, or CAF file.',
    );
  }
}

const RINGTONE_PATTERN = new RegExp(
  `^ringtone\\.(${RINGTONE_EXTENSIONS.join('|')})$`,
  'i',
);

export function resolveRingtoneFile(
  defaultFile: string,
  storageDir: string,
): { file: string; custom: boolean } {
  try {
    if (existsSync(storageDir)) {
      for (const entry of readdirSync(storageDir)) {
        if (RINGTONE_PATTERN.test(entry)) {
          return { file: join(storageDir, entry), custom: true };
        }
      }
    }
  } catch {
    /* Fall back to the bundled default ringtone. */
  }
  return { file: defaultFile, custom: false };
}

export async function installCustomRingtone(
  sourceFile: string,
  storageDir: string,
  validate: ValidateAudio = validateAudioFile,
): Promise<{ file: string; name: string }> {
  const ext = extname(sourceFile).slice(1).toLowerCase();
  if (!(RINGTONE_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new Error(
      'Unsupported audio format. Choose an MP3, WAV, M4A, AAC, AIFF, or CAF file.',
    );
  }
  const info = await stat(sourceFile);
  if (!info.isFile()) {
    throw new Error('Choose a regular audio file.');
  }
  if (info.size === 0) {
    throw new Error('Selected audio file is empty.');
  }
  if (info.size > MAX_RINGTONE_BYTES) {
    throw new Error('Ringtone file must be 15 MB or smaller.');
  }
  await validate(sourceFile);
  await mkdir(storageDir, { recursive: true, mode: 0o700 });
  const destinationName = `ringtone.${ext}`;
  const destination = join(storageDir, destinationName);
  const staged = join(storageDir, `ringtone.staging.${randomUUID()}.${ext}`);
  try {
    await copyFile(sourceFile, staged);
    await chmod(staged, 0o600);
    await rename(staged, destination);
    for (const entry of await readdir(storageDir)) {
      if (entry.startsWith('ringtone.') && entry !== destinationName) {
        await unlink(join(storageDir, entry)).catch(() => {});
      }
    }
    return { file: destination, name: sanitizeRingtoneName(sourceFile) };
  } catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

export async function clearCustomRingtone(storageDir: string): Promise<void> {
  if (!existsSync(storageDir)) return;
  for (const entry of await readdir(storageDir)) {
    if (entry.startsWith('ringtone.')) {
      await unlink(join(storageDir, entry)).catch(() => {});
    }
  }
}

export class RingtonePlayer {
  private child: ChildProcess | null = null;
  private active = false;
  private loop = true;
  private muted = false;
  private volume = 1;
  private rapidExits = 0;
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

  get currentFile(): string {
    return this.file;
  }

  setFile(file: string): void {
    this.file = file;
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
    this.rapidExits = 0;
    this.loop = options.loop ?? true;
    this.volume = options.volume ?? 0.8;
    this.playOnce();
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return;
    this.muted = muted;
    if (muted) this.killChild();
    else if (this.active) {
      this.rapidExits = 0;
      this.playOnce();
    }
  }

  stop(): void {
    this.active = false;
    this.muted = false;
    this.rapidExits = 0;
    this.killChild();
  }

  private playOnce(): void {
    if (!this.active || this.muted || this.child) return;
    if (!existsSync(this.file)) return;
    try {
      const startedAt = Date.now();
      const child = this.spawnPlayer(this.file, this.volume);
      this.child = child;
      child.once('error', () => {
        if (this.child === child) {
          this.child = null;
          this.active = false;
        }
      });
      child.once('exit', (code) => {
        if (this.child !== child) return;
        this.child = null;
        if (code !== null && code !== 0) {
          this.active = false;
          return;
        }
        if (Date.now() - startedAt < 200) {
          this.rapidExits += 1;
          if (this.rapidExits >= 2) {
            this.active = false;
            return;
          }
        } else {
          this.rapidExits = 0;
        }
        if (this.active && !this.muted && this.loop) this.playOnce();
      });
    } catch {
      this.child = null;
      this.active = false;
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
