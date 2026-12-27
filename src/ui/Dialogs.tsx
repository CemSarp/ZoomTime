import { useEffect, useRef } from 'preact/hooks';
import type { CallScreenThumbnail } from '../bridge.ts';
import type { ScreenContentType, ScreenQuality } from '../preferences.ts';
import {
  applyWindow, byId, confirmModal, confirmShareSource, drmProtected, handleRenameClosed, media,
  mediaState, openSettings, openStreamingBrowser, preferences, refreshShareSources, resolveConfirm,
  runQuiet, setShareContentTypeLive, setupBusy, shareAudio, shareCaptureMode, shareCursor,
  shareRefreshing, shareSearch, shareSelectedId, shareSources, shareStarting, shareStatus,
  shareSwitching, streamingBrowserBusy, submitRename, uiError, updatePreferences, updateState,
} from './store.ts';
import type { ShareCaptureMode } from './store.ts';

// CSP-safe thumbnail preview: paints raw RGBA bytes directly onto a <canvas> so
// CONTENT_SECURITY_POLICY (`img-src 'self'`, zero data: URIs) remains strictly untouched.
function SourceThumb({ thumbnail, fullScreen, isDisplay }: {
  thumbnail?: CallScreenThumbnail;
  fullScreen?: boolean;
  isDisplay: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !thumbnail) return;
    canvas.width = thumbnail.width;
    canvas.height = thumbnail.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    try {
      const clamped = new Uint8ClampedArray(thumbnail.rgba);
      ctx.putImageData(new ImageData(clamped, thumbnail.width, thumbnail.height), 0, 0);
    } catch {
      /* Ignore malformed test thumbnail. */
    }
  }, [thumbnail]);

  return (
    <div class="share-thumb-wrap" aria-hidden="true">
      {thumbnail ? <canvas ref={canvasRef} /> : <span>{fullScreen ? 'Full Screen' : isDisplay ? 'Display' : 'Window'}</span>}
      {fullScreen && <span class="share-thumb-badge">Full Screen</span>}
    </div>
  );
}

export function Dialogs() {
  const renameRef = useRef<HTMLInputElement>(null);
  const confirm = confirmModal.value, upd = updateState.value, sources = shareSources.value;
  const prefs = preferences.value;
  const query = shareSearch.value.trim().toLowerCase();
  const screens = sources.filter((s) => s.id.startsWith('screen:'));
  const windows = sources.filter((s) => !s.id.startsWith('screen:'));
  const visibleSources = query
    ? sources.filter((s) => s.name.toLowerCase().includes(query))
    : sources;
  const selectedSource = sources.find((s) => s.id === shareSelectedId.value);
  const browserSelected = Boolean(
    selectedSource && /chrome|safari|edge|brave|firefox|arc|netflix|disney|prime|hbo|max|apple tv/i.test(selectedSource.name),
  );
  const selectSource = (id: string) => {
    shareSelectedId.value = id;
    const next = sources.find((s) => s.id === id);
    if (next?.fullScreen && shareCaptureMode.value !== 'stealth') shareCaptureMode.value = 'stealth';
  };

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

      <dialog
        id="share-picker"
        aria-labelledby="share-picker-title"
        onClose={() => {
          shareSwitching.value = false;
          if (mediaState.value.choosingScreen) media.stopScreenShare();
        }}
      >
        <div class="dialog-head">
          <h2 id="share-picker-title">{shareSwitching.value ? 'Switch shared screen' : 'Share your screen'}</h2>
          <div class="dialog-head-actions">
            <button
              id="refresh-share-sources"
              type="button"
              disabled={shareRefreshing.value || shareStarting.value}
              onClick={() => { void refreshShareSources(false); }}
            >
              {shareRefreshing.value ? 'Refreshing…' : 'Refresh'}
            </button>
            <button id="cancel-share-picker" type="button" onClick={() => byId<HTMLDialogElement>('share-picker').close()}>Cancel</button>
          </div>
        </div>

        {windows.length > 6 && (
          <input
            id="share-picker-search"
            type="search"
            placeholder="Filter windows…"
            aria-label="Filter screens and windows"
            value={shareSearch.value}
            onInput={(e) => { shareSearch.value = e.currentTarget.value; }}
          />
        )}

        {visibleSources.length > 0 && (
          <div class="share-source-grid" role="listbox" aria-label="Visual screen and window previews">
            {visibleSources.map((s) => (
              <button
                key={s.id}
                type="button"
                role="option"
                class="share-source-card"
                aria-selected={shareSelectedId.value === s.id ? 'true' : 'false'}
                disabled={shareStarting.value}
                onClick={() => selectSource(s.id)}
                onDblClick={() => { selectSource(s.id); confirmShareSource(); }}
              >
                <SourceThumb thumbnail={s.thumbnail} fullScreen={s.fullScreen} isDisplay={s.id.startsWith('screen:')} />
                <span class="share-source-label" title={s.name}>{s.name}</span>
              </button>
            ))}
          </div>
        )}

        <label for="call-screen-source">Screen or window</label>
        <select id="call-screen-source" value={shareSelectedId.value} disabled={shareStarting.value} onChange={(e) => selectSource(e.currentTarget.value)}>
          {sources.length > 0 && <option value="">Select a screen or window</option>}
          {screens.length > 0 && <optgroup label="Displays">{screens.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup>}
          {windows.length > 0 && <optgroup label="Windows">{windows.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup>}
        </select>

        <div class="share-options-grid">
          <label for="share-capture-mode">
            Capture method
            <select
              id="share-capture-mode"
              value={shareCaptureMode.value}
              disabled={shareStarting.value || shareSwitching.value}
              onChange={(e) => { shareCaptureMode.value = e.currentTarget.value as ShareCaptureMode; }}
            >
              <option value="stealth">Stealth (apps can’t detect)</option>
              <option value="standard">Standard (Chromium)</option>
            </select>
          </label>
          <label for="share-quality">
            Resolution
            <select
              id="share-quality"
              value={prefs.screenQuality}
              disabled={shareStarting.value}
              onChange={(e) => { void updatePreferences({ screenQuality: e.currentTarget.value as ScreenQuality }); }}
            >
              <option value="480p">480p · Data saver</option>
              <option value="720p">720p · HD</option>
              <option value="1080p">1080p · Full HD</option>
              <option value="1440p">1440p · QHD</option>
            </select>
          </label>
          <label for="share-content-type">
            Optimize for
            <select
              id="share-content-type"
              value={prefs.screenContentType}
              disabled={shareStarting.value}
              onChange={(e) => setShareContentTypeLive(e.currentTarget.value as ScreenContentType)}
            >
              <option value="video">Video &amp; movies (smooth 30 fps)</option>
              <option value="text">Text &amp; slides (crisp edges)</option>
            </select>
          </label>
        </div>

        <p class="hint">
          {shareCaptureMode.value === 'stealth'
            ? 'Captured apps and websites cannot detect sharing (up to 30 fps), full-screen Spaces are supported, and ZoomTime stays hidden from display shares.'
            : 'Uses Chromium’s built-in screen capture with echo-free media audio. macOS marks the capture active.'}
        </p>

        <div class="share-toggles">
          <label class="toggle" for="share-audio-toggle">
            <input
              id="share-audio-toggle" type="checkbox" checked={shareAudio.value} disabled={shareStarting.value}
              onChange={(e) => { shareAudio.value = e.currentTarget.checked; }}
            />
            Share stereo media audio
          </label>
          {shareCaptureMode.value === 'stealth' && (
            <label class="toggle" for="share-cursor-toggle">
              <input
                id="share-cursor-toggle" type="checkbox" checked={shareCursor.value} disabled={shareStarting.value}
                onChange={(e) => { shareCursor.value = e.currentTarget.checked; }}
              />
              Show cursor (auto-hides)
            </label>
          )}
        </div>

        <p id="share-picker-status" class="hint" role="status">{shareStatus.value}</p>
        <p id="share-drm-hint" class="hint" role="status" hidden={!drmProtected.value && !browserSelected}>
          Watching Netflix, Disney+, or Prime? macOS blanks DRM video in standard GPU browsers — play the title in the streaming browser below so participants see full video.
        </p>
        <div class="dialog-actions">
          <button id="open-streaming-browser" type="button" disabled={streamingBrowserBusy.value} onClick={() => { void openStreamingBrowser('auto'); }}>Open streaming browser</button>
          <button id="open-safari-streaming" type="button" disabled={streamingBrowserBusy.value} onClick={() => { void openStreamingBrowser('safari'); }}>Restart Safari (software compositing)</button>
        </div>
        <button
          id="confirm-share"
          class="primary"
          type="button"
          disabled={!shareSelectedId.value || shareStarting.value || (!shareSwitching.value && Boolean(mediaState.value.choosingScreen))}
          onClick={confirmShareSource}
        >
          {shareSwitching.value ? 'Switch source' : 'Share'}
        </button>
      </dialog>
    </>
  );
}
