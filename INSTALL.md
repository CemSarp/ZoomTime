# Install or update ZoomTime v0.9.1

This testing prerelease requires Apple Silicon (arm64) and macOS 14 or later. Download the [arm64 ZIP](https://github.com/CemSarp/ZoomTime/releases/download/v0.9.1/ZoomTime-darwin-arm64-0.9.1.zip). Verify it using `SHA256SUMS` in the same release.

## First installation

Extract the ZIP, put **ZoomTime.app** directly in `/Applications` or `~/Applications`, and open it normally. This build is signed with ZoomTime’s persistent signing identity. If macOS requires per-app approval, follow the normal macOS prompts.

## Update from v0.9.0

1. Open **Settings → App updates → Check for updates** or open the bell and choose **Open update settings**.
2. Choose **Update ZoomTime** to prepare the signed incremental update.
3. End calls, hosted sessions, device checks and screen capture, then choose **Restart to update**. The app retains your encrypted pairing, preferences and a recovery backup.

All participants in a call need v0.9.0 or a compatible protocol v3 build. Keep your existing pairing. After installation, the bell beside Settings shows **What’s new**.

If the old updater cannot prepare the update, download the v0.9.1 ZIP and verify its checksum. Quit ZoomTime, back up the previous app, and replace it in Applications with the extracted copy. Your pairing and preferences live separately under `~/Library/Application Support/ZoomTime/`.

## Test screen sharing

Connect to another group member and choose **••• → Share screen…**. Select a display or window and allow Screen Recording in macOS if prompted. Viewers can pin the sharer’s tile. Physical Screen Recording permission, cross-network calls, acoustics and long-session performance remain pending.

[Update guide](docs/UPDATES.md) · [Screen sharing guide](docs/SCREEN_CAPTURE.md) · [Acceptance checklist](docs/ACCEPTANCE.md)
