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
  // M2 one-shot capture: poll CoreGraphics images instead of holding an SCStream,
  // so SLSIsScreenWatcherPresent stays clear and captured apps/websites cannot observe capture.
  stealth?: boolean;
  // Capture system media audio via macOS CoreAudio Process Tap (excluding ZoomTime's own
  // process tree so participants hear media without echoing their own voices).
  audio?: boolean;
  // Composite an auto-hiding crisp cursor in stealth mode (default true).
  showCursor?: boolean;
  // Exclude ZoomTime's own windows + StatusIndicator from display stealth grabs (default true).
  excludeSelf?: boolean;
}
export interface CaptureSources {
  displays: { id: number; width: number; height: number }[];
  windows: { id: number; title: string; application: string; onScreen?: boolean; fullScreen?: boolean }[];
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
  paused?: boolean;
  endedReason?: string;
  audioActive?: boolean;
  audioMessage?: string;
  statistics?: Record<string, unknown>;
}
// The helper writes length-prefixed H.264 frames to fd 3. A 1440p keyframe stays well under
// 16 MiB; the buffer cap guards against a corrupt stream growing without bound.
const MAX_PIPE_FRAME = 16 * 1024 * 1024;
const MAX_PIPE_BUFFER = 64 * 1024 * 1024;

// O(N) length-prefixed pipe frame parser: avoids quadratic Buffer.concat copying across
// multi-chunk HD/QHD keyframes and never pins old chunk backing stores in memory.
export class PipeFrameReader {
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private buffered = 0;
  private readonly maxFrame: number;
  private readonly maxBuffer: number;

  constructor(maxFrame = MAX_PIPE_FRAME, maxBuffer = MAX_PIPE_BUFFER) {
    this.maxFrame = maxFrame;
    this.maxBuffer = maxBuffer;
  }

  private peekByte(index: number): number {
    let remaining = index + this.headOffset;
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (remaining < chunk.length) return chunk[remaining];
      remaining -= chunk.length;
    }
    return 0;
  }

  private discard(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      const available = head.length - this.headOffset;
      if (remaining < available) {
        this.headOffset += remaining;
        break;
      }
      remaining -= available;
      this.chunks.shift();
      this.headOffset = 0;
    }
    this.buffered -= count;
  }

  private takeBytes(count: number): ArrayBuffer {
    const out = new Uint8Array(count);
    let written = 0;
    while (written < count && this.chunks.length > 0) {
      const head = this.chunks[0];
      const available = head.length - this.headOffset;
      const toCopy = Math.min(count - written, available);
      out.set(head.subarray(this.headOffset, this.headOffset + toCopy), written);
      written += toCopy;
      if (toCopy < available) {
        this.headOffset += toCopy;
      } else {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    this.buffered -= count;
    return out.buffer;
  }

  push(
    chunk: Buffer,
    onFrame: (frame: ArrayBuffer, keyframe: boolean) => void,
    onAudio?: (audio: ArrayBuffer) => void,
  ): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    if (this.buffered > this.maxBuffer) {
      this.reset();
      throw new Error('Shared frame stream exceeded its buffer limit.');
    }
    while (this.buffered >= 5) {
      const size =
        ((this.peekByte(0) << 24) |
          (this.peekByte(1) << 16) |
          (this.peekByte(2) << 8) |
          this.peekByte(3)) >>>
        0;
      if (size === 0 || size > this.maxFrame) {
        this.reset();
        throw new Error('Shared frame exceeded its size limit.');
      }
      if (this.buffered < 5 + size) break;
      const flags = this.peekByte(4);
      this.discard(5);
      const frame = this.takeBytes(size);
      if ((flags & 2) !== 0) {
        onAudio?.(frame);
      } else {
        onFrame(frame, (flags & 1) === 1);
      }
    }
  }

  reset(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.buffered = 0;
  }
}

const VALID_SELECTION_KEYS = new Set([
  'kind',
  'ids',
  'quality',
  'stealth',
  'audio',
  'showCursor',
  'excludeSelf',
]);
export function captureSelection(value: unknown): CaptureSelection {
  const selection = value as CaptureSelection;
  const keys =
    selection && typeof selection === 'object'
      ? Object.keys(selection)
      : [];
  const allKnownKeys = keys.length >= 2 && keys.every((k) => VALID_SELECTION_KEYS.has(k));
  const validQuality =
    selection?.quality === undefined ||
    selection.quality === '480p' ||
    selection.quality === '720p' ||
    selection.quality === '1080p' ||
    selection.quality === '1440p';
  const validStealth =
    selection?.stealth === undefined || typeof selection.stealth === 'boolean';
  const validAudio =
    selection?.audio === undefined || typeof selection.audio === 'boolean';
  const validCursor =
    selection?.showCursor === undefined || typeof selection.showCursor === 'boolean';
  const validExcludeSelf =
    selection?.excludeSelf === undefined || typeof selection.excludeSelf === 'boolean';
  if (
    !selection ||
    typeof selection !== 'object' ||
    !allKnownKeys ||
    !validQuality ||
    !validStealth ||
    !validAudio ||
    !validCursor ||
    !validExcludeSelf ||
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
    ...(selection.audio !== undefined ? { audio: selection.audio } : {}),
    ...(selection.showCursor !== undefined ? { showCursor: selection.showCursor } : {}),
    ...(selection.excludeSelf !== undefined ? { excludeSelf: selection.excludeSelf } : {}),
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
  private callPending = false;
  private callEpoch = 0;
  private callStopping: Promise<void> | null = null;
  private callChanged: ((state: CallCaptureState) => void) | null;
  private audioOnlyChild: ChildProcessWithoutNullStreams | null = null;
  private audioOnlyStopping: Promise<void> | null = null;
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
    return (
      this.callPending ||
      this.callChild !== null ||
      this.callStopping !== null ||
      this.audioOnlyChild !== null ||
      this.audioOnlyStopping !== null
    );
  }
  get callVideoActive(): boolean {
    return this.callChild !== null && this.callState.active;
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
    if (this.pending || this.child || this.callChild || this.audioOnlyChild)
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

  // Live control commands for an already-running call capture helper (zero video interruption).
  setCallCaptureAudio(enabled: boolean, excludePids: number[] = []): boolean {
    if (!this.callChild || !this.callState.active) return false;
    const cleanPids = excludePids.filter((pid) => Number.isInteger(pid) && pid > 0);
    this.callChild.stdin.write(
      JSON.stringify({ type: 'set-audio', audio: enabled, excludePids: cleanPids }) + '\n',
    );
    return true;
  }

  setCallCaptureCursor(showCursor: boolean): boolean {
    if (!this.callChild || !this.callState.active) return false;
    this.callChild.stdin.write(
      JSON.stringify({ type: 'set-cursor', showCursor }) + '\n',
    );
    return true;
  }

  // Call-session capture: stream the helper's H.264 frames (and optional CoreAudio Process
  // Tap PCM audio chunks) over fd 3 to the renderer. Supports hot-switching source/quality
  // without restarting the helper or dropping WebRTC.
  async startCallCapture(
    selection: unknown,
    onFrame: (frame: ArrayBuffer, keyframe: boolean) => void,
    options?: {
      onAudio?: (audio: ArrayBuffer) => void;
      excludePids?: number[];
    },
  ): Promise<void> {
    const validated = captureSelection(selection);
    const excludePids = options?.excludePids?.filter(
      (pid) => Number.isInteger(pid) && pid > 0,
    );
    const wireSelection =
      excludePids && excludePids.length > 0
        ? { ...validated, excludePids }
        : validated;
    if (this.inUse)
      throw new Error('Stop the local screen capture before sharing.');
    if (this.audioOnlyChild) await this.stopAudioOnlyCapture();
    if (this.callStopping) await this.callStopping;
    if (this.callPending)
      throw new Error('Wait for the shared screen capture to start.');
    if (this.callChild) {
      if (this.callState.busy)
        throw new Error('Wait for the shared source change.');
      this.publishCall({ busy: true, paused: false, endedReason: undefined });
      this.callChild.stdin.write(JSON.stringify(wireSelection) + '\n');
      return;
    }
    this.callPending = true;
    const epoch = this.callEpoch;
    this.publishCall({
      busy: true,
      paused: false,
      endedReason: undefined,
      message: 'Starting screen share…',
      audioActive: undefined,
      audioMessage: undefined,
      statistics: undefined,
    });
    try {
      if (epoch !== this.callEpoch) return;
      const child = spawn(
        this.binary,
        ['capture', JSON.stringify(wireSelection), '-', '--transport=pipe'],
        { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
      );
      this.callChild = child;
      child.stdin.on('error', () => {});
      let failed = false;
      let received = 0;
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      let settledReady = false;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = () => {
          if (settledReady) return;
          settledReady = true;
          resolve();
        };
        rejectReady = (error: Error) => {
          if (settledReady) return;
          settledReady = true;
          reject(error);
        };
      });
      const reader = new PipeFrameReader();
      child.stdio[3]!.on('data', (chunk: Buffer) => {
        if (this.callChild !== child) return;
        try {
          reader.push(chunk, onFrame, options?.onAudio);
        } catch (error) {
          failed = true;
          const message =
            error instanceof Error
              ? error.message
              : 'Shared frame stream failed.';
          this.publishCall({ message });
          rejectReady(new Error(message));
          void this.stopCallCapture();
        }
      });
      const lines = createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      lines.on('line', (line) => {
        if (this.callChild !== child) return;
        received += Buffer.byteLength(line);
        if (line.length > 16_384 || received > 16_777_216) {
          failed = true;
          const message = 'Capture helper exceeded its status limit.';
          this.publishCall({ message });
          rejectReady(new Error(message));
          void this.stopCallCapture();
          return;
        }
        try {
          const event = JSON.parse(line);
          if (event.type === 'selected') {
            this.publishCall({
              active: true,
              busy: false,
              paused: false,
              endedReason: undefined,
              message: 'Sharing your screen with the call.',
            });
            resolveReady();
          } else if (event.type === 'audio-status') {
            this.publishCall({
              audioActive: event.active === true,
              audioMessage:
                typeof event.message === 'string'
                  ? event.message.slice(0, 500)
                  : undefined,
            });
          } else if (event.type === 'source-paused') {
            this.publishCall({
              paused: true,
              message: String(event.message ?? 'Shared window is minimized.').slice(0, 500),
            });
          } else if (event.type === 'source-resumed') {
            this.publishCall({
              paused: false,
              message: 'Sharing your screen with the call.',
            });
          } else if (event.type === 'source-ended') {
            failed = true;
            const message = String(event.message ?? 'The shared window was closed.').slice(0, 500);
            this.publishCall({
              endedReason: typeof event.reason === 'string' ? event.reason : 'source-ended',
              message,
            });
            void this.stopCallCapture();
          } else if (event.type === 'statistics') {
            this.publishCall({ statistics: event });
          } else if (event.type === 'selection-error') {
            this.publishCall({
              busy: false,
              message: String(event.message).slice(0, 1000),
            });
          } else if (event.type === 'error') {
            failed = true;
            const message =
              event.reason === 'screen-permission'
                ? PERMISSION_RECOVERY
                : String(event.message).slice(0, 1000);
            this.publishCall({ message });
            rejectReady(new Error(message));
            void this.stopCallCapture();
          } else if (event.type === 'stopped') {
            this.publishCall({ statistics: event });
          }
        } catch {
          failed = true;
          const message = 'Invalid capture helper response.';
          this.publishCall({ message });
          rejectReady(new Error(message));
          void this.stopCallCapture();
        }
      });
      child.stderr.resume();
      const startup = setTimeout(() => {
        if (this.callChild === child && !this.callState.active) {
          failed = true;
          const message =
            'Screen share timed out. Check macOS permission and retry.';
          this.publishCall({ message });
          rejectReady(new Error(message));
          void this.stopCallCapture();
        }
      }, 15_000);
      child.once('error', () => {
        clearTimeout(startup);
        lines.close();
        reader.reset();
        failed = true;
        const message =
          'Capture helper could not start. Rebuild the native helper for this Mac.';
        if (this.callChild === child) this.callChild = null;
        this.publishCall({
          active: false,
          busy: false,
          paused: false,
          message,
          statistics: undefined,
        });
        rejectReady(new Error(message));
      });
      child.once('close', (code) => {
        clearTimeout(startup);
        lines.close();
        reader.reset();
        if (this.callChild !== child) {
          rejectReady(new Error('Screen sharing stopped.'));
          return;
        }
        this.callChild = null;
        const message = failed
          ? this.callState.message
          : code !== 0
            ? 'Screen sharing stopped unexpectedly.'
            : 'Screen sharing stopped.';
        this.publishCall({
          active: false,
          busy: false,
          paused: false,
          message,
          statistics: undefined,
        });
        rejectReady(new Error(message));
      });
      await ready;
    } catch (error) {
      await this.stopCallCapture();
      throw error;
    } finally {
      this.callPending = false;
      if (!this.callChild) this.publishCall({ busy: false });
    }
  }

  // Standalone stealth-safe CoreAudio Process Tap for Standard (Chromium) mode so Standard
  // shares get echo-free stereo media audio without Chromium's echoing system loopback.
  async startAudioOnlyCapture(
    onAudio: (audio: ArrayBuffer) => void,
    excludePids: number[] = [],
  ): Promise<{ active: boolean; message: string }> {
    await this.stopAudioOnlyCapture();
    if (this.callChild || this.inUse) {
      return { active: false, message: 'Audio tap unavailable while native capture is running.' };
    }
    const cleanPids = excludePids.filter((pid) => Number.isInteger(pid) && pid > 0);
    const child = spawn(
      this.binary,
      ['audio-only', JSON.stringify({ type: 'set-audio', audio: true, excludePids: cleanPids })],
      { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
    );
    this.audioOnlyChild = child;
    child.stdin.on('error', () => {});
    const reader = new PipeFrameReader();
    child.stdio[3]!.on('data', (chunk: Buffer) => {
      if (this.audioOnlyChild !== child) return;
      try {
        reader.push(chunk, () => {}, onAudio);
      } catch {
        void this.stopAudioOnlyCapture();
      }
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.stderr.resume();

    return new Promise<{ active: boolean; message: string }>((resolve) => {
      let settled = false;
      const done = (res: { active: boolean; message: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(res);
      };
      const timeout = setTimeout(() => {
        void this.stopAudioOnlyCapture();
        done({ active: false, message: 'Media audio tap timed out.' });
      }, 5000);
      lines.on('line', (line) => {
        if (this.audioOnlyChild !== child) return;
        try {
          const event = JSON.parse(line);
          if (event.type === 'audio-status') {
            const active = event.active === true;
            const message = typeof event.message === 'string' ? event.message.slice(0, 500) : '';
            this.publishCall({ audioActive: active, audioMessage: message });
            done({ active, message });
          }
        } catch {
          /* Ignore malformed line. */
        }
      });
      child.once('error', () => {
        lines.close();
        reader.reset();
        if (this.audioOnlyChild === child) this.audioOnlyChild = null;
        done({ active: false, message: 'Media audio helper could not start.' });
      });
      child.once('close', () => {
        lines.close();
        reader.reset();
        if (this.audioOnlyChild === child) this.audioOnlyChild = null;
        done({ active: false, message: 'Media audio tap stopped.' });
      });
    });
  }

  async stopAudioOnlyCapture(): Promise<void> {
    if (this.audioOnlyStopping) return this.audioOnlyStopping;
    const child = this.audioOnlyChild;
    if (!child) return;
    this.audioOnlyStopping = new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      const done = () => {
        clearTimeout(kill);
        if (this.audioOnlyChild === child) this.audioOnlyChild = null;
        resolve();
      };
      child.once('close', done);
      child.once('error', done);
      child.stdin.on('error', () => {});
      child.stdin.end('stop\n');
    });
    try {
      await this.audioOnlyStopping;
    } finally {
      this.audioOnlyStopping = null;
    }
  }

  async stopCallCapture(): Promise<void> {
    this.callEpoch += 1;
    await this.stopAudioOnlyCapture();
    if (this.callStopping) return this.callStopping;
    const child = this.callChild;
    if (!child) {
      if (this.callState.active || this.callState.busy || this.callState.statistics || this.callState.paused)
        this.publishCall({ active: false, busy: false, paused: false, endedReason: undefined, statistics: undefined });
      return;
    }
    this.publishCall({ busy: true });
    this.callStopping = new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
      const done = () => {
        clearTimeout(kill);
        resolve();
      };
      child.once('close', done);
      child.once('error', done);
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
