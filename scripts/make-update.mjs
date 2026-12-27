import assert from 'node:assert/strict';
import {
  readFileSync, writeFileSync, mkdirSync, mkdtempSync, statSync, lstatSync,
  readdirSync, readlinkSync, rmSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, join, basename } from 'node:path';
import {
  loadSigningPolicy, NET_HELPER_ID, verifyPinnedCode, verifyPinnedData, signingRequirement,
} from '../src/updater/verify.ts';
import { compareVersions, releaseDeltaManifest, releaseFeed } from '../src/updater/feed.ts';

export const DEFAULT_MIN_DELTA_BASE = '0.10.0';
const MAX_GITHUB_DELTA_BASES = 16;

const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 300_000 });
export const bundleVersion = (app) =>
  run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleVersion', join(app, 'Contents/Info.plist')]).trim();

export function treeDigest(root) {
  const hash = createHash('sha256');
  function visit(path, relative) {
    const s = lstatSync(path);
    hash.update(JSON.stringify([relative, s.mode & 0o7777, s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : 'file']) + '\n');
    if (s.isSymbolicLink()) hash.update(readlinkSync(path));
    else if (s.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name), relative + '/' + name);
    else hash.update(readFileSync(path));
  }
  visit(root, '');
  return hash.digest('hex');
}

async function validateBundle(path, policy) {
  await verifyPinnedCode(path, policy, policy.appId);
  await verifyPinnedCode(join(path, 'Contents/Resources/ZoomTimeCapture'), policy, policy.helperId);
  const net = join(path, 'Contents/Resources/ZoomTimeNet');
  try { lstatSync(net); } catch { return; }
  await verifyPinnedCode(net, policy, NET_HELPER_ID);
}

// Download, SHA-256-verify, extract, and signature-verify every published GitHub arm64
// release from `minVersion` (default v0.10.0) up to (but strictly below) `targetVersion`.
export async function collectGithubBaseBundles(targetVersion, options = {}) {
  const minVersion = options.minVersion ?? DEFAULT_MIN_DELTA_BASE;
  const maxBases = options.maxBases ?? MAX_GITHUB_DELTA_BASES;
  const policy = loadSigningPolicy('build/signing-policy.json');
  const raw = run('gh', ['api', 'repos/CemSarp/ZoomTime/releases?per_page=100']);
  const releases = JSON.parse(raw)
    .filter((r) => r && r.draft === false && typeof r.tag_name === 'string' && /^v\d+\.\d+\.\d+$/.test(r.tag_name))
    .map((r) => ({ ...r, version: r.tag_name.slice(1) }))
    .filter((r) => compareVersions(r.version, minVersion) >= 0 && compareVersions(r.version, targetVersion) < 0)
    .sort((a, b) => compareVersions(b.version, a.version))
    .slice(0, maxBases);

  const workDir = mkdtempSync(join(tmpdir(), 'zoomtime-delta-bases-'));
  const bundles = [];
  try {
    for (const rel of releases) {
      const zipName = `ZoomTime-darwin-arm64-${rel.version}.zip`;
      const asset = (rel.assets ?? []).find((a) => a && a.name === zipName && a.state === 'uploaded');
      if (!asset) continue;
      const expectedDigest = typeof asset.digest === 'string' && asset.digest.startsWith('sha256:') ? asset.digest.slice(7) : null;
      const baseDir = join(workDir, rel.version);
      mkdirSync(baseDir, { recursive: true });
      run('gh', ['release', 'download', rel.tag_name, '-p', zipName, '-D', baseDir]);
      const zipPath = join(baseDir, zipName);
      if (expectedDigest) {
        const actual = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
        assert.equal(actual, expectedDigest, `Downloaded base ${zipName} failed SHA-256 verification`);
      }
      run('/usr/bin/ditto', ['-x', '-k', zipPath, baseDir]);
      const appPath = join(baseDir, 'ZoomTime.app');
      await validateBundle(appPath, policy);
      assert.equal(bundleVersion(appPath), rel.version, `Base bundle version mismatch for ${rel.tag_name}`);
      bundles.push(appPath);
    }
    return { workDir, bundles };
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

export async function produceUpdate(app, output, previous) {
  const policy = loadSigningPolicy('build/signing-policy.json');
  const version = bundleVersion(app);
  await validateBundle(app, policy);
  mkdirSync(output, { recursive: true });

  // A fresh directory keeps the exact signed target and all verification artifacts.
  const directory = mkdtempSync(join(output, version + '-'));
  const bundle = join(directory, 'ZoomTime.app');
  run('/usr/bin/ditto', [app, bundle]);
  const targetTreeDigest = treeDigest(bundle);
  assert.equal(treeDigest(app), targetTreeDigest);

  const zip = join(directory, `ZoomTime-darwin-arm64-${version}.zip`);
  run('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--noextattr', '--keepParent', bundle, zip]);
  const artifact = (file) => ({
    name: basename(file),
    size: statSync(file).size,
    sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
  });
  const full = artifact(zip);

  const previousList = Array.isArray(previous)
    ? previous.filter(Boolean)
    : previous ? [previous] : [];

  // Validate and sort previous base bundles newest-first, deduplicating by version.
  const validatedBases = [];
  const seenVersions = new Set();
  for (const prevPath of previousList) {
    await validateBundle(prevPath, policy);
    const base = bundleVersion(prevPath);
    assert.ok(compareVersions(base, version) < 0, `Delta base ${base} must be older than ${version}`);
    if (seenVersions.has(base)) continue;
    seenVersions.add(base);
    validatedBases.push({ version: base, path: prevPath });
  }
  validatedBases.sort((a, b) => compareVersions(b.version, a.version));

  const deltas = [];
  if (validatedBases.length > 0) {
    run(process.execPath, ['scripts/setup-delta-tool.mjs']);
    const tool = resolve('out/tools/Sparkle-2.9.5/bin/BinaryDelta');
    for (const item of validatedBases) {
      const patch = join(directory, `ZoomTime-darwin-arm64-${item.version}-to-${version}.delta`);
      run(tool, ['create', '--version', '4', '--compression', 'lzma', item.path, bundle, patch]);
      const reconstructed = join(directory, `reconstructed-${item.version}.app`);
      try {
        run(tool, ['apply', item.path, reconstructed, patch]);
        await validateBundle(reconstructed, policy);
        assert.equal(
          treeDigest(reconstructed),
          targetTreeDigest,
          `Delta ${item.version} -> ${version} must reconstruct every signed byte, path and mode`,
        );
      } finally {
        rmSync(reconstructed, { recursive: true, force: true });
      }
      const result = artifact(patch);
      if (result.size < full.size) {
        deltas.push({ ...result, fromVersion: item.version });
      } else {
        rmSync(patch, { force: true });
      }
    }
  }

  // Primary feed keeps the exact legacy single-delta schema (newest base) for v0.5.0–v0.13.1 clients.
  const primaryDelta = deltas[0];
  const signDetached = (file) => {
    const sig = file + '.sig';
    run('/usr/bin/codesign', [
      '--sign', policy.certificateSha1,
      '--identifier', policy.appId,
      '--requirements', '=designated => ' + signingRequirement(policy, policy.appId),
      '--timestamp=none',
      '--detached', sig, file,
    ]);
    return sig;
  };

  const feedName = `ZoomTime-native-arm64-${version}.json`;
  const feedFile = join(directory, feedName);
  writeFileSync(feedFile, JSON.stringify(releaseFeed(version, full, primaryDelta, new Date().toISOString()), null, 2) + '\n');
  const signature = signDetached(feedFile);
  await verifyPinnedData(feedFile, signature, policy);

  const assets = [full, ...deltas, artifact(feedFile), artifact(signature)];

  // Companion signed multi-base delta manifest lets updated/future clients apply verified
  // incremental deltas from any published base version back to v0.10.0.
  let deltaFeedAsset;
  let deltaSigAsset;
  if (deltas.length > 0) {
    const deltaFeedName = `ZoomTime-deltas-arm64-${version}.json`;
    const deltaFeedFile = join(directory, deltaFeedName);
    writeFileSync(deltaFeedFile, JSON.stringify(releaseDeltaManifest(version, full, deltas), null, 2) + '\n');
    const deltaSig = signDetached(deltaFeedFile);
    await verifyPinnedData(deltaFeedFile, deltaSig, policy);
    deltaFeedAsset = artifact(deltaFeedFile);
    deltaSigAsset = artifact(deltaSig);
    assets.push(deltaFeedAsset, deltaSigAsset);
  }

  const source = {
    commit: run('git', ['rev-parse', 'HEAD']).trim(),
    dirty: run('git', ['status', '--porcelain']).trim() !== '',
  };
  const manifestPath = join(directory, 'build-manifest.json');
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        schema: 1,
        version,
        source,
        certificateSha256: policy.certificateSha256,
        bundleTreeSha256: targetTreeDigest,
        base: primaryDelta?.fromVersion ?? null,
        bases: deltas.map((d) => d.fromVersion),
        deltaVerified: deltas.length > 0,
        tool: {
          name: 'Sparkle BinaryDelta',
          version: '2.9.5',
          archiveSha256: '015336b601493e05c237964954bff6191370003d94edefe663724c88840d73cc',
        },
        lockfileSha256: createHash('sha256').update(readFileSync('package-lock.json')).digest('hex'),
        assets,
        physicalAcceptance: 'pending',
        published: false,
      },
      null,
      2,
    ) + '\n',
  );
  assets.push(artifact(manifestPath));
  writeFileSync(join(directory, 'SHA256SUMS'), assets.map((a) => `${a.sha256}  ${a.name}`).join('\n') + '\n');

  return {
    directory,
    version,
    full,
    delta: primaryDelta,
    deltas,
    ...(deltaFeedAsset && deltaSigAsset ? { deltaFeed: deltaFeedAsset, deltaSignature: deltaSigAsset } : {}),
    assets,
  };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const args = process.argv.slice(2);
  let fromGithub = false;
  let minVersion = DEFAULT_MIN_DELTA_BASE;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from-github') fromGithub = true;
    else if (args[i] === '--since' && args[i + 1]) { minVersion = args[++i]; }
    else positional.push(args[i]);
  }
  const app = resolve(positional[0] ?? 'out/ZoomTime-darwin-arm64/ZoomTime.app');
  const explicitPrevious = positional.slice(1).map((p) => resolve(p));
  let cleanupDir = null;
  try {
    let previous = explicitPrevious;
    if (fromGithub) {
      const targetVersion = bundleVersion(app);
      const collected = await collectGithubBaseBundles(targetVersion, { minVersion });
      cleanupDir = collected.workDir;
      previous = [...explicitPrevious, ...collected.bundles];
    }
    const result = await produceUpdate(app, resolve('out/incremental-releases'), previous);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (cleanupDir) rmSync(cleanupDir, { recursive: true, force: true });
  }
}
