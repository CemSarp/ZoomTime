import { useRef } from 'preact/hooks';
import {
  byId,
  calling,
  createManualHost,
  importInvitationAction,
  networkBackend,
  openSettings,
  preferences,
  reconnectNetwork,
  run,
  setupAction,
  setupBusy,
  setupHostAction,
} from './store.ts';

export function Onboarding() {
  const endpointRef = useRef<HTMLInputElement>(null);
  const c = calling.value;
  const net = networkBackend.value;
  const prefs = preferences.value;
  const busy = setupBusy.value;
  const action = setupAction.value;

  const stepDone = net.mode === 'embedded' && net.status === 'running';
  const pillText =
    net.mode === 'system'
      ? 'System Tailscale app'
      : net.status === 'running'
        ? net.certAvailable
          ? 'Connected · HTTPS ready'
          : 'Connected · Enable HTTPS to host'
        : net.status === 'needs-login'
          ? 'Sign in needed'
          : net.status === 'error' || net.status === 'stopped'
            ? 'Disconnected'
            : 'Connecting…';
  const pillTone =
    net.mode === 'system'
      ? 'neutral'
      : net.status === 'running'
        ? net.certAvailable
          ? 'ok'
          : 'warn'
        : net.status === 'needs-login' || net.status === 'error'
          ? 'warn'
          : 'neutral';
  const netGuide =
    net.mode === 'system'
      ? 'Using the external Tailscale app on this Mac. Sign in to the same Tailscale network on every Mac before hosting or joining.'
      : net.status === 'running'
        ? net.certAvailable
          ? `Signed in as ${net.dnsName ?? 'your Tailscale node'}. You’re all set — choose Host or Join below.`
          : `Signed in as ${net.dnsName ?? 'your Tailscale node'}. Ready to join a friend’s group now, or open Tailscale DNS to enable HTTPS before hosting.`
        : net.status === 'needs-login'
          ? 'Click Sign in to Tailscale to link your account once in your browser. ZoomTime connects automatically every time you open it — no separate Tailscale app needed.'
          : net.message;
  const subtitle =
    prefs.networkMode === 'embedded'
      ? net.status === 'running' && net.dnsName
        ? `Private video calls for 2–5 friends · Connected as ${net.dnsName}`
        : 'Private video calls for 2–5 friends — sign in once in your browser, no separate Tailscale app required.'
      : 'Everyone needs the Tailscale app signed in to the same private network with their own account.';

  return (
    <section id="onboarding" class="onboarding-wrap" hidden={Boolean(c.role)}>
      <div class="onboarding-head">
        <h1>Welcome to ZoomTime</h1>
        <p id="onboarding-subtitle">{subtitle}</p>
      </div>

      <article
        id="onboarding-step-network"
        class="onboarding-step-card"
        data-done={String(stepDone)}
      >
        <div class="onboarding-step-head">
          <div class="onboarding-step-title">
            <span id="onboarding-step-badge" class="step">
              {stepDone ? '✓' : '1'}
            </span>
            <div>
              <h2>Connect your private network</h2>
              <p id="onboarding-net-guide" class="onboarding-step-desc">
                {netGuide}
              </p>
            </div>
          </div>
          <span
            id="onboarding-net-pill"
            class="onboarding-pill"
            data-tone={pillTone}
          >
            {pillText}
          </span>
        </div>
        <div class="onboarding-step-actions">
          <button
            id="onboarding-login"
            class="primary pill-btn"
            type="button"
            hidden={!(net.mode === 'embedded' && net.hasAuthUrl)}
            onClick={() => run(() => window.zoomtime.openNetworkLogin())}
          >
            Sign in to Tailscale
          </button>
          <button
            id="onboarding-reconnect"
            class="pill-btn"
            type="button"
            hidden={
              !(
                net.mode === 'embedded' &&
                (net.status === 'stopped' || net.status === 'error')
              )
            }
            onClick={reconnectNetwork}
          >
            Reconnect
          </button>
          <button
            id="onboarding-open-users"
            class="subtle-btn pill-btn"
            type="button"
            onClick={() => run(() => window.zoomtime.openTailscaleAdmin('users'))}
          >
            Invite friends (Tailscale Users)
          </button>
          <button
            id="onboarding-open-dns"
            class="subtle-btn pill-btn"
            type="button"
            onClick={() => run(() => window.zoomtime.openTailscaleAdmin('dns'))}
          >
            Tailscale DNS / HTTPS
          </button>
        </div>
      </article>

      <div class="setup-options">
        <div class="setup-option tone-peach">
          <div class="setup-card-top">
            <span class="step">2A</span>
            <span class="role-tag">One person</span>
          </div>
          <div class="setup-copy">
            <h3>Host on this Mac</h3>
            <p id="host-setup-copy">
              {prefs.networkMode === 'embedded'
                ? 'Creates your permanent private signaling address using built-in Tailscale.'
                : 'Opens Tailscale and configures your private signaling address.'}
            </p>
            <ol class="setup-checklist">
              <li>
                Invite your friends to your tailnet once via{' '}
                <strong>Tailscale Users</strong> (and enable MagicDNS &amp; HTTPS
                in <strong>Tailscale DNS</strong>).
              </li>
              <li>
                Click <strong>Host on this Mac</strong> below to create your
                group.
              </li>
              <li>
                Add each friend by name, click <strong>Copy invitation</strong>,
                and send it privately.
              </li>
            </ol>
            <button
              id="host"
              class="primary pill-btn"
              type="button"
              disabled={busy}
              onClick={setupHostAction}
            >
              {busy && action === 'host' ? 'Setting up…' : 'Host on this Mac'}
            </button>
          </div>
        </div>
        <div class="setup-option tone-lavender">
          <div class="setup-card-top">
            <span class="step">2B</span>
            <span class="role-tag">Friends joining</span>
          </div>
          <div class="setup-copy">
            <h3>Join a friend’s group</h3>
            <p>
              Connect to your host’s private group in seconds — no manual
              configuration needed.
            </p>
            <ol class="setup-checklist">
              <li>
                Accept your host’s Tailscale invite link once, then sign in in{' '}
                <strong>Step 1</strong> above.
              </li>
              <li>
                Copy the private ZoomTime invitation text your host sends you.
              </li>
              <li>
                Click <strong>Paste my invitation</strong> below and you’re
                ready to call.
              </li>
            </ol>
            <button
              id="import"
              class="pill-btn"
              type="button"
              disabled={busy}
              onClick={importInvitationAction}
            >
              {busy && action === 'import'
                ? 'Connecting…'
                : 'Paste my invitation'}
            </button>
          </div>
        </div>
      </div>

      <div class="onboarding-tips-bar">
        <div class="onboarding-tips-list">
          <span>
            <strong>Privacy first:</strong> Camera and mic stay off until you
            Call or Accept.
          </span>
          <span>
            <strong>Watch together:</strong> Press <kbd>⌘⇧M</kbd> for a floating
            Mini window over full-screen movies.
          </span>
        </div>
        <button
          id="onboarding-device-check"
          class="subtle-btn pill-btn"
          type="button"
          onClick={() => {
            openSettings();
            byId('check-title').scrollIntoView({ block: 'start' });
          }}
        >
          Test camera &amp; mic
        </button>
      </div>

      <details class="disclosure manual-host">
        <summary>Manual host setup (advanced)</summary>
        <form
          id="host-form"
          class="disclosure-body stack-form"
          onSubmit={(e) => {
            e.preventDefault();
            createManualHost(endpointRef.current!.value);
          }}
        >
          <label for="endpoint" class="field-label">
            Private Tailscale endpoint
          </label>
          <div class="inline-form">
            <input
              ref={endpointRef}
              id="endpoint"
              type="url"
              maxLength={512}
              autoComplete="off"
              spellcheck={false}
              placeholder="wss://your-mac.your-tailnet.ts.net:8443/zoomtime"
              required
            />
            <button id="manual-host" type="submit" disabled={busy}>
              Use endpoint
            </button>
          </div>
          <p class="hint">
            Use only if using the external Tailscale app with Serve already
            configured on port 8443 → localhost:47831.
          </p>
        </form>
      </details>
    </section>
  );
}
