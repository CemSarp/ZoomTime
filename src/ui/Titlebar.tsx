import {
  byId,
  openSettings,
  preferences,
  statusText,
  updateState,
} from './store.ts';

export function Titlebar() {
  const update = updateState.value;
  const available =
    update?.status === 'available' ||
    update?.status === 'downloading' ||
    update?.status === 'ready';
  const unreadNotes = Boolean(
    update?.installedNotes &&
      update.currentVersion !== preferences.value.lastReadUpdate,
  );
  const showNotice = Boolean(available || unreadNotes);
  const announcement = available
    ? `ZoomTime ${update?.version} update available`
    : unreadNotes
      ? `What’s new in ZoomTime ${update?.currentVersion}`
      : '';
  const pillLabel =
    update?.status === 'ready'
      ? 'Update ready'
      : available
        ? 'Update available'
        : 'What’s new';

  return (
    <header class="titlebar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="currentColor">
            <rect x="2.5" y="6.5" width="13" height="11" rx="3.5" />
            <path d="M16.5 10.2 21 7.6a1.1 1.1 0 0 1 1.65.95v6.9a1.1 1.1 0 0 1-1.65.95l-4.5-2.6Z" />
          </svg>
        </span>
        <strong>ZoomTime</strong>
      </div>
      <span id="status" class="connection-status" role="status">
        {statusText}
      </span>
      <span class="spacer" />
      <div class="titlebar-actions">
        <button
          id="open-notifications"
          class="title-pill notification-button"
          type="button"
          aria-label={
            announcement
              ? `Update notifications · ${announcement}`
              : 'Update notifications'
          }
          title="Update notifications"
          aria-haspopup="dialog"
          onClick={() => byId<HTMLDialogElement>('notifications').showModal()}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
          </svg>
          <span id="notification-label" aria-hidden="true" hidden={!showNotice}>
            {showNotice ? pillLabel : ''}
          </span>
          <span
            id="notification-dot"
            class="notification-dot"
            hidden={!showNotice}
          />
        </button>
        <span id="notification-announcement" class="sr-only" role="status">
          {announcement}
        </span>
        <button
          id="open-settings"
          class="title-pill"
          type="button"
          title="Settings (⌘,)"
          onClick={openSettings}
        >
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </svg>
          <span>Settings</span>
        </button>
      </div>
    </header>
  );
}
