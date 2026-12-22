import {
  execFile,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import type { ScreenQuality } from './preferences.ts';

export interface CaptureSelection {
  kind: 'display' | 'window';
  ids: number[];
  quality?: ScreenQuality;
  // M2 one-shot capture: poll CGDisplayCreateImage/CGWindowListCreateImage instead of holding
  // an SCStream, so the system screen-watcher flag stays clear and captured apps/websites
  // cannot observe the capture. Costs frame rate; the recording dot may appear.
  stealth?: boolean;
}
export interface CaptureSources {
  displays: { id: number; width: number; height: number }[];
  windows: { id: number; title: string; application: string }[];
}
export interface ScreenCaptureState {
  active: boolean;
  busy: boolean;
  message: string;
  canReveal: boolean;
  statistics?: Record<string, unknown>;
}
export interface CallCaptureState {
  active: boolean;
  busy: boolean;
  message: string;
}
// The helper writes length-prefixed H.264 frames to fd 3. A 1440p keyframe stays well under
// 16 MiB; the buffer cap guards against a corrupt stream growing without bound.
const MAX_PIPE_FRAME = 16 * 1024 * 1024;
const MAX_PIPE_BUFFER = 64 * 1024 * 1024;
const ALLOWED_SELECTION_KEYS = new Set([
  'ids,kind',
  'ids,kind,quality',
  'ids,kind,stealth',
  'ids,kind,quality,stealth',
]);
export function captureSelection(value: unknown): CaptureSelection {
  const selection = value as CaptureSelection;
  const keys =
    selection && typeof selection === 'object'
      ? Object.keys(selection).sort().join(',')
      : '';
  const validQuality =
    selection?.quality === undefined ||
    selection.quality === '480p' ||
    selection.quality === '720p' ||
    selection.quality === '1080p' ||
    selection.quality === '1440p';
  const validStealth =
    selection?.stealth === undefined || typeof selection.stealth === 'boolean';
  if (
    !selection ||
    typeof selection !== 'object' ||
    !ALLOWED_SELECTION_KEYS.has(keys) ||
    !validQuality ||
    !validStealth ||
    !Array.isArray(selection.ids) ||
    new Set(selection.ids).size !== selection.ids.length ||
    !selection.ids.every(
      (id) => Number.isInteger(id) && id > 0 && id <= 0xffff_ffff,
    ) ||
    !(
      (selection.kind === 'display' && selection.ids.length === 1) ||
      (selection.kind === 'window' &&
        selection.ids.length >= 1 &&
        selection.ids.length <= 4)
    )
  ) {
    throw new Error('Choose one display or one to four different windows.');
  }
  return {
    kind: selection.kind,
    ids: [...selection.ids],
    ...(selection.quality !== undefined ? { quality: selection.quality } : {}),
    ...(selection.stealth !== undefined ? { stealth: selection.stealth } : {}),
  };
}
const execute = promisify(execFile);
const PERMISSION_RECOVERY =
  'Screen Recording is not authorized for this copy of ZoomTime. Simply toggling the switch in System Settings will not replace an older signature: select ZoomTime, click "−" to remove it, then click "+" to add ZoomTime from Applications (or click Reset saved entry here, then Allow screen access). Quit and reopen ZoomTime from Applications, then click Refresh sources.';
export class ScreenCapture {
  state: ScreenCaptureState = {
    active: false,
    busy: false,
    message: 'Screen capture is off. Protected video capture is unsupported.',
    canReveal: false,
  };
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = false;
  private epoch = 0;
  private output: string | null = null;
  private binary: string;
  private root: string;
  private changed: (state: ScreenCaptureState) => void;
  private stopping: Promise<void> | null = null;
  private discoveryChild: ChildProcess | null = null;
  private permissionRequested = false;
  private currentQuality: ScreenQuality = '720p';
  private callChild: ChildProcessWithoutNullStreams | null = null;
  private callEpoch = 0;
  private callStopping: Promise<void> | null = null;
  private callChanged: ((state: CallCaptureState) => void) | null;
  callState: CallCaptureState = {
    active: false,
    busy: false,
    message: 'Screen sharing is off.',
  };
  constructor(
    binary: string,
    root: string,
    changed: (state: ScreenCaptureState) => void,
    callChanged: ((state: CallCaptureState) => void) | null = null,
  ) {
    this.binary = binary;
    this.root = root;
    this.changed = changed;
    this.callChanged = callChanged;
  }
  get inUse(): boolean {
    return this.pending || this.child !== null;
  }
  get callInUse(): boolean {
    return this.callChild !== null || this.callStopping !== null;
  }
  private publishCall(patch: Partial<CallCaptureState>): void {
    this.callState = { ...this.callState, ...patch };
    this.callChanged?.(this.callState);
  }
  private publish(patch: Partial<ScreenCaptureState>): void {
    this.state = { ...this.state, ...patch };
    this.changed(this.state);
  }
  async openPermissionSettings(open: () => Promise<unknown>): Promise<void> {
    await open();
    this.publish({
      message:
        'In Screen Recording settings, if ZoomTime is already listed, select it and click "−" to remove the old entry, then click "+" to add /Applications/ZoomTime.app. Quit and reopen ZoomTime from Applications, then click Refresh sources.',
    });
  }
  async resetPermission(
    reset: () => Promise<unknown> = () =>
      execute(
        '/usr/bin/tccutil',
        ['reset', 'ScreenCapture', 'com.cemsarp.zoomtime'],
        {
          timeout: 15_000,
          maxBuffer: 8192,
        },
      ),
  ): Promise<void> {
    if (this.pending || this.child || this.callChild)
      throw new Error('Stop screen capture before resetting permission.');
    this.pending = true;
    this.publish({ busy: true });
    try {
      await reset();
      this.permissionRequested = false;
      this.publish({
        message:
          'Cleared the old Screen Recording entry for ZoomTime. Click Allow screen access, enable ZoomTime in System Settings, then quit and reopen ZoomTime from Applications.',
      });
    } catch {
      const message =
        'Could not reset the saved Screen Recording entry automatically. Open Screen Recording settings, select ZoomTime, click "−" to remove it, then add it again with "+".';
      this.publish({ message });
      throw new Error(message);
    } finally {
      this.pending = false;
      this.publish({ busy: false });
    }
  }
  async discover(request: boolean): Promise<CaptureSources> {
    if (this.pending) throw new Error('Wait for the screen capture operation.');
    this.pending = true;
    const epoch = this.epoch;
    this.publish({ busy: true });
    try {
      if (request) {
        const preflight = execute(this.binary, ['permission'], {
          timeout: 15_000,
          maxBuffer: 1_048_576,
        });
        this.discoveryChild = preflight.child;
        const { stdout: status } = await preflight;
        if (epoch !== this.epoch)
          throw new Error('Screen capture discovery cancelled.');
        if (JSON.parse(status).granted !== true) {
          if (this.permissionRequested) throw new Error(PERMISSION_RECOVERY);
          this.permissionRequested = true;
          const operation = execute(this.binary, ['request'], {
            timeout: 60_000,
            maxBuffer: 1_048_576,
          });
          this.discoveryChild = operation.child;
          const { stdout } = await operation;
          if (epoch !== this.epoch)
            throw new Error('Screen capture discovery cancelled.');
          if (JSON.parse(stdout).granted !== true)
            throw new Error(PERMISSION_RECOVERY);
        }
      }
      const operation = execute(this.binary, ['discover'], {
        timeout: 15_000,
        maxBuffer: 1_048_576,
      });
      this.discoveryChild = operation.child;
      const { stdout } = await operation;
      if (epoch !== this.epoch)
        throw new Error('Screen capture discovery cancelled.');
      const result = JSON.parse(stdout) as CaptureSources;
      if (!Array.isArray(result.displays) || !Array.isArray(result.windows))
        throw new Error('Invalid capture source response.');
      this.permissionRequested = false;
      this.publish({
        message:
          'Choose a display or up to four windows. Start saves a local diagnostic file; nothing is sent to your partner.',
      });
      return result;
    } catch (error) {
      let permissionDenied = false;
      if (
        error &&
        typeof error === 'object' &&
        'stdout' in error &&
        typeof error.stdout === 'string'
      ) {
        try {
          permissionDenied =
            JSON.parse(error.stdout).reason === 'screen-permission';
        } catch {
          /* Native diagnostics remain private. */
        }
      }
      const message =
        epoch !== this.epoch
          ? 'Screen capture discovery cancelled.'
          : permissionDenied
            ? PERMISSION_RECOVERY
            : error instanceof Error && !('cmd' in error)
              ? error.message
              : 'Screen discovery failed. Check Screen Recording permission in System Settings, then retry.';
      this.publish({ message });
      throw new Error(message);
    } finally {
      this.discoveryChild = null;
      this.pending = false;
      this.publish({ busy: false });
    }
  }
  async start(value: unknown): Promise<void> {
    const selection = captureSelection(value);
    if (this.pending) throw new Error('Wait for screen discovery to finish.');
    if (this.child) {
      if (this.state.busy)
        throw new Error('Wait for the capture source change.');
      this.currentQuality = selection.quality ?? this.currentQuality;
      this.publish({ busy: true });
      this.child.stdin.write(JSON.stringify(selection) + '\n');
      return;
    }
    this.pending = true;
    this.currentQuality = selection.quality ?? '720p';
    const epoch = this.epoch;
    this.publish({
      busy: true,
      canReveal: false,
      message: 'Starting screen capture…',
      statistics: undefined,
    });
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const directory = await mkdtemp(join(this.root, 'session-'));
      if (epoch !== this.epoch) return;
      this.output = join(directory, 'capture.h264');
      const child = spawn(
        this.binary,
        ['capture', JSON.stringify(selection), this.output],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      this.child = child;
      child.stdin.on('error', () => {});
      let received = 0,
        failed = false,
        encoded = 0,
        previewWritten = false;
      const lines = createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      lines.on('line', (line) => {
        if (child !== this.child) return;
        received += Buffer.byteLength(line);
        if (line.length > 16_384 || received > 16_777_216) {
          failed = true;
          this.publish({
            message: 'Capture helper exceeded its status limit.',
          });
          void this.stop();
          return;
        }
        try {
          const event = JSON.parse(line);
          if (event.type === 'selected')
            this.publish({
              active: true,
              busy: false,
              message: `Capturing locally · ${this.currentQuality} / 30 fps · protected-content capture unsupported.`,
            });
          else if (event.type === 'statistics')
            this.publish({ statistics: event });
          else if (event.type === 'selection-error')
            this.publish({
              busy: false,
              message: String(event.message).slice(0, 1000),
            });
          else if (event.type === 'error') {
            failed = true;
            this.publish({ message: String(event.message).slice(0, 1000) });
            void this.stop();
          } else if (event.type === 'stopped') {
            encoded = Number(event.encoder?.encoded) || 0;
            previewWritten = event.previewWritten === true;
            this.publish({ statistics: event });
          }
        } catch {
          failed = true;
          this.publish({ message: 'Invalid capture helper response.' });
          void this.stop();
        }
      });
      // Do not log native diagnostics; stdout is the bounded structured status channel.
      child.stderr.resume();
      const startup = setTimeout(() => {
        if (this.child === child && !this.state.active) {
          failed = true;
          this.publish({
            message:
              'Screen capture timed out. Check macOS permission and retry.',
          });
          void this.stop();
        }
      }, 15_000);
      child.once('error', () => {
        clearTimeout(startup);
        lines.close();
        failed = true;
        if (this.child === child) this.child = null;
        this.publish({
          active: false,
          busy: false,
          canReveal: false,
          message:
            'Capture helper could not start. Rebuild the native helper for this Mac.',
        });
      });
      child.once('close', (code) => {
        clearTimeout(startup);
        lines.close();
        if (this.child !== child) return;
        this.child = null;
        this.publish({
          active: false,
          busy: false,
          canReveal: code === 0 && !failed && encoded > 0,
          message: failed
            ? this.state.message
            : code !== 0
              ? 'Capture helper exited unexpectedly. Any partial output is preserved.'
              : encoded === 0
                ? 'Capture stopped with no encoded frames. Retry and allow the source to produce a frame.'
                : previewWritten
                  ? 'Capture stopped. Local H.264 and first-frame PNG are ready in Finder.'
                  : 'Capture stopped. Local H.264 is ready; no complete first-frame preview was available.',
        });
      });
    } finally {
      this.pending = false;
      if (!this.child) this.publish({ busy: false });
    }
  }
  async stop(): Promise<void> {
    this.epoch += 1;
    this.discoveryChild?.kill('SIGTERM');
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child) {
      if (this.state.active || this.state.busy)
        this.publish({ active: false, busy: false });
      return;
    }
    this.publish({ busy: true });
    this.stopping = new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
      const done = () => {
        clearTimeout(kill);
        resolve();
      };
      child.once('close', done);
      child.once('error', done);
      child.stdin.end('stop\n');
    });
    try {
      await this.stopping;
    } finally {
      this.stopping = null;
    }
  }
  // Call-session capture: stream the helper's H.264 frames over fd 3 to the renderer, which
  // decodes them into a MediaStreamTrack. Reuses the diagnostic capture's epoch/child/stop
  // machinery but keeps its own child, epoch and state. Only one helper runs at a time.
  async startCallCapture(
    selection: unknown,
    onFrame: (frame: ArrayBuffer, keyframe: boolean) => void,
  ): Promise<void> {
    const validated = captureSelection(selection);
    if (this.inUse)
      throw new Error('Stop the local screen capture before sharing.');
    if (this.callChild) {
      if (this.callState.busy)
        throw new Error('Wait for the shared source change.');
      this.publishCall({ busy: true });
      this.callChild.stdin.write(JSON.stringify(validated) + '\n');
      return;
    }
    const epoch = this.callEpoch;
    this.publishCall({
      busy: true,
      message: 'Starting screen share…',
    });
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const directory = await mkdtemp(join(this.root, 'share-'));
      if (epoch !== this.callEpoch) return;
      const output = join(directory, 'share.h264');
      const child = spawn(
        this.binary,
        ['capture', JSON.stringify(validated), output, '--transport=pipe'],
        { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
      );
      this.callChild = child;
      child.stdin.on('error', () => {});
      let failed = false;
      // Parse length-prefixed frames from fd 3 and relay each to the renderer. The native
      // encoder already drops under load, so the pipe will not outrun the consumer.
      let buf = Buffer.alloc(0);
      child.stdio[3]!.on('data', (chunk: Buffer) => {
        if (this.callChild !== child) return;
        buf = Buffer.concat([buf, chunk]);
        if (buf.length > MAX_PIPE_BUFFER) {
          buf = Buffer.alloc(0);
          return;
        }
        for (;;) {
          if (buf.length < 5) break;
          const size = buf.readUInt32BE(0);
          if (size > MAX_PIPE_FRAME) {
            failed = true;
            buf = Buffer.alloc(0);
            this.publishCall({ message: 'Shared frame exceeded its size limit.' });
            void this.stopCallCapture();
            return;
          }
          if (buf.length < 5 + size) break;
          const flags = buf[4];
          const frame = buf.buffer.slice(
            buf.byteOffset + 5,
            buf.byteOffset + 5 + size,
          );
          buf = buf.subarray(5 + size);
          onFrame(frame, (flags & 1) === 1);
        }
      });
      const lines = createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      lines.on('line', (line) => {
        if (this.callChild !== child) return;
        try {
          const event = JSON.parse(line);
          if (event.type === 'selected')
            this.publishCall({
              active: true,
              busy: false,
              message: 'Sharing your screen with the call.',
            });
          else if (event.type === 'selection-error')
            this.publishCall({
              busy: false,
              message: String(event.message).slice(0, 1000),
            });
          else if (event.type === 'error') {
            failed = true;
            this.publishCall({ message: String(event.message).slice(0, 1000) });
            void this.stopCallCapture();
          }
        } catch {
          failed = true;
          this.publishCall({ message: 'Invalid capture helper response.' });
          void this.stopCallCapture();
        }
      });
      // Do not log native diagnostics; stdout is the bounded structured status channel.
      child.stderr.resume();
      const startup = setTimeout(() => {
        if (this.callChild === child && !this.callState.active) {
          failed = true;
          this.publishCall({
            message: 'Screen share timed out. Check macOS permission and retry.',
          });
          void this.stopCallCapture();
        }
      }, 15_000);
      child.once('error', () => {
        clearTimeout(startup);
        lines.close();
        failed = true;
        if (this.callChild === child) this.callChild = null;
        this.publishCall({
          active: false,
          busy: false,
          message:
            'Capture helper could not start. Rebuild the native helper for this Mac.',
        });
      });
      child.once('close', () => {
        clearTimeout(startup);
        lines.close();
        if (this.callChild !== child) return;
        this.callChild = null;
        this.publishCall({
          active: false,
          busy: false,
          message: failed
            ? this.callState.message
            : 'Screen sharing stopped.',
        });
      });
    } finally {
      if (!this.callChild) this.publishCall({ busy: false });
    }
  }
  async stopCallCapture(): Promise<void> {
    this.callEpoch += 1;
    if (this.callStopping) return this.callStopping;
    const child = this.callChild;
    if (!child) {
      if (this.callState.active || this.callState.busy)
        this.publishCall({ active: false, busy: false });
      return;
    }
    this.publishCall({ busy: true });
    this.callStopping = new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.once('close', () => {
        clearTimeout(kill);
        resolve();
      });
      child.stdin.on('error', () => {});
      child.stdin.end('stop\n');
    });
    try {
      await this.callStopping;
    } finally {
      this.callStopping = null;
    }
  }
  outputPath(): string {
    if (!this.output || !this.state.canReveal || this.inUse)
      throw new Error('Stop a successful capture before revealing its output.');
    return this.output;
  }
}
