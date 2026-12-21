import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { writeAtomicFile } from './atomic-store.ts';
import type {
  LoopbackIceConfig,
  NetworkBackendState,
  NetworkBackendStatus,
} from './calling-state.ts';
import { approvedEndpoint } from './protocol.ts';

const VALID_AUTH_URL =
  /^https:\/\/login\.tailscale\.com\/[A-Za-z0-9/_.~-]{1,256}$/;
const VALID_HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VALID_DNS_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/;
const HELPER_STATUSES = new Set<NetworkBackendStatus>([
  'starting',
  'needs-login',
  'running',
  'stopped',
  'error',
]);
const SETTLED_STATUSES = new Set<NetworkBackendStatus>([
  'running',
  'needs-login',
  'stopped',
  'error',
]);
const validPort = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= 65535;

export function validTailscaleAuthUrl(value: unknown): value is string {
  return typeof value === 'string' && VALID_AUTH_URL.test(value);
}

export function loadOrCreateNodeHostname(stateDir: string): string {
  const file = join(stateDir, 'hostname.txt');
  if (existsSync(file)) {
    const existing = readFileSync(file, 'utf8').trim().toLowerCase();
    if (VALID_HOSTNAME.test(existing)) return existing;
  }
  const generated = `zoomtime-${randomBytes(4).toString('hex')}`;
  writeAtomicFile(file, `${generated}\n`);
  return generated;
}

export function dialViaTunnel(
  tunnelPort: number,
  dialNonce: string,
  targetHost: string,
  targetPort: number,
  timeoutMs = 10_000,
): Promise<Socket> {
  if (
    !validPort(tunnelPort) ||
    !VALID_DNS_NAME.test(targetHost) ||
    targetPort !== 8443
  )
    return Promise.reject(
      new Error('Invalid embedded Tailscale signaling target.'),
    );
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: tunnelPort });
    let settled = false;
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(
      () => fail(new Error('Embedded Tailscale signaling connection timed out.')),
      timeoutMs,
    );
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };
    const onError = (err: Error) => fail(err);
    const onClose = () =>
      fail(new Error('Embedded Tailscale signaling tunnel closed early.'));
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) {
        if (buffer.length > 64)
          fail(new Error('Unexpected response from embedded Tailscale tunnel.'));
        return;
      }
      if (newline > 64) {
        fail(new Error('Unexpected response from embedded Tailscale tunnel.'));
        return;
      }
      const line = buffer.subarray(0, newline).toString('utf8').trim();
      const remainder = buffer.subarray(newline + 1);
      if (line !== 'OK') {
        fail(new Error('Embedded Tailscale could not reach the private host.'));
        return;
      }
      settled = true;
      cleanup();
      if (remainder.length > 0) socket.unshift(remainder);
      resolve(socket);
    };
    socket.setNoDelay(true);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('data', onData);
    socket.once('connect', () => {
      socket.write(
        `ZOOMTIME-DIAL ${dialNonce} ${targetHost}:${targetPort}\n`,
        'utf8',
      );
    });
  });
}

interface RawHelperEvent {
  type?: unknown;
  state?: unknown;
  authUrl?: unknown;
  dnsName?: unknown;
  certAvailable?: unknown;
  signalingDialPort?: unknown;
  turnPort?: unknown;
  hostListening?: unknown;
  message?: unknown;
}

const emptyState = (
  status: NetworkBackendStatus,
  message: string,
  mode: NetworkBackendState['mode'] = 'embedded',
): NetworkBackendState => ({
  mode,
  status,
  dnsName: null,
  certAvailable: false,
  hasAuthUrl: false,
  hostListening: false,
  message,
});

export class EmbeddedTailscale {
  state: NetworkBackendState = emptyState(
    'disabled',
    'Built-in Tailscale is off.',
  );

  private child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private stopping: Promise<void> | null = null;
  private turnUser = '';
  private turnPass = '';
  private dialNonce = '';
  private authUrl: string | null = null;
  private signalingDialPort = 0;
  private turnPort = 0;
  private waiters: {
    resolve: (state: NetworkBackendState) => void;
    reject: (error: Error) => void;
    predicate: (state: NetworkBackendState) => boolean;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];

  private binary: string;
  private stateDir: string;
  private changed: (state: NetworkBackendState) => void;
  private spawnFn: typeof spawn;

  constructor(
    binary: string,
    stateDir: string,
    changed: (state: NetworkBackendState) => void,
    spawnFn: typeof spawn = spawn,
  ) {
    this.binary = binary;
    this.stateDir = stateDir;
    this.changed = changed;
    this.spawnFn = spawnFn;
  }

  get running(): boolean {
    return this.child !== null;
  }

  get busy(): boolean {
    return this.child !== null || this.stopping !== null;
  }

  get readyEndpoint(): string | null {
    if (this.state.status !== 'running' || !this.state.dnsName) return null;
    return approvedEndpoint(`wss://${this.state.dnsName}:8443/zoomtime`);
  }

  getIceConfig(): LoopbackIceConfig {
    if (
      this.state.mode === 'embedded' &&
      this.state.status === 'running' &&
      validPort(this.turnPort) &&
      this.turnUser &&
      this.turnPass
    ) {
      return {
        mode: 'embedded',
        turn: {
          url: `turn:127.0.0.1:${this.turnPort}?transport=udp`,
          username: this.turnUser,
          credential: this.turnPass,
        },
      };
    }
    return { mode: 'system' };
  }

  private clearEndpoints(): void {
    this.authUrl = null;
    this.signalingDialPort = 0;
    this.turnPort = 0;
  }

  setSystemMode(): void {
    this.clearEndpoints();
    this.publish(emptyState('disabled', 'Using the system Tailscale app.', 'system'));
  }

  async start(hostBackendPort = 0): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.child) {
      if (hostBackendPort > 0) this.enableHostListener(hostBackendPort);
      return;
    }
    if (!existsSync(this.binary)) {
      this.publish(
        emptyState(
          'error',
          'Built-in Tailscale helper is missing. Run npm run build:net or reinstall ZoomTime.',
        ),
      );
      return;
    }

    const hostname = loadOrCreateNodeHostname(this.stateDir);
    this.turnUser = randomBytes(24).toString('base64url');
    this.turnPass = randomBytes(24).toString('base64url');
    this.dialNonce = randomBytes(24).toString('base64url');
    this.clearEndpoints();
    this.publish(emptyState('starting', 'Starting built-in Tailscale…'));

    const child = this.spawnFn(this.binary, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '',
      },
    });
    this.child = child;
    child.stdin.on('error', () => {});

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (this.child === child) this.handleLine(line);
    });

    child.on('error', () => {
      if (this.child !== child) return;
      this.child = null;
      this.clearEndpoints();
      this.publish(emptyState('error', 'Built-in Tailscale helper failed to launch.'));
    });

    child.on('exit', () => {
      rl.close();
      if (this.child !== child) return;
      this.child = null;
      this.clearEndpoints();
      if (this.state.mode === 'embedded' && this.state.status !== 'disabled') {
        this.publish(emptyState('stopped', 'Built-in Tailscale stopped.'));
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        type: 'start',
        stateDir: this.stateDir,
        hostname,
        turnUser: this.turnUser,
        turnPass: this.turnPass,
        dialNonce: this.dialNonce,
        hostBackendPort,
      })}\n`,
      'utf8',
    );
  }

  enableHostListener(port: number): void {
    this.sendCommand({ type: 'enable-host-listener', port });
  }

  disableHostListener(): void {
    this.sendCommand({ type: 'disable-host-listener' });
  }

  wake(): void {
    this.sendCommand({ type: 'wake' });
  }

  async openAuthUrl(openExternal: (url: string) => Promise<void>): Promise<void> {
    if (!this.authUrl || !validTailscaleAuthUrl(this.authUrl))
      throw new Error(
        'No Tailscale sign-in link is ready yet. Wait a moment and retry.',
      );
    await openExternal(this.authUrl);
  }

  async logout(): Promise<void> {
    if (!this.child) return;
    this.sendCommand({ type: 'logout' });
    await this.waitFor(
      (s) => s.status === 'needs-login' || s.status === 'stopped',
      12_000,
    ).catch(() => {});
  }

  waitUntilSettled(timeoutMs = 20_000): Promise<NetworkBackendState> {
    if (SETTLED_STATUSES.has(this.state.status))
      return Promise.resolve(this.state);
    return this.waitFor((s) => SETTLED_STATUSES.has(s.status), timeoutMs);
  }

  createSignalingSocket(hostname: string, port: number): Promise<Socket> {
    if (this.state.status !== 'running' || this.signalingDialPort <= 0)
      return Promise.reject(new Error('Built-in Tailscale is still connecting.'));
    return dialViaTunnel(this.signalingDialPort, this.dialNonce, hostname, port);
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child) return;
    this.stopping = (async () => {
      this.child = null;
      this.clearEndpoints();
      try {
        if (!child.stdin.destroyed) {
          child.stdin.write(`${JSON.stringify({ type: 'stop' })}\n`, 'utf8');
          child.stdin.end();
        }
      } catch {
        /* Pipe may already be closed. */
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* Already exited. */
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
      this.flushWaiters(new Error('Built-in Tailscale stopped.'));
    })().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private sendCommand(command: Record<string, unknown>): void {
    const child = this.child;
    if (!child || child.stdin.destroyed) return;
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`, 'utf8');
    } catch {
      /* Child is shutting down. */
    }
  }

  private handleLine(line: string): void {
    let parsed: RawHelperEvent;
    try {
      parsed = JSON.parse(line) as RawHelperEvent;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || parsed.type !== 'status') return;
    const status = parsed.state as NetworkBackendStatus;
    if (!HELPER_STATUSES.has(status)) return;

    const authUrl = validTailscaleAuthUrl(parsed.authUrl) ? parsed.authUrl : null;
    if (authUrl) this.authUrl = authUrl;
    else if (status === 'running' || status === 'stopped') this.authUrl = null;

    const dnsName =
      typeof parsed.dnsName === 'string' && VALID_DNS_NAME.test(parsed.dnsName)
        ? parsed.dnsName
        : this.state.dnsName;

    if (validPort(parsed.signalingDialPort))
      this.signalingDialPort = parsed.signalingDialPort;
    else if (status !== 'running') this.signalingDialPort = 0;

    if (validPort(parsed.turnPort)) this.turnPort = parsed.turnPort;
    else if (status !== 'running') this.turnPort = 0;

    const message =
      typeof parsed.message === 'string' && parsed.message.trim().length > 0
        ? parsed.message.trim().slice(0, 200)
        : this.state.message;

    this.publish({
      mode: 'embedded',
      status,
      dnsName: status === 'needs-login' ? null : dnsName,
      certAvailable: parsed.certAvailable === true,
      hasAuthUrl: this.authUrl !== null,
      hostListening: parsed.hostListening === true,
      message,
    });
  }

  private waitFor(
    predicate: (state: NetworkBackendState) => boolean,
    timeoutMs: number,
  ): Promise<NetworkBackendState> {
    return new Promise<NetworkBackendState>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        predicate,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== entry);
          reject(
            new Error(
              'Built-in Tailscale timed out. Check your internet connection and retry.',
            ),
          );
        }, timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  private flushWaiters(error?: Error): void {
    const remaining: typeof this.waiters = [];
    for (const waiter of this.waiters) {
      if (error) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      } else if (waiter.predicate(this.state)) {
        clearTimeout(waiter.timer);
        waiter.resolve(this.state);
      } else {
        remaining.push(waiter);
      }
    }
    this.waiters = remaining;
  }

  private publish(patch: Partial<NetworkBackendState>): void {
    this.state = { ...this.state, ...patch };
    this.changed(structuredClone(this.state));
    this.flushWaiters();
  }
}
