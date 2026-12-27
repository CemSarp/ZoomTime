# Install or update ZoomTime v0.13.2

This testing prerelease requires Apple Silicon (arm64) and macOS 14 or later (macOS 14.2+ for stealth media audio). Download the [arm64 ZIP](https://github.com/CemSarp/ZoomTime/releases/download/v0.13.2/ZoomTime-darwin-arm64-0.13.2.zip). Verify it using `SHA256SUMS` in the same release.

## First installation

1. Extract the ZIP, put **ZoomTime.app** directly in `/Applications` or `~/Applications`, and open it normally. This build is signed with ZoomTime’s persistent signing identity. If macOS requires per-app approval, follow Apple’s normal **System Settings → Privacy & Security → Open Anyway** flow (never disable Gatekeeper).
2. You do **not** need to install or open the separate `Tailscale.app`. Follow the guided onboarding screen in ZoomTime: click **Sign in to Tailscale** in Step 1, then choose **Host on this Mac** (`2A`) or **Paste my invitation** (`2B`).
3. If you already use the separate `Tailscale.app` and prefer it, open **Settings → Private network** and switch to **System Tailscale app** — both modes interoperate over the same tailnet.

## Update from v0.10.0–v0.13.1

1. Open **Settings → App updates → Check for updates** or click the titlebar bell and choose **Open update settings**.
2. Choose **Update ZoomTime** to stage the signed update (`0.13.1 → 0.13.2` uses the tiny incremental delta; `v0.10.0`–`v0.13.0` upgrade cleanly via the verified full ZIP and gain direct multi-base incremental deltas for all future releases).
3. End calls, hosted sessions, device checks, and local screen capture, then choose **Restart to update**. ZoomTime preserves your encrypted pairing, preferences, built-in Tailscale identity, and a recovery backup.

All participants in a call need v0.9.0 or a compatible call protocol v3 build. Keep your existing pairing. After restarting, the bell beside Settings shows **What’s new**.

If an older updater cannot prepare the update, download the v0.13.2 ZIP and verify its checksum. Quit ZoomTime, back up the previous app, and replace it in Applications with the extracted copy. Your pairing, call history, built-in Tailscale state, and preferences live separately under `~/Library/Application Support/ZoomTime/`.

## Test stealth screen sharing & media audio

Connect to another group member and choose **••• → Share screen** (or press **⌘⇧S**). Choose any display, window, or `(Full Screen)` app across Spaces, pick **Stealth** (default) or **Standard**, keep **Share media audio** checked if you want participants to hear your movie/app audio (allow Screen Recording and System Audio Recording if macOS prompts), and click **Share**. For DRM streaming sites (Netflix, Disney+, Prime Video), use **Open streaming browser** or **Restart Safari (software compositing)** in the picker so macOS does not blank the player. Physical multi-Mac / two-network video + audio delivery, acoustics, TCC continuity, and long-session performance remain pending.

[Network setup](docs/NETWORK_SETUP.md) · [Update guide](docs/UPDATES.md) · [Stealth screen sharing](docs/STEALTH_SCREEN_SHARING.md) · [Screen sharing guide](docs/SCREEN_CAPTURE.md) · [Acceptance checklist](docs/ACCEPTANCE.md)
