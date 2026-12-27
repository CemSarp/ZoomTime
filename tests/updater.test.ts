import assert from 'node:assert/strict';
import { execFile as execute, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import {
  nativeApplication,
  NativeUpdates,
  type NativeSession,
} from '../src/updater/controller.ts';
import {
  allowedDownloadUrl,
  compareVersions,
  fetchReleases,
  fetchUpdateBytes,
  parseDeltaManifest,
  parseNativeFeed,
  releaseDeltaManifest,
  releaseFeed,
  saveUpdate,
  selectNativeRelease,
  selectUpdate,
  startNativeBroker,
  type UpdateAsset,
} from '../src/updater/feed.ts';
import {
  extractApplication,
  loadSigningPolicy,
  NET_HELPER_ID,
  normalizeBundlePermissions,
  parseSigningPolicy,
  signingRequirement,
  skipNonCodeSigning,
  validateApplication,
  verifyPinnedData,
} from '../src/updater/verify.ts';

const exec = promisify(execute);
const BASE_V5 = 'https://github.com/CemSarp/ZoomTime/releases/download/v0.5.1/';
const ghAsset = (version: string, arch = 'arm64') => ({
  name: `ZoomTime-darwin-${arch}-${version}.zip`,
  browser_download_url: `https://github.com/CemSarp/ZoomTime/releases/download/v${version}/ZoomTime-darwin-${arch}-${version}.zip`,
  digest: 'sha256:' + 'a'.repeat(64),
  size: 130_000_000,
  state: 'uploaded',
});
const ghRelease = (version: string, extra: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: true,
  assets: [ghAsset(version), ghAsset(version, 'x64')],
  ...extra,
});
const v5Asset = (name: string, size = 12) => ({
  name,
  browser_download_url: BASE_V5 + name,
  digest: 'sha256:' + 'a'.repeat(64),
  size,
  state: 'uploaded',
});
const v5Metadata = () => [
  {
    draft: false,
    prerelease: true,
    tag_name: 'v0.5.1',
    assets: [
      v5Asset('ZoomTime-darwin-arm64-0.5.1.zip'),
      v5Asset('ZoomTime-native-arm64-0.5.1.json'),
      v5Asset('ZoomTime-native-arm64-0.5.1.json.sig'),
      v5Asset('ZoomTime-darwin-arm64-0.5.0-to-0.5.1.delta'),
    ],
  },
];
const v5Feed = () => ({
  currentRelease: '0.5.1',
  releases: [
    {
      version: '0.5.1',
      updateTo: {
        version: '0.5.1',
        url: BASE_V5 + 'ZoomTime-darwin-arm64-0.5.1.zip',
        name: 'ZoomTime 0.5.1',
        notes: 'test',
        pub_date: '2026-10-18T12:00:00Z',
        sha256: 'a'.repeat(64),
        size: 12,
        delta: {
          from_version: '0.5.0',
          url: BASE_V5 + 'ZoomTime-darwin-arm64-0.5.0-to-0.5.1.delta',
          sha256: 'a'.repeat(64),
          size: 12,
        },
      },
    },
  ],
});

async function makeZip(
  entries: { name: string; text?: string; mode?: number }[],
): Promise<{ file: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'zoomtime-install-test-')),
    chunks: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name),
      data = Buffer.from(entry.text ?? ''),
      header = Buffer.alloc(30),
      index = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    index.writeUInt32LE(0x02014b50);
    index.writeUInt16LE(0x314, 4);
    index.writeUInt16LE(20, 6);
    index.writeUInt32LE(crc32(data), 16);
    index.writeUInt32LE(data.length, 20);
    index.writeUInt32LE(data.length, 24);
    index.writeUInt16LE(name.length, 28);
    index.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    index.writeUInt32LE(offset, 42);
    chunks.push(header, name, data);
    central.push(index, name);
    offset += header.length + name.length + data.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const file = join(root, 'test.zip');
  await writeFile(file, Buffer.concat([...chunks, directory, end]));
  return { file, root };
}

class Driver extends EventEmitter {
  checks = 0;
  restarts = 0;
  url = '';
  setFeedURL(options: { url: string }) {
    this.url = options.url;
  }
  checkForUpdates() {
    this.checks++;
  }
  quitAndInstall() {
    this.restarts++;
  }
}

test('release signing requires a pinned certificate, stable identifiers and no ad-hoc fallback', () => {
  const policy = {
    schema: 1,
    certificateSha1: 'a'.repeat(40),
    certificateSha256: 'b'.repeat(64),
    appId: 'com.cemsarp.zoomtime',
    helperId: 'com.cemsarp.zoomtime.capture',
  } as const;
  assert.deepEqual(parseSigningPolicy(policy), policy);
  assert.match(
    signingRequirement(policy, policy.appId),
    /certificate leaf = H"a{40}"/,
  );
  assert.match(
    signingRequirement(policy, NET_HELPER_ID),
    /identifier "com\.cemsarp\.zoomtime\.net"/,
  );
  for (const value of [
    null,
    { ...policy, certificateSha1: '-' },
    { ...policy, certificateSha256: '' },
    { ...policy, appId: 'evil.app' },
    { ...policy, helperId: policy.appId },
    { ...policy, extra: true },
  ])
    assert.throws(() => parseSigningPolicy(value));
  assert.throws(() => signingRequirement(policy, 'arbitrary.app'));
});

test('bundle permissions match native delta normalization without following links', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zoomtime-mode-')),
    app = join(root, 'App.app'),
    outside = join(root, 'outside');
  await mkdir(app);
  await writeFile(outside, 'outside');
  await chmod(outside, 0o666);
  await writeFile(join(app, 'file'), 'inside');
  await chmod(join(app, 'file'), 0o666);
  await symlink(outside, join(app, 'link'));
  normalizeBundlePermissions(app);
  assert.equal((await stat(join(app, 'file'))).mode & 0o022, 0);
  assert.equal((await stat(outside)).mode & 0o022, 0o022);
});

test('sign executable code and seal binary resources without creating resource code-signing xattrs', () => {
  const root = mkdtempSync(join(tmpdir(), 'zoomtime-sign-kinds-'));
  mkdirSync(join(root, 'Fixture.framework'));
  writeFileSync(join(root, 'resource.pak'), Buffer.from([0, 1, 2, 3, 0]));
  writeFileSync(join(root, 'executable'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0]));
  assert.equal(skipNonCodeSigning(join(root, 'resource.pak')), true);
  assert.equal(skipNonCodeSigning(join(root, 'executable')), false);
  assert.equal(skipNonCodeSigning(join(root, 'Fixture.framework')), false);
  assert.equal(
    skipNonCodeSigning('/tmp/ZoomTime.app/Contents/Resources/ZoomTimeNet'),
    true,
  );
});

test('detached feed signatures bind exact bytes to the persistent publisher certificate', async () => {
  const policy = loadSigningPolicy('build/signing-policy.json'),
    file = 'tests/fixtures/native-feed-signed.json',
    signature = file + '.sig';
  await verifyPinnedData(file, signature, policy);
  const changed = join(
    mkdtempSync(join(tmpdir(), 'zoomtime-feed-signature-')),
    'changed.json',
  );
  writeFileSync(changed, '{"test":"another target or delta hash"}');
  await assert.rejects(verifyPinnedData(changed, signature, policy));
  await assert.rejects(
    verifyPinnedData(file, signature, { ...policy, certificateSha1: 'a'.repeat(40) }),
  );
});

test('extraction preserves internal framework links and rejects unsafe ZIP entries', async () => {
  const safe = await makeZip([
    { name: 'ZoomTime.app/Contents/data', text: 'new' },
    { name: 'ZoomTime.app/Contents/link', text: 'data', mode: 0o120777 },
  ]);
  const app = await extractApplication(safe.file, join(safe.root, 'out'));
  assert.equal(await readFile(join(app, 'Contents/link'), 'utf8'), 'new');
  assert.equal((await lstat(join(app, 'Contents/link'))).isSymbolicLink(), true);
  for (const entries of [
    [{ name: '../outside', text: 'bad' }],
    [{ name: '/tmp/outside' }],
    [{ name: 'Other.app/file' }],
    [{ name: 'ZoomTime.app/Contents/link', text: '../../../outside', mode: 0o120777 }],
    [
      { name: 'ZoomTime.app/link', text: 'Contents', mode: 0o120777 },
      { name: 'ZoomTime.app/link/child' },
    ],
    [{ name: 'ZoomTime.app/A' }, { name: 'ZoomTime.app/a' }],
    [{ name: 'ZoomTime.app/fifo', mode: 0o010600 }],
  ]) {
    const zip = await makeZip(entries);
    await assert.rejects(extractApplication(zip.file, join(zip.root, 'out')));
  }
});

test('extraction rejects oversized entry counts and expanded sizes before writing', async () => {
  const countZip = await makeZip([{ name: 'ZoomTime.app/file' }]),
    countData = await readFile(countZip.file);
  countData.writeUInt16LE(20001, countData.length - 14);
  countData.writeUInt16LE(20001, countData.length - 12);
  await writeFile(countZip.file, countData);
  await assert.rejects(
    extractApplication(countZip.file, join(countZip.root, 'out')),
    /excessive/,
  );

  const sizeZip = await makeZip([{ name: 'ZoomTime.app/file' }]),
    sizeData = await readFile(sizeZip.file),
    central = sizeData.readUInt32LE(sizeData.length - 6);
  sizeData.writeUInt16LE(8, 8);
  sizeData.writeUInt32LE(2 * 1024 ** 3 + 1, 22);
  sizeData.writeUInt16LE(8, central + 10);
  sizeData.writeUInt32LE(2 * 1024 ** 3 + 1, central + 24);
  await writeFile(sizeZip.file, sizeData);
  await assert.rejects(
    extractApplication(sizeZip.file, join(sizeZip.root, 'out')),
    /excessive/,
  );
});

test('validateApplication checks signed bundle metadata, architecture and tampering', { skip: process.platform !== 'darwin' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'zoomtime-validate-'))),
    candidate = join(root, 'ZoomTime.app');
  await writeFile(join(root, 'fixture.c'), 'int main(void){return 0;}');
  await mkdir(join(candidate, 'Contents/MacOS'), { recursive: true });
  await exec('/usr/bin/clang', [
    '-mmacosx-version-min=14.0',
    join(root, 'fixture.c'),
    '-o',
    join(candidate, 'Contents/MacOS/ZoomTime'),
  ]);
  await writeFile(
    join(candidate, 'Contents/Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.cemsarp.zoomtime</string><key>CFBundleExecutable</key><string>ZoomTime</string><key>CFBundleShortVersionString</key><string>0.10.1</string><key>LSMinimumSystemVersion</key><string>14.0</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
  );
  await exec('/usr/bin/codesign', ['--force', '--sign', '-', candidate]);
  await validateApplication(candidate, '0.10.1', process.arch);
  await assert.rejects(validateApplication(candidate, '9.9.9', process.arch));
  await assert.rejects(
    validateApplication(candidate, '0.10.1', process.arch === 'arm64' ? 'x64' : 'arm64'),
  );
  await writeFile(join(candidate, 'Contents/MacOS/ZoomTime'), 'tampered');
  await assert.rejects(validateApplication(candidate, '0.10.1', process.arch));
});

test('numeric versions, release selection, Intel deprecation and untrusted metadata guards', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('0.3.1', '0.3.1'), 0);
  assert.equal(compareVersions('0.2.0', '0.3.1'), -1);
  assert.throws(() => compareVersions('0.3.bad', '0.3.1'));
  assert.equal(selectUpdate([ghRelease('0.2.0')], '0.3.1', 'arm64').available, false);
  const selected = selectUpdate(
    [ghRelease('0.9.0'), ghRelease('0.10.0'), ghRelease('9.0.0', { draft: true })],
    '0.3.1',
    'arm64',
  );
  assert.equal(selected.available, true);
  assert.equal(selected.release?.version, '0.10.0');
  assert.equal(selectUpdate([ghRelease('0.10.0')], '0.10.0', 'arm64').available, false);
  assert.throws(() => selectUpdate([ghRelease('0.4.0')], '0.3.4', 'x64'), /Apple Silicon/);
  for (const overrides of [
    { browser_download_url: 'https://evil.example/app.zip' },
    { browser_download_url: 'http://github.com/CemSarp/ZoomTime/releases/download/v0.4.0/ZoomTime-darwin-arm64-0.4.0.zip' },
    { digest: null },
    { digest: 'sha256:bad' },
    { size: 0 },
    { size: 900_000_000 },
    { state: 'new' },
  ])
    assert.throws(() =>
      selectUpdate(
        [ghRelease('0.4.0', { assets: [{ ...ghAsset('0.4.0'), ...overrides }] })],
        '0.3.1',
        'arm64',
      ),
    );
  assert.throws(() => selectUpdate({}, '0.3.1', 'arm64'));
});

test('redirect allowlist, GitHub errors, feed byte checks and quarantined downloads', { skip: process.platform !== 'darwin' }, async (t) => {
  assert.equal(allowedDownloadUrl(ghAsset('0.4.0').browser_download_url), true);
  assert.equal(
    allowedDownloadUrl('https://release-assets.githubusercontent.com/asset?signature=test'),
    true,
  );
  for (const url of [
    'http://release-assets.githubusercontent.com/asset',
    'https://github.com/evil/app/releases/download/test.zip',
    'https://github.com.evil.example/CemSarp/ZoomTime/releases/download/app.zip',
    'https://user:pass@github.com/CemSarp/ZoomTime/releases/download/app.zip',
    'https://release-assets.githubusercontent.com:8443/asset',
    'file:///tmp/app.zip',
    'https://evil.example/asset',
  ])
    assert.equal(allowedDownloadUrl(url), false);

  for (const response of [
    new Response('', { status: 429 }),
    new Response('not json'),
    new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
    new Response('x'.repeat(4 * 1024 * 1024 + 1)),
  ]) {
    t.mock.method(globalThis, 'fetch', async () => response);
    await assert.rejects(fetchReleases());
    t.mock.restoreAll();
  }

  const data = Buffer.from('harmless download fixture');
  const asset: UpdateAsset = {
    name: 'ZoomTime-darwin-arm64-0.4.0.zip',
    url: ghAsset('0.4.0').browser_download_url,
    sha256: createHash('sha256').update(data).digest('hex'),
    size: data.length,
  };
  const directory = await mkdtemp(join(tmpdir(), 'zoomtime-updates-'));
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    assert.equal(options?.redirect, 'manual');
    assert.ok(options?.signal);
    requests++;
    if (url === asset.url)
      return new Response(null, {
        status: 302,
        headers: { location: 'https://release-assets.githubusercontent.com/test' },
      });
    return new Response(data);
  });
  const percents: number[] = [];
  const saved = await saveUpdate(asset, directory, (p) => percents.push(p));
  assert.equal(requests, 2);
  assert.ok(percents.includes(100));
  assert.deepEqual(await readFile(saved), data);
  assert.match(
    execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', saved], { encoding: 'utf8' }),
    /^[0-9a-f]+;/i,
  );
  t.mock.restoreAll();

  for (const response of [
    new Response(null, { status: 302, headers: { location: 'https://evil.example/update.zip' } }),
    new Response(Buffer.alloc(data.length + 1)),
    new Response('short'),
    new Response(Buffer.alloc(data.length)),
  ]) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return response;
    });
    await assert.rejects(saveUpdate(asset, directory, () => {}));
    assert.equal(calls, 1);
    t.mock.restoreAll();
  }

  const feedBytes = Buffer.from(JSON.stringify(v5Feed()));
  const expected: UpdateAsset = {
    name: 'feed.json',
    url: BASE_V5 + 'ZoomTime-native-arm64-0.5.1.json',
    size: feedBytes.length,
    sha256: createHash('sha256').update(feedBytes).digest('hex'),
  };
  t.mock.method(globalThis, 'fetch', async () => new Response(feedBytes));
  assert.deepEqual(JSON.parse((await fetchUpdateBytes(expected)).toString('utf8')), v5Feed());
  for (const bad of [
    { ...expected, size: feedBytes.length - 1 },
    { ...expected, size: feedBytes.length + 1 },
    { ...expected, sha256: 'b'.repeat(64) },
    { ...expected, size: 65537 },
  ])
    await assert.rejects(fetchUpdateBytes(bad));
  t.mock.restoreAll();
});

test('release feed producer and native feed parser bind exact canonical assets', () => {
  const full = { name: 'ZoomTime-darwin-arm64-0.5.1.zip', sha256: 'a'.repeat(64), size: 100 };
  const built = releaseFeed('0.5.1', full, undefined, '2026-10-18T00:00:00Z');
  assert.equal(built.releases[0].updateTo.url, BASE_V5 + full.name);
  assert.equal(built.releases[0].updateTo.delta, undefined);
  const delta = {
    name: 'ZoomTime-darwin-arm64-0.5.0-to-0.5.1.delta',
    sha256: 'b'.repeat(64),
    size: 10,
    fromVersion: '0.5.0',
  };
  assert.equal(
    releaseFeed('0.5.1', full, delta, '2026-10-18T00:00:00Z').releases[0].updateTo.delta
      ?.from_version,
    '0.5.0',
  );
  for (const bad of [
    { ...delta, fromVersion: '0.5.1' },
    { ...delta, size: 101 },
    { ...delta, name: 'bad.delta' },
  ])
    assert.throws(() => releaseFeed('0.5.1', full, bad, '2026-10-18T00:00:00Z'));
  assert.throws(() =>
    releaseFeed('0.5.1', { ...full, sha256: 'bad' }, undefined, '2026-10-18T00:00:00Z'),
  );

  const release = selectNativeRelease(v5Metadata(), '0.5.0', 'arm64');
  assert.ok(release);
  const plan = parseNativeFeed(v5Feed(), release, '0.5.0');
  assert.ok(plan.delta);
  assert.equal(plan.version, '0.5.1');
  assert.equal(selectNativeRelease(v5Metadata(), '0.5.1', 'arm64'), null);
  for (const mutate of [
    (f: ReturnType<typeof v5Feed>) => { f.currentRelease = '0.5.2'; },
    (f: ReturnType<typeof v5Feed>) => { f.releases[0].updateTo.url = 'https://evil.example/payload'; },
    (f: ReturnType<typeof v5Feed>) => { f.releases[0].updateTo.sha256 = 'b'.repeat(64); },
    (f: ReturnType<typeof v5Feed>) => { f.releases[0].updateTo.size++; },
  ]) {
    const f = v5Feed();
    mutate(f);
    assert.throws(() => parseNativeFeed(f, release, '0.5.0'));
  }
  const noDelta = v5Metadata();
  noDelta[0].assets.pop();
  const fullOnly = selectNativeRelease(noDelta, '0.5.0', 'arm64');
  assert.ok(fullOnly);
  assert.equal(parseNativeFeed(v5Feed(), fullOnly, '0.5.0').delta, undefined);
  const dup = v5Metadata();
  dup[0].assets.push(v5Asset('ZoomTime-native-arm64-0.5.1.json'));
  assert.throws(() => selectNativeRelease(dup, '0.5.0', 'arm64'));
});

test('native broker authenticates requests, deduplicates, falls back and evicts errors', async () => {
  const selected = selectNativeRelease(v5Metadata(), '0.5.0', 'arm64')!;
  const plan = parseNativeFeed(v5Feed(), selected, '0.5.0'),
    root = await mkdtemp(join(tmpdir(), 'zoomtime-broker-'));
  let calls = 0;
  const broker = await startNativeBroker(plan, root, () => {}, async (a, dir) => {
    calls++;
    if (a.name.endsWith('.delta')) throw Error('Corrupt patch');
    const path = join(dir, 'fixture.zip');
    await writeFile(path, 'full archive');
    return path;
  });
  try {
    assert.equal(calls, 0);
    assert.equal((await fetch(new URL('/', broker.feedUrl))).status, 404);
    assert.equal(
      (await fetch(broker.feedUrl, { headers: { Origin: 'https://evil.example' } })).status,
      403,
    );
    const served = await (await fetch(broker.feedUrl)).json();
    const payload = served.releases[0].updateTo;
    assert.equal((await fetch(payload.delta.url)).status, 500);
    const results = await Promise.all([
      fetch(payload.url).then((r) => r.text()),
      fetch(payload.url).then((r) => r.text()),
    ]);
    assert.deepEqual(results, ['full archive', 'full archive']);
    assert.equal(calls, 2);
  } finally {
    await broker.close();
  }

  let attempts = 0;
  const retryBroker = await startNativeBroker(plan, root, () => {}, async (_a, dir) => {
    attempts++;
    if (attempts === 1) throw Error('transient');
    const path = join(dir, 'retry.zip');
    await writeFile(path, 'ok');
    return path;
  });
  try {
    const served = await (await fetch(retryBroker.feedUrl)).json();
    const url = served.releases[0].updateTo.url;
    assert.equal((await fetch(url)).status, 500);
    assert.equal(await (await fetch(url)).text(), 'ok');
    assert.equal(attempts, 2);
  } finally {
    await retryBroker.close();
  }
});

test('native installation path allowlist and NativeUpdates lifecycle', async () => {
  for (const root of ['/Applications', '/Users/test/Applications'])
    for (const name of ['ZoomTime.app', 'ZoomTime Experimental.app'])
      assert.equal(
        nativeApplication(`${root}/${name}/Contents/MacOS/ZoomTime`, '/Users/test'),
        `${root}/${name}`,
      );
  for (const bad of [
    '/tmp/ZoomTime.app/Contents/MacOS/ZoomTime',
    '/Applications/Other.app/Contents/MacOS/ZoomTime',
    '/Applications/ZoomTime.app/Contents/MacOS/Other',
  ])
    assert.throws(() => nativeApplication(bad, '/Users/test'));

  const meta = v5Metadata();
  const driver = new Driver();
  let loads = 0,
    prepared = 0,
    closed = 0,
    verified = 0;
  const states: unknown[] = [];
  const updates = new NativeUpdates(
    '0.5.0',
    'arm64',
    driver,
    async () => {
      prepared++;
      return {
        feedUrl: 'http://127.0.0.1/test',
        close: async () => { closed++; },
        verifyRestart: async () => { verified++; },
        recoveryPath: async () => '/private/backup.app',
      };
    },
    (s) => states.push(s),
    async () => {
      loads++;
      return meta;
    },
  );
  assert.equal(loads, 0);
  await updates.download();
  assert.equal(prepared, 0);
  await updates.check();
  assert.equal(updates.state.status, 'available');
  assert.equal(driver.checks, 0);
  await updates.download();
  await updates.download();
  await updates.check();
  assert.equal(prepared, 1);
  assert.equal(driver.checks, 1);
  assert.equal(updates.state.status, 'downloading');
  driver.emit('update-downloaded');
  await new Promise((r) => setImmediate(r));
  assert.equal(updates.state.status, 'ready');
  assert.equal(closed, 1);
  await updates.install(() => { throw Error('Call active'); });
  assert.equal(driver.restarts, 0);
  assert.equal(updates.state.status, 'ready');
  await updates.install(() => {});
  assert.equal(driver.restarts, 1);
  assert.equal(verified, 1);
  assert.equal(updates.state.status, 'installing');
  assert.doesNotMatch(JSON.stringify(states), /127\.0\.0\.1|private\/backup/);
  await updates.dispose();
});

test('NativeUpdates handles native errors, diagnostics, disposal, focus throttling and rate limits', async () => {
  const meta = v5Metadata();
  const driver1 = new Driver();
  const recorded: unknown[] = [];
  const nativeErr = Object.assign(new Error('https://secret-url /private/cache'), { code: 17 });
  const u1 = new NativeUpdates(
    '0.5.0',
    'arm64',
    driver1,
    async () => ({
      feedUrl: 'http://127.0.0.1/test',
      close: async () => {},
      verifyRestart: async () => {},
      recoveryPath: async () => '/private/backup.app',
      recordNativeError: async (phase, err) => {
        recorded.push(phase, err);
        throw Error('Cannot write diagnostic');
      },
    }),
    () => {},
    async () => meta,
  );
  await u1.check();
  await u1.download();
  driver1.emit('error', nativeErr);
  await new Promise((r) => setImmediate(r));
  assert.equal(recorded[0], 'downloading');
  assert.equal(recorded[1], nativeErr);
  assert.equal(u1.state.status, 'error');
  assert.doesNotMatch(u1.state.message, /secret-url|private\/cache/);
  assert.equal(await u1.verifiedPath(), '/private/backup.app');
  await u1.dispose();
  driver1.emit('update-downloaded');
  assert.notEqual(u1.state.status, 'ready');

  // Dispose during pending prepare closes session cleanly without calling checkForUpdates
  const driver2 = new Driver();
  let finish!: (s: NativeSession) => void,
    closed = 0;
  const u2 = new NativeUpdates(
    '0.5.0',
    'arm64',
    driver2,
    () => new Promise((r) => { finish = r; }),
    () => {},
    async () => meta,
  );
  await u2.check();
  const pending = u2.download();
  await u2.dispose();
  finish({
    feedUrl: 'http://127.0.0.1/test',
    close: async () => { closed++; },
    verifyRestart: async () => {},
    recoveryPath: async () => '/backup',
  });
  await pending;
  assert.equal(driver2.checks, 0);
  assert.equal(closed, 1);

  // Foreground discovery throttling + notes + busy check during restart verification
  const driver3 = new Driver();
  let loads = 0,
    idleChecks = 0;
  const u3 = new NativeUpdates(
    '0.5.0',
    'arm64',
    driver3,
    async () => ({
      feedUrl: 'http://127.0.0.1/test',
      close: async () => {},
      verifyRestart: async () => {},
      recoveryPath: async () => '/backup',
    }),
    () => {},
    async () => {
      loads++;
      return [
        ...meta,
        {
          draft: false,
          tag_name: 'v0.5.0',
          body: "# Title\n\n## What's new\n\n- **First change**\n\n## Install\nIgnored",
        },
      ];
    },
  );
  await u3.checkOnFocus();
  await u3.checkOnFocus();
  assert.equal(loads, 1);
  assert.equal(u3.state.installedNotes, '• First change');
  await u3.download();
  driver3.emit('update-downloaded');
  await new Promise((r) => setImmediate(r));
  await u3.install(() => { if (++idleChecks === 2) throw Error('call began'); });
  assert.equal(u3.state.status, 'ready');
  await u3.dispose();

  // Rate limit message preservation + listener cleanup on dispose
  const driver4 = new Driver();
  const u4 = new NativeUpdates(
    '0.10.0',
    'arm64',
    driver4,
    async () => ({
      feedUrl: 'http://127.0.0.1/test',
      close: async () => {},
      verifyRestart: async () => {},
      recoveryPath: async () => '/backup',
    }),
    () => {},
    async () => {
      throw new Error('GitHub is limiting update requests. Try again later.');
    },
  );
  await u4.check();
  assert.equal(u4.state.status, 'error');
  assert.equal(u4.state.message, 'GitHub is limiting update requests. Try again later.');
  assert.equal(driver4.listenerCount('error'), 1);
  await u4.dispose();
  assert.equal(driver4.listenerCount('error'), 0);
  assert.equal(driver4.listenerCount('update-downloaded'), 0);
  assert.equal(driver4.listenerCount('update-not-available'), 0);
});

test('multi-base signed delta manifest selects matching base back to v0.10.0 while keeping legacy feed backward compatible', () => {
  const version = '0.14.0';
  const baseUrl = `https://github.com/CemSarp/ZoomTime/releases/download/v${version}/`;
  const mkAsset = (name: string, size: number, sha = 'b'.repeat(64)) => ({
    name,
    browser_download_url: baseUrl + name,
    digest: `sha256:${sha}`,
    size,
    state: 'uploaded',
  });
  const bases = ['0.10.0', '0.10.1', '0.11.0', '0.12.0', '0.13.0', '0.13.1'];
  const full = { name: `ZoomTime-darwin-arm64-${version}.zip`, size: 135_000_000, sha256: 'a'.repeat(64) };
  const deltaEntries = bases.map((b, i) => ({
    fromVersion: b,
    name: `ZoomTime-darwin-arm64-${b}-to-${version}.delta`,
    size: 100_000 + i * 50_000,
    sha256: String(i + 1).repeat(64).slice(0, 64),
  }));

  const manifest = releaseDeltaManifest(version, full, deltaEntries);
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.deltas[0].from_version, '0.13.1', 'deltas sorted newest-first');
  assert.equal(manifest.deltas.at(-1)!.from_version, '0.10.0');

  // Primary legacy feed points only to 0.13.1 -> 0.14.0 (strict 8-key schema for v0.5.0..v0.13.1)
  const primaryFeed = releaseFeed(version, full, deltaEntries.at(-1), '2026-12-27T16:00:00Z');
  const metadata = [
    {
      draft: false,
      prerelease: true,
      tag_name: `v${version}`,
      assets: [
        mkAsset(full.name, full.size, full.sha256),
        mkAsset(`ZoomTime-native-arm64-${version}.json`, 900, 'c'.repeat(64)),
        mkAsset(`ZoomTime-native-arm64-${version}.json.sig`, 2404, 'd'.repeat(64)),
        mkAsset(`ZoomTime-deltas-arm64-${version}.json`, 1800, 'e'.repeat(64)),
        mkAsset(`ZoomTime-deltas-arm64-${version}.json.sig`, 2404, 'f'.repeat(64)),
        ...deltaEntries.map((d) => mkAsset(d.name, d.size, d.sha256)),
      ],
    },
  ];

  // v0.10.0 client: primary feed falls back cleanly (no delta, zero errors), companion manifest matches 0.10.0 delta!
  const sel10 = selectNativeRelease(metadata, '0.10.0', 'arm64')!;
  assert.ok(sel10.delta && sel10.deltaFeed && sel10.deltaSignature);
  const legacyPlan10 = parseNativeFeed(primaryFeed, sel10, '0.10.0');
  assert.equal(legacyPlan10.delta, undefined, 'legacy feed skips non-matching single delta without throwing');
  const matched10 = parseDeltaManifest(manifest, sel10, '0.10.0');
  assert.equal(matched10?.name, `ZoomTime-darwin-arm64-0.10.0-to-${version}.delta`);
  assert.equal(matched10?.sha256, deltaEntries[0].sha256);

  // v0.13.1 client: primary feed matches directly!
  const sel131 = selectNativeRelease(metadata, '0.13.1', 'arm64')!;
  const legacyPlan131 = parseNativeFeed(primaryFeed, sel131, '0.13.1');
  assert.equal(legacyPlan131.delta?.name, `ZoomTime-darwin-arm64-0.13.1-to-${version}.delta`);

  // Older base not in deltas (e.g. 0.9.2): companion manifest returns undefined -> clean full-ZIP fallback
  const sel92 = selectNativeRelease(metadata, '0.9.2', 'arm64')!;
  assert.equal(parseDeltaManifest(manifest, sel92, '0.9.2'), undefined);

  // Orphan delta feed without .sig must fail closed
  const orphanMeta = structuredClone(metadata);
  orphanMeta[0].assets = orphanMeta[0].assets.filter((a) => !a.name.endsWith('deltas-arm64-0.14.0.json.sig'));
  assert.throws(() => selectNativeRelease(orphanMeta, '0.10.0', 'arm64'), /not completed/);

  // Tampered manifest rejections
  assert.throws(() => parseDeltaManifest({ ...manifest, schema: 2 }, sel10, '0.10.0'));
  assert.throws(() => parseDeltaManifest({ ...manifest, extra: true }, sel10, '0.10.0'));
  assert.throws(() => parseDeltaManifest({ ...manifest, full: { ...manifest.full, size: 1 } }, sel10, '0.10.0'));
  assert.throws(() => parseDeltaManifest({ ...manifest, deltas: [] }, sel10, '0.10.0'));
  assert.throws(() => parseDeltaManifest({ ...manifest, deltas: [manifest.deltas[0], manifest.deltas[0]] }, sel10, '0.10.0'));
  assert.throws(() => parseDeltaManifest({ ...manifest, deltas: [{ ...manifest.deltas[0], from_version: version }] }, sel10, '0.10.0'));
  assert.throws(() => parseDeltaManifest({ ...manifest, deltas: [{ ...manifest.deltas[0], size: full.size }] }, sel10, '0.10.0'));
});
