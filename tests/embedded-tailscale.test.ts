import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  dialViaTunnel,
  EmbeddedTailscale,
  loadOrCreateNodeHostname,
  validTailscaleAuthUrl,
} from '../src/embedded-tailscale.ts';
import {
  validLoopbackTurnUrl,
  type NetworkBackendState,
} from '../src/calling-state.ts';

test('validTailscaleAuthUrl only permits strict Tailscale login HTTPS URLs', () => {
  assert.equal(
    validTailscaleAuthUrl('https://login.tailscale.com/a/abc123_XYZ-9'),
    true,
  );
  for (const bad of [
    '',
    'http://login.tailscale.com/a/abc',
    'https://evil.example.com/a/abc',
    'https://login.tailscale.com/a/abc?redirect=evil',
    'javascript:alert(1)',
    'https://login.tailscale.com/a/abc\n',
    null,
  ]) {
    assert.equal(validTailscaleAuthUrl(bad), false, `must reject ${String(bad)}`);
  }
});

test('validLoopbackTurnUrl strictly allows only loopback UDP TURN URLs', () => {
  assert.equal(validLoopbackTurnUrl('turn:127.0.0.1:49152?transport=udp'), true);
  assert.equal(validLoopbackTurnUrl('turn:127.0.0.1:1?transport=udp'), true);
  assert.equal(validLoopbackTurnUrl('turn:127.0.0.1:65535?transport=udp'), true);
  for (const bad of [
    'turn:127.0.0.1:0?transport=udp',
    'turn:127.0.0.1:65536?transport=udp',
    'turn:127.0.0.1:3478?transport=tcp',
    'turns:127.0.0.1:3478?transport=udp',
    'stun:stun.l.google.com:19302',
    'turn:100.64.0.1:3478?transport=udp',
    'turn:localhost:3478?transport=udp',
    null,
  ]) {
    assert.equal(validLoopbackTurnUrl(bad), false, `must reject ${String(bad)}`);
  }
});

test('loadOrCreateNodeHostname persists a stable private hostname across launches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zoomtime-tsnet-host-'));
  const first = loadOrCreateNodeHostname(dir);
  assert.match(first, /^zoomtime-[0-9a-f]{8}$/);
  assert.equal(loadOrCreateNodeHostname(dir), first);
  assert.equal(statSync(join(dir, 'hostname.txt')).mode & 0o077, 0);
});

test('dialViaTunnel enforces valid tailnet targets, authenticates, and splices bytes', async () => {
  const server = createServer((socket) => {
    let data = '';
    socket.on('data', (chunk) => {
      if (!data.includes('\n')) {
        data += chunk.toString('utf8');
        if (data.includes('\n')) {
          const line = data.split('\n')[0].trim();
          if (line === 'ZOOMTIME-DIAL test-nonce-12345678 host.tail123.ts.net:8443') {
            socket.write('OK\n');
          } else {
            socket.write('ERR\n');
            socket.end();
          }
        }
      } else {
        socket.write(chunk);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await assert.rejects(
      dialViaTunnel(address.port, 'test-nonce-12345678', 'evil.example.com', 8443),
      /Invalid/,
    );
    await assert.rejects(
      dialViaTunnel(address.port, 'test-nonce-12345678', 'host.tail123.ts.net', 443),
      /Invalid/,
    );
    await assert.rejects(
      dialViaTunnel(address.port, 'wrong-nonce', 'host.tail123.ts.net', 8443),
      /reach/,
    );
    const sock = await dialViaTunnel(
      address.port,
      'test-nonce-12345678',
      'host.tail123.ts.net',
      8443,
    );
    const echoed = await new Promise<string>((resolve, reject) => {
      sock.once('data', (buf) => resolve(buf.toString('utf8')));
      sock.once('error', reject);
      sock.write('ping-zoomtime');
    });
    assert.equal(echoed, 'ping-zoomtime');
    sock.destroy();
  } finally {
    server.close();
  }
});

test('EmbeddedTailscale manages sidecar lifecycle, login URLs, loopback TURN creds, and shutdown without argv secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zoomtime-tsnet-mgr-'));
  const fakeBinary = join(dir, 'ZoomTimeNet');
  writeFileSync(fakeBinary, '#!/bin/sh\n', { mode: 0o700 });

  const stdinChunks: string[] = [];
  let spawnArgs: readonly string[] = [];
  let spawnEnv: NodeJS.ProcessEnv | undefined;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  stdin.on('data', (chunk) => stdinChunks.push(chunk.toString('utf8')));

  const emitter = new EventEmitter();
  const fakeChild = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill() {
      this.exitCode = 0;
      emitter.emit('exit', 0, null);
      return true;
    },
  }) as unknown as ChildProcessWithoutNullStreams;

  const states: NetworkBackendState[] = [];
  const manager = new EmbeddedTailscale(
    fakeBinary,
    join(dir, 'state'),
    (state) => states.push(state),
    ((_cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      spawnArgs = args;
      spawnEnv = opts?.env;
      return fakeChild;
    }) as never,
  );

  await manager.start(47831);
  assert.deepEqual(spawnArgs, [], 'Secrets must never be passed via argv');
  assert.equal(
    JSON.stringify(spawnEnv ?? {}).includes('turnPass'),
    false,
    'Secrets must never be passed via env',
  );

  const startPayload = JSON.parse(stdinChunks.join('').trim());
  assert.equal(startPayload.type, 'start');
  assert.ok(startPayload.turnUser.length >= 16);
  assert.ok(startPayload.turnPass.length >= 16);
  assert.ok(startPayload.dialNonce.length >= 16);
  assert.equal(startPayload.hostBackendPort, 47831);

  stdout.write(
    `${JSON.stringify({
      type: 'status',
      state: 'needs-login',
      authUrl: 'https://login.tailscale.com/a/1234567890abcdef',
      message: 'Sign in to Tailscale.',
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(manager.state.status, 'needs-login');
  assert.equal(manager.state.hasAuthUrl, true);
  let openedUrl = '';
  await manager.openAuthUrl(async (url) => {
    openedUrl = url;
  });
  assert.equal(openedUrl, 'https://login.tailscale.com/a/1234567890abcdef');
  assert.deepEqual(manager.getIceConfig(), { mode: 'system' });

  stdout.write(
    `${JSON.stringify({
      type: 'status',
      state: 'running',
      dnsName: 'zoomtime-abcd1234.tail123.ts.net',
      certAvailable: true,
      signalingDialPort: 50123,
      turnPort: 50456,
      hostListening: true,
      message: 'Built-in Tailscale connected.',
    })}\n`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(manager.state.status, 'running');
  assert.equal(
    manager.readyEndpoint,
    'wss://zoomtime-abcd1234.tail123.ts.net:8443/zoomtime',
  );
  const ice = manager.getIceConfig();
  assert.equal(ice.mode, 'embedded');
  assert.equal(ice.turn?.url, 'turn:127.0.0.1:50456?transport=udp');
  assert.equal(ice.turn?.username, startPayload.turnUser);
  assert.equal(ice.turn?.credential, startPayload.turnPass);

  const stopPromise = manager.stop();
  setTimeout(() => {
    (fakeChild as unknown as { exitCode: number }).exitCode = 0;
    fakeChild.emit('exit', 0, null);
  }, 10);
  await stopPromise;
  assert.equal(manager.running, false);
  assert.deepEqual(manager.getIceConfig(), { mode: 'system' });
});
