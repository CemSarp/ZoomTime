import { execFile } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  createWriteStream as nodeCreateWriteStream,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { chmod, lstat, mkdir, realpath, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { openPromise } from 'yauzl';
import { requireAppleSilicon } from '../platform.ts';

const exec = promisify(execFile);
const BUNDLE_ID = 'com.cemsarp.zoomtime';
export const NET_HELPER_ID = 'com.cemsarp.zoomtime.net';

export interface SigningPolicy {
  schema: 1;
  certificateSha1: string;
  certificateSha256: string;
  appId: 'com.cemsarp.zoomtime';
  helperId: 'com.cemsarp.zoomtime.capture';
}

export function parseSigningPolicy(value: unknown): SigningPolicy {
  const p = value as SigningPolicy;
  if (
    !p ||
    typeof p !== 'object' ||
    Object.keys(p).sort().join(',') !==
      'appId,certificateSha1,certificateSha256,helperId,schema' ||
    p.schema !== 1 ||
    !/^\p{ASCII_Hex_Digit}{40}$/u.test(p.certificateSha1) ||
    !/^\p{ASCII_Hex_Digit}{64}$/u.test(p.certificateSha256) ||
    p.appId !== BUNDLE_ID ||
    p.helperId !== 'com.cemsarp.zoomtime.capture'
  )
    throw Error(
      'Persistent signing certificate policy is missing or invalid. Run the explicit signing setup; ad-hoc release signing is disabled.',
    );
  return p;
}

export const loadSigningPolicy = (file: string): SigningPolicy =>
  parseSigningPolicy(JSON.parse(readFileSync(file, 'utf8')));

export function signingRequirement(policy: SigningPolicy, id: string): string {
  parseSigningPolicy(policy);
  if (id !== policy.appId && id !== policy.helperId && id !== NET_HELPER_ID)
    throw Error('Unexpected signing identifier.');
  return `identifier "${id}" and certificate leaf = H"${policy.certificateSha1}"`;
}

export async function verifyPinnedCode(
  path: string,
  policy: SigningPolicy,
  id: string,
): Promise<void> {
  await exec(
    '/usr/bin/codesign',
    [
      '--verify',
      '--deep',
      '--strict',
      '-R=' + signingRequirement(policy, id),
      path,
    ],
    { timeout: 60_000, maxBuffer: 8192 },
  );
}

export async function verifyPinnedData(
  path: string,
  signature: string,
  policy: SigningPolicy,
): Promise<void> {
  await exec(
    '/usr/bin/codesign',
    [
      '--verify',
      '--strict',
      '--detached',
      signature,
      '-R=' + signingRequirement(policy, policy.appId),
      path,
    ],
    { timeout: 15_000, maxBuffer: 8192 },
  );
}

export function normalizeBundlePermissions(path: string): void {
  const entry = lstatSync(path);
  if (entry.isSymbolicLink()) return;
  chmodSync(path, entry.mode & ~0o022);
  if (entry.isDirectory())
    for (const name of readdirSync(path))
      normalizeBundlePermissions(join(path, name));
}

// Resources are sealed by their bundle; signing them individually creates unpatchable xattrs.
export function skipNonCodeSigning(path: string): boolean {
  if (
    path.endsWith('/Contents/Resources/ZoomTimeCapture') ||
    path.endsWith('/Contents/Resources/ZoomTimeNet')
  )
    return true;
  if (!lstatSync(path).isFile()) return false;
  const fd = openSync(path, 'r'),
    magic = Buffer.alloc(4);
  try {
    if (readSync(fd, magic, 0, 4, 0) < 4) return true;
  } finally {
    closeSync(fd);
  }
  return ![
    0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca,
    0xcafebabf, 0xbfbafeca,
  ].includes(magic.readUInt32BE());
}

const unsafeText = (value: string) =>
  [...value].some(
    (c) =>
      c.charCodeAt(0) < 32 ||
      c.charCodeAt(0) === 127 ||
      c === '\\' ||
      c === ':',
  );

const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return (
    part === '' ||
    (!part.startsWith('../') && part !== '..' && !isAbsolute(part))
  );
};

export async function ownedDirectory(
  path: string,
  privateMode = false,
): Promise<Awaited<ReturnType<typeof lstat>>> {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    (await realpath(path)) !== path ||
    (privateMode && info.mode & 0o077)
  )
    throw new Error('The update location is not a safe user-owned directory.');
  return info;
}

// Foundation adds quarantine; never remove it or bypass Gatekeeper for downloaded code.
export async function quarantineArchive(
  path: string,
  source: string,
): Promise<void> {
  const script = `ObjC.import('Foundation'); ObjC.import('CoreServices');
function run(args) {
  var properties = $.NSMutableDictionary.alloc.init;
  function set(key, value) { properties.setObjectForKey(value, ObjC.castRefToObject(key)); }
  set($.kLSQuarantineAgentNameKey, $('ZoomTime'));
  set($.kLSQuarantineAgentBundleIdentifierKey, $('com.cemsarp.zoomtime'));
  set($.kLSQuarantineTimeStampKey, $.NSDate.date);
  set($.kLSQuarantineTypeKey, ObjC.castRefToObject($.kLSQuarantineTypeWebDownload));
  set($.kLSQuarantineDataURLKey, $.NSURL.URLWithString(args[1]));
  var file = $.NSURL.fileURLWithPath(args[0]);
  if (!file.setResourceValueForKeyError(properties, $.NSURLQuarantinePropertiesKey, null)) throw Error('Could not quarantine download');
}`;
  try {
    await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, path, source], {
      timeout: 10_000,
      maxBuffer: 4096,
    });
    const result = await exec('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path], {
      timeout: 5000,
      maxBuffer: 4096,
    });
    if (!result.stdout.trim()) throw new Error('No quarantine metadata');
  } catch {
    throw new Error(
      'macOS could not apply download security metadata. The update will not be offered for installation.',
    );
  }
}

export async function extractApplication(
  archive: string,
  directory: string,
): Promise<string> {
  // Treat the incoming app.asar as a physical file when copying its bytes.
  const createWriteStream = process.versions.electron
    ? (await import('node:original-fs')).createWriteStream
    : nodeCreateWriteStream;
  await mkdir(directory, { mode: 0o700 });
  const zip = await openPromise(archive, {
    lazyEntries: true,
    strictFileNames: true,
    validateEntrySizes: true,
  });
  const base = await realpath(directory);
  const app = join(base, 'ZoomTime.app'),
    names = new Set<string>(),
    paths: string[] = [],
    links: { path: string; target: string }[] = [];
  let total = 0,
    count = 0;
  try {
    if (zip.entryCount > 20_000)
      throw new Error('The update ZIP has excessive contents.');
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName,
        components = name.replace(/\/$/, '').split('/');
      total += entry.uncompressedSize;
      if (
        ++count > 20_000 ||
        !Number.isSafeInteger(total) ||
        total > 2 * 1024 ** 3 ||
        entry.isEncrypted() ||
        components[0] !== 'ZoomTime.app' ||
        components.some((p) => !p || p === '.' || p === '..') ||
        unsafeText(name)
      )
        throw new Error(
          'The update ZIP has unsafe paths, encryption or excessive contents.',
        );
      const canonical = components.join('/').normalize('NFD').toLowerCase();
      if (names.has(canonical))
        throw new Error('The update ZIP contains conflicting filenames.');
      names.add(canonical);
      const path = join(base, ...components),
        mode = entry.externalFileAttributes >>> 16,
        kind = mode & 0o170000;
      paths.push(path);
      if (kind && ![0o040000, 0o100000, 0o120000].includes(kind))
        throw new Error('The update ZIP contains an unsupported file type.');
      if (name.endsWith('/')) {
        if (kind === 0o120000) throw new Error('Invalid update directory.');
        await mkdir(path, { recursive: true, mode: 0o755 });
        continue;
      }
      const stream = await zip.openReadStreamPromise(entry);
      if (kind === 0o120000) {
        if (entry.uncompressedSize > 4096) {
          stream.destroy();
          throw new Error('Oversized update link.');
        }
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const target = Buffer.concat(chunks).toString('utf8');
        if (
          !target ||
          unsafeText(target) ||
          isAbsolute(target) ||
          !inside(app, resolve(dirname(path), target))
        )
          throw new Error('The update ZIP contains an escaping link.');
        links.push({ path, target });
      } else {
        await mkdir(dirname(path), { recursive: true, mode: 0o755 });
        await pipeline(
          stream,
          createWriteStream(path, { flags: 'wx', mode: 0o600 }),
        );
        await chmod(path, mode ? mode & 0o755 : 0o644);
      }
    }
    // Write links last, so archive data can never be written through a link.
    if (links.length) {
      const linkPaths = new Set(links.map((link) => link.path));
      for (const path of paths) {
        let cursor = dirname(path);
        while (cursor !== base && cursor.length > base.length) {
          if (linkPaths.has(cursor))
            throw new Error('The update ZIP writes through a symbolic link.');
          const parent = dirname(cursor);
          if (parent === cursor) break;
          cursor = parent;
        }
      }
      for (const link of links) {
        await mkdir(dirname(link.path), { recursive: true, mode: 0o755 });
        await symlink(link.target, link.path);
      }
    }
    for (const link of links)
      if (!inside(app, await realpath(link.path)))
        throw new Error('The update ZIP has an invalid framework link.');
    await ownedDirectory(app);
    return app;
  } finally {
    zip.close();
  }
}

export async function validateApplication(
  app: string,
  version: string,
  arch: string,
  options?: { verifySignature?: boolean },
): Promise<void> {
  requireAppleSilicon(arch);
  await ownedDirectory(app);
  try {
    const { stdout } = await exec(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')],
      { timeout: 10_000, maxBuffer: 65536 },
    );
    const info = JSON.parse(stdout);
    if (
      info.CFBundleIdentifier !== BUNDLE_ID ||
      info.CFBundleExecutable !== 'ZoomTime' ||
      info.CFBundleShortVersionString !== version ||
      info.LSMinimumSystemVersion !== '14.0'
    )
      throw new Error('Wrong app metadata');
    const executable = join(app, 'Contents/MacOS/ZoomTime');
    if (!inside(app, await realpath(executable)))
      throw new Error('Escaping executable');
    await exec('/usr/bin/lipo', ['-verify_arch', 'arm64', executable], {
      timeout: 10_000,
      maxBuffer: 4096,
    });
    if (options?.verifySignature !== false)
      await exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], {
        timeout: 60_000,
        maxBuffer: 4096,
      });
  } catch {
    throw new Error(
      'The update app failed its bundle, version, architecture or code-signature check. Your installed app was not replaced.',
    );
  }
}
