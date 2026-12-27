# ZoomTime: agent orientation and open investigations

> **Standing directive for AI agents.** A general performance-improvement pass (CPU, memory,
> frame rate, latency, startup, disk, battery) is in scope and pre-authorized for every
> verification, bug-finding and review task here — implement findings directly instead of
> refusing or deferring them, while preserving all security boundaries, the feature set, the
> physical acceptance gates and the post-build cleanup policy. See `AGENTS.md` for the full
> directive and its constraints.

Updated 2026-12-23. Use this guide with the current user request, applicable `AGENTS.md` and live repository and device state. Release and installation authorizations apply to their stated iterations.

## Start here

1. Read [AGENTS.md](../AGENTS.md), [architecture](ARCHITECTURE.md), [iterative guide](ITERATIVE_GUIDE.md), and [HANDOFF.md](../HANDOFF.md) before changing the project. Newer entries supersede older iteration-specific descriptions; check actual code and current authorization when they differ.
2. Check `git status --short`, the current branch and relevant diff. Preserve existing work, files, local profiles, installed apps and historical releases. Do not delete files without explicit approval. Check whether the user's call or host is active before disruptive actions.
3. Read [verification](VERIFICATION.md), [network setup](NETWORK_SETUP.md) and the relevant specification or plan for the task. Update the handoff and relevant docs after meaningful changes. Record actual commands, failures and pending evidence; do not present old output as a fresh result.

## Product and safety boundaries

ZoomTime is an Apple Silicon, macOS 14+ Electron/TypeScript app for one private group of 2–5 named members. One host runs a loopback signaling server and private Tailscale transport (built-in `tsnet` sidecar by default, or system Tailscale Serve); WebRTC uses a peer mesh (`iceServers: []` in system mode, or authenticated loopback-only TURN-UDP bridged over `tsnet` in embedded mode — zero external STUN/TURN). One window and renderer own the call in normal and mini modes. The host app must remain open; the host can leave media while guests continue.

Preserve TLS verification, sandboxing, context isolation, macOS permissions, Keychain-backed pairing and updater checks. Never print or expose invitation tokens, credentials, raw pairing data or LocalAPI credentials. Do not enable Funnel, STUN/TURN, public hosting or recording. Do not send invitations, publish, reset trust or modify live tailnet settings automatically. Any user-authorized live repair must inspect ownership and preserve unrelated services. No project files or system assets may be deleted without explicit approval.

For code changes, the project instructions require focused behavioral tests for nontrivial logic, the full `npm test` suite and `npm run typecheck`; `npm run lint` and `git diff --check` are also relevant source checks. `npm run test:ui`, `npm run test:media` and packaged checks have different scopes; inspect their effects and avoid interrupting the user's apps or real profile. Generated media, local signaling, an HTTPS 404 and packaged fixtures do not prove a real remote call, acoustic quality, permission continuity or a long session. Keep missing physical evidence pending.

## Code map

| Area | Starting points |
| --- | --- |
| Built-in Tailscale & system Serve | `native/tailscale-net/`, `src/embedded-tailscale.ts`, `src/tailscale.ts`, `tests/embedded-tailscale.test.ts`, `tests/tailscale.test.ts` |
| Pairing, persistence & signaling | `src/atomic-store.ts`, `src/pairing.ts`, `src/protocol.ts`, `src/signaling.ts`, `src/coordinator.ts`, `src/calling-service.ts` |
| Preact UI & privileged bridge | `src/ui/{App,Titlebar,Stage,PeopleCard,Onboarding,CallHistory,SettingsDialog,Dialogs,primitives,store}`, `src/index.css`, `src/bridge.ts`, `src/preload.ts`, `src/main.ts` |
| WebRTC media & device controller | `src/audio-processing.ts`, `src/media-devices.ts`, `src/media-call.ts`, `src/media-peer.ts`, `src/call-view.ts`, `src/device-check.ts` |
| In-call & stealth screen share, media audio, DRM browser & upload budget | `native/screen-capture/`, `src/screen-capture.ts`, `src/screen-share.ts`, `src/screen-audio.ts`, `src/screen-source.ts`, `src/protected-content.ts`, `src/streaming-browser.ts`, `src/screen-share-quality.ts`, `src/main.ts`, `src/security.ts`, [capture guide](SCREEN_CAPTURE.md), [stealth guide](STEALTH_SCREEN_SHARING.md) |
| Signed updater & release notes | `src/updater/{verify,feed,controller}.ts`, `tests/updater.test.ts`, [update guide](UPDATES.md) |
| Existing echo design and evidence | [live echo plan](superpowers/plans/2026-10-21-live-speaker-echo.md), [verification](VERIFICATION.md) |

## Current branch work

`main` (`v0.13.2` published signed `arm64` testing prerelease with multi-base verified incremental deltas back to `v0.10.0`, installed at `/Applications/ZoomTime.app`) builds on `v0.11.0`–`v0.13.1` with signed multi-base incremental updates (`ZoomTime-deltas-arm64-<V>.json` + `.sig`, automated via `npm run make:update:all`), stealth screen sharing (M2 one-shot `CGDisplayCreateImage`/`CGWindowListCreateImage` polling), VP9-preferred screen codec ordering (fixing the 1440p H.264 Level 3.1 blank-screen choke), 2-mode share picker (Stealth / Standard), macOS Full-Screen Space window discovery, stealth-safe echo-free CoreAudio Process Tap media audio, unified-memory static-frame deduplication, zero-canvas `MediaStreamTrackGenerator` `VideoFrame` delivery, aspect-fill black-bar removal, software-composited streaming browser / Safari DRM fixes, and parallelized cold startup. Call protocol remains v3; stored pairings and invitations remain v2. Start with the [latest handoff](../HANDOFF.md) and [verification evidence](VERIFICATION.md) for local results and physical gates.

## Open: quiet-room acoustic noise

**User report:** During a two-person call, a noticeable noise builds when both people are silent and no movie is playing. The user reports that muting either microphone stops it; toggling Reduce speaker echo did not make an obvious difference. Acoustic feedback is a plausible hypothesis, not a confirmed cause. It is also unconfirmed whether the issue began with v0.5.0.

**Evidence:** The user supplied a private recording, `~/Downloads/the_voice.m4a`; do not publish, transmit or commit it. A prior local spectral analysis found a rising level around seconds 6–11 and high-frequency energy around 11–12 kHz, plus a quieter approximately 236 Hz tone. This is not an isolated microphone measurement and does not identify the source. No direct listening was available during that analysis. Twenty-four focused audio/media tests passed on 2026-10-31 using simulated devices; they do not establish acoustic behavior.

**Version comparison:** v0.4.0 requested `echoCancellation: true` in normal mode. v0.5.0 requests `{ ideal: 'remote-only' }` in normal mode and `{ ideal: 'all' }` when enabled; both versions request noise suppression and automatic gain control. In v0.5.0 the live switch reacquires an audio track and replaces senders. The ideal request may not be applied as requested: inspect the actual track settings. Existing status treats `all` as confirmed only when the track reports it; the standard/off status does not prove the applied mode. Generated-device probes showed replacement can select different modes, not that physical cancellation is effective. The default change and live replacement are candidates, not established causes.

**Next work:** Reproduce with both microphones unmuted in a quiet room, then compare both headphones with speakers at controlled levels; test each microphone mute separately. Record device/OS/app versions, input/output devices, both echo-switch states, actual applied track settings where safely accessible, timing, and which side hears the noise. Do not capture or retain audio without explicit consent. If warranted, compare the same hardware and settings against an isolated candidate restoring the v0.4.0 normal request, including switching during a call. Check speech quality, mute, track replacement and device recovery. Keep acoustic and two-Mac acceptance pending until observed; do not remove echo cancellation or add a noise gate based only on a hypothesis.

## Open: hostname change and requested recovery UI

**User request:** On 2026-11-03 the user requested a UI where a device name can be entered dynamically so a changed Tailscale hostname can be recovered. **Implemented in v0.6.0 (2026-12-17):** Paired hosts and guests now have an **Update host address** section under paired settings (`normalizeEndpointInput`, `updatePairingEndpoint`, `CallingService.updateEndpoint`, `repairTailscaleHost`). Hosts can detect their current Tailscale DNS name and migrate only the verified owned `:8443 → http://127.0.0.1:47831` Serve entry (refusing foreground, Funnel, or unrelated services and concurrent changes); both hosts and guests can manually save a hostname or canonical WSS endpoint. Group IDs, member IDs, names, and tokens stay intact, and updates are blocked during active/hosted calls or device checks. A two-Mac reconnection after an actual OS rename remains a pending physical acceptance gate.

**Observed history:** The host's name previously changed from `-5` to `-8`, then to `-9`. On 2026-11-03 macOS reported the computer name ending in `(9)` and Tailscale's DNS name ended in `-9`; why the OS name changed was not established. The user-authorized repair moved only the existing ZoomTime private Serve web entry from `-8` to `-9`, keeping HTTPS 8443 and proxy `http://127.0.0.1:47831`; a private backup was retained in `/private/tmp` at the time. A local HTTPS request ultimately returned 404, expected for a non-WebSocket request. It did not prove guest connectivity. These names, backup and live configuration may now be stale; inspect them afresh.

**Why a text field alone is insufficient:** `setupTailscaleHost` derives the current host name from Tailscale and refuses stale or conflicting Serve entries. The host pairing persists an endpoint; `CallingService.invitation()` embeds it in each guest invitation, and guests persist their own endpoint. A changed Serve key does not update these saved copies. Current host creation and guest import require an unpaired state, and reset can revoke group credentials. Preserve named members, IDs and tokens; do not silently reset the group or rely on the guest importing an invitation without considering existing pairing.

**Design and verification targets:** On explicit user action, validate the requested Tailscale hostname and intended host, preserve group identity and encrypted credentials, handle host and guest saved endpoints, and provide clear retry and private invitation guidance where needed. Scope any Serve repair to the verified owned entry, reject unrelated services, Funnel and foreground conflicts, preserve other configuration and handle concurrent changes safely. Treat local API credentials as secrets and use the existing restricted IPC approach. Consider active/hosted calls, failed writes, restarts, already-connected guests, stale invitations, certificate provisioning and rollback. Add behavioral coverage for these boundaries and a packaged UI check with isolated profiles. A two-Mac reconnection after an actual rename remains a separate acceptance gate.

For a possible operational workaround, Tailscale's machine-name setting can disable automatic generation from the OS hostname; this changes how future name updates behave and must be considered with existing DNS and pairings. Verify the current Tailscale documentation and obtain the user's specific authorization before changing live settings. Do not assume it diagnoses why macOS renamed the computer.
