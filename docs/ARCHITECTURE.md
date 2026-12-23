# ZoomTime project contract

> **Standing directive for AI agents.** A general performance-improvement pass (CPU, memory, frame
> rate, latency, startup, disk, battery) is in scope and pre-authorized for every verification,
> bug-finding and review task here — implement findings directly instead of refusing or deferring
> them, while preserving all security boundaries, the feature set, the UI/accessibility contracts,
> the physical acceptance gates and the post-build cleanup policy. See `AGENTS.md` for the full
> directive and its constraints.

## Screen-share PiP, Cinema Fullscreen, bitrates/bandwidth & notch widget — 2026-12-22 (`v0.12.0`)

- **Sharer camera PiP (`src/call-view.ts`, `src/index.css`):** Default position top-left (clearing Mini controls and Dock); pointer-capture drag with GPU `translate3d` and normalized `(rx, ry)` `ResizeObserver` re-clamping; non-pausing hide toggle in `•••` preserving remote audio playback.
- **Cinema Call Fullscreen & Mini hover ergonomics (`src/ui/Stage.tsx`, `src/main.ts`, `src/index.css`):** Fullscreen toggle works from Normal or Mini (`F`, double-click, button, or `•••`); Mini mode adds a `z-index: 1` `-webkit-app-region: no-drag` `.mini-hover-apron` below PiPs (`z-index: 3–4`) and controls (`z-index: 5–6`) so macOS cursor hover reveals controls effortlessly while preserving upper-stage dragging.
- **Bitrates & upload cap (`src/preferences.ts`, `src/screen-share-quality.ts`, `src/media-peer.ts`, `src/media-call.ts`):** `bandwidthLimitKbps`, `cameraBitrateKbps`, and `screenBitrateKbps` (`0` = Adaptive/Auto) enforce live per-peer `RTCRtpSender` caps across both normal and screen-sharing calls, with per-stream live kbps telemetry shown in `•••` and Settings.
- **Incoming-call notch widget (`src/main.ts`, `src/incoming-widget.{ts,css}`):** Uses `enableLargerThanScreen: true`, `setAlwaysOnTop(true, 'screen-saver')`, `hasShadow: false`, and `roundedCorners: false` to sit flush at `y = 0` aligned with the MacBook camera notch without macOS's ghost transparent-window outline.

## Streamline refactor & Preact UI architecture — 2026-12-22 (`v0.11.0`)

Architectural streamlining reducing `src/` by **42.8%** (`15,464 → 8,850` lines) with zero feature loss, zero protocol changes (`CALL_PROTOCOL_VERSION = 3`), and identical security invariants:

- **Modular Preact + `@preact/signals` UI (`src/ui/`, `src/index.css`):** Replaced the imperative renderer monolith with fine-grained reactive Preact 11 components (`App`, `Titlebar`, `Stage`, `PeopleCard`, `Onboarding`, `CallHistory`, `SettingsDialog`, `Dialogs`, `primitives`, `store`) and native `light-dark()` + CSS Nesting (`478` lines). `<ImperativeHost>` shields persistent `<video>` elements and `GroupVideoView` DOM identity across Normal/Mini transitions under the exact same strict CSP (`script-src 'self'`, `sandbox: true`, zero `eval`).
- **Direct in-process Host signaling & W3C Perfect Negotiation (`src/signaling.ts`, `src/calling-service.ts`, `src/media-peer.ts`, `src/media-devices.ts`):** Host attaches directly in-memory via `attachHost()` (removing the loopback TCP/WS self-hop while keeping `409 Conflict` for duplicate external host WebSockets). `MediaPeer` uses W3C Perfect Negotiation with module-cached VideoToolbox H.264 preference; `src/media-devices.ts` centralizes microphone hot-swapping, rollback, and stream teardown for `MediaCall` and `DeviceCheck`.
- **Consolidated updater, persistence & declarative IPC (`src/updater/{verify,feed,controller}.ts`, `src/atomic-store.ts`, `src/bridge.ts`, `src/preload.ts`, `src/protocol.ts`):** Deleted superseded legacy v0.3–v0.4 updater modules and merged 7 files into 3 (`763` lines total); unified `0o600` atomic file persistence into `src/atomic-store.ts`; generated the 58-method preload bridge from declarative `IPC_INVOKE`/`IPC_EVENTS` tables (`src/preload.ts` = 19 lines); compacted `src/protocol.ts` (`178` lines) with typed combinators.

## Deep hardening, performance & UI polish revision — 2026-12-21 (`v0.10.1`)

Head-to-toe engineering audit across every layer without weakening any security boundary or adding runtime dependencies:

- **Go sidecar (`native/tailscale-net/`) & IPC (`src/embedded-tailscale.ts`):** Disabled `pion/turn` stderr logging and set helper `stdio: ['pipe', 'pipe', 'ignore']` to prevent kernel stderr pipe deadlocks during sustained calls; separated `ipnState` from `lastState` (fixing `"starting"` livelocks and post-`Logout` interactive re-login); added lock-free `tsnet.Listen` + `tls.NewListener`, background cert warming, explicit TLS/dial deadlines, active connection tracking, and a `Wake` command (`NetMon.InjectEvent` + `MagicSock.Rebind` + `ReSTUN`) triggered by Electron `powerMonitor.resume`; tuned `GOMEMLIMIT=128MiB` / `GOGC=100`.
- **Signaling & coordination (`src/signaling.ts`, `src/signaling-client.ts`, `src/coordinator.ts`):** Added a 1.5 s ping probe before returning `409 Conflict` so dead zombie sockets from sleep/network changes are evicted cleanly while live duplicates remain rejected; guarded `ws.once('close')` detachment strictly on `socketByMember.get(participantId) === ws`; added socket identity guards, `reconnectNow()`, `setPaused()`, deferred ICE-restart completion on `attach()`, and fast-path `serializeBounded()`.
- **WebRTC media, screen sharing & Swift capture (`src/media-peer.ts`, `src/media-call.ts`, `src/call-view.ts`, `native/screen-capture/`):** Enabled `bundlePolicy: 'max-bundle'`, `rtcpMuxPolicy: 'require'`, and hardware VideoToolbox `video/H264` preference; fixed double-stop races, stuck 15 fps camera caps after sharing ends, and premature `confirmConnected()` during ICE checking; added `scaleResolutionDownBy: 2` on PiP camera during share, paused hidden screen decoders, gated detailed `getStats()` allocation on Diagnostics visibility, and replaced the 120 Hz `rAF` device meter with an 80 ms sampler. Updated Swift `ZoomTimeCapture` with dirty-frame encoding (+ 1 fps keepalive), atomic source swaps, Rec.709 YCbCr tagging, and buffer reuse (omitting unused `Probe.swift` from production builds while preserving the file on disk).
- **Main process, ringtone, updater & UI (`src/main.ts`, `src/ringtone.ts`, `src/native-*.ts`, `src/renderer.ts`, `src/index.{html,css}`):** Parallelized sidecar startup with window loading, cached packaged `zoomtime://` assets in memory, excluded FaceTime from `desktopCapturer.getSources`, added loop-abort guard and atomic staging to `RingtonePlayer`, required pinned `ZoomTimeNet` verification on incoming `>= 0.10.0` full bundles, fixed UI spacing and removed ellipses from action buttons (`Choose audio`, `Revoke`, `Reset`, `Share screen`), replaced `window.confirm()` with a themed `<dialog id="confirm-dialog">`, and added in-call shortcuts (`M`, `V`, `⌘⇧S`), live titlebar duration (`Connected · MM:SS`), and grouped Displays/Windows share picking.

## Embedded Tailscale (`tsnet`) backend revision — 2026-12-20

User explicitly authorized embedding Tailscale directly inside ZoomTime (Option 2) on branch `tailscale-backend` so users do not need to install or manually launch the separate `Tailscale.app` before calling.

- **Helper (`native/tailscale-net/` → `ZoomTimeNet`):** Static `arm64` Go binary (`CGO_ENABLED=0`) using `tailscale.com/tsnet` (`v1.106.7`) and `github.com/pion/turn/v4` (`v4.1.4`), built with Tailscale's official `featuretags.MinTags` stripping 68 unused subsystems (including `ts_omit_logtail` so zero telemetry is uploaded to `log.tailscale.com`) and `-trimpath -ldflags="-s -w"` (17 MB raw / 6.78 MB gzipped), tuned with `GOMEMLIMIT=64MiB` / `GOGC=50`, pinned-signed as `com.cemsarp.zoomtime.net` (while keeping `build/signing-policy.json` schema 1 backward-compatible for `v0.8.0`–`v0.9.2` updaters).
- **Lifecycle & IPC (`src/embedded-tailscale.ts`):** Startup configuration and per-launch random 24-byte `turnUser`, `turnPass`, and `dialNonce` secrets are passed strictly via stdin JSON (never argv/env). Parent-pipe EOF terminates the sidecar cleanly. Auth URLs are validated strictly against `^https://login\.tailscale\.com/[A-Za-z0-9/_.~-]{1,256}$` in main and opened only on explicit user action. Node identity uses a persisted stable hostname (`zoomtime-<8-hex>` in `userData/tsnet-state/hostname.txt`, `0o600`), eliminating macOS computer-rename breakage.
- **Signaling:** Host uses direct L4 `tsnet.Server.ListenTLS("tcp", ":8443")` → `127.0.0.1:47831` TCP splicing (`sync.Pool` 32 KiB buffers, `TCP_NODELAY`, max 16 connections) with zero `tailscale serve` CLI mutations. Guest uses a loopback-only authenticated dial tunnel (`ZOOMTIME-DIAL <nonce> <host>.ts.net:8443`) into `tsnet.Server.Dial` while `SignalingClient` runs Node.js `tls.connect({ servername, rejectUnauthorized: true })` for full end-to-end TLS verification.
- **WebRTC media bridge (narrow revision of `iceServers: []` for embedded mode):** Because `tsnet` runs in userspace without a kernel `utun` interface, `ZoomTimeNet` runs an authenticated loopback-only TURN-UDP server (`turn:127.0.0.1:<port>?transport=udp`, 4 MiB `SO_RCVBUF`/`SO_SNDBUF`, 16-allocation cap) whose `RelayAddressGenerator` allocates `tsnet.Server.ListenPacket("udp4", "<ip4>:0")` wrapped in a strict Tailscale CGNAT/ULA peer IP allowlist (`100.64.0.0/10` and `fd7a:115c:a1e0::/48` only). `MediaPeer` validates the loopback URL and sets `iceTransportPolicy: 'relay'` in embedded mode to skip unreachable LAN/mDNS probing for 1-RTT ICE connect. Zero external STUN/TURN or cloud relays are added. System `Tailscale.app` mode (`networkMode: 'system'`, `iceServers: []`) remains available in Settings, and both modes interoperate over the same tailnet.

## Screen sharing, People search and update notifications — 2026-12-19

Each pair negotiates one microphone, one camera and one screen transceiver from the start. Sharing uses a single Electron display track fanned out to the peer mesh. Replacing that track starts or stops sharing without changing the connected pairs or camera track. The host still coordinates signaling. The separate screen transceiver and shared-screen status require call protocol v3 on every Mac. Existing v2 pairing data and invitations remain valid.

The primary renderer lists displays and windows through main-owned IPC only after an explicit action in a joined call. Main approves the selected source once, for the same call and trusted frame, for an active video-only user gesture. Electron passes that track directly to WebRTC. Local Swift diagnostics remain separate and require explicit Start. This path avoids re-encoding a helper stream in the renderer and uses the standard macOS permission and privacy indicators. [Screen capture and bandwidth](SCREEN_CAPTURE.md).

The People list scrolls inside the call layout, and search preserves selected recipients. The packaged app checks GitHub release metadata at launch and on subsequent focus at least 12 hours after its last check. The titlebar bell shows availability and notes for the installed version. The existing signed-update flow owns download, staging, restart and backup verification.

## v0.5.0 publication revision —2026-10-21

The user explicitly requested pushing the completed changes and publishing v0.5.0 as a GitHub prerelease, updating the default-branch README, installation/update guidance and release notes. This supersedes earlier iteration-specific no-publication statements. Use a clean source commit, annotated tag and freshly signed arm64 artifacts; retain historical bundles and profiles. The first persistent-identity migration has a full ZIP and signed native feed, with no delta from older ad-hoc builds. Later compatible signed releases can use verified deltas and full fallback.

Fresh publication checks:151 unit tests, generated2–5-client media,8 renderer scenarios, pinned signing fixtures, typecheck/lint and diff checks pass. Native installation fixtures and final packaged artifacts are being verified; final publication evidence follows separately. The occupied-host packaged group remains pending by user choice. Screen Recording permission recovery remains a known bug; real two-Mac permission continuity, network/acoustic and long-session acceptance remain pending. Publication does not replace installed apps or reset trust/TCC. See [release notes](releases/v0.5.0.md).

## Local playback volume revision —2026-10-18

User requested overall app/call voice volume independent of the Mac's volume control plus a level for each remote participant, included before0.5.0 publication. This bounded change uses the existing one-video/one-audio-playback path per remote person. A saved0–100% overall call level multiplies each participant's0–100% local level. Defaults are100%;0 silences playback. No sender gain, microphone state, signaling, WebRTC renegotiation, new capture or audio framework is involved. macOS output volume/mute still sets the final maximum.

Use the stage's **•••** menu in Normal or Mini mode: **Call volume** controls all incoming voices; the named sliders control individuals. Overall level is validated and persisted in the existing private preferences file. Individual levels last for that participation, survive pinning, camera changes and recovery on the same peer/video, and reset to100% after departure/new participation. Renames update literal text/accessible labels without replacing the control. The menu scrolls within the stage at160×90 and320×180; changing layout retains audio/video elements.

No publication or installed-app replacement is authorized by this feature addition. Keep the user’s running host untouched, the packaged host gate pending, and the independent screen-permission/real-device acceptance gates in force.

## Free incremental updater revision —2026-10-18

User authorizes preparing0.5.0 with one persistent self-signed certificate, public certificate pins, encrypted developer-only Keychain recovery backup, and Electron/Squirrel native delta installation. Check only discovers; Update explicitly stages and authorizes installation on next ordinary quit; Restart applies immediately only while no local/hosted group, device check or capture is active. Preserve both supported Applications names/paths, profiles and a verified rollback copy. GitHub HTTPS/metadata/size/hash/quarantine checks remain in a main-owned nonce-protected loopback broker; native code verifies the replacement against the running app’s pinned certificate. Sparkle BinaryDelta2.9.5 is build-only, no new runtime framework/dependency. Normalize before signing and preserve/reconstruct exact signed release bundles. Publication requires another explicit request. One migration approval is accepted, but subsequent permission continuity, screen-capture bug recovery and two-Mac physical evidence remain unproven. This supersedes historical ad-hoc/Finder-only updater descriptions below. See [updater design](superpowers/specs/2026-10-18-incremental-updater-design.md) and [operator guide](UPDATES.md).

Approved 2026-10-13; group-calling revision approved2026-10-17. Audience: one private group of two to five people on Apple Silicon Macs. Each separately plays a movie while seeing the partner in a small live video window above other apps, including native full-screen video. No application-imposed call duration limit or paid service.

## v0.4.0 prerelease publication authorization —2026-10-17

The user subsequently requests source push and release publication with working in-app update discovery/download. Publish protocol-v2 group calling as arm64-only v0.4.0 prerelease, preserving historical builds and the feature-branch workflow. The unresolved screen-share/screen-capture permission bug must be prominent in release/installation notes. No screen transmission, stable-acceptance claim, live tailnet mutation or invitation delivery is authorized.

## Local experimental build authorization —2026-10-17

The user subsequently authorizes an arm64 build and local replacement of ZoomTime Experimental for testing, with its previous bundle preserved. Isolated generated-media/package checks are authorized. This supersedes the source-only build restriction below for that local candidate; regular ZoomTime, release publication, actual pairing invitations and live tailnet configuration remain outside scope. See VERIFICATION.md for observed results; physical mesh acceptance stays pending.

## Group-calling source revision —2026-10-17

The user authorizes source-only implementation of named2–5-person calling in one engine. [Group specification](superpowers/specs/2026-10-17-group-calling-design.md), [implementation ledger](superpowers/plans/2026-10-17-group-calling.md), and [acceptance matrix](superpowers/plans/2026-10-17-group-calling-acceptance.md) define the current contract. Published0.3.4 remains the historical two-person build; no new app/helper build, release or installed replacement is authorized here.

One host-owned five-member encrypted directory, independent random credentials and participant UUIDs; host privilege is separate from joining a call. Anyone selects named online recipients and calls; joined members invite registered contacts. Explicit per-person acceptance, one active call, stable grid/pin/speaker highlight. One shared capture stream feeds at most four isolated WebRTC peers per Mac. Host media Leave retains signaling; host quit/sleep/outage still ends the room. No host failover, public service, STUN/TURN or screen transmission.

Protocol v2 rejects old running builds with update guidance. safeStorage migration preserves legacy credentials and owner-only original-ciphertext backups. All participants must update. Server-assigned pair IDs, deterministic lower-UUID offerers and per-pair generations prevent cross-peer/stale routing. Existing timers become per invitation/pair rather than ending healthy peers. Installation and host Retry remain blocked while coordinating another participant's active call. Native capture/update/security contracts are unchanged. Actual mesh/media/package/physical evidence remains pending until separately authorized and observed.

Historical iteration sections retain the evidence available at their date; this revision takes precedence over two-role/single-peer statements.

## Decisions and why

| Decision | Reason |
| --- | --- |
| Standalone Electron + Chromium WebRTC | Reuse the calling engine, codecs, congestion control, and media encryption. Do not invent protocols. |
| No FaceTime companion | Minimized window capture can pause; there is no supported incoming FaceTime stream integration in this plan. |
| No native Swift/WebRTC client | Building/integrating the native engine adds work; the user selected Electron. |
| TypeScript, plain HTML/CSS, maintained Forge Webpack template | Typed boundaries and maintained packaging without an unnecessary UI framework. Forge 8 calls the template `--template=webpack --typescript`. |
| Apple Silicon (native arm64), macOS 14+ | User revision2026-10-17 retires Intel/Rosetta. Future builds and updates are arm64-only; historical Intel releases stay intact. |
| One BrowserWindow, renderer, shared capture stream, per-remote peer connections and persistent video elements | Mini mode must not reload/reacquire/renegotiate or depend on a large hidden window. |
| Normal 900×600; mini 320×180; minimum mini 160×90 logical pixels | The view must be substantially smaller than FaceTime and freely resizable. Fit video without stretching; do not force an aspect ratio. The normal minimum is 640×420 to keep its instruction/control area usable. |
| Optional muted self-preview in mini mode; self-preview in normal mode | User revision2026-10-15: let each person choose to see themselves; default mini remains partner-only. Mirroring changes only the local element. A relative preview size follows both modes without duplicating media. |
| Documented floating/full-screen workspace APIs | Achieve the central window requirement without extreme window levels or repeated focus stealing. |
| Separate movie playback | No movie streaming, screen sharing, or synchronization subsystem is needed. |
| Tailscale on every Mac; my Mac hosts signaling while open | No public server, third computer, router forwarding, or paid host. The host app and participating apps must run; no offline ringing/push. |
| Loopback backend 127.0.0.1:47831; private Serve HTTPS 8443; /zoomtime | Guest WSS uses a validated tailnet hostname and verified TLS. Host uses authenticated local WebSocket. |
| `iceServers: []`, no STUN/TURN | User explicitly declined relay setup and accepts possible connectivity failure. Never silently add services, SDP address rewriting, insecure Chromium flags, or alternate media transport. |
| Separate random 32-byte credentials for every member | Tailnet membership alone does not authorize a call. Authenticated transport determines role. |
| Main-process safeStorage | Keychain-backed encrypted credential persistence; fail securely when unavailable, never plaintext fallback. |
| Explicit Call/Accept or local device-check action before camera/mic access | User revision2026-10-15 adds a local pre-call check. Opening the app/Settings must not start capture. Camera off stops/releases its track; mute disables transmitted audio. |
| Prefer 720p/30 fps, with selectable 360p/24 or1080p/30; normal speech processing | User revision2026-10-15 requests improved detail and quality controls. Ideal constraints allow hardware fallback; applyConstraints updates a live track without replacing the peer. No fixed bitrate/codec is forced; WebRTC adapts to congestion. |
| System-default devices initially | Avoid a device-management subsystem; support explicit reacquisition after disappearance. |
| Settings and pairing only; no database/history/analytics/recording | Retain only what this private app needs. |
| Unnotarized Mac packages; explicit GitHub Check → Download → Install and restart | User revision2026-10-16 extends verified downloads with user-initiated replacement, preserved backups and normal macOS approval; no startup polling, elevation or paid signing identity. Finder remains the fallback. |

The two people use separate Tailscale identities: invite the guest into the host’s tailnet rather than sharing a login. This preserves independent identity and revocation. GitHub hosts the app downloads/source, not the signaling service; pairing credentials and personal network configuration are never published.

## Trust boundaries and components

- Renderer owns UI, video elements, local tracks, and RTCPeerConnection.
- Main owns window operations, credentials, socket, settings, and OS integration.
- Preload exposes narrow validated commands/events, never generic IPC, filesystem, shell execution, arbitrary network requests, or URL loading.
- Host coordinator authenticates roles and forwards validated signaling. It does not process media.
- Bundled UI; `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`; production CSP, no remote executable UI, arbitrary navigation, or new windows.
- Camera/microphone permission limited to the trusted UI and active explicit call flow. Other permission requests denied.
- Encrypted standard WebRTC media with authenticated signaling, verified HTTPS, and private signaling exposure. No custom cryptography.
- Endpoint compromise and either participant independently recording remain outside the protection offered.

## Implementation and release evidence

On 2026-10-14 the user reported full-screen playback passing on their Mac only and explicitly requested continued software implementation. This revises the old stop-before-networking workflow: implement and test locally, while keeping the partner-Mac, actual two-network, downloaded-installation and long-session checks as release blockers. Never represent generated local media as that evidence. An observed failure on the actual networks still stops release under the agreed no-TURN architecture.

## Connectivity is a physical gate

Private signaling reachability does not prove media reachability. Chromium ICE must find a usable route on the actual two networks. Inspect selected candidate-pair statistics; do not claim all media uses Tailscale from socket reachability.

Tailscale may use its encrypted DERP forwarding even though WebRTC has no TURN. These are separate layers. Another usable direct route, such as IPv6, may be selected; report actual evidence.

If the real two-network call cannot connect, stop this version and document the failure. Changing the no-TURN decision requires an explicit user revision. Free service terms, internet availability, device power, and sleep behavior cannot guarantee uninterrupted calls forever.

## Pairing and signaling

- Explicit member-specific pairing invitation via main-owned clipboard; canonical verified `wss://…ts.net:8443/zoomtime`, random32-byte credential, stable group/host/member UUIDs. Legacy v1 invitations/data migrate, with original ciphertext backup; no v1 call engine.
- One authenticated connection per registered participant, maximum five including host. Reject duplicate clients without evicting healthy sessions. Secrets never enter renderer state/logs/URLs.
- Host manages names, credentials and revocation after atomic secure persistence. Any joined member can invite existing online members into the one active call. Invalid/offline recipient sets reject atomically. Nonparticipants see group-busy state without incoming calls/signals.
- Versioned v2 text JSON, strict keys/UUIDs/SDP/candidate limits. Calls, invitations and peer pairs have independent IDs; every joined membership records the explicit authorized operation UUID. Sender identity comes from authentication, never a client claim.
- Lower-UUID endpoint offers per pair, including guest-to-guest. Offer/answer ordering and pair generation are authoritative. Healthy pairs are unchanged by another member joining/leaving. Rejoin requires a fresh invitation.
-64KiB/message, binary/compression denied, bounded buffers. Control100/10s, each authorized pair100/10s, aggregate500/10s per member; reconnect retains budgets. Unknown pair IDs consume control budget.
- Invitation60s, request acknowledgement30s, permission60s, pair connect30s, outage debounce5s, one ICE restart per pair/outage, recovery30s. Heartbeat20s/two missed replies. Healthy calls have no duration limit.
- Guest signaling expiry removes only that membership; host expiry ends the room. Delayed snapshots/capture/SDP/ICE cannot restore departed or cancelled memberships. Failed pairs stay explicitly degraded while other links work. Below two participants after a call starts ends the call and releases devices.
- Separate Tailscale identities and narrowly scoped pairwise grants; signaling8443 alone does not prove guest-to-guest host-candidate ICE routes. No automatic grants/Serve changes, Funnel, TLS bypass or silent fallback. Keep no-TURN physical failure as a release blocker.

## Window contract

One persistent renderer across normal/mini transitions; no renderer reload or second hidden media-owning window. Free resize, aspect-fit, remembered separate bounds, recovery onto available displays. Native Dock minimize can hide the window; the Mini action keeps the partner visible.

Mini controls remain available on hover and keyboard focus and fit at 160×90: mute, camera, restore, hangup. Normal mode includes partner, muted self-preview, call controls, and status. Mini optionally shows that same self-preview with the same relative size; resizing and mirroring never touch transmitted tracks. Native full-screen exit is asynchronous: mode changes and Dock minimize wait for leave-full-screen, and full-screen/maximized bounds never replace saved normal geometry. Camera-off/stale/reconnecting must not masquerade as live video. Close/quit ends capture. Do not repeatedly steal movie keyboard focus.

The historical 0.1.0 window probe used explicitly synthetic animation. Version 0.2.0 replaces it with persistent partner/self video and real calling controls. The renderer session ID and uptime remain diagnostic only; they do not claim a media connection.

## Failure behavior to preserve

| Condition | Expected behavior |
| --- | --- |
| Tailscale down / host app closed | Distinct network/host-unavailable status; no misleading camera error. |
| Signaling works, media fails | Explain no-TURN connectivity limitation; stop at gate. |
| Invalid pairing / third client / conflicting instance | Reject and provide explicit recovery. |
| Cancel during permission/capture await | Ignore late callbacks; stop late-returned tracks. |
| Camera denied/unavailable/busy | Explain and offer explicit audio-only continuation if mic works. |
| Microphone denied | Explicit permission recovery; no silent normal-call success. |
| Camera off / mic muted | Release camera track / disable transmitted audio; accurate status. |
| Device unplug / AirPods change | Explicit reacquire system default; physically test routing. |
| Brief outage | Bounded signaling reconnect/ICE restart; reject stale generations. |
| Recovery exceeds 30 seconds | End and release all devices. |
| Sleep/lid close/wake | Disconnect; no promise through sleep or automatic new camera session. |
| Renderer reload/crash/app close | Idempotent cleanup, best-effort hangup, unconditional local release. |
| Stale remote video | Detect from media statistics, not socket connectivity alone. |
| Monitor removed / changed scale / off-screen saved bounds | Clamp bounds onto a usable display; preserve restore controls. |
| Keychain fails / update changes signature | Fail securely, explain prompts/re-pairing; no plaintext fallback. |
| Downloaded build blocked | Supported per-app approval for trusted package; never global Gatekeeper disable or broad quarantine removal. |

Use headphones for initial tests; echo cancellation cannot guarantee removal of local movie audio from speakers.

## Exclusions

No chat, accounts database, call recording, analytics, movie streaming, playback synchronization, mobile apps, contact discovery, public deployment, hosted STUN/TURN, custom codecs/cryptography, or unattended/background updates. Explicit install/restart and local screen diagnostics are user-requested exceptions below.

## Module ownership and lifecycle reasons

| Module | Responsibility and reason |
| --- | --- |
| protocol.ts | Strict, versioned endpoint/invitation/message validation shared by both sides, avoiding inconsistent trust boundaries. |
| coordinator.ts | Server-assigned call/invitation/pair IDs, deterministic pair offerers, transitions and deadlines. One authority resolves simultaneous requests and rejects stale negotiations. |
| signaling.ts / signaling-client.ts | Main-owned authenticated WebSockets; private loopback binding, limits, heartbeat, TLS checking, reconnect. Credentials never enter the media renderer. |
| pairing.ts | Atomic safeStorage ciphertext persistence; no plaintext fallback or bundled credentials. A failed reset stops the listener but reports that disk revocation is incomplete. |
| calling-state.ts | Browser-safe sanitized state, event and capture-action contracts; no runtime import of main-owned dependencies. |
| calling-service.ts | Participant/session/capture authorization, pairing/reconnect/revocation and OS interrupts. Cancelled IDs are remembered so delayed snapshots cannot revive them. |
| main.ts / preload.ts | Single-instance window and OS integration; exact-frame IPC and media permissions. The bridge exposes operations rather than machine-wide capabilities. |
| media-call.ts / media-peer.ts | One shared capture and isolated per-peer connections/queues/recovery; epoch/generation guards stop late work. The answerer reuses offered transceivers to avoid one-way media. |
| renderer.ts / call-view.ts | Named call controls and stable keyed videos, grid/pin/speaker state; elements survive mode changes. |

Permissions are requested after Call/Accept; main grants a limited capture lease before a call ID exists. Local cancellation withdraws it. Active-call camera/device retries require an explicit action. Late capture results are stopped. Camera off stops its track; mute disables audio before any recovered track can reach an active sender. Quit/crash/close/sleep all interrupt the session; wake does not start a new one.

Negotiation messages are serialized and bounded early ICE is queued until the matching remote description. Each pair generation increases once per outage, while sender/peer identity persists. Working media continues during a brief signaling outage; the 30-second recovery deadline prevents indefinite abandoned sessions. Statistics expose only coarse candidate-route labels, packet/frame counts, rates and RTT, never raw SDP/IP addresses or secrets.

## Sources

- [Apple window capture behavior](https://developer.apple.com/videos/play/wwdc2022/10155/)
- [FaceTime URL integration](https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/FacetimeLinks/FacetimeLinks.html)
- [WebRTC peer connections](https://webrtc.org/getting-started/peer-connections)
- [Apple settings guidelines](https://developer.apple.com/design/human-interface-guidelines/settings)
- [Apple windows guidelines](https://developer.apple.com/design/human-interface-guidelines/windows)
- [Electron windows](https://www.electronjs.org/docs/latest/api/browser-window/)
- [Electron security](https://www.electronjs.org/docs/latest/tutorial/security)
- [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)
- [Forge Webpack](https://www.electronforge.io/config/plugins/webpack)
- [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
- [Tailscale connection types](https://tailscale.com/docs/reference/connection-types)
- [Apple app approval](https://support.apple.com/en-gb/102445)

## 2026-10-15: user-requested setup and UI revisions

Host setup can now run fixed Tailscale commands after the user presses Host. Main opens only the known installed Tailscale application, uses execFile with fixed argument arrays/timeouts/output limits (no shell), derives/validates the actual hostname from status, checks HTTPS eligibility and Serve state, rechecks before changing its free8443 port, then verifies the owned result. Existing owned service is reused. Conflicting/old-hostname/Funnel/foreground services are refused. No automatic live tailnet changes occur during development tests or startup, no account grants/reset/Funnel commands exist, and no arbitrary command/URL bridge is exposed. Join opens/connects Tailscale but never runs Serve. First-time user sign-in, VPN approval and HTTPS/account-owner approval remain interactive. The old manual endpoint flow is kept under Advanced for already configured hosts.

System light/dark colors, familiar controls, focused call actions and a grouped modal Settings view apply Apple’s hierarchy and accessibility guidance within the existing single renderer. The menu offers Settings with Command-comma. No UI framework or dependency was added. Camera settings join geometry in the private atomic preferences file; old geometry-only files migrate with safe defaults. Pairing storage remains encrypted and separate.

## 2026-10-15: local device check

The user requested a local camera preview and live microphone listening. A DeviceCheck module in the existing renderer owns a temporary stream and Web Audio context, with a separate main-process120-second authorization lease. That lease cannot authorize call signaling and is denied while a call/call capture exists. Call initiation/incoming ringing, mini, settings close, reload, sleep and quit stop/revoke the check. Epoch guards discard late capture results; failed checks release tracks and permission. No peer connection, network transmission, recording, persisted monitoring choice or additional BrowserWindow is involved.

The microphone feeds an analyser then a gain node connected to the current output. Gain is initially zero: Chromium requires an active output path for reliable meter samples. Explicit listening changes gain to0.6; disabling it restores zero. Closing the check closes the audio context and stops all tracks. The preview is always muted and uses the existing mirror/quality preferences. Headphones avoid feedback during live listening. The main/renderer timers cap even a pending permission prompt at two minutes; macOS approval cannot be bypassed. Camera/microphone usage descriptions now include the explicit device-check purpose.


## 0.3.2 user-requested update checks

The user revised the original manual-only distribution scope and explicitly chose **verified download + guided installation**. Main owns the fixed public GitHub releases-list request, numeric version/architecture selection, bounded HTTPS download, digest verification and Finder reveal. No GitHub credentials, telemetry, arbitrary URL/path arguments, remote UI, new BrowserWindow or renderer network permission is introduced. Updates never install themselves or interrupt a call.

Use the releases list because GitHub's latest endpoint excludes prereleases; select the highest numeric vMAJOR.MINOR.PATCH among the100 most recently published entries, ignoring drafts. The current private candidates use GitHub's prerelease flag, which is shown before download. Reject downgrade/equal versions, missing/duplicate architecture assets, mismatched canonical publisher URL, missing SHA-256/invalid size, untrusted/non-HTTPS redirects and incomplete/changed bytes. Limits: metadata4MiB/15s, archive512MiB/10min,3 redirects, one check/download at a time. Fixed GitHub release CDN hosts are allowed with normal certificate validation. GitHub HTTPS metadata/digest verifies transport/integrity; it is not an independent publisher signature and a compromised release publisher remains a risk.

A unique private subfolder in Downloads prevents overwrites. A fixed main-owned JXA script calls Apple's Foundation quarantine-properties API before any bytes arrive, then reads back the quarantine attribute. Paths/URLs are passed as execFile arguments, never interpolated into script or shell code. Quarantine failure blocks installation readiness. Verify size/SHA-256 before renaming the .download file to ZIP, and recheck before Finder reveal. Failed/abandoned downloads stay isolated with .download suffix; no app files, profiles or prior downloads are deleted. Closing the app interrupts downloading; no resume service or persisted updater database.

Electron's built-in macOS updater requires consistent signing. Our ad-hoc build's designated requirement contains its exact cdhash, so a different build cannot satisfy that requirement. We do not disable signature validation or implement a privileged replacement helper. Finder/Archive Utility and the supported per-app macOS approval flow handle extraction/replacement; users end their call and quit first. Pairing/window settings remain outside the bundle, but ad-hoc signature changes may trigger Keychain/media approval. First-install/update approval on the partner's Mac remains a physical acceptance requirement.

Sources: [Electron autoUpdater](https://www.electronjs.org/docs/latest/api/auto-updater), [GitHub releases API](https://docs.github.com/en/rest/releases/releases), [Apple quarantine properties](https://developer.apple.com/documentation/foundation/urlresourcekey/quarantinepropertieskey). This is the sole update exception to the original exclusions: no automatic installation or background updater.


## 0.3.3 guest CLI compatibility fix —2026-10-16

Guest WSS pairing does not require a functioning Tailscale command-line interface. Both roles still explicitly open the installed app and attempt the existing bounded status/auto-connect path. If status is unavailable, non-JSON or structurally invalid, guests can import the captured clipboard invitation and use the authenticated verified-TLS socket as the signaling reachability check. They must connect Tailscale in its GUI when automation is unavailable. No successful network state is inferred from this fallback. Hosting remains strict because it needs CLI status and private Serve configuration. Known offline/sign-in states retain actionable failures; supported stopped sessions still use the existing fixed up command. Clipboard text is read before opening another app so async setup cannot replace the intended invitation with later clipboard contents. Secrets remain main-only and validation is unchanged.

The old main-process JSON.parse leaked a SyntaxError for text starting The Tailscale, before the already-redacted invitation parser ran. A shared tested connection helper now applies the role-specific requirement and a redacted host error. No CLI output, personal status/network details, invitation or credentials are printed. No system setting, TLS, tailnet permission, signaling schema, media or capture-policy change.

## 2026-10-16: Safari full-screen overlay candidate

The user reported that the actual Mini window disappeared over Safari full screen. The old normal-type BrowserWindow could report visible/always-on-top/all-workspaces while not appearing in the native on-screen window list alongside Safari. Raising it from floating to modal-panel or status, and explicitly setting accessory activation policy, did not resolve that observed probe. Do not equate Electron flags with physical overlay visibility.

The candidate uses Electron's documented `type: 'panel'` on the same persistent BrowserWindow. Its nonactivating native window behavior is designed for other apps' full-screen Spaces. An isolated panel probe appeared in the on-screen window list alongside Safari at ordinary floating level3; no focus timer, elevated screen-saver level, second window, renderer recreation or native addon is added. Panels default to floating, so startup explicitly restores normal window level; existing Mini transitions alone enable floating.

Tradeoff: Electron panels force all-Spaces membership even in normal mode. Normal mode is not always-on-top but can follow desktop changes. Its existing full-screen capability, Dock minimize, keyboard controls and geometry still require actual packaged regression checks; merely accepting setFullScreenable(true) is not proof of native full-screen success. Do not ship if those regress. The alternate modern AppKit collection behavior experiment is inconclusive because Safari was no longer on-screen; its ignored native prototype is not part of the app.

User requested continued code investigation while actively using Safari. No further Safari manipulation is authorized by that request. Controlled Safari enter/exit/video-full-screen/Space transitions and partner-Mac checks remain pending. This is a local candidate, not a verified or published fix.

Source: [Electron44.7.1 macOS panel contract](https://github.com/electron/electron/blob/v44.7.1/docs/api/structures/base-window-options.md#macos) and [panel implementation](https://github.com/electron/electron/blob/v44.7.1/shell/browser/ui/cocoa/electron_ns_panel.mm).

## 2026-10-16: independent always-on-top settings

User revision: both normal and Mini modes have separate persistent boolean choices. Defaults preserve regular=false/Mini=true, including migration from older or malformed preferences. The main process applies the active mode's choice at creation, every mode transition and each validated preferences update, using the existing floating level when enabled and normal level when disabled. Settings uses two labeled keyboard-accessible switches in the existing modal; changing the inactive mode's preference does not change the current mode's level. It never changes media, focus, native full-screen capability or workspace membership. Disabling topmost allows other windows to cover the app; it does not remove the panel's all-Spaces behavior. Settings persistence failures retain the existing visible warning.

The existing narrow preference bridge now validates all six fields, with exact keys and types; credentials and permission handling are unaffected. Window state includes a read-only native alwaysOnTop value so packaged checks can verify the actual OS-facing flag rather than merely echoing a preference. New focused tests cover all four combinations, malformed booleans, legacy migration and persistence. Packaged smoke now covers native flag changes, repeated mode transitions, renderer continuity and a Settings switch; that GUI run remains pending while Safari is in use.

## Historical2026-10-16: experimental speaker echo reduction

Superseded for0.5.0 by the live-switching revision below; retained as the original implementation/design record.

User requested an optional attempt to keep movie/computer playback out of the outgoing microphone while using speakers. Ordinary call echoCancellation/noiseSuppression/autoGainControl remain enabled regardless of this switch. The new persistent speakerEchoReduction boolean defaults false and migrates old settings without opting in.

Use the standard echoCancellation ideal "all" constraint when acquiring a microphone, with ordinary noise suppression/gain processing. This lets the bundled engine use its system-audio reference when supported, while a device lacking that optional mode can continue a normal call. Read the acquired track's actual getSettings().echoCancellation: only "all" is reported as applied; boolean true, remote-only or absent means unavailable for the experiment. Capability advertisement alone is insufficient. This is an attempt at cancellation, not a guarantee of silence or a speech/music classifier.

Apply the preference to the next call, explicit device reacquisition or local device check; the switch never starts capture or changes an active track. Snapshot the preference for each pending capture to keep asynchronous results consistent. Existing epoch guards, late-track stopping, mute preservation, permission leases and cleanup remain in charge. Device checks use the same constraints and status so the user can inspect the available mode before calling. No custom DSP, extra dependency, alternate media transport or system/Chrome flags are added.

User scope revision permits the engine's internal system-audio reference solely for the optional microphone cancellation. macOS may require system-audio consent, and refusal/unsupported behavior must never be bypassed. The packaged NSAudioCaptureUsageDescription explains this optional reference instead of inheriting Electron’s generic text. No additional entitlement is added. No JavaScript system-audio stream, screen capture, file recording, playback mixing or system-audio transmission is added. Only the processed microphone track is sent. Do not add entitlements, screen-capture permission handlers or force-enable browser features to make this work. Off means ordinary echo cancellation, not raw/unprocessed audio.

UI labels it Experimental and distinguishes enabled-for-next-session, standard, applied and unavailable. Both Macs should enable the option if both use speakers. Loud playback, room acoustics, routing and simultaneous speech can leave leakage or affect voice quality. Hardware acoustic efficacy, permissions, CPU and cross-application movie playback require physical tests; fake devices prove lifecycle/constraints, not sound removal.

Source: [W3C echo cancellation modes and ideal constraints](https://w3c.github.io/mediacapture-main/#dom-echocancellationmodeenum-all).

## 2026-10-16: user-initiated install and restart

The user revised the previous guided-Finder choice: future updates should replace the app without requiring them to delete/drag the old bundle. Download the published prebuilt ZIP; never compile source, clone a repository or require Node/Xcode on the recipient Mac. Flow remains explicit Check → Download → Install and restart, with prereleases labeled. No startup polling or installation during a call/check. This supersedes the earlier Finder-only restriction; first installation of this updater-enabled build still uses the old updater/Finder because previous binaries cannot gain new code retroactively.

Why a small helper: macOS cannot safely replace the running bundle before it quits. A headless child of the current packaged Electron executable reuses its bundled Node runtime; it creates no BrowserWindow, takes no single-instance lock, uses a separate temporary profile, and has no camera/call/network UI. It validates a private main-owned job, signals readiness, waits for the parent PID to exit, replaces the bundle and opens it through normal LaunchServices (`open -n`). It cannot install arbitrary paths, accept renderer-supplied releases, elevate privileges or bypass Gatekeeper. No new native helper/toolchain or update server is required. Main rechecks call/check state before quitting, rejects new capture during installation, and ends local app resources through the existing quit lifecycle.

Boundaries: main derives only /Applications/ZoomTime.app or this user's ~/Applications/ZoomTime.app from the running executable. Refuse development, Downloads, disk-image, translocated, symlinked, non-owned and non-writable installations. Verify the downloaded ZIP's GitHub SHA-256/size again, copy into a new owner-only update job, reverify, and quarantine it. Extract into a new hidden sibling directory so final moves stay on the same filesystem. A pinned pure-JavaScript yauzl3.4.0 reader is used instead of a handwritten ZIP parser or an unsupported native/internal extractor. It is the only new runtime dependency (plus its pend dependency); types are development-only.

ZIP guards: exactly the ZoomTime.app root; no traversal, absolute/control/backslash paths, case/Unicode duplicate names, encryption, special files, writes under symlinks or escaping/broken links. Maximum20,000 entries and2GiB expanded bytes. Stream regular files exclusively; create validated internal framework links last and resolve them within the app. Then verify exact bundle ID/executable/version, the agreed14.0 deployment floor, CPU architecture, deep/strict code signature and quarantine. These checks are repeated in the helper before the parent quits. Code signing proves integrity, not an independent publisher identity for ad-hoc builds; the existing verified GitHub release/HTTPS boundary remains the publisher trust root. A compromised publisher account is still a risk.

The private job contains only paths, versions, process/inode identity and public release metadata. It is under Application Support/ZoomTime-update-jobs, with owner-only directory/file permissions, strict job naming/schema/UUID/role-free identity and fixed target derivation. Helper binds the job to its actual parent PID, verifies current device/inode to avoid replacing a concurrently changed installation, rejects downgrade/invalid metadata, times out without changes if the parent does not exit, and keeps a small stage journal. Renderer gains only no-argument installUpdate; no shell, file path, arbitrary request or raw IPC bridge.

Replacement renames the old app to a unique visible ZoomTime-previous-VERSION-UUID.app backup, moves the staged app into its original path, and reopens through LaunchServices. If placement/open returns an error, move the candidate back and restore the previous bundle; the helper attempts reopening the old app and reports the result on normal startup. No existing bundle, backup, user profile, archive or failed staging directory is deleted. These are two checked renames, not an atomic directory exchange: a crash/power loss between them can require manually restoring the preserved backup in Finder. Backups/download jobs consume disk space and are retained until the user elects to remove them.

Quarantine is set on the download and staged app and never removed. No Squirrel signature requirement is disabled; Electron's built-in updater is not used because ad-hoc signatures change between builds. Normal Gatekeeper and Keychain prompts can still require a local user action. LaunchServices returning success is not proof that Gatekeeper approved or the new app stayed healthy; no silent approval, automatic trust exception or guaranteed unattended restart is claimed. A per-app approval/real upgrade on both Macs remains a physical gate.

Sources: [Electron automatic updater signing requirement](https://www.electronjs.org/docs/latest/api/auto-updater#macos), [yauzl ZIP reader and validation](https://github.com/thejoshwolfe/yauzl).

## 2026-10-17: native screen capture scope revision

The user explicitly requested ScreenCaptureKit discovery/SCStream, Metal or Core Image composition, hardware H.264 and a testable local transport. This supersedes the original screen-capture/local-recording exclusion for this feature. It does not authorize FairPlay decryption, system-security changes, FaceTime integration, publication or live tailnet changes. The existing WebRTC camera/microphone call remains unchanged. The native Swift helper is a capture worker, not a replacement native calling client.

`ScreenCapture` in main owns a bundled, architecture-specific executable, permission/discovery operations, unique private output directories and lifecycle. No helper or TCC request runs on startup/Settings open. Allow preflights the existing grant before making at most one consent request per app session; Screen Recording settings opens the fixed OS pane explicitly; Refresh preflights permission and enumerates ScreenCaptureKit content. Renderer receives source descriptions and bounded status only; selection accepts one display or one to four distinct UInt32 window IDs, never paths or commands. Native code validates selection again. FaceTime windows are excluded from selection, and the display filter excludes any FaceTime application supplied by ScreenCaptureKit. No new entitlement or security setting is added.

`StandardScreenCaptureSource` and `WindowCaptureSource` feed SCStream BGRA frames to one serial compositor queue. Each source retains only its latest image; queueDepth=3. Idle reuses its valid image; blank/suspended/stopped/error clears that tile and reports unavailable/protected-unknown. A disappeared source cannot stop other tiles. Source changes validate IDs before stopping old streams, reject stale callbacks by generation and retain the encoder/file. Core Image uses a Metal device, sRGB, aspect-fit tiles and a CVPixelBuffer pool capped at six allocations. Output is fixed 1280×720 at approximately 30 fps. Stream aspect fit may introduce additional letterboxing; no stretch is applied.

`VideoEncoder` requires and queries VideoToolbox hardware H.264, uses realtime mode, disables frame reordering, targets 4 Mb/s and inserts keyframes at most every 60 frames. At most three submissions can be pending through encoding and transport; pressure drops and counts scheduled frames. A serial output queue keeps file I/O outside the statistics lock and drains before close. `Transport` accepts real CMSampleBuffers; `LocalFileTransport` converts AVCC NALs to Annex B including SPS/PPS at keyframes. Exclusive owner-only file creation never overwrites previous output. First complete composition also saves an owner-only PNG. Raw H.264 has no container timestamps/audio; interpret at 30 fps. There is no partner transport in this iteration.

Stop/Settings close/mini/reload/crash/sleep/quit revoke capture; quit waits for drain with a five-second helper-kill fallback. Parent pipe EOF also stops the worker. Installing updates is refused while capture/discovery is in use. Private probes are not production sources. ScreenCaptureKit supplies no reliable FairPlay flag in the frame metadata used here; UI explicitly reports protected capture unsupported and protection state unknown. Black pixels are not classified as DRM. Detailed capabilities, reproduction and pending physical gates: SCREEN_CAPTURE.md.

## 2026-10-17: arm64-only source branch and permission correction

User requested branch `codex/screen-capture`, source push, Intel deprecation and no new builds/releases. `requireAppleSilicon` is shared by startup, update selection/staging, Forge packaging and native build/test scripts. Generic package/make commands target arm64; checksums ignore retained Intel archives. Version0.3.4, existing releases and artifacts remain unchanged. Earlier dual-architecture notes are history.

The user reports granting screen permission but seeing repeated requests and denied capture. Read-only tccd logs show the current ZoomTime responsible process failing its saved code requirement for ScreenCapture, followed by “does not allow prompting; returning denied.” Earlier Codex-launched capture tests attributed responsibility to Codex, so their grants do not establish independently launched ZoomTime permission. This corrects the earlier evidence scope. Ad-hoc designated requirements can change with each build; a saved grant for another code hash does not authorize this copy. Do not weaken designated requirements, TCC or signing to preserve it.

Allow now preflights permission, skips the request when already granted and does not repeatedly request after a failed attempt in the same session. It still rechecks permission on every explicit retry so a new valid grant can recover. Native denial carries a fixed `screen-permission` reason; main maps it to safe guidance instead of discarding it as a generic child-process error. The no-argument `openScreenCaptureSettings` bridge opens only `x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture` after trusted-frame authorization. The user authorizes the current copy there and quits/reopens from Applications before refreshing. Opening settings cannot grant consent itself or start capture.

Only source/unit/type checks are authorized for this push; no new app/helper build or native encode/GUI test is run. These source changes require a future build and a user-launched reauthorization test before claiming OS recovery.

## UI controls and feedback revision —2026-10-21

Use one shared stateful microphone/camera symbol renderer with accessible action names and tooltips across Normal/Mini; the same MediaCall handlers continue owning behavior. Fixed local artwork never interpolates member data. The details-based three-dot menu retains keyboard semantics, bounded scrolling and focus return. Layout/style changes retain videos, streams, peers and local volume state. Short control feedback respects Reduced Motion; error/live-region updates avoid repeated unchanged announcements. Compact targets preserve the existing160×90 desktop floor. Button inventory, design reasons and actual verification limits are in [UI/UX review](UI_UX_REVIEW.md).

## Live speaker echo revision —2026-10-21

Reduce speaker echo now switches within the existing call and local device check. The saved opt-in boolean is unchanged; UI removes Experimental and provides collapsed How it works information. A generated runtime probe demonstrated that applyConstraints accepts changes while retaining the old mode, so changes acquire only a replacement microphone with advertised exact all/remote-only modes (optional ideal fallback for unsupported sources). Off retains remote-call echo cancellation and normal noise suppression/gain processing. Read actual settings for applied/unavailable status.

MediaCall reuses existing device-capture authorization, keeps the shared stream/video/camera/peers/call/pair generations and incoming gains, and replaces only audio senders. Mute applies before attachment and through rollback. The old microphone remains live/owned until completion; Leave stops both sides during commit or rollback. A failed optional sender replacement does not close the peer; rollback keeps original media, with explicit Recover devices feedback if restoration itself fails. Audio acquisition is bounded60seconds and late tracks are stopped without timing out the established call.

DeviceCheck reuses its existing two-minute permission lease/deadline, replaces the audio graph source and preserves camera/preview/meter/monitor gain. No repeat authorization, new check, extra transmitted audio path, system capture stream, entitlement, permission bypass or dependency is introduced. Preference UI awaits application, handles failures and preserves in-flight intent through window broadcasts. A brief microphone pause and normal macOS consent remain possible; label removal does not prove acoustic/permission acceptance. [Implementation ledger](superpowers/plans/2026-10-21-live-speaker-echo.md).
