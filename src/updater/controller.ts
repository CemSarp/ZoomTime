import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  compareVersions,
  fetchReleases,
  fetchUpdateBytes,
  installedReleaseNotes,
  parseNativeFeed,
  saveUpdate,
  selectNativeRelease,
  startNativeBroker,
  type NativeRelease,
  type UpdateState,
} from './feed.ts';
import {
  extractApplication,
  NET_HELPER_ID,
  ownedDirectory,
  validateApplication,
  verifyPinnedCode,
  verifyPinnedData,
  type SigningPolicy,
} from './verify.ts';

const exec = promisify(execFile);

const SAFE_USER_MESSAGES = new Set([
  'GitHub is limiting update requests. Try again later.',
  'The Applications folder is not writable. Your installed app was not changed.',
  'Update from the packaged app in Applications.',
  'Use ZoomTime or ZoomTime Experimental in Applications before updating.',
  'The newer release has no valid, checksum-protected download for this Mac. Please ask the publisher to finish uploading it.',
  'The publisher has not completed the native update feed.',
]);

export interface NativeDriver {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(
    event: string,
    listener: (...args: unknown[]) => void,
  ): unknown;
  setFeedURL(options: { url: string; serverType: 'json' }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
}

export interface NativeSession {
  feedUrl: string;
  close(): Promise<void>;
  verifyRestart(): Promise<void>;
  recoveryPath(): Promise<string>;
  recordNativeError?(
    phase: 'downloading' | 'installing',
    error: unknown,
  ): Promise<void>;
}

export type NativePreparation = (
  release: NativeRelease,
  progress: (percent: number) => void,
) => Promise<NativeSession>;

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

async function validateSignedBundle(
  path: string,
  version: string,
  policy: SigningPolicy,
  requireNetHelper = false,
): Promise<void> {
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
  const cloned = join(directory, name);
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
  selected: NativeRelease;
  policy: SigningPolicy;
  root: string;
  home: string;
  progress: (percent: number) => void;
}): Promise<NativeSession> {
  const { current, selected, policy, root, home, progress } = options,
    target = nativeApplication(options.executable, home);
  const original = await ownedDirectory(target);
  await validateSignedBundle(target, current, policy);
  try {
    await access(dirname(target), constants.W_OK);
  } catch {
    throw Error(
      'The Applications folder is not writable. Your installed app was not changed.',
    );
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  await ownedDirectory(root, true);
  const directory = await mkdtemp(join(root, `backup-${current}-`)),
    backup = await cloneOrCopyBundle(target, directory, basename(target));
  await validateSignedBundle(backup, current, policy);
  const receipt = JSON.stringify({
    schema: 1,
    from: current,
    to: selected.release.version,
    target,
    backup,
    at: new Date().toISOString(),
  });
  await writeFile(join(directory, 'receipt.json'), receipt, {
    flag: 'wx',
    mode: 0o600,
  });
  const staged = join(directory, 'pending.json');
  await writeFile(staged, receipt, { flag: 'wx', mode: 0o600 });
  await rename(staged, join(root, 'pending-native.json'));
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
          await validateSignedBundle(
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
      const info = await ownedDirectory(target);
      if (info.dev !== original.dev || info.ino !== original.ino)
        throw Error('Installed app changed during update preparation.');
      await validateSignedBundle(target, current, policy);
      await validateSignedBundle(backup, current, policy);
    },
    async recoveryPath() {
      await validateSignedBundle(backup, current, policy);
      return backup;
    },
  };
}

export async function nativeUpdateOutcome(
  root: string,
  current: string,
): Promise<string | null> {
  try {
    await ownedDirectory(root, true);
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

export class NativeUpdates {
  state: UpdateState;
  private selected: NativeRelease | null = null;
  private session: NativeSession | null = null;
  private busy = false;
  private disposed = false;
  private epoch = 0;
  private current: string;
  private arch: string;
  private driver: NativeDriver;
  private prepare: NativePreparation;
  private changed: (state: UpdateState) => void;
  private load: typeof fetchReleases;
  private notes?: string;
  private checkedAt: number | null = null;
  private readonly onDriverError: (error: unknown) => void;
  private readonly onDriverDownloaded: () => void;
  private readonly onDriverNotAvailable: () => void;

  constructor(
    current: string,
    arch: string,
    driver: NativeDriver,
    prepare: NativePreparation,
    changed: (state: UpdateState) => void,
    load = fetchReleases,
    bundledNotes?: string,
  ) {
    this.current = current;
    this.arch = arch;
    this.driver = driver;
    this.prepare = prepare;
    this.changed = changed;
    this.load = load;
    this.notes = bundledNotes;
    this.state = {
      status: 'idle',
      currentVersion: current,
      installedNotes: this.notes,
      message:
        'ZoomTime checks for releases when you open it. Download and restart are up to you.',
    };
    this.onDriverError = (error) => {
      const phase = this.state.status;
      if (!this.disposed && (phase === 'downloading' || phase === 'installing')) {
        this.recordNativeError(phase, error);
        void this.fail();
      }
    };
    this.onDriverDownloaded = () => {
      if (!this.disposed && this.state.status === 'downloading')
        void this.ready();
    };
    this.onDriverNotAvailable = () => {
      if (!this.disposed && this.state.status === 'downloading')
        void this.fail();
    };
    driver.on('error', this.onDriverError);
    driver.on('update-downloaded', this.onDriverDownloaded);
    driver.on('update-not-available', this.onDriverNotAvailable);
  }

  private recordNativeError(
    phase: 'downloading' | 'installing',
    error: unknown,
  ) {
    void this.session?.recordNativeError?.(phase, error).catch(() => {});
  }

  private publish(value: Omit<UpdateState, 'currentVersion'>) {
    this.state = {
      currentVersion: this.current,
      ...value,
      installedNotes: this.notes,
    };
    this.changed(this.state);
  }

  private async fail(error?: unknown) {
    this.epoch++;
    this.busy = false;
    const message =
      error instanceof Error && SAFE_USER_MESSAGES.has(error.message)
        ? error.message
        : 'The update could not finish. Your app or its recovery backup is preserved. Check the connection and retry.';
    this.publish({
      status: 'error',
      message,
      ...(this.session ? { canReveal: true } : {}),
    });
    await this.session?.close();
  }

  private async ready() {
    const epoch = this.epoch;
    await this.session?.close();
    if (this.disposed || epoch !== this.epoch) return;
    this.busy = false;
    this.publish({
      status: 'ready',
      version: this.selected!.release.version,
      prerelease: this.selected!.release.prerelease,
      message:
        'Update verified and prepared. It installs when ZoomTime next closes. Finish all calls, then Restart to update.',
    });
  }

  async check() {
    if (
      this.busy ||
      this.disposed ||
      this.state.status === 'ready' ||
      this.state.status === 'installing'
    )
      return;
    this.busy = true;
    this.checkedAt = Date.now();
    this.selected = null;
    const epoch = ++this.epoch;
    this.publish({ status: 'checking', message: 'Checking GitHub…' });
    try {
      const metadata = await this.load();
      if (this.disposed || epoch !== this.epoch) return;
      this.notes ??= installedReleaseNotes(metadata, this.current);
      const selected = selectNativeRelease(metadata, this.current, this.arch);
      this.selected = selected;
      this.publish(
        selected
          ? {
              status: 'available',
              version: selected.release.version,
              prerelease: selected.release.prerelease,
              message: `Version ${selected.release.version}${selected.release.prerelease ? ' (prerelease)' : ''} is available. Update prepares it inside ZoomTime.`,
            }
          : {
              status: 'current',
              message: `No newer published build. You have version ${this.current}.`,
            },
      );
    } catch (error) {
      if (!this.disposed && epoch === this.epoch) await this.fail(error);
    } finally {
      if (epoch === this.epoch) this.busy = false;
    }
  }

  checkOnFocus(): Promise<void> | undefined {
    if (
      this.checkedAt === null ||
      Date.now() - this.checkedAt >= 12 * 60 * 60_000
    )
      return this.check();
  }

  async download() {
    if (
      this.busy ||
      this.disposed ||
      !this.selected ||
      this.state.status !== 'available'
    )
      return;
    this.busy = true;
    const epoch = ++this.epoch,
      selected = this.selected;
    this.publish({
      status: 'downloading',
      version: selected.release.version,
      prerelease: selected.release.prerelease,
      percent: 0,
      message: 'Preparing and downloading the update…',
    });
    try {
      const session = await this.prepare(selected, (percent) => {
        if (
          !this.disposed &&
          epoch === this.epoch &&
          this.state.status === 'downloading'
        )
          this.publish({
            status: 'downloading',
            version: selected.release.version,
            prerelease: selected.release.prerelease,
            percent,
            message: 'Downloading and verifying update…',
          });
      });
      if (this.disposed || epoch !== this.epoch) {
        await session.close();
        return;
      }
      this.session = session;
      try {
        this.driver.setFeedURL({ url: session.feedUrl, serverType: 'json' });
        this.driver.checkForUpdates();
      } catch (error) {
        this.recordNativeError('downloading', error);
        throw error;
      }
    } catch (error) {
      if (!this.disposed && epoch === this.epoch) await this.fail(error);
    }
  }

  async install(ensureIdle: () => void) {
    if (
      this.busy ||
      this.disposed ||
      this.state.status !== 'ready' ||
      !this.session
    )
      return;
    const blockBusy = () =>
      this.publish({
        ...this.state,
        message:
          'Finish all calls, device checks and screen capture before restarting.',
      });
    try {
      ensureIdle();
    } catch {
      blockBusy();
      return;
    }
    this.busy = true;
    try {
      await this.session.verifyRestart();
      if (this.disposed) return;
      try {
        ensureIdle();
      } catch {
        blockBusy();
        return;
      }
      this.publish({
        status: 'installing',
        version: this.selected!.release.version,
        message: 'Restarting to finish the verified update…',
      });
      try {
        this.driver.quitAndInstall();
      } catch (error) {
        this.recordNativeError('installing', error);
        throw error;
      }
    } catch {
      await this.fail();
    } finally {
      this.busy = false;
    }
  }

  async verifiedPath(): Promise<string> {
    if (this.disposed || this.busy || !this.state.canReveal || !this.session)
      throw Error('No verified recovery backup is available.');
    return this.session.recoveryPath();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.epoch++;
    this.busy = false;
    this.driver.removeListener?.('error', this.onDriverError);
    this.driver.removeListener?.('update-downloaded', this.onDriverDownloaded);
    this.driver.removeListener?.(
      'update-not-available',
      this.onDriverNotAvailable,
    );
    await this.session?.close();
  }
}
