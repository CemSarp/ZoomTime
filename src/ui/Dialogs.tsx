import { useRef } from 'preact/hooks';
import {
  applyWindow, byId, confirmModal, confirmShareSource, handleRenameClosed, media,
  mediaState, openSettings, preferences, resolveConfirm, runQuiet, setupBusy,
  shareSelectedId, shareSources, shareStarting, shareStatus, submitRename, uiError, updateState,
} from './store.ts';

export function Dialogs() {
  const renameRef = useRef<HTMLInputElement>(null);
  const confirm = confirmModal.value, upd = updateState.value, sources = shareSources.value;
  const screens = sources.filter((s) => s.id.startsWith('screen:'));
  const windows = sources.filter((s) => !s.id.startsWith('screen:'));

  return (
    <>
      <dialog id="rename-member" aria-labelledby="rename-title" onClose={handleRenameClosed}>
        <form id="rename-form" onSubmit={(e) => { e.preventDefault(); submitRename(renameRef.current!.value); }}>
          <h2 id="rename-title">Rename member</h2>
          <label for="rename-name" class="field-label">Name (1–40 characters)</label>
          <input ref={renameRef} id="rename-name" type="text" maxLength={40} required autoComplete="off" autoFocus />
          <div class="dialog-actions">
            <button id="rename-cancel" type="button" onClick={() => byId<HTMLDialogElement>('rename-member').close()}>Cancel</button>
            <button id="rename-save" class="primary" type="submit" disabled={setupBusy.value}>Save name</button>
          </div>
          <p id="rename-error" class="notice" role="alert" hidden={!uiError.value}>{uiError.value}</p>
        </form>
      </dialog>

      <dialog id="confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-message" onClose={() => resolveConfirm(false)}>
        <h2 id="confirm-title">{confirm.title}</h2>
        <p id="confirm-message" class="confirm-message">{confirm.message}</p>
        <div class="dialog-actions">
          <button id="confirm-cancel" type="button" onClick={() => byId<HTMLDialogElement>('confirm-dialog').close()}>Cancel</button>
          <button id="confirm-ok" class={confirm.danger ? 'danger' : 'primary'} type="button" onClick={() => resolveConfirm(true)}>{confirm.confirmLabel}</button>
        </div>
      </dialog>

      <dialog id="notifications" aria-labelledby="notifications-title" onClose={() => {
        if (upd?.installedNotes && upd.currentVersion !== preferences.value.lastReadUpdate)
          runQuiet(async () => applyWindow(await window.zoomtime.readUpdateNotes(upd.currentVersion)));
      }}>
        <div class="dialog-head">
          <h2 id="notifications-title">Update notifications</h2>
          <button id="close-notifications" type="button" onClick={() => byId<HTMLDialogElement>('notifications').close()}>Done</button>
        </div>
        <p id="notification-available" role="status">{upd?.message ?? ''}</p>
        <button id="notification-updates" type="button" onClick={() => {
          byId<HTMLDialogElement>('notifications').close();
          openSettings();
          byId('updates-title').scrollIntoView({ block: 'start' });
          byId('update-check').focus({ preventScroll: true });
        }}>Open update settings</button>
        <section id="notification-notes" hidden={!upd?.installedNotes}>
          <h3 id="notification-notes-title">{upd ? `What’s new in ZoomTime ${upd.currentVersion}` : 'What’s new'}</h3>
          <p id="notification-notes-body">{upd?.installedNotes ?? ''}</p>
        </section>
      </dialog>

      <dialog id="share-picker" aria-labelledby="share-picker-title" onClose={() => { if (mediaState.value.choosingScreen) media.stopScreenShare(); }}>
        <div class="dialog-head">
          <h2 id="share-picker-title">Share your screen</h2>
          <button id="cancel-share-picker" type="button" onClick={() => byId<HTMLDialogElement>('share-picker').close()}>Cancel</button>
        </div>
        <label for="call-screen-source">Screen or window</label>
        <select id="call-screen-source" value={shareSelectedId.value} disabled={shareStarting.value} onChange={(e) => { shareSelectedId.value = e.currentTarget.value; }}>
          {sources.length > 0 && <option value="">Select a screen or window</option>}
          {screens.length > 0 && <optgroup label="Displays">{screens.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup>}
          {windows.length > 0 && <optgroup label="Windows">{windows.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup>}
        </select>
        <p id="share-picker-status" class="hint" role="status">{shareStatus.value}</p>
        <button id="confirm-share" class="primary" type="button" disabled={!shareSelectedId.value || shareStarting.value || Boolean(mediaState.value.choosingScreen)} onClick={confirmShareSource}>Share</button>
      </dialog>
    </>
  );
}
