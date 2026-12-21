# ZoomTime: network & pairing setup (v0.10.1)

ZoomTime connects **2 to 5 Apple Silicon Macs** over your own private Tailscale network (*tailnet*) using **built-in Tailscale** (`ZoomTimeNet` / `tsnet`). You do **not** need to install or launch the separate `Tailscale.app` before calling, and nobody shares Tailscale passwords.

There are two separate invitations — each sent privately by you:

- **Tailscale invitation (once per friend):** lets each friend join your tailnet with their own Tailscale account. [Tailscale user invitations](https://tailscale.com/docs/features/sharing/how-to/invite-any-user)
- **ZoomTime invitation (once per friend):** pairs their ZoomTime app with your private group. It contains a random 32-byte secret; send it privately, never in a public chat or GitHub issue.

One Mac acts as the **host** (runs the private signaling switchboard while ZoomTime is open); up to four friends join as **guests**. Once paired, **anyone** in the group can start a call or invite other online members into an active call.

---

## 1. Install ZoomTime on each Mac

Download the signed [Apple Silicon (arm64) ZIP](https://github.com/CemSarp/ZoomTime/releases/tag/v0.10.1) (requires macOS 14+, Apple Silicon M1–M5). Neither you nor your friends need Node, Xcode, Terminal, or `Tailscale.app`.

1. Double-click the ZIP to extract **ZoomTime.app**.
2. Drag **ZoomTime.app** directly into `/Applications` or `~/Applications`.
3. Open it. Because this is a free, unnotarized private build, approve it once in **System Settings → Privacy & Security → Open Anyway** if macOS prompts. Never turn Gatekeeper off. [Apple’s instructions](https://support.apple.com/en-gb/102445)
4. Optional integrity check: download `SHA256SUMS` beside the ZIP and run `shasum -a 256 -c SHA256SUMS`.

---

## 2. Step 1 inside ZoomTime: connect your private network

When you open ZoomTime for the first time, the guided onboarding screen walks you through everything:

1. **Everyone:** Click **Sign in to Tailscale** in **Step 1**. ZoomTime opens `https://login.tailscale.com/...` in your browser so you can sign in with your own Tailscale account.
2. **Host only (one-time tailnet setup):**
   - Click **Invite friends (Tailscale Users)** (`https://login.tailscale.com/admin/users`) → **Invite external users** → **Copy invite link** (non-admin role) and send that link privately to your friends.
   - Click **Tailscale DNS / HTTPS** (`https://login.tailscale.com/admin/dns`) and enable **MagicDNS** and **HTTPS Certificates** so your host Mac gets a private TLS certificate. [Tailscale HTTPS guidance](https://tailscale.com/docs/how-to/set-up-https-certificates)
3. **Friends joining:** Open the host’s Tailscale invite link once so your account belongs to the host’s tailnet, then complete **Sign in to Tailscale** in Step 1 (making sure you choose the host’s tailnet if you belong to more than one).
4. Step 1 turns green with a checkmark (`✓`) and shows **Connected · HTTPS ready** along with your permanent ZoomTime address (`zoomtime-<8-hex>.<your-tailnet>.ts.net`). Because this hostname is stored inside ZoomTime, renaming your Mac in macOS no longer breaks your host endpoint.

---

## 3. Step 2: Host or Join

### On the Host Mac (`2A — Host on this Mac`)

1. Click **Host on this Mac**. Approve any local macOS Keychain prompt for ZoomTime.
2. ZoomTime creates your private group and listens directly on your tailnet’s HTTPS port `8443` inside the built-in sidecar (no `tailscale serve` edits or Terminal commands).
3. In the **People** card on the right, add each friend by name, click **Copy invitation**, and send each person their own private invitation text.

### On each Friend’s Mac (`2B — Join a friend’s group`)

1. Copy the entire ZoomTime invitation text your host sent to your clipboard.
2. Click **Paste my invitation** and approve any local macOS Keychain prompt.
3. Both apps show **Choose who to call** with live online dots (`X online · Y/5`). Do not set up two Macs as hosts for the same group.

Pairing is done once. Future launches automatically reconnect built-in Tailscale and reuse your encrypted Keychain-backed pairing. No camera or microphone activates during setup.

---

## 4. Make your first call

1. Put on headphones (or enable **Reduce speaker echo** in Settings if you use speakers).
2. Check the people you want to call in **People** and click **Call**.
3. Each invited person gets the incoming chime + top-of-screen notch widget and chooses **Accept** or **Decline**. Allow Camera and Microphone when macOS asks.
4. Click **Mini window** (or press **⌘⇧M**) and put your movie into full screen. Hover or press **Tab** for controls; press **M** to mute, **V** for camera, **⌘⇧S** to share your screen, and **Esc** to restore.
5. Click **Leave call** when finished. If the host leaves media while other friends are still talking, keep ZoomTime open on the host Mac until everyone finishes.

---

## Optional: System Tailscale app mode

If you already run the separate `Tailscale.app` and prefer it over built-in Tailscale:

1. Open **Settings (⌘,) → Private network** and choose **System Tailscale app**.
2. ZoomTime will use the installed `Tailscale.app` and its Serve HTTPS configuration on port `8443` (`iceServers: []`, no local TURN bridge).
3. **Built-in Tailscale** and **System Tailscale app** Macs interoperate seamlessly inside the same tailnet.

---

## Troubleshooting

| What you see | Next step |
| --- | --- |
| **Sign in needed** in Step 1 or Settings | Click **Sign in to Tailscale** to complete browser sign-in. If switching tailnets, open **Settings → Private network → Sign out** and sign in again. |
| **Waiting for host / Host unavailable** | Make sure the host Mac is awake with ZoomTime open, and both Macs are signed into the **same** tailnet (check [Tailscale Machines](https://login.tailscale.com/admin/machines)). |
| **HTTPS certificates not enabled** | Open **Tailscale DNS / HTTPS** (`https://login.tailscale.com/admin/dns`) as the tailnet owner and turn on MagicDNS + HTTPS Certificates, then retry. |
| **Host address changed** (System mode) | Open **Connection → Update host address** on the host Mac, or re-import the updated invitation on guest Macs. (Built-in mode keeps a stable `zoomtime-<8-hex>` hostname automatically.) |
| **Pairing rejected** | Confirm your friend pasted their **ZoomTime invitation** (not the Tailscale invite link) and closed any duplicate ZoomTime window. |
| **Camera / microphone denied** | Check **System Settings → Privacy & Security → Camera / Microphone** for ZoomTime, then retry **Call** or **Accept**. |
| **Screen Recording denied after toggling** | Open **Settings → Screen capture diagnostic → Reset saved entry**, then click **Allow screen access** and reopen ZoomTime from Applications. |
| **Restrictive Tailscale ACL / grants** | Grants must allow guest → host TCP `8443` and pairwise UDP between all participating Macs in the group (mesh media connects every active pair directly). [Tailscale grants syntax](https://tailscale.com/docs/reference/syntax/grants) |

> **Physical acceptance note:** Built-in `tsnet` routes WebRTC media through a loopback-only UDP bridge into your private Tailscale network (zero external STUN/TURN servers; Tailscale may still use its encrypted DERP relay when direct UDP is blocked). Real multi-Mac / two-network calling, browser sign-in, Screen Recording consent, and long-session performance remain pending physical acceptance.

<details>
<summary><b>Legacy manual setup (v0.2.0 / manual tailscale serve)</b></summary>

1. Verify `tailscale status` and confirm port `8443` is free via `tailscale serve status --json`. Never overwrite an unrelated Serve entry or enable public Funnel.
2. On the host Mac only, forward HTTPS `8443` to ZoomTime’s local switchboard:
   ```sh
   tailscale serve --bg --https=8443 http://127.0.0.1:47831
   ```
3. Replace `https://` with `wss://` and append `/zoomtime` (for example `wss://your-mac.your-network.ts.net:8443/zoomtime`).

</details>
