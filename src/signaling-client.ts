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
export class SignalingClient {
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private stopped = true;
  private fatal = false;
  private attempts = 0;
  private fastReconnect = false;
  private lastState: NetworkStatus['state'] | null = null;
  private endpoint: string;
  private token: string;
  private message: (message: ServerMessage) => void;
  private status: (status: NetworkStatus) => void;
  private tunnelFactory?: TunnelSocketFactory;
  constructor(
    endpoint: string,
    token: string,
    message: (message: ServerMessage) => void,
    status: (status: NetworkStatus) => void,
    tunnelFactory?: TunnelSocketFactory,
  ) {
    this.endpoint = endpoint;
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
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.fatal = false;
    this.attempts = 0;
    this.connect();
  }
  private connect(): void {
    if (this.stopped || this.fatal) return;
    this.emitStatus({
      state: 'connecting',
      message: 'Connecting to your private host…',
    });
    const parsedUrl = new URL(this.endpoint);
    const agent =
      this.tunnelFactory && parsedUrl.protocol === 'wss:'
        ? (() => {
            const factory = this.tunnelFactory!;
            const hostname = parsedUrl.hostname;
            const port = Number(parsedUrl.port || 443);
            const custom = new HttpsAgent({ keepAlive: false });
            (
              custom as unknown as {
                createConnection: (
                  opts: unknown,
                  cb: (err: Error | null, socket?: Socket) => void,
                ) => void;
              }
            ).createConnection = (_opts, cb) => {
              factory(hostname, port)
                .then((raw) => {
                  const secure = tlsConnect({
                    socket: raw,
                    servername: hostname,
                    rejectUnauthorized: true,
                  });
                  cb(null, secure);
                })
                .catch((err) => {
                  cb(
                    err instanceof Error
                      ? err
                      : new Error('Tunnel connection failed.'),
                  );
                });
            };
            return custom;
          })()
        : undefined;
    const socket = new WebSocket(this.endpoint, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-ZoomTime-Protocol': String(CALL_PROTOCOL_VERSION),
      },
      perMessageDeflate: false,
      maxPayload: MAX_MESSAGE_BYTES,
      handshakeTimeout: 8000,
      ...(agent ? { agent } : {}),
    });
    this.socket = socket;
    let missed = 0;
    const fail = (message: string) => {
      this.fatal = true;
      this.emitStatus({ state: 'error', message });
      socket.terminate();
    };
    socket.on('open', () => {
      if (this.stopped) {
        socket.terminate();
        return;
      }
      this.attempts = 0;
      this.send({ v: CALL_PROTOCOL_VERSION, type: 'sync' });
      this.heartbeat = setInterval(() => {
        if (missed >= 2) socket.terminate();
        else {
          missed++;
          socket.ping();
        }
      }, 20_000);
    });
    socket.on('pong', () => {
      missed = 0;
    });
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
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
      if (error.code && /CERT|TLS|SSL|UNABLE_TO_VERIFY/.test(error.code))
        fail(
          'The private host certificate could not be verified. Check its Tailscale HTTPS setup and your clock.',
        );
    });
    socket.on('close', (code) => {
      if (this.socket !== socket) return;
      clearInterval(this.heartbeat);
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
      const delayMs = this.fastReconnect
        ? 1000
        : Math.min(15_000, 1000 * 2 ** this.attempts++);
      this.retry = setTimeout(() => this.connect(), delayMs);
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
    this.lastState = null;
    this.attempts = 0;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    this.socket?.terminate();
    this.socket = null;
  }
}
