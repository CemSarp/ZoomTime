<div align="center">

# 🎬 ZoomTime

### *Movie night with your people, even far away.*

A tiny, private video-call window that floats over your full-screen movie,<br>
so your private group can watch together and still see each other — with **built-in Tailscale** and zero extra apps to launch.

[![Release](https://img.shields.io/badge/release-v0.13.3_prerelease-ff6b6b?style=for-the-badge&logo=github)](https://github.com/CemSarp/ZoomTime/releases/tag/v0.13.3)
[![macOS](https://img.shields.io/badge/macOS-14%2B-000000?style=for-the-badge&logo=apple&logoColor=white)](#-get-it)
[![Apple Silicon](https://img.shields.io/badge/Apple_Silicon-arm64-a259ff?style=for-the-badge)](https://github.com/CemSarp/ZoomTime/releases/download/v0.13.3/ZoomTime-darwin-arm64-0.13.3.zip)

[![Electron](https://img.shields.io/badge/Electron-44-47848F?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![WebRTC](https://img.shields.io/badge/WebRTC-peer--to--peer-333333?style=flat-square&logo=webrtc&logoColor=white)](https://webrtc.org/)
[![Tailscale](https://img.shields.io/badge/Tailscale-built--in_tsnet-242424?style=flat-square&logo=tailscale&logoColor=white)](https://tailscale.com/)
[![No tracking](https://img.shields.io/badge/analytics-none-2ecc71?style=flat-square)](#-private-by-design)
[![No call recording](https://img.shields.io/badge/call_recording-none-2ecc71?style=flat-square)](#-private-by-design)
[![Cost](https://img.shields.io/badge/cost-free-f1c40f?style=flat-square)](#-what-problem-does-it-solve)

**[⬇️ Download](#-get-it) · [🚀 Set up in 3 steps](#-set-up-in-3-steps) · [🧠 How it works](#-how-it-works) · [📚 Technical guide](docs/TECHNICAL_GUIDE.md)**

</div>

> **v0.13.3 testing prerelease:** Built-in Tailscale (`tsnet`), **deeply upgraded Stealth screen sharing** up to 1440p/30 fps (self-excluding display capture with zero hall-of-mirrors, direct Metal→NV12 zero-delay pipe, dynamic source aspect matching, auto-hiding HiDPI cursor, instant crisp `VP9 → AV1` startup, live source/quality/content-type switching, visual CSP-safe share picker, viewer `Fit`/`Fill` toggle `Z`, and Stealth DRM black-region detection), **true stereo echo-free media audio** via real-time-safe CoreAudio Process Tap + single-context `AudioWorklet` soft-limiter mixer + live media volume slider, **multi-base signed incremental updates back to v0.10.0**, draggable/hideable sharer camera PiP, and Cinema Call Fullscreen (`F`). Apple Silicon and macOS 14+ required (macOS 14.2+ for stealth media audio). [Release notes](docs/releases/v0.13.3.md).
> **Updates:** Multi-base signed incremental deltas back to v0.10.0 (`0.10.0`–`0.13.2 → 0.13.3`) with a verified full fallback. [Update guide](docs/UPDATES.md).
> **Physical acceptance remains pending:** real multi-Mac/network calls over built-in `tsnet` and built-in ↔ system interop, first-time browser sign-in, acoustics, permission continuity, Safari/full-screen overlays, rapid Spaces/Dock behavior, and long-session performance. Local automated checks do not establish these gates. [Acceptance matrix](docs/superpowers/plans/2026-10-17-group-calling-acceptance.md).

---

## 🖼️ Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/onboarding-light.png" alt="ZoomTime guided first-time onboarding in warm pastel Light mode" />
      <br /><sub><b>Guided first-time onboarding (Light)</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/onboarding-dark.png" alt="ZoomTime guided first-time onboarding in Dark mode" />
      <br /><sub><b>Guided first-time onboarding (Dark)</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/app-light.png" alt="ZoomTime main window and 90-day Activity dashboard in Light mode" />
      <br /><sub><b>Main window & 90-day Activity dashboard (Light)</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/app-dark.png" alt="ZoomTime main window and 90-day Activity dashboard in Dark mode" />
      <br /><sub><b>Main window & 90-day Activity dashboard (Dark)</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/settings-light.png" alt="ZoomTime two-column Settings dialog in Light mode" />
      <br /><sub><b>Two-column Settings with Built-in Tailscale (Light)</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/settings-dark.png" alt="ZoomTime two-column Settings dialog in Dark mode" />
      <br /><sub><b>Two-column Settings with Built-in Tailscale (Dark)</b></sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="docs/images/incoming-widget.png" alt="ZoomTime notch-style incoming call alert widget" width="424" />
  <br /><sub><b>Notch-style incoming-call alert widget</b> (stateless, zero-media until you accept)</sub>
</div>

---

## 💡 What is ZoomTime?

ZoomTime supports **private calls for two to five named people on Apple Silicon Macs**. Its main job is a small, resizable video window of your group that **floats on top of everything, including a full-screen movie** — and connects automatically to your private Tailscale network the moment you open the app.

Each of you plays the movie on your own Mac. ZoomTime only carries your faces and voices, so it feels like sitting on the same couch even when you're in different cities.

```mermaid
flowchart LR
    subgraph A["🏠 Your Mac"]
        MA["🎞️ Movie (full screen)"]
        ZA["🪟 ZoomTime mini window"]
    end
    subgraph B["🏡 Partner's Mac"]
        MB["🎞️ Same movie (full screen)"]
        ZB["🪟 ZoomTime mini window"]
    end
    ZA <==>|"🎥 faces + 🎙️ voices, encrypted"| ZB
    MA -.-|"each person plays it locally"| MB

    classDef mac fill:#fff4e6,stroke:#ff922b,stroke-width:2px,color:#000
    classDef movie fill:#e7f5ff,stroke:#339af0,color:#000
    classDef zt fill:#f3f0ff,stroke:#845ef7,stroke-width:2px,color:#000
    class A,B mac
    class MA,MB movie
    class ZA,ZB zt
```

---

## 🎯 What problem does it solve?

Watching a movie "together" over a normal video call quickly becomes awkward:

| 😩 The usual way | 🎬 With ZoomTime |
| --- | --- |
| Call windows are big and cover the movie | Mini window shrinks down to **160 × 90** and sits in a corner |
| Full-screen video hides the call | Mini window **floats over full-screen apps** and Spaces |
| Separate VPN apps to install & launch every time | **Built-in Tailscale** connects automatically when ZoomTime opens |
| Minimised call windows can pause or freeze | The **same live call** carries on in normal *and* mini mode |
| Free plans often cut meetings off after a set time | **No time limit** in the app (stays on as long as host, guests and network do) |
| Accounts, servers, subscriptions | **No ZoomTime accounts, no servers to rent, no payment** |
| Your call goes through a company's cloud | Calls stay on **your own private Tailscale network** |
| Screen sharing the movie lowers quality | Nobody streams the movie. **Each Mac plays it at full quality** |

> [!TIP]
> Think of it as a **picture-in-picture window of your people** that works with any video player on your Mac.

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🌐 Built-in Tailscale & guided setup
- **Zero extra app required:** Embedded `tsnet` sidecar (`ZoomTimeNet`, zero telemetry) connects automatically on launch
- **Stable host identity:** Persists `zoomtime-<8-hex>` so macOS computer renames never break your group
- **Guided first-time onboarding:** Live Step 1 network card + side-by-side **Host (`2A`)** & **Join (`2B`)** checklists
- **Optional system mode:** Switch between **Built-in Tailscale** and **System Tailscale app** in Settings — both interoperate

</td>
<td width="50%" valign="top">

### 🪟 Floating mini window & shortcuts
- Floats over full-screen movies when **always on top** is enabled (and stays on its own Space when off)
- Starts at **320 × 180** and resizes down to **160 × 90** with controls on hover or <kbd>Tab</kbd>
- In-call shortcuts: <kbd>M</kbd> mute · <kbd>V</kbd> camera · <kbd>⌘</kbd><kbd>⇧</kbd><kbd>S</kbd> share screen · <kbd>⌘</kbd><kbd>⇧</kbd><kbd>M</kbd> mini · <kbd>Esc</kbd> restore
- Live call duration timer in the titlebar pill (`Connected · MM:SS`)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🎥 Look, sound & share your best
- Hardware **VideoToolbox H.264** preference, `max-bundle` media, and selectable **360p / 720p / 1080p** camera quality
- In-call **Share screen** (`••• → Share screen`) with grouped **Displays / Windows** picker and **480p–1440p** quality
- Overall & per-person listening volume (`•••` menu), live speaker echo reduction, and **Mirror my preview**
- **Camera & mic check** before calling, with a live voice level meter

</td>
<td width="50%" valign="top">

### 🔒 Private & calm by design
- Encrypted WebRTC audio/video + Keychain-backed encrypted pairing credentials (`safeStorage`)
- Camera and mic stay off until you explicitly press **Call** or **Accept**
- Local-only **90-day call history & 14-day Activity chart** (saved privately on this Mac; no recording or analytics)
- Warm pastel **Light & Dark mode**, custom ringtone + notch incoming-call alert widget, and signed incremental updates

</td>
</tr>
</table>

---

## 🧠 How it works

ZoomTime uses one private group of **up to five Macs**, with one **host** running the private signaling switchboard. Everyone has an individual pairing invitation and sees named contacts (`X online · Y/5`). Select who to call; each person explicitly accepts. Participants can invite other paired members while a call is active.

In the default **Built-in Tailscale** mode, each Mac runs a tiny, stripped, pinned-signed `arm64` Go `tsnet` sidecar (`ZoomTimeNet`, zero telemetry). The host terminates private Tailnet HTTPS signaling directly via `tsnet.ListenTLS(":8443")` (no `tailscale serve` CLI edits), guests connect through an authenticated loopback dial tunnel with full end-to-end Node.js TLS verification, and WebRTC media flows over a **loopback-only** authenticated UDP bridge into `tsnet.ListenPacket` with a strict Tailscale IP allowlist (`100.64.0.0/10` and `fd7a:115c:a1e0::/48`) — zero external STUN, TURN, or cloud servers. If you already prefer the separate `Tailscale.app`, switch **Settings → Private network** to **System Tailscale app**; both modes interoperate over the same tailnet.

Media uses a full mesh: each Mac captures once and sends directly to every other participant over encrypted WebRTC. Five participants mean four connections per Mac and ten links overall. The host can **Leave call** and stop its camera/microphone while keeping ZoomTime open for the remaining guests; quitting or sleeping the host ends the room. **••• → Share screen** sends a separate screen track alongside the camera, capping aggregate outbound video at 12 Mb/s per sharing Mac while scaling down the camera PiP and letting WebRTC adapt to congestion. [Quality and upload budget](docs/SCREEN_CAPTURE.md).

```mermaid
flowchart TB
    subgraph tailnet["🔐 Your private Tailscale network (tailnet)"]
        direction LR
        subgraph host["💻 Host Mac"]
            HUI["ZoomTime app"]
            HNET["ZoomTimeNet (built-in tsnet)"]
            SW["📞 Private switchboard (127.0.0.1:47831)"]
            HUI --- SW --- HNET
        end
        subgraph guest["💻 Guest Mac"]
            GUI["ZoomTime app"]
            GNET["ZoomTimeNet (built-in tsnet)"]
            GUI --- GNET
        end
        GNET -->|"1️⃣ Signaling (end-to-end TLS :8443)"| HNET
        HNET <==>|"2️⃣ Encrypted WebRTC media (WireGuard tailnet)"| GNET
    end
    X["☁️ Public media servers, STUN/TURN, telemetry"]:::no
    tailnet -.-|"❌ never used"| X

    classDef no fill:#ffe3e3,stroke:#fa5252,color:#000,stroke-dasharray: 5 5
    style tailnet fill:#ebfbee,stroke:#40c057,stroke-width:2px,color:#000
    style host fill:#fff9db,stroke:#fab005,color:#000
    style guest fill:#e7f5ff,stroke:#339af0,color:#000
```

<details>
<summary><b>📞 What happens when you press "Call"?</b></summary>

<br>

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant A as 💻 Your ZoomTime
    participant S as 📞 Switchboard (on host Mac)
    participant B as 💻 Partner's ZoomTime
    actor Partner

    You->>A: Select people and click "Call"
    A->>S: Call request (authenticated)
    S-->>B: 🔔 Ringing (chime + notch widget)
    B-->>Partner: Shows "Accept" / "Decline"
    Partner->>B: Click "Accept"
    B->>S: Accept
    Note over A,B: 🎥 Camera and mic turn on only now
    A->>S: Connection details (SDP / ICE)
    S->>B: Forwarded
    B->>S: Reply
    S->>A: Forwarded
    A->>B: 🔐 Direct, encrypted video + audio
    B->>A: Same, in the other direction
    Note over You,Partner: 🍿 Press play on your movies and switch to Mini window (⌘⇧M)
```

</details>

<details>
<summary><b>🔄 What states can a call be in?</b></summary>

<br>

```mermaid
stateDiagram-v2
    [*] --> Unpaired
    Unpaired --> Ready: Pair the private group
    Ready --> Ringing: Call
    Ringing --> Connecting: Accept
    Ringing --> Ready: Decline, cancel or 60 s with no answer
    Connecting --> Connected: Video and audio flowing
    Connecting --> Ready: Not connected within 30 s
    Connected --> Reconnecting: Network blip / Mac wake
    Reconnecting --> Connected: Back within 30 s
    Reconnecting --> Ready: Gave up after 30 s
    Connected --> Ready: Leave call
```

</details>

---

## 🛡️ Private by design

```mermaid
flowchart LR
    I["📨 Invitation (contains a secret)"] -->|you send it privately| P["🤝 Paired apps"]
    P --> K["🔑 Stored encrypted on this Mac with Keychain protection"]
    P --> C["🎥 Camera / mic only after Call or Accept"]
    C --> E["🔐 Encrypted WebRTC over your private Tailscale network"]
    E --> N["🚫 Not recorded · not uploaded · zero telemetry"]

    classDef step fill:#f8f0fc,stroke:#be4bdb,color:#000
    class I,P,K,C,E,N step
```

- 🔐 **Only your paired group.** Being on the same Tailscale network isn't enough; each member needs their own random 32-byte pairing secret.
- 🗝️ **Encrypted local credentials.** Pairing secrets live in macOS Keychain-backed `safeStorage`, and sidecar auth tokens are passed strictly via stdin pipes (never command-line arguments, logs, or URLs).
- 🧱 **Locked-down app.** Sandboxed pages, strict CSP, FaceTime excluded from screen-share pickers, full TLS certificate checks, and zero `tsnet` telemetry (`ts_omit_logtail`).
- 🎙️ **You control the devices.** Mute stops sending your voice, **Camera off** releases the camera, and leaving/quitting releases everything.

---

## ⬇️ Get it

| Your Mac (Apple menu → About This Mac) | Download |
| --- | --- |
| 🍏 Apple chip (M1, M2, M3, M4, M5…) | **[ZoomTime for Apple Silicon (arm64)](https://github.com/CemSarp/ZoomTime/releases/download/v0.13.3/ZoomTime-darwin-arm64-0.13.3.zip)** |
| Intel processor / Rosetta | **Deprecated.** No future builds or updates; old releases remain in GitHub history. |

Requires **Apple Silicon (arm64), macOS 14 or later** (macOS 14.2+ for stealth media audio). You don't need Node, Xcode, Tailscale.app, or any developer tools. [All release files and checksums →](https://github.com/CemSarp/ZoomTime/releases/tag/v0.13.3)

> [!NOTE]
> This is a free, private build. It isn't notarized by Apple, so macOS may ask you to approve it once. Use [Apple's per-app "Open Anyway" steps](https://support.apple.com/en-gb/102445) for the build you downloaded. Never turn Gatekeeper off.

For in-app updates, keep **ZoomTime.app** directly in `/Applications` or `~/Applications`.

---

## 🚀 Set up in 3 steps

No separate Tailscale app or Terminal commands needed — just follow the guided screen inside ZoomTime:

```mermaid
flowchart LR
    S1["1️⃣ Open ZoomTime on each Mac & click Sign in to Tailscale (Step 1)"] --> S2["2️⃣ Host: invite friends to your tailnet once, enable HTTPS, click Host on this Mac (2A) & copy each invitation"]
    S2 --> S3["3️⃣ Each friend: accept tailnet invite, sign in, and click Paste my invitation (2B)"]
    S3 --> R(["✅ Ready to call!"])

    style S1 fill:#fff3bf,stroke:#fab005,color:#000
    style S2 fill:#ffe8cc,stroke:#fd7e14,color:#000
    style S3 fill:#e5dbff,stroke:#7950f2,color:#000
    style R fill:#d3f9d8,stroke:#40c057,stroke-width:3px,color:#000
```

**Then, every movie night:**

1. 🎧 Put on headphones so the movie sound doesn't echo back to your friends.
2. 📞 Open ZoomTime (built-in Tailscale connects automatically), select who to call, and click **Call**. Each person chooses **Accept**.
3. ↘️ Press <kbd>⌘</kbd><kbd>⇧</kbd><kbd>M</kbd> (or click **Mini window**), put your movie in full screen, and press play together.
4. 👋 Click **Leave call** when done. Keep the host app open if other friends are still talking.

👉 **Full step-by-step walkthrough:** [Setup for you and your friends](docs/NETWORK_SETUP.md)

<details>
<summary><b>⌨️ Keyboard shortcuts</b></summary>

| Shortcut | What it does |
| --- | --- |
| <kbd>M</kbd> | Mute / unmute microphone during a call |
| <kbd>V</kbd> | Turn camera on / off during a call |
| <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>S</kbd> | Start / stop screen sharing during a call |
| <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>M</kbd> | Switch between normal and mini window |
| <kbd>Esc</kbd> | Restore from mini, or leave full screen |
| <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>R</kbd> | Restore the normal window |
| <kbd>⌘</kbd> <kbd>M</kbd> | Minimise to the Dock |
| <kbd>⌘</kbd> <kbd>,</kbd> | Open Settings |
| <kbd>⌘</kbd> <kbd>Q</kbd> | Quit (ends the call and releases the camera and mic) |

</details>

---

## 🗺️ Current status

> [!IMPORTANT]
> **v0.13.3 is a prerelease.** Local automated checks do not establish physical acceptance. Real-world checks still pending: multi-Mac / two-network stealth video + stereo media audio matrix across DRM streaming services, 3–5 peer CPU/battery profiling, quiet-room acoustic testing, AirPods mid-call hot-plug, Screen Recording & System Audio TCC continuity across signed updates, Safari overlay / rapid Spaces reliability, incremental update installation across two Macs, and a three-hour movie session. ZoomTime uses zero public STUN/TURN or cloud media servers (built-in mode routes strictly through a loopback-only bridge into your private Tailscale network, which may use Tailscale’s encrypted DERP relay when direct UDP is blocked). See [release acceptance](docs/ACCEPTANCE.md).

### 🙅 What ZoomTime intentionally doesn't do

No chat · no playback sync · no call recording · no analytics or telemetry · no mobile app · no public servers · no unattended downloads or installs. For movie night, each Mac plays its own copy. Local screen diagnostics are an explicit opt-in development feature.

---

## 📚 Learn more

| | Document | What's inside |
| --- | --- | --- |
| 🛠️ | **[Technical guide](docs/TECHNICAL_GUIDE.md)** | Full version notes, install verification, controls, troubleshooting, build and test commands |
| 🌐 | [Network setup](docs/NETWORK_SETUP.md) | Step-by-step built-in Tailscale onboarding, pairing, and optional system Tailscale mode |
| 🔄 | [Updates](docs/UPDATES.md) | Signed incremental updates, full fallback, and recovery |
| 🏛️ | [Architecture and reasons](docs/ARCHITECTURE.md) | Every design decision and why it was made |
| ✅ | [Release acceptance](docs/ACCEPTANCE.md) | Real-world tests that must pass before a full release |
| 🧪 | [Verification](docs/VERIFICATION.md) | Automated and packaged test evidence |
| 📝 | [Release notes v0.13.3](docs/releases/v0.13.3.md) | What's in the current prerelease |
| 🕶️ | [Stealth screen sharing](docs/STEALTH_SCREEN_SHARING.md) | How stealth capture, Full-Screen Spaces, media audio & DRM browser work |
| 🤝 | [Handoff](HANDOFF.md) | Current project status for maintainers |
| 🤖 | [Agent handoff](docs/AGENT_HANDOFF.md) | Cross-agent orientation and open investigations |

### 🔗 References

- [Electron](https://www.electronjs.org/) · [Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security) · [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) · [Electron Forge](https://www.electronforge.io/)
- [WebRTC peer connections](https://webrtc.org/getting-started/peer-connections)
- [Tailscale](https://tailscale.com/) · [tsnet](https://tailscale.com/kb/1244/tsnet) · [Invite users to your tailnet](https://tailscale.com/docs/features/sharing/how-to/invite-any-user) · [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates)
- [Apple: open an app from an unidentified developer](https://support.apple.com/en-gb/102445) · [Apple Human Interface Guidelines: windows](https://developer.apple.com/design/human-interface-guidelines/windows)
- [GitHub releases API](https://docs.github.com/en/rest/releases/releases)

<div align="center">

<br>

**Made with ♡ for long-distance movie nights.**

*Private by design · Built-in Tailscale · No call recording.*

</div>
