<div align="center">

# 🎬 ZoomTime

### *Movie night with your people, even far away.*

A tiny, private video-call window that floats over your full-screen movie,<br>
so your private group can watch together and still see each other.

[![Release](https://img.shields.io/badge/release-v0.8.0_prerelease-ff6b6b?style=for-the-badge&logo=github)](https://github.com/CemSarp/ZoomTime/releases/tag/v0.8.0)
[![macOS](https://img.shields.io/badge/macOS-14%2B-000000?style=for-the-badge&logo=apple&logoColor=white)](#-get-it)
[![Apple Silicon](https://img.shields.io/badge/Apple_Silicon-arm64-a259ff?style=for-the-badge)](https://github.com/CemSarp/ZoomTime/releases/download/v0.8.0/ZoomTime-darwin-arm64-0.8.0.zip)


[![Electron](https://img.shields.io/badge/Electron-44-47848F?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![WebRTC](https://img.shields.io/badge/WebRTC-peer--to--peer-333333?style=flat-square&logo=webrtc&logoColor=white)](https://webrtc.org/)
[![Tailscale](https://img.shields.io/badge/Tailscale-private_network-242424?style=flat-square&logo=tailscale&logoColor=white)](https://tailscale.com/)
[![No tracking](https://img.shields.io/badge/analytics-none-2ecc71?style=flat-square)](#-private-by-design)
[![No call recording](https://img.shields.io/badge/call_recording-none-2ecc71?style=flat-square)](#-private-by-design)
[![Cost](https://img.shields.io/badge/cost-free-f1c40f?style=flat-square)](#-what-problem-does-it-solve)

**[⬇️ Download](#-get-it) · [🚀 Set up in 4 steps](#-set-up-in-4-steps) · [🧠 How it works](#-how-it-works) · [📚 Technical guide](docs/TECHNICAL_GUIDE.md)**

</div>

> **v0.8.0 prerelease:** private 2–5-person Mac calls with a pastel Light & Dark UI, custom app icon, incoming-call ringtone (with custom audio picker) and notch-style alert widget, local 90-day call history & activity insights, selectable `480p`–`1440p` local screen capture quality, a wider two-column Settings dialog, and fixed macOS full-screen always-on-top behavior. Apple Silicon / macOS 14+ required. [Release notes](docs/releases/v0.8.0.md).
> **Updates:** signed incremental updates with automatic verified full fallback via **Settings → Check for updates → Update ZoomTime → Restart to update**. No background checks. [Update guide](docs/UPDATES.md).
> **In development on `ui-updates`:** Share a display or window alongside your camera, search the scrollable People list, and check the titlebar bell for new releases and what changed in the installed version. [Screen sharing](docs/SCREEN_CAPTURE.md) · [Update notifications](docs/UPDATES.md).
> **Physical acceptance remains pending:** real multi-Mac/network calls, acoustics, permission continuity, Safari/full-screen overlays, rapid Spaces/Dock behavior and long-session performance. Local automated checks do not establish these gates. [Acceptance matrix](docs/superpowers/plans/2026-10-17-group-calling-acceptance.md).

---

## 🖼️ Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/app-light.png" alt="ZoomTime main window in warm pastel Light mode" />
      <br /><sub><b>Warm pastel Light mode</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/app-dark.png" alt="ZoomTime main window in Dark mode" />
      <br /><sub><b>Plum-charcoal Dark mode</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/settings-light.png" alt="ZoomTime two-column Settings dialog in Light mode" />
      <br /><sub><b>Two-column Settings (Light)</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/images/settings-dark.png" alt="ZoomTime two-column Settings dialog in Dark mode" />
      <br /><sub><b>Two-column Settings (Dark)</b></sub>
    </td>
  </tr>
</table>

<div align="center">
  <img src="docs/images/incoming-widget.png" alt="ZoomTime notch-style incoming call alert widget" width="424" />
  <br /><sub><b>Notch-style incoming-call alert widget</b> (stateless, zero-media until you accept)</sub>
</div>



---

## 💡 What is ZoomTime?

ZoomTime supports **private calls for two to five named people on Apple Silicon Macs**. Its main job is a small, resizable video window of your group that **floats on top of everything, including a full-screen movie**.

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
| Minimised call windows can pause or freeze | The **same live call** carries on in normal *and* mini mode |
| Free plans often cut meetings off after a set time | **No time limit** in the app (it stays on as long as the host, participants and network do) |
| Accounts, servers, subscriptions | **No ZoomTime accounts, no servers to rent, no payment** |
| Your call goes through a company's cloud | Calls stay on **your own private Tailscale network** |
| Screen sharing the movie lowers quality | Nobody streams the movie. **Each Mac plays it at full quality** |

> [!TIP]
> Think of it as a **picture-in-picture window of your partner** that works with any video player on your Mac.

---

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🪟 Floating mini window
- Floats over full-screen movies when **always on top** is enabled (and stays on its own Space when off)
- Starts at **320 × 180** and resizes down to **160 × 90**
- Video fits the window without stretching
- Controls show up on hover or <kbd>Tab</kbd>
- <kbd>⌘</kbd><kbd>⇧</kbd><kbd>M</kbd> toggles mini · <kbd>Esc</kbd> restores

</td>
<td width="50%" valign="top">

### 🎥 Look and sound your best
- Camera quality: **360p**, **720p** (default) or **1080p**
- Local screen capture diagnostic quality: **480p**, **720p**, **1080p** or **1440p**
- Mirror your own preview (your partner sees you normally)
- Overall & per-person listening volume (`•••` menu); live speaker echo reduction
- **Camera & mic check** before calling, with a live level meter

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🔒 Private by design
- Encrypted WebRTC audio and video
- Pairing credentials encrypted on this Mac with **Keychain-backed storage**
- Camera/mic turn on only when you press **Call** or **Accept**
- Local-only **90-day call history & activity insights** (who, duration, date/time, saved privately on this Mac; no call recording, analytics or chat logs)

</td>
<td width="50%" valign="top">

### 🧩 Easy to live with
- Pastel **Light & Dark mode** (`System`, `Light` or `Dark`) and custom app icon
- **Incoming-call ringtone** (custom audio file picker + **Test ring**) and notch-style call alert widget
- **Host on this Mac** setup & in-app Tailscale hostname recovery
- Explicit **Check → Update → Restart** signed incremental updates

</td>
</tr>
</table>

---

## 🧠 How it works

ZoomTime uses one private group of **up to five Macs**, with one **host** running the private signaling switchboard. Everyone has an individual pairing invitation and sees named contacts. Select who to call; each person explicitly accepts. Participants can invite other paired members while a call is active.

Media uses a full mesh: each Mac captures once and sends directly to every other participant over encrypted WebRTC. Five participants mean four connections per Mac and ten links overall. Every pair needs a usable route; reaching only the host is insufficient. The host can **Leave call** and stop its camera/microphone while keeping ZoomTime open for the remaining guests. Quitting or sleeping the host ends the room. Pairing/quality/Mini controls remain available for two-person calls through the same engine.

The following diagrams show the two-person case. Group media adds direct guest-to-guest links. On `ui-updates`, **••• → Share screen…** starts a separate WebRTC screen feed alongside the camera. Each viewer adds another outbound video copy, so this branch caps aggregate outbound video during the share and lets WebRTC reduce the rate when the link is congested. [Quality and upload budget](docs/SCREEN_CAPTURE.md).

```mermaid
flowchart TB
    subgraph tailnet["🔐 Your private Tailscale network (tailnet)"]
        direction LR
        subgraph host["💻 Host Mac"]
            HUI["ZoomTime app"]
            SW["📞 Private switchboard (signaling)"]
            HUI --- SW
        end
        subgraph guest["💻 Guest Mac"]
            GUI["ZoomTime app"]
        end
        GUI -->|"1️⃣ Call setup messages (secure WebSocket over HTTPS)"| SW
        HUI <==>|"2️⃣ Encrypted video + audio (WebRTC)"| GUI
    end
    X["☁️ Public servers, relays, accounts"]:::no
    tailnet -.-|"❌ not used"| X

    classDef no fill:#ffe3e3,stroke:#fa5252,color:#000,stroke-dasharray: 5 5
    style tailnet fill:#ebfbee,stroke:#40c057,stroke-width:2px,color:#000
    style host fill:#fff9db,stroke:#fab005,color:#000
    style guest fill:#e7f5ff,stroke:#339af0,color:#000
```

<details>
<summary><b>📞 What happens when you press "Call your partner"?</b></summary>

<br>

```mermaid
sequenceDiagram
    autonumber
    actor You
    participant A as 💻 Your ZoomTime
    participant S as 📞 Switchboard (on host Mac)
    participant B as 💻 Partner's ZoomTime
    actor Partner

    You->>A: Click "Call your partner"
    A->>S: Call request (authenticated)
    S-->>B: 🔔 Ringing…
    B-->>Partner: Shows "Accept call"
    Partner->>B: Click "Accept call"
    B->>S: Accept
    Note over A,B: 🎥 Camera and mic turn on only now
    A->>S: Connection details
    S->>B: Forwarded
    B->>S: Reply
    S->>A: Forwarded
    A->>B: 🔐 Direct, encrypted video + audio
    B->>A: Same, in the other direction
    Note over You,Partner: 🍿 Press play on your movies and switch to the mini window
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
    Connected --> Reconnecting: Network blip
    Reconnecting --> Connected: Back within 30 s
    Reconnecting --> Ready: Gave up after 30 s
    Connected --> Ready: End call
```

</details>

---

## 🛡️ Private by design

```mermaid
flowchart LR
    I["📨 Invitation (contains a secret)"] -->|you send it privately| P["🤝 Paired apps"]
    P --> K["🔑 Stored encrypted on this Mac with Keychain protection"]
    P --> C["🎥 Camera / mic only after Call or Accept"]
    C --> E["🔐 Encrypted WebRTC media"]
    E --> N["🚫 Not recorded · not uploaded · no analytics"]

    classDef step fill:#f8f0fc,stroke:#be4bdb,color:#000
    class I,P,K,C,E,N step
```

- 🔐 **Only your paired group.** Being on the same Tailscale network isn't enough; each app also needs its own random pairing secret.
- 🗝️ **Pairing credentials are stored encrypted.** Only the main process handles them for authentication and an explicit invitation copy; they never appear in logs or web addresses.
- 🧱 **Locked-down app.** Sandboxed pages, a strict content security policy and full TLS certificate checks.
- 🎙️ **You control the devices.** Mute stops sending your voice, *Camera off* releases the camera, and ending the call releases everything.

---

## ⬇️ Get it

| Your Mac (Apple menu → About This Mac) | Download |
| --- | --- |
| 🍏 Apple chip (M1, M2, M3, M4, M5…) | **[ZoomTime for Apple Silicon (arm64)](https://github.com/CemSarp/ZoomTime/releases/download/v0.8.0/ZoomTime-darwin-arm64-0.8.0.zip)** |
| Intel processor / Rosetta | **Deprecated.** No future builds or updates; old releases remain in GitHub history. |

Requires **Apple Silicon (arm64), macOS 14 or later**. You don't need Node, Xcode or any developer tools. [All release files and checksums →](https://github.com/CemSarp/ZoomTime/releases/tag/v0.8.0)

> [!NOTE]
> This is a free, private build. It isn't notarized by Apple, so macOS may ask you to approve it once. Use [Apple's per-app "Open Anyway" steps](https://support.apple.com/en-gb/102445) for the build you downloaded. Never turn Gatekeeper off.

---

For in-app installation, keep **ZoomTime.app** or **ZoomTime Experimental.app** directly in `/Applications` or `~/Applications`. Nested testing folders can run the app but are not supported by the updater. Old renamed previews may need one final Finder migration; keep their previous bundle.

## 🚀 Set up in 4 steps

```mermaid
flowchart LR
    S1["1️⃣ Install 0.8.0 on every participating Mac"] --> S2["2️⃣ Join the same Tailscale network, each with your own account"]
    S2 --> S3["3️⃣ Host Mac: Host on this Mac, add named members and copy each invitation"]
    S3 --> S4["4️⃣ Each guest: Paste my invitation"]
    S4 --> R(["✅ Ready to call!"])

    style S1 fill:#ffe3e3,stroke:#fa5252,color:#000
    style S2 fill:#fff3bf,stroke:#fab005,color:#000
    style S3 fill:#d3f9d8,stroke:#40c057,color:#000
    style S4 fill:#d0ebff,stroke:#339af0,color:#000
    style R fill:#e5dbff,stroke:#7950f2,stroke-width:3px,color:#000
```

**Then, every movie night:**

1. 🎧 Put on headphones so the movie sound doesn't echo back to your partner.
2. 📞 Select the people to call and choose **Call**. Each recipient chooses **Accept call**. Joined participants can invite others.
3. ↘️ Click **Mini window**, put your movie in full screen and press play together.
4. 👋 Click **Leave call** when done. Keep the host app open if other guests are still talking.

👉 **Full step-by-step walkthrough:** [Setup for you and your partner](docs/NETWORK_SETUP.md)

<details>
<summary><b>⌨️ Keyboard shortcuts</b></summary>

| Shortcut | What it does |
| --- | --- |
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
> **v0.8.0 is a prerelease.** Local automated checks do not establish physical acceptance. Real-world checks still pending: installing/updating on a partner's Mac, calling between two different home networks, quiet-room acoustic testing, confirming Screen Recording grant recovery after TCC reset on a user-launched signed copy, Safari overlay / rapid Spaces reliability, and a three-hour movie session. ZoomTime configures no STUN/TURN; Tailscale may use its encrypted DERP relay, and some network combinations may still not connect. See [release acceptance](docs/ACCEPTANCE.md).

### 🙅 What ZoomTime intentionally doesn't do

No chat · no playback sync · no call recording · no analytics · no mobile app · no public servers · no unattended downloads or installs. For movie night, each Mac plays its own copy. Local screen diagnostics are an explicit opt-in development feature.

---

## 📚 Learn more

| | Document | What's inside |
| --- | --- | --- |
| 🛠️ | **[Technical guide](docs/TECHNICAL_GUIDE.md)** | Full version notes, install verification, controls, troubleshooting, build and test commands *(the previous README)* |
| 🌐 | [Network setup](docs/NETWORK_SETUP.md) | Step-by-step Tailscale and pairing guide for both Macs |
| 🔄 | [Updates](docs/UPDATES.md) | Migration, signed incremental updates, full fallback and recovery |
| 🏛️ | [Architecture and reasons](docs/ARCHITECTURE.md) | Every design decision and why it was made |
| ✅ | [Release acceptance](docs/ACCEPTANCE.md) | Real-world tests that must pass before a full release |
| 🧪 | [Verification](docs/VERIFICATION.md) | Automated and packaged test evidence |
| 📝 | [Release notes v0.8.0](docs/releases/v0.8.0.md) | What's in the current prerelease |
| 🤝 | [Handoff](HANDOFF.md) | Current project status for maintainers |
| 🤖 | [Agent handoff](docs/AGENT_HANDOFF.md) | Cross-agent orientation and open hostname and audio investigations |

### 🔗 References

- [Electron](https://www.electronjs.org/) · [Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security) · [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) · [Electron Forge](https://www.electronforge.io/)
- [WebRTC peer connections](https://webrtc.org/getting-started/peer-connections)
- [Tailscale](https://tailscale.com/) · [Invite users to your tailnet](https://tailscale.com/docs/features/sharing/how-to/invite-any-user) · [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) · [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) · [Connection types](https://tailscale.com/docs/reference/connection-types)
- [Apple: open an app from an unidentified developer](https://support.apple.com/en-gb/102445) · [Apple Human Interface Guidelines: windows](https://developer.apple.com/design/human-interface-guidelines/windows)
- [GitHub releases API](https://docs.github.com/en/rest/releases/releases)

<div align="center">

<br>

**Made with ♡ for long-distance movie nights.**

*Private by design · No call recording · Just you two.*

</div>
