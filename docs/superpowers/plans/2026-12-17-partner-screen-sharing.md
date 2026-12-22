# Partner screen sharing — analysis and implementation plan

Date: 2026-12-17, re-analyzed against v0.8.0 on 2026-12-18. Status: **Phase 0 complete;
Step 1 (native transport + indicator exclusion), Step 2 (main-process call-session capture
+ frame relay), Step 3 (bridge methods) and Step 4 (renderer decode helper + generated-media
decode check) implemented and verified on 2026-12-18. Phase 4 (M2 stealth) implemented and
wired on 2026-12-23 on branch `feature/stealth-screen-sharing`; see the Phase 4 section.**
This extends the 2026-10-17 native screen-capture scope revision, which explicitly deferred
partner transmission ("Partner screen transmission is not implemented", confirmed again in
the v0.7.0 and v0.8.0 release notes).

## Phase 0 results (2026-12-18, this Mac, macOS 27.2.1 / build 26B131, arm64)

Evidence under `out/verification/phase0/` (`e1-e3-probe.json`, `e3-dot-comparison.json`,
`indicator-ab.json`, `ab-before.png`, `ab-after.png`).

- **E1 (watcher flag):** `SLSIsScreenWatcherPresent` resolves in SkyLight (and
  `CGSIsScreenWatcherPresent` in CoreGraphics/SkyLight). Baseline `false`; a one-shot
  `CGDisplayCreateImage` does **not** set it; an `SCStream` **does** set it while active and
  clears it on stop. Confirms M2 (one-shot) is the only flag-avoiding path; a stream cannot
  clear the flag. `Probe.swift` now reports this (`screenWatcherPresent`).
- **E3 (indicator):** the indigo privacy dot **is** present in `SCStream` display captures
  (on-screen most-saturated pixel (84,82,204); captured (94,92,217) at the same corner). The
  `StatusIndicator` window appears in `SCShareableContent.windows` **during** capture (two
  instances, layer 2147483630, empty owning bundle), so it is excludable via
  `updateContentFilter(exceptingWindows:)`.
- **M1 verified (A/B):** `indicator-ab` captures the dot region before and after applying the
  production exclusion on a live stream. Before: 8 indigo pixels, most-saturated (94,92,217)
  at the dot corner. After: **0 indigo pixels**, most-saturated becomes light-blue background
  (176,208,255). The exclusion removes the dot from the partner's video.
- **E2 (Netflix matrix):** mechanism established via E1 (stream sets the flag, one-shot does
  not). The playback-side confirmation (Safari FairPlay vs Chrome HW-accel on/off) still
  requires Netflix playback and remains a **pending physical gate**; stealth mode (M2) is
  therefore deferred until E2 justifies it.
- **Decision:** proceed with T2 + Design A + video-only v1 with M1 always included (Step 1
  done). M2 stealth deferred pending E2. T1 remains the documented fallback.

## Step 1 status (2026-12-18) — implemented and verified

- `Pipeline.swift`: `h264AnnexBPacket` extracted (shared by file/pipe); `PipeTransport`
  writes `[u32 BE size][u8 flags][Annex-B]` to fd 3; `close()` no longer fsyncs (EINVAL on a
  pipe) — the descriptor closes on dealloc/exit, giving the reader EOF.
- `Sources.swift`: `CapturePipeline` takes an injected `Transport` + optional `previewPath`;
  `StandardScreenCaptureSource.excludeIndicator()` polls for the `StatusIndicator` window and
  re-filters it out via `updateContentFilter`, emitting an `indicator-excluded` status.
- `Main.swift`: `capture` accepts an optional `--transport=pipe` (fd 3); file mode unchanged.
- `Probe.swift`: reports `SLSIsScreenWatcherPresent`/`CGSIsScreenWatcherPresent` availability
  and the current watcher value.
- Verification: `npm run test:capture` passes both the synthetic hardware test and a new
  pipe-transport test (frames, keyframe flag, SPS/PPS). `indicator-ab` A/B proves M1. Full
  suite 167/167, `typecheck`, `lint` clean.
- Tools (not in the build): `native/screen-capture/{DecodeCheck,IndicatorAB}.swift`.

## Step 2 status (2026-12-18) — implemented and verified

- `src/screen-capture.ts`: `startCallCapture`/`stopCallCapture` run a second helper with
  `--transport=pipe` and relay each length-prefixed frame from fd 3 to the renderer through a
  bounded buffer (16 MiB/frame, 64 MiB total) with epoch guards, keeping a separate child,
  epoch and `CallCaptureState`. Local and call capture are mutually exclusive.
- `src/calling-state.ts` / `src/calling-service.ts`: `CaptureAction` gains a `'screen'` action
  following the existing `camera`/`devices` lease (authorized only while joined to the active
  call; released when the call ends).
- `src/main.ts`: `screen:call-start`/`screen:call-stop`/`screen:call-state` IPC; frames forwarded
  as `screen:frame`; the share stops on view reload, renderer loss, window close, `before-quit`
  and Mac suspend. `resetPermission` also refuses while a share is active.
- Tests: frame relay over fd 3, local-capture mutual exclusion, source switching without a
  helper restart, and the resetPermission guard. Full suite 171/171, `typecheck`, `lint`, and
  both `test:capture` checks clean.

### Test environment note (2026-12-18)

`npm run test:ui` fails on this Mac at "Device check starts explicitly"
(`tests/ui-browser.ts` device-check step). Verified **pre-existing**: a pure `main`
(`a4e372f`) worktree fails identically, and `src/device-check.ts` / the device-check test are
unchanged since before this feature. The unit suite (`npm test`, 171/171), `typecheck`, `lint`,
and `test:capture` are the per-step gates and are green; the UI suite's device-check step is an
environment limitation here (AudioContext/fake-device timing), so Step 6 UI verification must
interpret UI-suite results with this known failure in mind.

### Test environment note — `test:media` frozen-video (2026-12-18)

`npm run test:media` fails at "One frozen-video outage must not cause repeated ICE
restarts" (the second-call frozen-video phase). Confirmed **pre-existing**: the identical
failure occurs with this feature's media-harness additions stashed, and the call engine
(`media-call.ts`/`media-peer.ts`/`coordinator.ts`) is byte-identical to `main`. Root
cause: the `apply()` generation-change `last.frameAt` reset introduced in `cbd96e6` (on
`main`) clears the receiver's sticky stale state after the first host-led ICE restart, so
one continuous frozen-video outage re-arms and drives a second restart (generation 3+).
The `VERIFICATION.md` 30.019s bounded-recovery pass predates that commit (`6a7bdc4`,
2026-10-14). `test:media` is not a per-step gate, and the Step 4 screen-share decode check
passes before this phase. A focused engine fix — bounded recovery must survive a generation
change — is pending and tracked separately from this feature.

## Phase 4 status (2026-12-23) — M2 stealth implemented and wired

Branch `feature/stealth-screen-sharing` (commits `cff79ba`, `0ac8153`), built on the merged
`feature/partner-screen-sharing` work (merge `f86e479`, v0.12.0 structure).

- **Native (`native/screen-capture/Sources.swift`):** `Selection` gains `stealth: Bool?`; a new
  `CaptureSource` protocol lets `StealthSource` (one-shot `CGDisplayCreateImage`/
  `CGWindowListCreateImage` polling at ~66 ms) feed the same `changed` callback → layers →
  `CompositeFrameRenderer` → `VideoEncoder` → `PipeTransport` pipeline as the SCStream path.
  `select()` builds a `StealthSource` when `stealth` is set. `CompositeFrameRenderer.render`
  already auto-scales any CIImage to the tile, so native-resolution one-shot output composites
  correctly.
- **Watcher-flag evidence (this Mac):** a probe read `SLSIsScreenWatcherPresent` at baseline,
  during one-shot polling, during an SCStream, and after stream stop: `false`, **`false`**,
  `true`, `false`. The one-shot path leaves the flag clear — the only in-app path that leaves
  captured apps/websites unable to tell a capture is happening. Evidence:
  `out/verification/stealth/watcher-flag.txt`.
- **TypeScript (`src/screen-capture.ts`, `src/screen-source.ts`):** `CaptureSelection` gains
  `stealth?: boolean`; `captureSelection` validation accepts the key. `desktopSourceToSelection`
  maps desktopCapturer ids (`screen:<id>:<y>`, `window:<id>:<pid>`) to a `CaptureSelection`
  (empirically confirmed: `screen:1:0` ↔ `CGMainDisplayID` 1, `window:13964:0` ↔ CGWindowID
  13964), with unit tests.
- **Renderer (`src/ui/store.ts`, `src/ui/Dialogs.tsx`):** the share picker gains a
  **Capture method** selector — Invisible (default, M2 one-shot), Native (SCStream + M1
  indicator exclusion) and Standard (Chromium `getDisplayMedia`). `confirmShareSource` dispatches
  on it; the native modes start the helper with `--transport=pipe`, relay fd-3 frames into
  `ScreenShare`, and hand its canvas track to the call engine. Teardown is tied to the track's
  `ended` event plus startup failure and a 20 s timeout, so the helper never outlives the share.
- **Tests:** `test:capture` gains `stealth-transport` (43 frames/~3 s, 1 keyframe, SPS/PPS
  intact); `tests/screen-source.test.ts` covers the id mapping. Unit suite 175/175; `typecheck`
  and `lint` clean.
- **Pending physical gates:** Netflix matrix (E2 playback), two-Mac/two-network delivery of the
  stealth track, TCC continuity after reset, and long-session behavior on the one-shot path.

## 0. Baseline update — what changed since the 2026-12-17 analysis (v0.6.0 → v0.8.0)

Verified by `git diff 8382c0e..main` (main @ `a4e372f`, "Record v0.8.0 publication
evidence"):

| Change | Effect on this feature |
| --- | --- |
| **v0.7.0 TCC root cause + fix** (`6acdb6c`): stale legacy ad-hoc `cdhash` rows in TCC were never replaced by the persistent-certificate requirement; toggling the System Settings switch does not replace a stored `csreq`. Added **Reset saved entry** (`screen:reset-permission` → `/usr/bin/tccutil reset ScreenCapture com.cemsarp.zoomtime`, fixed args, blocked while capture active) and corrected recovery copy (remove with −, re-add with +). | The known screen-capture permission bug now has an in-app recovery path. Call-session capture inherits the same grant and the same recovery UI. Risk §10 updated accordingly. |
| **v0.8.0 screen quality** (`dd08a45`): `ScreenQuality` = `480p/720p/1080p/1440p` preference; `CaptureSelection.quality` validated in `src/screen-capture.ts`; native `Selection.resolvedQuality()` returns `(width, height, bitrate)` profiles (854×480@2 Mb/s … 2560×1440@14 Mb/s) wired through `CapturePipeline`/`VideoEncoder`/`SCStreamConfiguration`. | The capture pipeline is now parameterized by resolution/bitrate. Partner sharing should reuse `resolvedQuality()` and the saved `screenQuality` preference instead of hardcoding 720p. |
| **v0.8.0 full-screen overlay fix**: `setVisibleOnAllWorkspaces`/`setAlwaysOnTop` coupled to the active mode's always-on-top setting. | No impact on capture; noted because the mini/full-screen lifecycle hooks below are adjacent. |
| **v0.8.0 call history, v0.7.0 ringtone + incoming notch widget** (`src/call-history.ts`, `src/ringtone.ts`, `src/incoming-widget.*`, `src/incoming-preload.ts`). | No impact: the widget is stateless/zero-media and excluded from permission handlers. The call engine is untouched. |
| **Unchanged**: `media-call.ts`, `media-peer.ts`, `calling-service.ts`, `protocol.ts`, `coordinator.ts`, `calling-state.ts`, `audio-processing.ts`, `device-check.ts`, `call-view.ts` are byte-identical to the 2026-12-17 analysis. | The Design A integration (screen replaces the camera video track through the existing `replaceTrack` path) remains valid as written. |

Current test baseline on main: 167/167 unit tests, `test:capture` passing
(`hardware: true`, `decodedColorsVerified: true`).

## 1. Request

1. Share the screen (one display or one to four windows) with group members during a call.
2. The capture should be as invisible as possible to the OS and other apps: no
   system-level "screen recording" flag that other apps can observe, so that protected
   video (e.g. Netflix) does not go black while sharing.

## 2. Current-state analysis

### What already exists (v0.8.0)

| Area | State |
| --- | --- |
| Native helper `ZoomTimeCapture` (`native/screen-capture/`) | ScreenCaptureKit discovery, permission preflight/request, `SCStream` display/window sources with **selectable resolution/bitrate** (`resolvedQuality()`), Metal/Core Image composition (up to four tiles), hardware-required VideoToolbox H.264, `LocalFileTransport` (Annex B + first-frame PNG). Local diagnostics only. |
| Main process `src/screen-capture.ts` | Subprocess lifecycle, epoch guards, bounded JSON stdout status, unique private output directories, `quality` validation on `CaptureSelection`, **`resetPermission()`** (tccutil), stop on Settings close/mini/sleep/quit. |
| UI `src/screen-capture-ui.ts` + Settings | Allow / Screen Recording settings / **Reset saved entry** / Refresh / quality select / Start / Stop / Reveal; "protected-content capture unsupported" status. |
| Call engine (`src/media-call.ts`, `src/media-peer.ts`) | One shared `MediaStream` (mic + camera) per participant; per-peer `RTCPeerConnection` (`iceServers: []`), deterministic offerers, pair generations, `replaceTracks`/`replaceMicrophone`, epoch guards. Camera toggle already swaps the video track through the shared stream. |
| Capture authorization (`src/calling-service.ts`, `src/calling-state.ts`) | `CaptureAction = {action:'call';targetIds} | {action:'accept';callId,invitationId} | {action:'camera'|'devices';callId}`; 60-second main-owned capture lease; `authorizeCapture`/`releaseCapture`. |
| Lifecycle hooks (`src/main.ts`) | `screenCapture.stop()` on mini mode (~L1066/1072), sleep (~L1100), quit with drain (~L1111–1119); `screenCapture.inUse` blocks update restart (~L778). |
| Protocol v2 (`src/protocol.ts`) | `media` status messages carry `{audio, video}` booleans; strict key validation. |
| TCC recovery (v0.7.0) | Root-caused (stale `csreq` rows) with in-app reset; user must still grant once in System Settings and reopen from Applications. |

### Constraints that shape the design (AGENTS.md / ARCHITECTURE.md)

- No new entitlements or security weakening without explicit user revision.
- Small changes, focused behavioral tests, full suite + typecheck.
- arm64, macOS 14+; one call-owning `BrowserWindow` (the incoming widget is a separate
  stateless window); no STUN/TURN; native helper stays a capture worker.
- Evidence-driven culture: claims require observed evidence (SCREEN_CAPTURE.md style);
  physical two-Mac acceptance remains a gate.

## 3. What macOS actually exposes during capture

Three distinct artifacts, often conflated. Only the second and third affect other apps.

### 3.1 The purple indicator (user-visible, not app-observable)

- A WindowServer-owned window titled `StatusIndicator` with no owning bundle
  (Sunshine PR #6160). macOS 15+ shows a menu-bar pill/dot for screen capture.
- **Mandatory and unsuppressible** for third-party `SCStream` capture via public API
  (Crabfleet docs; Apple Community). `SCStreamConfiguration`/`SCContentFilter` do not
  affect it.
- It **can be excluded from the captured content** (filter the `StatusIndicator` window
  out of `SCShareableContent`, then re-filter ~2 s later via `SCStream.updateContentFilter`,
  macOS 14+), so the dot does not appear in the partner's video. It still shows on the
  user's own screen.
- Apple-sanctioned hide: external-display exemption only
  (`system-override suppress-sw-camera-indication-on-external-displays=on` in Recovery +
  System Settings, Apple Support 118449). Does not cover the built-in display.
- SIP-off hacks (RecordingIndicatorUtility, discontinued/broken on 15.4+; yellowdot
  recolors without SIP) are user-side, not app-side.
- First-party/VNC apps (Screen Sharing, Jump Desktop) appear exempt because their capture
  lands in the Remote Desktop TCC class plus the restricted
  `com.apple.developer.persistent-content-capture` entitlement. Whether that removes the
  indicator for a third-party app on macOS 26 is **unverified**.

### 3.2 The screen-watcher flag (the "deep kernel-level flag"; app-observable)

- Not literally the kernel: WindowServer/SkyLight session state. The private symbol
  `SLSIsScreenWatcherPresent` (older `CGSIsScreenWatcherPresent` spelling) returns true
  while **any process holds a capture stream** on the screen
  (openusage ScreenCaptureProbe; window-server notify events 1502/1503).
- Apps can query it and react. Evidence: alt-tab-macos issue #5185 — Netflix's actual
  playback went black/flickered while AltTab held a stream-based capture
  (`captureSampleBuffer`), but **not** when using one-shot `captureImage`/`captureScreenshot`
  (the `CGWindowListCreateImage`-style path). BetterCmdTab confirmed the same.
- Therefore: **continuous streams set the flag; one-shot image capture does not hold a
  stream and (per that evidence) does not set it.** This is the only candidate mechanism
  for "invisible" capture, and it must be verified on the user's Mac (Phase 0).
- ZoomTime can also use the symbol for honest diagnostics (report watcher state), but
  cannot clear it while holding a stream.

### 3.3 FairPlay protected surfaces (independent of the flag)

- DRM video (Safari, TV app, Netflix app) is decoded into protected IOSurfaces that the
  capture path excludes → a black rectangle in **any** capture (Zoom, OBS, QuickTime,
  screenshots, AirPlay), regardless of the watcher flag or capture API.
- No capture-side fix exists. The only capturable playback path is software decoding:
  Chrome with hardware acceleration disabled falls back to Widevine L3 software decode →
  normal (unprotected) surface → capturable. Reported to work for browser streaming;
  must be verified in Phase 0 (E2). Native apps (TV app, Netflix app) have no such switch.
- Existing project policy is preserved: black pixels are not classified as DRM; the UI
  keeps reporting protection state honestly ("unknown"), with no black-pixel heuristic.

### 3.4 Related consent artifacts (not indicators)

- macOS 15+ periodic "bypass the system private window picker" nag for SCK used without
  the system `SCContentSharingPicker`. Solvable by adopting the picker (adds a picker
  step) or the Apple-restricted `persistent-content-capture` entitlement (requires an
  Apple Developer request form, provisioning, notarization — ZoomTime is self-signed, so
  likely out of scope unless the user revises).
- Lock screen "Your screen is being observed" appears with any capture; not suppressible.

## 4. Methods menu (feasibility and ZoomTime relevance)

| # | Method | Goal | Feasibility for ZoomTime |
| --- | --- | --- | --- |
| M1 | Exclude `StatusIndicator` window from content filter (+ delayed `updateContentFilter`) | Remove dot from partner's video | **Yes** — native helper only; proven pattern (Sunshine); title match is fragile (Apple could rename; degrade to including the dot). |
| M2 | One-shot `CGWindowListCreateImage`/`CGDisplayCreateImage` polling instead of a stream | Avoid the watcher flag → Netflix may not react | **Candidate** — deprecated since macOS 15 but functional (repo's own LegacyProbe proved it on Tahoe); costs fps/CPU; TCC still required; verify in E1/E2. |
| M3 | `CGDisplayStream` (legacy stream) | Alternative continuous path | **Unverified** whether it sets the watcher flag; test in E1. Deprecated; likely no advantage over SCK. |
| M4 | `SLSIsScreenWatcherPresent` probe | Honest diagnostics ("is anything watching") | **Yes** — extend `Probe.swift` dlsym inventory; degrade gracefully if the symbol vanishes. |
| M5 | External-display indicator exemption (Recovery `system-override`) | Hide dot on external displays | User-side OS setting; does not cover built-in display; document only. |
| M6 | RecordingIndicatorUtility / yellowdot (SIP off / recolor) | Hide/recolor dot | User-side hacks; conflict with "don't weaken security" culture; document only. |
| M7 | `persistent-content-capture` entitlement + Remote Desktop TCC class | Remove recurring prompt; maybe indicator | **Probably out of scope** — Apple-gated restricted entitlement, request form, provisioning, notarization; indicator removal unverified. Needs user revision + Apple approval. |
| M8 | `SCContentSharingPicker` | Remove "bypass picker" nag | Optional; adds a picker step; does not remove indicator or flag. |
| M9 | `NSWindow.sharingType = .none` / Electron `setContentProtection(true)` | Hide ZoomTime's own window from others' captures | Reverse direction (ZoomTime as captured, not capturer); SCK ignores it since macOS 15.4; not needed for this feature. |
| M10 | Virtual display (`CGVirtualDisplay`) mirror + capture | Possibly sidestep built-in-display artifacts | High cost; unverified against the flag; document only. |
| M11 | TCC: stable signing identity + v0.7.0 in-app reset | Make grants survive rebuilds; recover stale rows | **Already in place** (persistent self-signed identity since 0.5.0; `resetPermission()` since 0.7.0). |
| M12 | TCC: MDM/PPPC profile | Pre-authorize capture | **Cannot force-allow Screen Recording** — Apple's PPPC payload can only Deny (or `AllowStandardUserToSetSystemService`) it; the user must click once. |
| M13 | Software-decoded playback (Chrome hardware acceleration off) | Make Netflix capturable at all | User-side playback choice; ZoomTime can detect/guide but not force; verify in E2. |
| M14 | Electron `getDisplayMedia`/`desktopCapturer` | Simplest transport | Works, but Chromium's capture is a black box: sets the flag, includes the dot, no filter control. Fallback only. |

Honest bottom line: **no public API hides the indicator on the built-in display, and no
public API clears the watcher flag while holding a stream.** The only in-app lever for
"other apps can't tell" is M2 (one-shot capture, no stream), and the only lever for
Netflix-in-Safari is M13 (playback side). Everything else is disclosure.

## 5. Phase 0 — experiments that decide the architecture

Run on the user's Mac (arm64, current macOS), evidence recorded SCREEN_CAPTURE.md-style
under `out/verification/`. No production code changes.

- **E1 (flag probe):** Extend `Probe.swift` to resolve `SLSIsScreenWatcherPresent`
  (dlsym, SkyLight then CoreGraphics fallback) and report: baseline; while an `SCStream`
  is active; while a `CGDisplayStream` is active; during one-shot
  `CGWindowListCreateImage`/`CGDisplayCreateImage`. Establishes which paths set the flag.
- **E2 (Netflix matrix):** With Netflix playing, observe whether video goes black when
  (a) nothing captures, (b) ZoomTime holds an `SCStream`, (c) ZoomTime polls one-shot
  capture. Repeat for Safari (FairPlay) and Chrome with hardware acceleration on/off.
  Record macOS version, browser, setting. Distinguishes FairPlay black from detection
  black and validates M2/M13.
- **E3 (indicator/filter):** Verify `StatusIndicator` exclusion works on the user's macOS
  (and note macOS 14 behavior if a second machine is available); confirm `updateContentFilter`
  availability on macOS 14.
- **Decision gate:** if E2 shows stream capture blacks Netflix and one-shot does not →
  stealth mode (M2) is the deliverable and the architecture must support it. If Netflix
  is black regardless (FairPlay) → document M13 guidance and reduce invisibility work to
  M1 + honest disclosure. If neither blacks Netflix → prefer the simpler transport (M14).

## 6. Architecture options

### T1 — Electron built-in desktop capture (fallback)

`desktopCapturer.getSources` + `getUserMedia({video:{chromeMediaSource:'desktop',...}})`
in the renderer. Pros: native `MediaStreamTrack` plugs straight into `MediaPeer`; no
double encode; least code. Cons: no content-filter control (dot appears in the shared
video), no stealth mode, Chromium path is opaque, duplicates the native helper's purpose.

### T2 — native helper transport + WebCodecs (recommended target)

Extend the existing tested native pipeline with a partner transport:

- **Native:** add `PipeTransport` implementing the existing `Transport` protocol; write
  length-prefixed H.264 frames (`[u32 size][u8 flags][Annex-B slice]`, keyframe flag,
  SPS/PPS already inserted at keyframes) to an extra file descriptor (fd 3) passed at
  spawn. `LocalFileTransport` stays for diagnostic runs/tests. Add `--transport=pipe`
  mode reusing `resolvedQuality()` for the call-session resolution/bitrate. Add M1
  `StatusIndicator` exclusion. Optionally add an M2 one-shot "stealth" source behind the
  same `Transport` interface. Extend `Probe.swift` per M4.
- **Main (`src/screen-capture.ts`):** a call-session mode that spawns the helper with the
  pipe transport and relays binary frames to the renderer (bounded pending bytes, epoch
  guards, stop on mini/sleep/quit/leave reusing existing hooks). Capture lease gains a
  `screen` action through `CallingService.authorizeCapture`.
- **Preload/bridge:** `startCallScreenCapture(selection)`, `stopCallScreenCapture()`,
  `onScreenFrame(callback)`; validated, narrow.
- **Renderer (new `src/screen-share.ts`):** WebCodecs `VideoDecoder` (H.264; build
  `VideoDecoderConfig` from the first keyframe's SPS/PPS as an avcc description) →
  `VideoFrame` → draw to a canvas → `canvas.captureStream(30)` → `MediaStreamTrack`.
  Overflow policy: bounded queue; on overflow drop until the next keyframe.
- **Cost:** double encode (helper H.264 → WebCodecs decode → canvas → WebRTC re-encode).
  At the selected quality both encodes are hardware; added latency ~1–2 frames.
  Acceptable for movies.

### T3 — hybrid

T1 for a first working share, then T2 for dot exclusion/stealth. Only worth it if Phase 0
shows T2's control is needed but T1 unblocks the user sooner.

### Media integration: Design A vs Design B

- **Design A (recommended v1): screen replaces the camera video track.** Reuses the
  existing `replaceTrack`/`replaceAll` path (camera toggle already does this), needs no
  new transceiver, no in-generation renegotiation, no protocol change (`video: true`
  keeps being reported), and the remote side needs no new UI element — the existing
  remote video element simply shows whatever the video track carries. Camera track is
  stopped during sharing (camera LED off) and reacquired on stop, matching the existing
  "camera off stops/releases its track" contract. Self-preview can show the shared screen.
  Tradeoff: the partner sees the screen instead of the face while sharing.
- **Design B (future): simultaneous camera + screen.** Second video transceiver per peer,
  in-generation renegotiation (new signal or generation handling), protocol `screen`
  boolean, second remote video element, grid/pin changes. Nicer UX (faces + movie),
  materially more work and bandwidth (no-TURN mesh: a sharer uploads camera + screen to
  up to four peers).

### Audio decision (gate)

The app's premise is that each person plays their movie locally, so v1 can be
**video-only** screen share (movie audio stays local). If shared movie audio is wanted,
the clean path is: `SCStreamConfiguration.capturesAudio` → helper pipe → renderer
Web Audio → mix with microphone → `MediaStreamDestination` → replace the existing single
audio sender (keeps one audio transceiver). Flagged as a scope decision; video-only is
the recommended v1.

## 7. Recommended path

1. Phase 0 experiments (E1–E3) → decide stealth necessity and Design A/B.
2. T2 + Design A + video-only v1, with M1 (`StatusIndicator` exclusion) always included.
3. M2 stealth mode only if E2 justifies it; otherwise document the flag honestly.
4. M13 (software-decoded Chrome) as documented guidance for Netflix-in-Safari, never a
   forced setting.
5. T1 remains the documented fallback if T2 proves too costly in practice.

## 8. Exact implementation steps (v0.8.0 baseline)

Ordered; each step ends with the project's standard checks (`npm test`,
`npm run typecheck`, `npm run lint`, `git diff --check`, plus `npm run test:capture`
for native steps). Steps 1–2 are gated on Phase 0 (E1–E3) results.

### Step 1 — Native helper: partner transport + indicator exclusion

Files: `native/screen-capture/{Pipeline,Sources,Main,Probe}.swift`,
`scripts/build-capture.mjs` (unchanged — same source list).

1. `Pipeline.swift`: add `PipeTransport: Transport` writing length-prefixed frames to
   `FileHandle(fileDescriptor: 3)`: `[u32 big-endian size][u8 flags][Annex-B slice]`;
   `flags` bit 0 = keyframe (SPS/PPS included). Keep `LocalFileTransport` for file mode.
2. `Pipeline.swift` `CapturePipeline.init`: accept a transport factory instead of
   hardcoding `LocalFileTransport`, so file and pipe modes share one pipeline. Reuse the
   existing `width/height/bitrate` parameters from `resolvedQuality()` (v0.8.0).
3. `Main.swift`: `capture` command gains an optional transport argument
   (`--transport=pipe`); spawn wiring in `src/screen-capture.ts` passes fd 3 via
   `stdio: ['pipe','pipe','pipe','pipe']`.
4. `Sources.swift`: exclude the `StatusIndicator` window — filter windows whose title is
   `StatusIndicator` and `owningApplication == nil` from `SCShareableContent` before
   building `SCContentFilter`, then ~2 s after stream start call
   `stream.updateContentFilter` with the same exclusion (macOS 14+; guard with
   `#available`). Match Sunshine's rule (title + no bundle) so a real app window named
   `StatusIndicator` is still captured.
5. `Probe.swift`: add `SLSIsScreenWatcherPresent`/`CGSIsScreenWatcherPresent` to the
   dlsym inventory and report availability (diagnostic only; no invented ABI beyond the
   established `() -> Bool`).
6. Optional (only if E2 justifies): `StealthSource` implementing the same
   `(CIImage?, String) -> Void` callback via throttled `CGWindowListCreateImage`/
   `CGDisplayCreateImage` polling on the existing 33 ms tick, behind a `--stealth` flag.
7. Tests: extend `scripts/test-capture.mjs` to run the helper in pipe mode and assert
   frame counts, keyframe flags and SPS/PPS presence; synthetic `StatusIndicator`
   filter unit test in `Tests.swift` if the harness supports it.

### Step 2 — Main process: call-session capture + frame relay

Files: `src/screen-capture.ts`, `src/calling-service.ts`, `src/calling-state.ts`,
`src/main.ts`.

1. `calling-state.ts`: extend `CaptureAction` with
   `| { action: 'screen'; callId: string }`.
2. `calling-service.ts`: accept the `screen` action under the existing lease model
   (same 60-second deadline, same cancellation semantics); no other change.
3. `screen-capture.ts`: add call-session methods reusing the existing epoch/child
   machinery:
   - `startCallCapture(selection)` — validates via the existing `captureSelection()`
     (already accepts `quality`), spawns the helper with `--transport=pipe` and fd 3,
     reads the selected `screenQuality` preference for resolution/bitrate.
   - Frame relay: read `child.stdio[3]` as a binary stream; parse length-prefixed frames;
     forward to the renderer via `webContents.send('screen:frame', buffer)` with a
     bounded pending-bytes cap (drop-to-keyframe on overflow, mirroring the encoder's
     backpressure contract) and the existing epoch guard.
   - `stopCallCapture()` — reuse the existing `stop()` drain/kill semantics.
   - `inUse` already covers the child; the update-restart block in `main.ts` (~L778)
     therefore applies unchanged.
4. `main.ts`: wire IPC handlers `screen:call-start`, `screen:call-stop`,
   `screen:call-state` next to the existing `screen:*` handlers (~L715–753), with the
   same trusted-frame validation pattern; hook `stopCallCapture()` into the existing
   mini-mode (~L1066/1072), sleep (~L1100) and quit-drain (~L1111–1119) paths; block
   call-session start while a local diagnostic capture is active (one helper at a time).
5. Tests: `tests/screen-capture.test.ts` — relay bounds, epoch cancellation, stop
   semantics, lease interaction (extend the existing 25-line update from v0.8.0).

### Step 3 — Preload/bridge: three narrow methods

Files: `src/preload.ts`, `src/bridge.ts`, `src/declarations.d.ts`.

1. `ZoomTimeBridge`: add `startCallScreenCapture(selection): Promise<void>`,
   `stopCallScreenCapture(): Promise<void>`,
   `onScreenFrame(callback: (frame: ArrayBuffer, flags: number) => void): () => void`.
2. Implement with `ipcRenderer.invoke`/`ipcRenderer.on` exactly like the existing
   `screen:*` methods; frame channel carries `(ArrayBuffer, keyframeFlag)`.
3. Tests: bridge allowlist/smoke updates where the existing capture methods are listed.

### Step 4 — Renderer: decode helper H.264 into a track

File: new `src/screen-share.ts`; wire into `src/renderer.ts`.

1. `ScreenShare` class: own a WebCodecs `VideoDecoder` configured from the first
   keyframe — parse SPS/PPS from the Annex-B slice, build an avcc `VideoDecoderConfig`
   (`codec: 'avc1.…'` derived from SPS, `description` = avcc parameter sets).
2. Decode `VideoFrame`s → draw to an `OffscreenCanvas` (or regular canvas) sized to the
   stream → `canvas.captureStream(30)` → expose the resulting `MediaStreamTrack`.
3. Overflow policy: bounded frame queue; on overflow discard until the next keyframe and
   reset the decoder (`decoder.reset()` + reconfigure), mirroring the helper's
   drop-to-keyframe contract.
4. Teardown: `decoder.close()`, stop the track, cancel the canvas stream; idempotent.
5. Tests: unit-test the SPS/PPS → avcc description parser and the overflow policy with
   synthetic frames (no real decode needed); a generated-media test can assert the track
   appears and ends correctly.

### Step 5 — Media integration (Design A)

File: `src/media-call.ts` (and `src/call-view.ts` only for preview/status text).

1. Add `startScreenShare(selection)` / `stopScreenShare()` mirroring `toggleCamera()`'s
   capture-lease flow: `authorizeCapture({action:'screen', callId})` →
   `startCallScreenCapture` → obtain the track from `ScreenShare` → swap it into the
   shared stream and call the existing `replaceAll(this.stream)` path (peers'
   `attachTracks` picks it up by kind `video`; no renegotiation, no protocol change).
2. Stop the camera track during sharing (release the camera, matching the existing
   contract) and reacquire via the existing camera path on stop.
3. Self-preview: point the existing local preview element at the screen track while
   sharing (muted, mirrored per existing preference semantics).
4. `mediaStatus()` unchanged (`video: true` while sharing); `stats` captureWidth/Height
   reflect the screen track settings.
5. Lifecycle: `stop()` already stops all stream tracks; add `ScreenShare` teardown and
   `stopCallScreenCapture()` there; respect the existing `capturing`/epoch guards.
6. Tests: extend the generated-media harness (`scripts/media-test.mjs` patterns) for
   share → replace → stop → reacquire with fake devices.

### Step 6 — In-call UI

Files: `src/index.html`, `src/index.css`, `src/call-view.ts`/`src/renderer.ts`.

1. Add **Share screen** / **Stop sharing** to the existing ••• call menu (Normal and
   Mini), following the 2026-10-21 UI contract (accessible names, tooltips, Reduced
   Motion, 160×90 floor).
2. Source picker: reuse the existing discovery bridge (`discoverScreenSources`) and the
   Settings selection pattern (one display or 1–4 windows); quality from the saved
   `screenQuality` preference (no new preference in v1).
3. Status text via the existing `role="status"` live region; errors map to the existing
   PERMISSION_RECOVERY guidance (v0.7.0 copy, including Reset saved entry).
4. No new remote element for Design A — the partner's existing video element shows the
   screen.
5. Tests: `npm run test:ui` group for the menu control, disabled states and status text.

### Step 7 — Documentation and physical gates

1. Update `docs/SCREEN_CAPTURE.md` (partner transport section, capability matrix),
   `docs/ARCHITECTURE.md` (new revision paragraph), `HANDOFF.md`, `docs/AGENT_HANDOFF.md`.
2. Disclose honestly: the watcher flag cannot be cleared while holding a stream (unless
   E2 validates stealth mode); FairPlay content is black in Safari/TV app regardless;
   the indicator still shows on the user's own screen; the dot is excluded from the
   partner's video only if M1 lands.
3. Physical acceptance gates (pending, not replaceable locally): two-Mac share at each
   quality; Netflix Safari vs Chrome matrix on the user's Mac; TCC grant continuity
   after the v0.7.0 reset flow; long-session CPU/thermals/bandwidth on the no-TURN mesh.

## 9. Per-module change summary

| Module | Change |
| --- | --- |
| `native/screen-capture/Pipeline.swift` | `PipeTransport`; transport factory; optional stealth source. |
| `native/screen-capture/Sources.swift` | `StatusIndicator` exclusion + delayed `updateContentFilter`. |
| `native/screen-capture/Main.swift` | `--transport=pipe` argument; fd 3 wiring. |
| `native/screen-capture/Probe.swift` | `SLSIsScreenWatcherPresent` inventory (diagnostic). |
| `src/screen-capture.ts` | Call-session mode: pipe spawn, frame relay, stop; reuse `captureSelection`/`resolvedQuality`. |
| `src/calling-state.ts` / `src/calling-service.ts` | `screen` capture action under the existing lease. |
| `src/main.ts` | `screen:call-*` IPC; lifecycle hooks; one-helper-at-a-time block. |
| `src/preload.ts` / `src/bridge.ts` / `src/declarations.d.ts` | Three narrow bridge methods. |
| `src/screen-share.ts` (new) | WebCodecs decode → canvas → track; overflow/keyframe policy. |
| `src/media-call.ts` | Share/stop flows via the existing replace path; preview; teardown. |
| `src/index.html` / `src/index.css` / `src/call-view.ts` | In-call share control, picker, status. |
| `src/protocol.ts` | No change for Design A (verify). |
| Tests | Steps 1–6 test notes above. |

## 10. Risks and open questions

- Watcher-flag avoidance (M2) is evidence-backed but unproven on this Mac until E1/E2.
- One-shot capture fps/CPU ceiling may be ~10–15 fps; acceptable for movies, not games.
- Double-encode latency and CPU at up to 1440p (14 Mb/s); measure in Step 1/4.
- Bandwidth: no-TURN mesh; a sharer uploads up to ~14 Mb/s per peer at 1440p — the
  quality select should default conservatively for calls; verify on real networks.
- **TCC (mitigated by v0.7.0):** call-session capture needs the same Screen Recording
  grant; the stale-`csreq` root cause is fixed and Reset saved entry exists, but the
  user must still grant once and reopen from Applications; first real grant after reset
  remains a pending physical gate.
- `StatusIndicator` title match is fragile; degrade to including the dot.
- `SLSIsScreenWatcherPresent` is private; degrade gracefully if it disappears.
- macOS 14 vs 26 behavior differences (`updateContentFilter`, one-shot deprecation) need
  explicit checks; only one display is currently connected.
- FairPlay (Netflix in Safari/TV app) is not fixable in-app; disclose.
- The incoming-call widget and call history add no capture surface, but any new IPC must
  follow the existing trusted-frame validation pattern.

## 11. Out of scope (unless the user revises)

- New entitlements (`persistent-content-capture`), SIP-off hacks, MDM profiles.
- Call recording, movie synchronization, mobile client, STUN/TURN.
- Design B (simultaneous camera + screen) and shared movie audio — future iterations.

## 12. Phased delivery

- **Phase 0:** E1–E3 experiments; decision gate. (No production code.)
- **Phase 1:** Steps 1–2 (native transport + main relay); local verification.
- **Phase 2:** Steps 3–5 (bridge, decoder, media integration); unit + media tests.
- **Phase 3:** Step 6 (UI) + Step 7 (docs, packaged check, physical gates).
- **Phase 4 (conditional):** M2 stealth mode if E2 justifies; otherwise documentation only.
