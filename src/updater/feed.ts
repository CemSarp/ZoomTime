import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, rename, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { requireAppleSilicon } from '../platform.ts';
import { quarantineArchive } from './verify.ts';

export const RELEASES_API = 'https://api.github.com/repos/CemSarp/ZoomTime/releases?per_page=100';
const DOWNLOAD_ORIGIN = 'https://github.com/CemSarp/ZoomTime/releases/download/';
const MAX_ARCHIVE = 512 * 1024 * 1024;
const MAX_DELTA_ENTRIES = 64;

export interface UpdateAsset { name: string; url: string; sha256: string; size: number; }
export interface UpdateRelease extends UpdateAsset { version: string; prerelease: boolean; }
export interface NativeRelease {
  release: UpdateRelease;
  feed: UpdateAsset;
  signature: UpdateAsset;
  delta?: UpdateAsset & { fromVersion: string };
  deltaFeed?: UpdateAsset;
  deltaSignature?: UpdateAsset;
}
export interface NativePlan { version: string; name: string; notes: string; publishedAt: string; full: UpdateAsset; delta?: UpdateAsset & { fromVersion: string }; }
export interface UpdateState {
  status: 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing' | 'error';
  currentVersion: string; version?: string; prerelease?: boolean; percent?: number; canReveal?: boolean; installedNotes?: string; message: string;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, names: string[]) => Object.keys(v).every((k) => names.includes(k));
const validArtifact = (a: { sha256: string; size: number }, max = MAX_ARCHIVE) =>
  Number.isSafeInteger(a.size) && a.size > 0 && a.size <= max && /^[a-f0-9]{64}$/.test(a.sha256);

function versionParts(value: string): number[] {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) throw new Error('Unsupported release version.');
  const parts = value.split('.').map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error('Unsupported release version.');
  return parts;
}

export function compareVersions(a: string, b: string): number {
  const left = versionParts(a), right = versionParts(b);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  return 0;
}

export function releaseNotes(markdown: unknown): string | undefined {
  if (typeof markdown !== 'string') return;
  const bounded = markdown.slice(0, 16_384);
  const heading = /^#{2,3}\s+what['’]s new[^\n]*\n/im.exec(bounded);
  const text = heading ? bounded.slice(heading.index + heading[0].length).split(/^#{1,2}\s/m, 1)[0] : bounded.replace(/^# [^\n]*\n/, '');
  return text.replace(/^#{2,6}\s+/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1')
    .replace(/^([ \t]*)[-*] /gm, '$1• ').replace(/\[([^\]]+)\]\([^\n)]+\)/g, '$1').trim().slice(0, 4000) || undefined;
}

export function installedReleaseNotes(metadata: unknown, version: string): string | undefined {
  if (!Array.isArray(metadata)) return;
  const found = metadata.filter((e) => e?.draft === false && e?.tag_name === `v${version}`);
  if (found.length === 1) return releaseNotes(found[0].body);
}

function parseAsset(v: unknown, name: string, version: string, max = MAX_ARCHIVE, err = 'The release has an invalid native update asset.'): UpdateAsset {
  if (!record(v) || v.name !== name || v.browser_download_url !== `${DOWNLOAD_ORIGIN}v${version}/${name}` ||
    v.state !== 'uploaded' || typeof v.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(v.digest) ||
    !validArtifact({ sha256: v.digest.slice(7), size: v.size as number }, max)) throw new Error(err);
  return { name, url: v.browser_download_url as string, sha256: v.digest.slice(7), size: v.size as number };
}

export function selectUpdate(value: unknown, current: string, arch: string): { available: boolean; release?: UpdateRelease } {
  versionParts(current);
  if (!Array.isArray(value) || value.length > 100) throw new Error('GitHub returned invalid release information.');
  requireAppleSilicon(arch);
  const releases = value.filter((i) => i && i.draft === false && typeof i.prerelease === 'boolean' && typeof i.tag_name === 'string' && /^v\d+\.\d+\.\d+$/.test(i.tag_name));
  releases.sort((a, b) => compareVersions(b.tag_name.slice(1), a.tag_name.slice(1)));
  const newest = releases[0];
  if (!newest || compareVersions(newest.tag_name.slice(1), current) <= 0) return { available: false };
  const version = newest.tag_name.slice(1), name = `ZoomTime-darwin-${arch}-${version}.zip`;
  const found = Array.isArray(newest.assets) ? newest.assets.filter((i: { name?: unknown } | null) => i?.name === name) : [];
  const missingMsg = 'The newer release has no valid, checksum-protected download for this Mac. Please ask the publisher to finish uploading it.';
  if (found.length !== 1) throw new Error(missingMsg);
  return { available: true, release: { version, prerelease: newest.prerelease, ...parseAsset(found[0], name, version, MAX_ARCHIVE, missingMsg) } };
}

export function selectNativeRelease(metadata: unknown, current: string, arch: string): NativeRelease | null {
  const selected = selectUpdate(metadata, current, arch).release;
  if (!selected) return null;
  const entries = (metadata as Record<string, unknown>[]).filter((r) => r.tag_name === `v${selected.version}` && r.draft === false);
  if (entries.length !== 1) throw Error('Duplicate update release.');
  const assets = entries[0].assets as unknown[];
  const one = (name: string, required: boolean, max?: number) => {
    const found = assets.filter((a) => record(a) && a.name === name);
    if (found.length > 1 || (required && found.length !== 1)) throw Error('The publisher has not completed the native update feed.');
    return found.length ? parseAsset(found[0], name, selected.version, max) : undefined;
  };
  const feed = one(`ZoomTime-native-arm64-${selected.version}.json`, true, 64 * 1024)!;
  const signature = one(`ZoomTime-native-arm64-${selected.version}.json.sig`, true, 64 * 1024)!;
  const delta = one(`ZoomTime-darwin-arm64-${current}-to-${selected.version}.delta`, false);
  const deltaFeed = one(`ZoomTime-deltas-arm64-${selected.version}.json`, false, 64 * 1024);
  const deltaSignature = one(`ZoomTime-deltas-arm64-${selected.version}.json.sig`, false, 64 * 1024);
  if (Boolean(deltaFeed) !== Boolean(deltaSignature)) {
    throw Error('The publisher has not completed the native update feed.');
  }
  return {
    release: selected,
    feed,
    signature,
    ...(delta ? { delta: { ...delta, fromVersion: current } } : {}),
    ...(deltaFeed && deltaSignature ? { deltaFeed, deltaSignature } : {}),
  };
}

function buildFeedBody(version: string, name: string, notes: string, publishedAt: string, full: { url: string; sha256: string; size: number }, delta?: { fromVersion: string; url: string; sha256: string; size: number }) {
  return {
    currentRelease: version,
    releases: [{
      version,
      updateTo: {
        version, url: full.url, name, notes, pub_date: publishedAt, sha256: full.sha256, size: full.size,
        ...(delta ? { delta: { from_version: delta.fromVersion, url: delta.url, sha256: delta.sha256, size: delta.size } } : {}),
      },
    }],
  };
}

export function releaseFeed(version: string, full: { name: string; sha256: string; size: number }, delta: ({ name: string; sha256: string; size: number } & { fromVersion: string }) | undefined, publishedAt: string) {
  compareVersions(version, version);
  if (!validArtifact(full) || full.name !== `ZoomTime-darwin-arm64-${version}.zip` || !Number.isFinite(Date.parse(publishedAt)))
    throw Error('Invalid full release asset.');
  if (delta && (!validArtifact(delta) || delta.size >= full.size || compareVersions(delta.fromVersion, version) >= 0 || delta.name !== `ZoomTime-darwin-arm64-${delta.fromVersion}-to-${version}.delta`))
    throw Error('Invalid incremental release asset.');
  const url = (n: string) => `${DOWNLOAD_ORIGIN}v${version}/${n}`;
  return buildFeedBody(
    version, `ZoomTime ${version}`,
    'Private prerelease. Physical acceptance remains pending.',
    publishedAt, { ...full, url: url(full.name) }, delta ? { ...delta, url: url(delta.name) } : undefined,
  );
}

// Companion signed multi-base delta manifest (ZoomTime-deltas-arm64-<V>.json).
// Stored separately from ZoomTime-native-arm64-<V>.json so already-shipped v0.5.0–v0.13.1
// clients (whose parseNativeFeed strictly rejects unknown keys) continue to parse the primary
// feed cleanly while updated/future clients get verified incremental deltas from any base >= v0.10.0.
export function releaseDeltaManifest(
  version: string,
  full: { name: string; sha256: string; size: number },
  deltas: readonly ({ name: string; sha256: string; size: number; fromVersion: string })[],
) {
  compareVersions(version, version);
  if (!validArtifact(full) || full.name !== `ZoomTime-darwin-arm64-${version}.zip`)
    throw Error('Invalid full release asset.');
  if (!Array.isArray(deltas) || deltas.length === 0 || deltas.length > MAX_DELTA_ENTRIES)
    throw Error('Invalid incremental release asset list.');
  const seen = new Set<string>();
  const sorted = [...deltas].sort((a, b) => compareVersions(b.fromVersion, a.fromVersion));
  for (const d of sorted) {
    if (
      !validArtifact(d) ||
      d.size >= full.size ||
      compareVersions(d.fromVersion, version) >= 0 ||
      d.name !== `ZoomTime-darwin-arm64-${d.fromVersion}-to-${version}.delta` ||
      seen.has(d.fromVersion)
    )
      throw Error('Invalid incremental release asset.');
    seen.add(d.fromVersion);
  }
  const url = (n: string) => `${DOWNLOAD_ORIGIN}v${version}/${n}`;
  return {
    schema: 1 as const,
    version,
    full: { url: url(full.name), sha256: full.sha256, size: full.size },
    deltas: sorted.map((d) => ({
      from_version: d.fromVersion,
      url: url(d.name),
      sha256: d.sha256,
      size: d.size,
    })),
  };
}

export function parseDeltaManifest(
  value: unknown,
  selected: NativeRelease,
  current: string,
): NativePlan['delta'] | undefined {
  const r = selected.release;
  if (
    !record(value) ||
    !keys(value, ['schema', 'version', 'full', 'deltas']) ||
    value.schema !== 1 ||
    value.version !== r.version ||
    !record(value.full) ||
    !keys(value.full, ['url', 'sha256', 'size']) ||
    value.full.url !== r.url ||
    value.full.sha256 !== r.sha256 ||
    value.full.size !== r.size ||
    !Array.isArray(value.deltas) ||
    value.deltas.length === 0 ||
    value.deltas.length > MAX_DELTA_ENTRIES
  )
    throw Error('Invalid native multi-delta manifest.');
  const seen = new Set<string>();
  let matched: NativePlan['delta'];
  for (const d of value.deltas) {
    if (
      !record(d) ||
      !keys(d, ['from_version', 'url', 'sha256', 'size']) ||
      typeof d.from_version !== 'string' ||
      compareVersions(d.from_version, r.version) >= 0 ||
      seen.has(d.from_version) ||
      d.url !== `${DOWNLOAD_ORIGIN}v${r.version}/ZoomTime-darwin-arm64-${d.from_version}-to-${r.version}.delta` ||
      typeof d.sha256 !== 'string' ||
      !validArtifact({ sha256: d.sha256, size: d.size as number }) ||
      (d.size as number) >= r.size
    )
      throw Error('Invalid native delta metadata.');
    seen.add(d.from_version);
    const exp = selected.delta;
    if (d.from_version === current && exp && d.url === exp.url && d.sha256 === exp.sha256 && d.size === exp.size) {
      matched = exp;
    }
  }
  return matched;
}

export function parseNativeFeed(value: unknown, selected: NativeRelease, current: string): NativePlan {
  if (!record(value) || !keys(value, ['currentRelease', 'releases']) || value.currentRelease !== selected.release.version || !Array.isArray(value.releases) || value.releases.length !== 1)
    throw Error('The native update feed does not match the selected release.');
  const entry = value.releases[0];
  if (!record(entry) || !keys(entry, ['version', 'updateTo']) || entry.version !== value.currentRelease || !record(entry.updateTo))
    throw Error('Invalid native update entry.');
  const p = entry.updateTo, r = selected.release;
  if (!keys(p, ['version', 'url', 'name', 'notes', 'pub_date', 'sha256', 'size', 'delta']) ||
    p.version !== r.version || p.url !== r.url || p.sha256 !== r.sha256 || p.size !== r.size ||
    typeof p.name !== 'string' || p.name.length > 160 || typeof p.notes !== 'string' || p.notes.length > 16_384 ||
    typeof p.pub_date !== 'string' || p.pub_date.length > 64 || !Number.isFinite(Date.parse(p.pub_date)))
    throw Error('Native update package integrity metadata does not match GitHub.');
  let delta: NativePlan['delta'];
  if (p.delta !== undefined) {
    const d = p.delta;
    if (!record(d) || !keys(d, ['from_version', 'url', 'sha256', 'size']) || typeof d.from_version !== 'string' ||
      compareVersions(d.from_version, r.version) >= 0 ||
      d.url !== `${DOWNLOAD_ORIGIN}v${r.version}/ZoomTime-darwin-arm64-${d.from_version}-to-${r.version}.delta` ||
      typeof d.sha256 !== 'string' || !validArtifact({ sha256: d.sha256, size: d.size as number }))
      throw Error('Invalid native delta metadata.');
    const exp = selected.delta;
    if (d.from_version === current && exp && d.url === exp.url && d.sha256 === exp.sha256 && d.size === exp.size) delta = exp;
  }
  return { version: r.version, name: p.name, notes: p.notes, publishedAt: p.pub_date, full: r, ...(delta ? { delta } : {}) };
}

export function allowedDownloadUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash && (
      (url.hostname === 'github.com' && url.pathname.startsWith('/CemSarp/ZoomTime/releases/download/')) ||
      ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(url.hostname)
    );
  } catch { return false; }
}

async function githubResponse(url: string, signal: AbortSignal): Promise<Response> {
  for (let redirects = 0; redirects <= 3; redirects++) {
    const res = await fetch(url, {
      redirect: 'manual', signal,
      headers: { 'User-Agent': 'ZoomTime', Accept: url === RELEASES_API ? 'application/vnd.github+json' : 'application/octet-stream' },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      await res.body?.cancel();
      if (!location || url === RELEASES_API) throw new Error('GitHub returned an unexpected redirect.');
      const next = new URL(location, url).href;
      if (!allowedDownloadUrl(next)) throw new Error('GitHub redirected the download to an untrusted address.');
      url = next;
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(res.status === 403 || res.status === 429 ? 'GitHub is limiting update requests. Try again later.' : 'GitHub could not provide the update. Check your internet connection and try again.');
    }
    return res;
  }
  throw new Error('GitHub returned too many redirects.');
}

async function readBounded(res: Response, maxBytes: number, emptyMsg: string, tooLargeMsg: string): Promise<Buffer> {
  if (!res.body) throw new Error(emptyMsg);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error(tooLargeMsg);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function fetchReleases(): Promise<unknown> {
  const res = await githubResponse(RELEASES_API, AbortSignal.timeout(15_000));
  const data = await readBounded(res, 4 * 1024 * 1024, 'GitHub returned an empty response.', 'GitHub release information is too large.');
  try { return JSON.parse(data.toString('utf8')); } catch { throw new Error('GitHub returned invalid release information.'); }
}

export async function fetchUpdateBytes(asset: UpdateAsset): Promise<Buffer> {
  if (asset.size > 64 * 1024) throw new Error('The native update feed is too large.');
  const res = await githubResponse(asset.url, AbortSignal.timeout(15_000));
  const data = await readBounded(res, asset.size, 'The update feed is empty.', 'The update feed exceeds its expected size.');
  if (data.length !== asset.size || createHash('sha256').update(data).digest('hex') !== asset.sha256) throw new Error('The update feed failed verification.');
  return data;
}

export async function saveUpdate(release: UpdateAsset, downloads: string, progress: (percent: number) => void, signal?: AbortSignal): Promise<string> {
  const dir = await mkdtemp(join(downloads, 'ZoomTime-update-')), partial = join(dir, release.name + '.download');
  await (await open(partial, 'wx', 0o600)).close();
  await quarantineArchive(partial, release.url);
  const timeout = AbortSignal.timeout(10 * 60_000);
  const res = await githubResponse(release.url, signal ? AbortSignal.any([signal, timeout]) : timeout);
  if (!res.body) throw new Error('GitHub returned an empty download.');
  let bytes = 0, percent = -1;
  const hash = createHash('sha256');
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > release.size) { cb(new Error('The update download exceeds its expected size.')); return; }
      hash.update(chunk);
      const next = Math.floor((bytes / release.size) * 100);
      if (next !== percent) { percent = next; progress(next); }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), meter, createWriteStream(partial, { flags: 'r+' }));
  const info = await stat(partial);
  if (bytes !== release.size || !info.isFile() || info.size !== release.size) throw new Error('The update download is incomplete. Try downloading it again.');
  if (hash.digest('hex') !== release.sha256) throw new Error('The update checksum does not match. This download cannot be installed. Check again and retry.');
  const path = join(dir, release.name);
  await rename(partial, path);
  return path;
}

export async function startNativeBroker(plan: NativePlan, cache: string, progress: (percent: number) => void, save: typeof saveUpdate = saveUpdate) {
  const dir = await mkdtemp(join(cache, 'native-')), nonce = randomBytes(32).toString('hex'), abort = new AbortController();
  const files = new Map<string, Promise<string>>();
  let closed = false, port = 0;
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 15_000 }, async (req, res) => {
    if (req.headers.origin || req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(403).end(); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    if (req.url === `/${nonce}/feed.json`) {
      const body = JSON.stringify(buildFeedBody(
        plan.version, plan.name, plan.notes, plan.publishedAt,
        { ...plan.full, url: `http://127.0.0.1:${port}/${nonce}/full` },
        plan.delta ? { ...plan.delta, url: `http://127.0.0.1:${port}/${nonce}/delta` } : undefined,
      ));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    const selected = req.url === `/${nonce}/full` ? plan.full : req.url === `/${nonce}/delta` ? plan.delta : undefined;
    if (!selected) { res.writeHead(404).end(); return; }
    try {
      let pending = files.get(selected.name);
      if (!pending) {
        pending = save(selected, dir, progress, abort.signal).catch((err) => { files.delete(selected.name); throw err; });
        pending.catch(() => {});
        files.set(selected.name, pending);
      }
      const file = await pending;
      if (closed || res.destroyed) return;
      const info = await stat(file);
      res.setTimeout?.(10 * 60_000);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = createReadStream(file);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } catch {
      if (!res.destroyed && !res.headersSent) res.writeHead(500).end('Verified update transfer unavailable.');
    }
  });
  server.maxConnections = 4;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); }); });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Native update broker could not bind loopback.');
  port = address.port;
  server.on('error', () => abort.abort());
  return {
    feedUrl: `http://127.0.0.1:${port}/${nonce}/feed.json`,
    async close() {
      if (closed) return;
      closed = true; abort.abort(); server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
