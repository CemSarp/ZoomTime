import {
  fetchReleases,
  installedReleaseNotes,
  type UpdateState,
} from './updates.ts';
import { selectNativeRelease } from './native-feed.ts';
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
const SAFE_USER_MESSAGES = new Set([
  'GitHub is limiting update requests. Try again later.',
  'The Applications folder is not writable. Your installed app was not changed.',
  'Update from the packaged app in Applications.',
  'Use ZoomTime or ZoomTime Experimental in Applications before updating.',
  'The newer release has no valid, checksum-protected download for this Mac. Please ask the publisher to finish uploading it.',
  'The publisher has not completed the native update feed.',
]);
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
  release: NonNullable<ReturnType<typeof selectNativeRelease>>,
  progress: (percent: number) => void,
) => Promise<NativeSession>;
export class NativeUpdates {
  state: UpdateState;
  private selected: ReturnType<typeof selectNativeRelease> = null;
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
    // A diagnostic write failure must never hide the updater's failure state.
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
    try {
      ensureIdle();
    } catch {
      this.publish({
        ...this.state,
        message:
          'Finish all calls, device checks and screen capture before restarting.',
      });
      return;
    }
    this.busy = true;
    try {
      await this.session.verifyRestart();
      if (this.disposed) return;
      try {
        ensureIdle();
      } catch {
        this.publish({
          ...this.state,
          message:
            'Finish all calls, device checks and screen capture before restarting.',
        });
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
