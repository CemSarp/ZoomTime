import {
  access,
  lstat,
  realpath,
  mkdir,
  mkdtemp,
  writeFile,
  rename,
  readFile,
  unlink,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname, basename } from 'node:path';
import { validateApplication, extractApplication } from './update-installer.ts';
import {
  NET_HELPER_ID,
  verifyPinnedCode,
  verifyPinnedData,
  type SigningPolicy,
} from './release-signing.ts';
import { compareVersions, fetchUpdateBytes, saveUpdate } from './updates.ts';
import {
  parseNativeFeed,
  startNativeBroker,
  type selectNativeRelease,
} from './native-feed.ts';
import type { NativeSession } from './native-updates.ts';
export function nativeApplication(executable: string, home: string): string {
  for (const root of ['/Applications', join(home, 'Applications')])
    for (const name of ['ZoomTime.app', 'ZoomTime Experimental.app']) {
      const app = join(root, name);
      if (executable === join(app, 'Contents/MacOS/ZoomTime')) return app;
    }
  throw Error(
    'Use ZoomTime or ZoomTime Experimental in Applications before updating.',
  );
}
async function owned(path: string, privateMode = false) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    (await realpath(path)) !== path ||
    (privateMode && info.mode & 0o077)
  )
    throw Error('The update location is not a safe user-owned directory.');
  return info;
}
async function validate(
  path: string,
  version: string,
  policy: SigningPolicy,
  requireNetHelper = false,
) {
  await validateApplication(path, version, 'arm64', { verifySignature: false });
  await verifyPinnedCode(path, policy, policy.appId);
  await verifyPinnedCode(
    join(path, 'Contents/Resources/ZoomTimeCapture'),
    policy,
    policy.helperId,
  );
  const netHelper = join(path, 'Contents/Resources/ZoomTimeNet');
  try {
    await lstat(netHelper);
  } catch (error) {
    if (requireNetHelper) throw error;
    return;
  }
  await verifyPinnedCode(netHelper, policy, NET_HELPER_ID);
}
async function cloneOrCopyBundle(
  target: string,
  directory: string,
  name: string,
): Promise<string> {
  const exec = promisify(execFile),
    cloned = join(directory, name);
  try {
    await exec('/bin/cp', ['-cRp', target, cloned], {
      timeout: 60_000,
      maxBuffer: 8192,
    });
    return cloned;
  } catch {
    /* Fall back to ditto on non-APFS or cross-volume destinations. */
  }
  const fallbackDir = await mkdtemp(join(directory, 'copy-')),
    copied = join(fallbackDir, name);
  await exec('/usr/bin/ditto', [target, copied], {
    timeout: 120_000,
    maxBuffer: 8192,
  });
  return copied;
}
export async function prepareNativeSession(options: {
  executable: string;
  current: string;
  selected: NonNullable<ReturnType<typeof selectNativeRelease>>;
  policy: SigningPolicy;
  root: string;
  home: string;
  progress: (percent: number) => void;
}): Promise<NativeSession> {
  const { current, selected, policy, root, home, progress } = options,
    target = nativeApplication(options.executable, home);
  const original = await owned(target);
  await validate(target, current, policy);
  try {
    await access(dirname(target), constants.W_OK);
  } catch {
    throw Error(
      'The Applications folder is not writable. Your installed app was not changed.',
    );
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await owned(root, true);
  const directory = await mkdtemp(join(root, `backup-${current}-`)),
    backup = await cloneOrCopyBundle(target, directory, basename(target));
  await validate(backup, current, policy);
  const receipt = {
    schema: 1,
    from: current,
    to: selected.release.version,
    target,
    backup,
    at: new Date().toISOString(),
  };
  const temporary = join(directory, 'receipt.json');
  await writeFile(temporary, JSON.stringify(receipt), {
    flag: 'wx',
    mode: 0o600,
  });
  const pointer = join(root, 'pending-native.json'),
    staged = join(directory, 'pending.json');
  await writeFile(staged, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  await rename(staged, pointer);
  const [feedBytes, signatureBytes] = await Promise.all([
    fetchUpdateBytes(selected.feed),
    fetchUpdateBytes(selected.signature),
  ]);
  const feedFile = join(directory, 'feed.json'),
    signatureFile = feedFile + '.sig';
  await writeFile(feedFile, feedBytes, { flag: 'wx', mode: 0o600 });
  await writeFile(signatureFile, signatureBytes, { flag: 'wx', mode: 0o600 });
  await verifyPinnedData(feedFile, signatureFile, policy);
  const plan = parseNativeFeed(
    JSON.parse(feedBytes.toString('utf8')),
    selected,
    current,
  );
  const recordError = async (file: string, phase: string, error: unknown) => {
    const native =
      error instanceof Error
        ? (error as Error & { code?: unknown; domain?: unknown })
        : undefined;
    const redact = (value: unknown) =>
      typeof value === 'string'
        ? value
            .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[URL redacted]')
            .slice(0, 8192)
        : undefined;
    const stagedError = join(directory, `${file}.${randomUUID()}.tmp`);
    try {
      await writeFile(
        stagedError,
        JSON.stringify({
          from: current,
          to: selected.release.version,
          at: new Date().toISOString(),
          phase,
          name: redact(native?.name),
          message:
            redact(native?.message ?? error) ?? 'No updater error message',
          domain: redact(native?.domain),
          code:
            typeof native?.code === 'number'
              ? native.code
              : redact(native?.code),
        }),
        { flag: 'wx', mode: 0o600 },
      );
      await rename(stagedError, join(directory, file));
    } catch (writeErr) {
      await unlink(stagedError).catch(() => {});
      throw writeErr;
    }
  };
  const broker = await startNativeBroker(
    plan,
    root,
    progress,
    async (asset, cache, notify, signal) => {
      const full = asset.name.endsWith('.zip');
      let phase = 'download';
      try {
        const file = await saveUpdate(asset, cache, notify, signal);
        if (full) {
          phase = 'extract';
          const incoming = await extractApplication(
            file,
            join(cache, 'verified-full'),
          );
          phase = 'validate';
          await validate(
            incoming,
            selected.release.version,
            policy,
            compareVersions(selected.release.version, '0.10.0') >= 0,
          );
        }
        return file;
      } catch (error) {
        if (!signal?.aborted)
          await recordError(
            full ? 'full-error.json' : 'delta-error.json',
            phase,
            error,
          ).catch(() => {});
        throw error;
      }
    },
  );
  return {
    ...broker,
    async recordNativeError(phase, error) {
      await recordError('native-error.json', phase, error);
    },
    async verifyRestart() {
      const info = await owned(target);
      if (info.dev !== original.dev || info.ino !== original.ino)
        throw Error('Installed app changed during update preparation.');
      await validate(target, current, policy);
      await validate(backup, current, policy);
    },
    async recoveryPath() {
      await validate(backup, current, policy);
      return backup;
    },
  };
}
export async function nativeUpdateOutcome(
  root: string,
  current: string,
): Promise<string | null> {
  try {
    await owned(root, true);
    const file = join(root, 'pending-native.json'),
      info = await lstat(file);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      info.size > 4096 ||
      info.mode & 0o077
    )
      return null;
    const value = JSON.parse(await readFile(file, 'utf8'));
    if (
      value.schema === 1 &&
      value.to === current &&
      typeof value.from === 'string'
    ) {
      await unlink(file).catch(() => {});
      return `Updated to version ${current}. Your previous app is retained as a recovery backup.`;
    }
    return null;
  } catch {
    return null;
  }
}
