import { Icon } from './primitives.tsx';
import { byId, openSettings, preferences, statusText, updateState } from './store.ts';

export function Titlebar() {
  const upd = updateState.value;
  const available = upd?.status === 'available' || upd?.status === 'downloading' || upd?.status === 'ready';
  const unread = Boolean(upd?.installedNotes && upd.currentVersion !== preferences.value.lastReadUpdate);
  const show = Boolean(available || unread);
  const announcement = available
    ? `ZoomTime ${upd?.version} update available`
    : unread ? `What’s new in ZoomTime ${upd?.currentVersion}` : '';
  const pill = upd?.status === 'ready' ? 'Update ready' : available ? 'Update available' : 'What’s new';

  return (
    <header class="titlebar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"><Icon name="brand" /></span>
        <strong>ZoomTime</strong>
      </div>
      <span id="status" class="connection-status" role="status">{statusText}</span>
      <span class="spacer" />
      <div class="titlebar-actions">
        <button
          id="open-notifications" class="title-pill notification-button" type="button"
          aria-label={announcement ? `Update notifications · ${announcement}` : 'Update notifications'}
          title="Update notifications" aria-haspopup="dialog"
          onClick={() => byId<HTMLDialogElement>('notifications').showModal()}
        >
          <Icon name="bell" />
          <span id="notification-label" aria-hidden="true" hidden={!show}>{show ? pill : ''}</span>
          <span id="notification-dot" class="notification-dot" hidden={!show} />
        </button>
        <span id="notification-announcement" class="sr-only" role="status">{announcement}</span>
        <button id="open-settings" class="title-pill" type="button" title="Settings (⌘,)" onClick={openSettings}>
          <Icon name="gear" /><span>Settings</span>
        </button>
      </div>
    </header>
  );
}
