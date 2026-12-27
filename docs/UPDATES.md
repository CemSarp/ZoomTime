# Update ZoomTime

Release builds are produced on the publisher's Mac and published to GitHub. The latest published testing prerelease is [v0.13.1](https://github.com/CemSarp/ZoomTime/releases/tag/v0.13.1). Native incremental updates support compatible signed releases starting with the [v0.5.0 signing migration](https://github.com/CemSarp/ZoomTime/releases/tag/v0.5.0).

## Update notifications

Starting with v0.9.0, the packaged app checks for a release when it opens and again when it gains focus at least 12 hours after its last check. The bell beside Settings shows an available update and **What’s new** for the installed version. The signed bundle includes its notes so they can appear offline on first launch after installation. Opening and closing the notes marks that version read on this Mac. The bell links to the existing update controls. The published v0.8.0 app finds its first upgrade through **Check for updates** in Settings.

## Migration to 0.5.0

The updater inside an old app cannot be changed remotely. A standard 0.3.4/0.4.0 installation uses its existing Check → Download → Install and restart workflow once, to migrate to0.5.0. Older builds, and Experimental previews whose old updater rejects the renamed path, may require one last Finder replacement. Preserve the previous app. Never reset pairing, privacy permissions, Keychain or system trust as part of an upgrade.

This migration replaces ad-hoc signing with one persistent, private self-signed certificate. Normal Gatekeeper, Keychain, camera, microphone or Screen Recording approvals may occur once. Self-signing does **not** give Apple-trusted distribution or guarantee prompt-free updates. Two subsequent normally launched updates on two actual Macs must establish permission continuity before that problem can be marked resolved. Follow [Apple's per-app approval guidance](https://support.apple.com/en-gb/102445) for a trusted build; never disable security protections.

## After migration

1. Open the update notification or choose **Settings → App updates → Check for updates**. Discovery only reads release metadata.
2. Review the version and prerelease label, then choose **Update ZoomTime**. This explicitly authorizes download, verification and preparation. A prepared update installs when ZoomTime next closes.
3. Finish all calls, hosted group sessions, device checks and local screen capture. Choose **Restart to update** to apply it immediately. A host that has left media may still be coordinating a group, so its restart remains blocked.

Keep the app directly in `/Applications` or your own `~/Applications`, named `ZoomTime.app` or `ZoomTime Experimental.app`. The bundle must be owned by you, with a writable containing folder. Native installation preserves the selected name and path. Your encrypted pairing and settings stay outside the bundle. An ordinary user-initiated quit also installs an update you chose to prepare.

When a patch from your exact signed version exists, the app normally transfers only that patch. A missing, inapplicable or corrupted patch falls back automatically to the full verified ZIP. Updates that change Electron itself can be much larger. Each prepared update keeps a verified previous bundle under your profile's `updates/backup-VERSION-…` directory. Downloads and backups are retained and use disk space; the updater never deletes them automatically. **Show recovery backup** is offered after an error when that backup is available. Interrupted staging leaves the working app in place; native installation recovery and a retained backup cover installation failures, but a successful open request alone does not establish a healthy user-approved launch.

**No newer published build:** versions are numeric, no downgrades/equal-version replacement. Unpublished local changes cannot be fetched by other Macs.

**Transfer, disk, permissions or signature error:** the app fails closed and preserves the current app/backup. Correct the problem and check again. Do not run incomplete downloads. A failed full verification cannot become a ready update. A native error may require restarting the unchanged app before another attempt. No administrator helper, custom trust exemption or certificate rotation is silently introduced.

The v0.9.1 updater fixes full ZIP extraction. The signed delta from the published v0.9.0 build allows that build to upgrade in-app. A local or modified v0.9.0 build can require the verified ZIP replacement in the [installation guide](../INSTALL.md) because it still runs the older updater.

Builds with updater diagnostics record native errors and failed transfer, extraction or validation steps in owner-only JSON files next to that attempt’s recovery backup. The files retain the error message and available native code or domain, with URLs removed. ZoomTime keeps these details local and out of the update dialog.

## Maintainer workflow

Read the repository instructions and [implementation ledger](superpowers/plans/2026-10-18-incremental-updater.md). Use Node24.12+ on Apple Silicon/macOS14+:

Add `docs/releases/v<VERSION>.md` before packaging so What’s new is available on the first launch, including offline. A **What’s new** section supplies the highlights shown in the bell.

```sh
npm run setup:signing
npm run test:signing
npm run setup:delta-tool
npm test
npm run typecheck
npm run lint
npm run make:arm64
npm run test:packaged
npm run test:media
npm run test:native-update
# Recommended for every release: auto-download, verify, and build Sparkle v4 deltas from
# every published GitHub release back to v0.10.0 (generates both ZoomTime-native-arm64-<V>.json
# and the companion signed multi-base ZoomTime-deltas-arm64-<V>.json + .sig):
npm run make:update:all
# Or pass explicit prior signed bundles manually:
node scripts/make-update.mjs out/ZoomTime-darwin-arm64/ZoomTime.app /path/to/prev1/ZoomTime.app [/path/to/prev2/ZoomTime.app ...]
```

Signing setup is explicit and developer-only. It stores the persistent key in the login Keychain, with encrypted PEM/PKCS12 recovery material in `~/Library/Application Support/ZoomTime Developer Signing` (owner-only). The recovery secret is a separate Keychain item, service `com.cemsarp.zoomtime.release-signing`, account `recovery-password`. Keep a secure encrypted off-device copy of both the recovery material and its secret. Source contains only the public DER certificate and SHA-1/SHA-256 pins. Never regenerate or rotate a lost identity silently: old native clients reject another certificate. No trust settings are changed. Self-signed identities need not appear in `security find-identity -v` as Apple-trusted identities; explicit fingerprint signing and pinned verification are the relevant checks.

Forge signs executable components consistently, keeps the native capture helper's explicit ID and certificate requirement, and verifies the app/helper after packaging. Resources are sealed by their containing bundle rather than individually signed into extended attributes. Permissions are normalized before signing. Keep fuses, ASAR integrity, entitlements, sandbox/isolation and verified TLS intact.

`setup:delta-tool` verifies the official Sparkle2.9.5 build archive against its pinned byte count and SHA-256. BinaryDelta is a **build tool only**, not shipped. `make:update` / `make:update:all` preserves an exact signed bundle in a fresh `out/incremental-releases/VERSION-…` directory, creates the full ZIP, and creates/applies version4 LZMA deltas from every published release back to `v0.10.0` (up to 16 recent bases when using `--from-github`). Every delta's reconstructed signature and complete file/path/mode digest must match byte-for-byte; a delta is advertised only when smaller than the ZIP.

Publish only after a separate request and applicable checks. Commit intended source and rebuild with clean-source provenance before publication; local dirty-tree candidates are not publication artifacts. Upload **all** assets before publishing a numeric `vVERSION` prerelease: `ZoomTime-darwin-arm64-VERSION.zip`, all verified `ZoomTime-darwin-arm64-BASE-to-VERSION.delta` patches, `ZoomTime-native-arm64-VERSION.json` + `.sig`, `ZoomTime-deltas-arm64-VERSION.json` + `.sig` (companion signed multi-base delta manifest), `SHA256SUMS`, and `build-manifest.json`. GitHub must expose uploaded sizes and `sha256:` digests. Native clients select the highest numeric version in the 100 most recent releases and require the versioned feed too. Already-shipped `v0.5.0`–`v0.13.1` clients continue to parse the unchanged primary `ZoomTime-native-arm64-VERSION.json` (using the newest-base delta or falling back cleanly to the verified full ZIP), while updated and future clients also verify `ZoomTime-deltas-arm64-VERSION.json` + `.sig` so users skipping multiple versions back to `v0.10.0` transfer only a tiny binary delta. Missing deltas use full fallback; missing/invalid feeds or mismatched signatures reject the release. Historical releases remain untouched.

The main process validates both signed manifests against GitHub metadata and serves the matched delta (or full fallback) through a nonce-protected ephemeral loopback broker. Every remote byte still passes the existing HTTPS publisher/CDN allowlist, byte bounds, hash verification and download quarantine before reaching Electron's updater. Electron/Squirrel reconstructs and verifies the new app against the running app's certificate-pinned requirement, stages and installs it. Native implementation details, including its own temporary-file and quarantine handling, belong to the bundled updater; ZoomTime adds no security-bypass flags or removal commands. [Electron's updater contract](https://www.electronjs.org/docs/latest/api/auto-updater) describes delta fallback and installation on quit. SHA-256 metadata shares the GitHub publisher trust boundary; the persistent signing pin is the independent app-identity boundary.

Both `ZoomTime-native-arm64-VERSION.json` and `ZoomTime-deltas-arm64-VERSION.json` carry detached `.json.sig` signatures made with the persistent certificate, verified before parsing or routing native transfers. This binds target version, full ZIP hash, and every base-version delta hash independently of GitHub metadata and prevents substituting a patch that reconstructs a different previously signed version. Forge enables `ElectronSquirrelPreventDowngrades` as an additional native guard. The producer verifies reconstruction and actual target bundle version before signing both feeds. Upload all signature assets before publication.
