import { CALL_PROTOCOL_VERSION } from './protocol.ts';
import WebSocket from 'ws';
import { Agent as HttpsAgent } from 'node:https';
import type { Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import {
  encodeClientMessage,
  MAX_MESSAGE_BYTES,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage,
} from './protocol.ts';
import type { NetworkStatus } from './calling-state.ts';
export type { NetworkStatus } from './calling-state.ts';
export type TunnelSocketFactory = (
  hostname: string,
  port: number,
) => Promise<Socket>;

const FATAL_CERT_ERROR =
  /^(?:DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_ALTNAME_INVALID|HOSTNAME_MISMATCH|CERT_REJECTED|CERT_UNTRUSTED|CERT_REVOKED)$/;

export class SignalingClient {
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private wakeProbe: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private paused = false;
  private fatal = false;
  private attempts = 0;
  private fastReconnect = false;
  private lastState: NetworkStatus['state'] | null = null;
  private endpoint: string;
  private parsedUrl: URL;
  private token: string;
  private message: (message: ServerMessage) => void;
  private status: (status: NetworkStatus) => void;
  private tunnelFactory?: TunnelSocketFactory;
  private cachedAgent?: HttpsAgent;
  private generation = 0;

  constructor(
    endpoint: string,
    token: string,
    message: (message: ServerMessage) => void,
    status: (status: NetworkStatus) => void,
    tunnelFactory?: TunnelSocketFactory,
  ) {
    this.endpoint = endpoint;
    this.parsedUrl = new URL(endpoint);
    this.token = token;
    this.message = message;
    this.status = status;
    this.tunnelFactory = tunnelFactory;
  }

  private emitStatus(next: NetworkStatus): void {
    this.lastState = next.state;
    this.status(next);
  }

  setFastReconnect(enabled: boolean): void {
    this.fastReconnect = enabled;
    if (enabled) this.attempts = 0;
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      clearTimeout(this.retry);
      this.retry = undefined;
    } else if (!this.stopped && !this.fatal && !this.socket) {
      this.attempts = 0;
      this.connect();
    }
  }

  reconnectNow(): void {
    if (this.stopped || this.fatal || this.paused) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.attempts = 0;
    const current = this.socket;
    if (current && current.readyState === WebSocket.OPEN) {
      clearTimeout(this.wakeProbe);
      let responded = false;
      const onPong = () => {
        responded = true;
        clearTimeout(this.wakeProbe);
        this.wakeProbe = undefined;
      };
      current.once('pong', onPong);
      try {
        current.ping();
      } catch {
        current.terminate();
        return;
      }
      this.wakeProbe = setTimeout(() => {
        current.removeListener('pong', onPong);
        if (!responded && this.socket === current) current.terminate();
      }, 2500);
      return;
    }
    if (current) {
      current.terminate();
      return;
    }
    this.connect();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.fatal = false;
    this.attempts = 0;
    if (!this.paused) this.connect();
  }

  private agentForConnect(generation: number): HttpsAgent | undefined {
    if (!this.tunnelFactory || this.parsedUrl.protocol !== 'wss:')
      return undefined;
    const factory = this.tunnelFactory;
    const hostname = this.parsedUrl.hostname;
    const port = Number(this.parsedUrl.port || 443);
    if (!this.cachedAgent) {
      this.cachedAgent = new HttpsAgent({ keepAlive: false });
    }
    (
      this.cachedAgent as unknown as {
        createConnection: (
          opts: unknown,
          cb: (err: Error | null, socket?: Socket) => void,
        ) => void;
      }
    ).createConnection = (_opts, cb) => {
      factory(hostname, port)
        .then((raw) => {
          if (this.stopped || this.generation !== generation) {
            raw.destroy();
            cb(new Error('Signaling connection cancelled.'));
            return;
          }
          const secure = tlsConnect({
            socket: raw,
            servername: hostname,
            rejectUnauthorized: true,
          });
          cb(null, secure);
        })
        .catch((err) => {
          cb(
            err instanceof Error ? err : new Error('Tunnel connection failed.'),
          );
        });
    };
    return this.cachedAgent;
  }

  private connect(): void {
    if (this.stopped || this.fatal || this.paused) return;
    const generation = ++this.generation;
    this.emitStatus({
      state: 'connecting',
      message: 'Connecting to your private host…',
    });
    const agent = this.agentForConnect(generation);
    const socket = new WebSocket(this.endpoint, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-ZoomTime-Protocol': String(CALL_PROTOCOL_VERSION),
      },
      perMessageDeflate: false,
      maxPayload: MAX_MESSAGE_BYTES,
      handshakeTimeout: 12_000,
      ...(agent ? { agent } : {}),
    });
    this.socket = socket;
    let missed = 0;
    const fail = (message: string) => {
      if (this.socket !== socket) return;
      this.fatal = true;
      this.emitStatus({ state: 'error', message });
      socket.terminate();
    };
    socket.on('open', () => {
      if (this.stopped || this.socket !== socket) {
        socket.terminate();
        return;
      }
      this.attempts = 0;
      this.send({ v: CALL_PROTOCOL_VERSION, type: 'sync' });
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (this.socket !== socket) {
          clearInterval(this.heartbeat);
          return;
        }
        if (missed >= 2) socket.terminate();
        else {
          missed++;
          socket.ping();
        }
      }, 20_000);
    });
    socket.on('pong', () => {
      if (this.socket === socket) missed = 0;
    });
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      if (this.socket !== socket) return;
      if ((response.statusCode ?? 0) >= 500) {
        socket.terminate();
        return;
      }
      fail(
        response.statusCode === 426
          ? 'Update every group member to the same current ZoomTime version.'
          : response.statusCode === 409
            ? 'This participant is already connected. Close the other instance and retry.'
            : response.statusCode === 401 || response.statusCode === 403
              ? 'Pairing was rejected. Check the invitation or reset and pair again.'
              : 'The private endpoint did not accept WebSockets. Check its Tailscale Serve configuration and invitation endpoint.',
      );
    });
    socket.on('message', (data, binary) => {
      if (this.socket !== socket) return;
      let parsed;
      try {
        if (!binary) parsed = parseServerMessage(JSON.parse(data.toString()));
      } catch {
        /* Reject malformed server data without logging it. */
      }
      if (!parsed) {
        fail(
          'The host sent an incompatible message. Update every group member to the current ZoomTime version.',
        );
        return;
      }
      if (parsed.type === 'state' && this.lastState !== 'online')
        this.emitStatus({
          state: 'online',
          message: 'Private signaling connected',
        });
      this.message(parsed);
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (this.socket !== socket) return;
      if (error.code && FATAL_CERT_ERROR.test(error.code))
        fail(
          'The private host certificate could not be verified. Check its Tailscale HTTPS setup and your clock.',
        );
    });
    socket.on('close', (code) => {
      if (this.socket !== socket) return;
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      clearTimeout(this.wakeProbe);
      this.wakeProbe = undefined;
      this.socket = null;
      if (this.stopped || this.fatal) return;
      if (code === 1008) {
        this.fatal = true;
        this.emitStatus({
          state: 'error',
          message:
            'Pairing or signaling limits were rejected. Check group access and retry.',
        });
        return;
      }
      this.emitStatus({
        state: 'offline',
        message:
          'Host unavailable. Check that the host app and Tailscale are connected.',
      });
      if (this.paused) return;
      const base = this.fastReconnect
        ? 1000
        : Math.min(15_000, 1000 * 2 ** this.attempts++);
      const jitter = this.fastReconnect
        ? 0
        : Math.round(base * (Math.random() * 0.4 - 0.2));
      this.retry = setTimeout(() => this.connect(), Math.max(250, base + jitter));
    });
  }

  send(message: ClientMessage): boolean {
    if (
      this.socket?.readyState !== WebSocket.OPEN ||
      this.socket.bufferedAmount > MAX_MESSAGE_BYTES * 4
    )
      return false;
    const wire = encodeClientMessage(message);
    if (wire === null) return false;
    this.socket.send(wire);
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.lastState = null;
    this.attempts = 0;
    clearTimeout(this.retry);
    this.retry = undefined;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    clearTimeout(this.wakeProbe);
    this.wakeProbe = undefined;
    this.socket?.terminate();
    this.socket = null;
    this.cachedAgent?.destroy();
    this.cachedAgent = undefined;
  }
}
