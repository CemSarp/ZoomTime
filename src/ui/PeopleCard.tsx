import { useRef } from 'preact/hooks';
import {
  addMemberAction,
  byId,
  calling,
  contactSearch,
  copiedMemberId,
  copyMemberInvitation,
  diagnosticsOpen,
  elapsedText,
  mediaActive,
  mediaState,
  networkBackend,
  openRenameDialog,
  reconnectNetwork,
  rendererSession,
  repairHostEndpointAction,
  resetPairingAction,
  revokeMember,
  run,
  runSetup,
  selectedIds,
  setupBusy,
  statisticsText,
  toggleMemberSelection,
  toneFor,
  updateEndpointAction,
  windowState,
} from './store.ts';

const searchKey = (text: string) =>
  text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

export function PeopleCard() {
  const memberInputRef = useRef<HTMLInputElement>(null);
  const endpointInputRef = useRef<HTMLInputElement>(null);

  const c = calling.value;
  const net = networkBackend.value;
  const busy = setupBusy.value;
  const selected = new Set(selectedIds.value);
  const query = searchKey(contactSearch.value.trim());
  const onlineCount = c.members.filter((m) => m.online).length;
  let matches = 0;

  const embeddedHostMismatch = Boolean(
    c.role === 'host' &&
      net.mode === 'embedded' &&
      net.status === 'running' &&
      net.dnsName &&
      c.endpoint &&
      !c.endpoint.startsWith(`wss://${net.dnsName}:8443/`),
  );
  const showBanner =
    net.mode === 'embedded' && (net.status !== 'running' || embeddedHostMismatch);
  const endpointBusy =
    busy ||
    c.busy ||
    Boolean(c.call) ||
    mediaState.value.capturing ||
    mediaActive.value;
  const bounds = windowState.value?.bounds;

  return (
    <aside class="side-column">
      <section
        id="group"
        class="card people-card"
        aria-labelledby="group-title"
        tabIndex={-1}
        hidden={!c.role}
      >
        <div class="card-head">
          <h2 id="group-title">People</h2>
          <span id="group-meta" class="card-meta">
            {c.members.length
              ? `${onlineCount} online · ${c.members.length}/5`
              : 'Up to 5'}
          </span>
        </div>
        <p class="card-sub">
          Select who to call or invite. Everyone joins explicitly.
        </p>
        <label class="sr-only" for="contact-search">
          Search people
        </label>
        <input
          id="contact-search"
          type="search"
          maxLength={40}
          placeholder="Search people"
          autoComplete="off"
          spellcheck={false}
          aria-controls="contacts"
          value={contactSearch.value}
          onInput={(e) => {
            byId('contacts').scrollTop = 0;
            contactSearch.value = e.currentTarget.value;
          }}
        />
        <div id="contacts" role="group" aria-label="Named group members">
          {c.members.map((member) => {
            const own = member.id === c.selfId;
            const membership = c.call?.members.find((m) => m.id === member.id);
            const match = searchKey(member.name).includes(query);
            if (match) matches++;
            const unavailable =
              own ||
              !member.online ||
              membership?.status === 'joined' ||
              membership?.status === 'invited' ||
              (c.busy && !c.call);
            const status = !member.online
              ? 'Offline'
              : membership?.status === 'joined'
                ? 'Joined'
                : membership?.status === 'invited'
                  ? 'Invited'
                  : membership?.status === 'declined'
                    ? 'Declined'
                    : membership?.status === 'expired'
                      ? 'Invitation expired'
                      : membership?.status === 'left'
                        ? 'Left'
                        : 'Online';

            return (
              <div
                key={member.id}
                class="contact-row"
                data-member-id={member.id}
                data-online={String(member.online)}
                hidden={!match}
              >
                <label>
                  <input
                    type="checkbox"
                    value={member.id}
                    aria-label={`Select ${member.name}`}
                    disabled={busy || unavailable}
                    checked={!unavailable && selected.has(member.id)}
                    onChange={(e) =>
                      toggleMemberSelection(member.id, e.currentTarget.checked)
                    }
                  />
                  <span
                    class="contact-avatar"
                    aria-hidden="true"
                    data-tone={toneFor(member.id)}
                  >
                    {member.name.trim()[0]?.toUpperCase() ?? '?'}
                  </span>
                  <span>
                    {`${member.name}${own ? ' · You' : ''}${member.id === c.hostId ? ' · Host' : ''}`}
                  </span>
                </label>
                <span class="contact-status">{status}</span>
                {c.role === 'host' && (
                  <div class="contact-actions">
                    {!own && (
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Copy invitation · ${member.name}`}
                        onClick={() => copyMemberInvitation(member.id)}
                      >
                        {copiedMemberId.value === member.id
                          ? 'Copied ✓'
                          : 'Copy invitation'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Rename · ${member.name}`}
                      onClick={() => openRenameDialog(member.id, member.name)}
                    >
                      Rename
                    </button>
                    {!own && (
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Revoke · ${member.name}`}
                        onClick={() => revokeMember(member.id, member.name)}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <p id="contacts-empty" class="hint" role="status" hidden={!(query && !matches)}>
          No matching people.
        </p>
        <div
          id="member-management"
          class="member-management"
          hidden={c.role !== 'host'}
        >
          <form
            id="member-form"
            class="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              const input = memberInputRef.current!;
              addMemberAction(input.value, () => {
                input.value = '';
              });
            }}
          >
            <label for="member-name" class="sr-only">
              New member’s name
            </label>
            <input
              ref={memberInputRef}
              id="member-name"
              type="text"
              maxLength={40}
              required
              autoComplete="off"
              placeholder="Add someone by name"
            />
            <button
              id="add-member"
              class="primary"
              type="submit"
              disabled={busy || c.members.length >= 5}
            >
              Add
            </button>
          </form>
          <p class="hint">Share each member’s private invitation separately.</p>
        </div>
      </section>

      <section
        id="paired"
        class="card connection-card"
        hidden={!(c.role || c.error)}
      >
        <div class="card-head">
          <h2>Connection</h2>
          <div class="row compact-row">
            <button
              id="retry"
              type="button"
              hidden={c.network.state === 'online'}
              disabled={busy || (c.role === 'host' && c.busy)}
              onClick={() => void runSetup(() => window.zoomtime.retryConnection())}
            >
              Retry
            </button>
            <button
              id="reset"
              class="danger-soft"
              type="button"
              disabled={busy}
              onClick={resetPairingAction}
            >
              Reset
            </button>
          </div>
        </div>
        <p id="pairing-status" class="card-sub">
          {c.role === 'host'
            ? 'This Mac hosts your private group. Keep ZoomTime open for others after leaving a call.'
            : c.role === 'guest'
              ? 'Paired with your private group.'
              : 'Secure pairing needs recovery.'}
        </p>
        <div id="network-banner" class="network-banner" hidden={!showBanner}>
          <p id="network-banner-text" class="hint">
            {embeddedHostMismatch
              ? `Built-in Tailscale is ready (${net.dnsName}). Open Update host address → Detect current Tailscale name to switch without losing group keys.`
              : net.message}
          </p>
          <div class="row compact-row">
            <button
              id="network-login"
              class="primary"
              type="button"
              hidden={!(net.mode === 'embedded' && net.hasAuthUrl)}
              onClick={() => run(() => window.zoomtime.openNetworkLogin())}
            >
              Sign in to Tailscale
            </button>
            <button
              id="network-reconnect"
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
          </div>
        </div>
        <details
          id="endpoint-recovery"
          class="disclosure"
          hidden={!(c.role && !c.error)}
        >
          <summary>Update host address</summary>
          <div class="disclosure-body">
            <p class="hint">
              Current address <code id="saved-endpoint">{c.endpoint ?? '—'}</code>.
              Members and keys stay intact.
            </p>
            <div id="repair-host-row" class="row" hidden={c.role !== 'host'}>
              <button
                id="repair-host"
                class="full-width"
                type="button"
                disabled={endpointBusy}
                onClick={repairHostEndpointAction}
              >
                Detect current Tailscale name
              </button>
            </div>
            <form
              id="endpoint-form"
              class="stack-form"
              onSubmit={(e) => {
                e.preventDefault();
                const input = endpointInputRef.current!;
                updateEndpointAction(input.value, () => {
                  input.value = '';
                });
              }}
            >
              <label for="update-endpoint" class="field-label">
                Tailscale hostname or endpoint
              </label>
              <div class="inline-form">
                <input
                  ref={endpointInputRef}
                  id="update-endpoint"
                  type="text"
                  maxLength={512}
                  autoComplete="off"
                  spellcheck={false}
                  placeholder="mac-name.tailnet.ts.net"
                  required
                />
                <button
                  id="save-endpoint"
                  type="submit"
                  disabled={endpointBusy}
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </details>
        <details
          class="diagnostics disclosure"
          onToggle={(e) => {
            diagnosticsOpen.value = e.currentTarget.open;
          }}
        >
          <summary>Connection details</summary>
          <div class="disclosure-body">
            <p class="meta-line">
              Session <span id="session">{rendererSession.slice(0, 8)}</span> ·
              Uptime <span id="elapsed">{elapsedText}</span> ·{' '}
              <span id="size">
                {bounds ? `${bounds.width} × ${bounds.height}` : '900 × 600'}
              </span>
            </p>
            <pre id="statistics">{statisticsText}</pre>
          </div>
        </details>
      </section>
    </aside>
  );
}
