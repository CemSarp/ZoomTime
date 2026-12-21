import { Coordinator } from './coordinator.ts';
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  CALL_PROTOCOL_VERSION,
  MAX_MESSAGE_BYTES,
  parseClientMessage,
  validToken,
  type ClientMessage,
  type ServerMessage,
} from './protocol.ts';
import { validateHost, type HostPairing } from './pairing.ts';

export async function startSignaling(pairing: HostPairing, port = 47831) {
  if (!validateHost(pairing)) throw new Error('Invalid host credentials');
  let current = structuredClone(pairing);
  let clock: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const schedule = () => {
    clearTimeout(clock);
    clock = undefined;
    if (closed) return;
    const deadline = coordinator.nextDeadline();
    if (deadline === null) return;
    clock = setTimeout(
      () => {
        clock = undefined;
        if (!closed) coordinator.tick(Date.now());
      },
      Math.max(0, Math.min(deadline - Date.now(), 2_147_483_647)),
    );
  };
  const coordinator = new Coordinator(
    current.groupId,
    current.hostId,
    current.members,
    schedule,
  );
  const traffic = new Map<string, Map<string, number[]>>();
  const authenticated = new Map<WebSocket, string>();
  const socketByMember = new Map<string, WebSocket>();
  const probing = new Set<string>();
  const server = createServer(
    { maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
    (_request, response) => {
      response.writeHead(404);
      response.end();
    },
  );
  server.maxConnections = 16;
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    const reject = (status: number) => {
      if (!socket.destroyed) {
        socket.end(
          `HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
      }
    };
    if (request.url !== '/zoomtime') {
      reject(404);
      return;
    }
    if (request.headers.origin) {
      reject(403);
      return;
    }
    if (
      request.headers['x-zoomtime-protocol'] !== String(CALL_PROTOCOL_VERSION)
    ) {
      reject(426);
      return;
    }
    const credential = request.headers.authorization?.match(
      /^Bearer ([A-Za-z0-9_-]{43})$/,
    )?.[1];
    if (!validToken(credential)) {
      reject(401);
      return;
    }
    const bytes = Buffer.from(credential, 'base64url');
    let id: string | null = null;
    for (const member of current.members)
      if (timingSafeEqual(bytes, Buffer.from(member.token, 'base64url')))
        id = member.id;
    if (!id) {
      reject(401);
      return;
    }
    const participantId = id;
    const finishUpgrade = () => {
      if (closed || socket.destroyed) return;
      if (coordinator.isOnline(participantId)) {
        reject(409);
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => {
        ws.on('error', () => {});
        let missed = 0;
        const attached = coordinator.attach(
          participantId,
          (message) => {
            if (ws.readyState !== WebSocket.OPEN) return;
            if (ws.bufferedAmount > MAX_MESSAGE_BYTES * 4) {
              ws.terminate();
              return;
            }
            ws.send(JSON.stringify(message));
          },
          Date.now(),
        );
        if (!attached) {
          ws.close(1008);
          return;
        }
        authenticated.set(ws, participantId);
        socketByMember.set(participantId, ws);
        ws.on('pong', () => {
          missed = 0;
        });
        ws.on('message', (data, binary) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (binary) {
            ws.close(1003);
            return;
          }
          let message;
          try {
            message = parseClientMessage(JSON.parse(data.toString()));
          } catch {
            /* Never log raw signaling. */
          }
          if (!message) {
            ws.close(1008);
            return;
          }
          const now = Date.now();
          const buckets =
            traffic.get(participantId) ?? new Map<string, number[]>();
          traffic.set(participantId, buckets);
          const cutoff = now - 10_000;
          let total = 0;
          for (const [key, times] of buckets) {
            let keep = 0;
            while (keep < times.length && times[keep] <= cutoff) keep++;
            if (keep >= times.length) buckets.delete(key);
            else {
              if (keep > 0) times.splice(0, keep);
              total += times.length;
            }
          }
          // Unknown pair IDs consume control budget; they cannot allocate unbounded buckets.
          const key =
            'pairId' in message &&
            coordinator.isPairMember(participantId, message.pairId)
              ? message.pairId
              : 'control';
          const times = buckets.get(key) ?? [];
          if (times.length >= 100 || total >= 500) {
            ws.close(1008);
            return;
          }
          times.push(now);
          buckets.set(key, times);
          coordinator.receive(participantId, message, now);
        });
        const heartbeat = setInterval(() => {
          if (missed >= 2) ws.terminate();
          else {
            missed++;
            ws.ping();
          }
        }, 20_000);
        ws.once('close', () => {
          clearInterval(heartbeat);
          authenticated.delete(ws);
          if (socketByMember.get(participantId) === ws) {
            socketByMember.delete(participantId);
            coordinator.detach(participantId, Date.now());
          }
        });
      });
    };
    if (coordinator.isOnline(participantId)) {
      const existing = socketByMember.get(participantId);
      if (
        !existing ||
        existing.readyState !== WebSocket.OPEN ||
        probing.has(participantId)
      ) {
        reject(409);
        return;
      }
      // Probe existing socket so a guest reconnecting after sleep/Wi-Fi roam evicts
      // only a dead zombie socket while live duplicate clients still receive 409.
      probing.add(participantId);
      let settled = false;
      const done = (alive: boolean) => {
        if (settled) return;
        settled = true;
        probing.delete(participantId);
        clearTimeout(timer);
        existing.removeListener('pong', onPong);
        existing.removeListener('close', onClose);
        if (alive) {
          reject(409);
          return;
        }
        if (existing.readyState === WebSocket.OPEN) existing.terminate();
        coordinator.detach(participantId, Date.now());
        if (socketByMember.get(participantId) === existing) {
          socketByMember.delete(participantId);
        }
        finishUpgrade();
      };
      const onPong = () => done(true);
      const onClose = () => done(false);
      const timer = setTimeout(() => done(false), 1500);
      existing.once('pong', onPong);
      existing.once('close', onClose);
      try {
        existing.ping();
      } catch {
        done(false);
      }
      return;
    }
    finishUpgrade();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Host did not bind loopback');
  schedule();
  server.on('error', () => coordinator.end('failed'));
  let closing: Promise<void> | null = null;
  let localHostActive = false;
  return {
    port: address.port,
    coordinator,
    attachHost(receive: (message: ServerMessage) => void) {
      if (closed || localHostActive) return null;
      const hostId = current.hostId;
      let active = true;
      const attached = coordinator.attach(
        hostId,
        (message) => {
          if (!active || closed) return;
          const copy = structuredClone(message);
          queueMicrotask(() => {
            if (active && !closed) receive(copy);
          });
        },
        Date.now(),
      );
      if (!attached) return null;
      localHostActive = true;
      return {
        send(message: ClientMessage): boolean {
          if (!active || closed) return false;
          coordinator.receive(hostId, message, Date.now());
          return true;
        },
        stop(): void {
          if (!active) return;
          active = false;
          localHostActive = false;
          coordinator.detach(hostId, Date.now());
        },
      };
    },
    updatePairing(next: HostPairing): void {
      if (
        !validateHost(next) ||
        next.groupId !== current.groupId ||
        next.hostId !== current.hostId ||
        next.endpoint !== current.endpoint
      )
        throw new Error('Invalid group update');
      current = structuredClone(next);
      coordinator.updateMembers(current.members, Date.now());
      for (const [socket, memberId] of authenticated)
        if (!current.members.some((m) => m.id === memberId)) socket.close(1008);
      for (const memberId of traffic.keys())
        if (!current.members.some((m) => m.id === memberId))
          traffic.delete(memberId);
    },
    close: () =>
      (closing ??= (async () => {
        closed = true;
        clearTimeout(clock);
        clock = undefined;
        coordinator.end('peer-left');
        for (const client of sockets.clients) client.terminate();
        sockets.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      })()),
  };
}
