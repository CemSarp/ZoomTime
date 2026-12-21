import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export function readBoundedFile(file: string, maxBytes: number): Buffer {
  if (statSync(file).size > maxBytes) throw new Error('Oversized file');
  return readFileSync(file);
}

export function writeAtomicFile(
  file: string,
  data: string | Uint8Array,
): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* Ignore cleanup error if temp was not created. */
    }
    throw error;
  }
}
