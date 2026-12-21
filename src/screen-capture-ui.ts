import type { CaptureSources, ScreenCaptureState } from './screen-capture.ts';
import type { ScreenQuality } from './preferences.ts';

export function setupScreenCapture(): void {
  const cache = new Map<string, HTMLElement>();
  const get = <T extends HTMLElement>(id: string) => {
    let node = cache.get(id);
    if (!node) {
      node = document.getElementById(id)!;
      cache.set(id, node);
    }
    return node as T;
  };
  const mode = get<HTMLSelectElement>('screen-kind'),
    choices = get<HTMLSelectElement>('screen-sources');
  const start = get<HTMLButtonElement>('screen-start'),
    stop = get<HTMLButtonElement>('screen-stop');
  const stats = get('screen-statistics'),
    statsDetails = stats.closest('details');
  let sources: CaptureSources = { displays: [], windows: [] };
  let state: ScreenCaptureState = {
    active: false,
    busy: false,
    canReveal: false,
    message: 'Screen capture is off. Protected video capture is unsupported.',
  };
  let discovering = false;
  function renderStats(): void {
    if (statsDetails && !statsDetails.open) return;
    const text = state.statistics
      ? JSON.stringify(state.statistics, null, 2)
      : '';
    if (stats.textContent !== text) stats.textContent = text;
  }
  function render(): void {
    start.disabled =
      state.busy || discovering || choices.selectedOptions.length === 0;
    stop.disabled = !state.active && !state.busy;
    start.textContent = state.active
      ? 'Switch selected sources'
      : 'Start local capture';
    get<HTMLButtonElement>('screen-request').disabled =
      state.busy || discovering;
    get<HTMLButtonElement>('screen-refresh').disabled =
      state.busy || discovering;
    get<HTMLButtonElement>('screen-reset').disabled =
      state.busy || discovering || state.active;
    get<HTMLButtonElement>('screen-reveal').hidden = !state.canReveal;
    if (get('screen-status').textContent !== state.message)
      get('screen-status').textContent = state.message;
    renderStats();
  }
  statsDetails?.addEventListener('toggle', renderStats);
  function populate(): void {
    choices.replaceChildren();
    choices.multiple = mode.value === 'window';
    choices.size = choices.multiple ? 4 : 1;
    const options =
      mode.value === 'window'
        ? sources.windows.map((w) => ({
            id: w.id,
            label: `${w.application} — ${w.title}`,
          }))
        : sources.displays.map((d) => ({
            id: d.id,
            label: `Display ${d.id} · ${d.width} × ${d.height}`,
          }));
    for (const item of options)
      choices.add(new Option(item.label, String(item.id)));
    render();
  }
  async function run(operation: () => Promise<unknown>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message.replace(
              /^Error invoking remote method '[^']+': Error: /,
              '',
            )
          : 'Screen capture failed.';
      state = { ...state, message };
      render();
    }
  }
  async function discover(request: boolean): Promise<void> {
    discovering = true;
    render();
    try {
      sources = await window.zoomtime.discoverScreenSources(request);
      populate();
    } finally {
      discovering = false;
      render();
    }
  }
  get('screen-request').addEventListener('click', () => {
    void run(() => discover(true));
  });
  get('screen-settings').addEventListener('click', () => {
    void run(() => window.zoomtime.openScreenCaptureSettings());
  });
  get('screen-refresh').addEventListener('click', () => {
    void run(() => discover(false));
  });
  get('screen-reset').addEventListener('click', () => {
    void run(() => window.zoomtime.resetScreenCapturePermission());
  });
  mode.addEventListener('change', populate);
  choices.addEventListener('change', render);
  start.addEventListener('click', () => {
    void run(() =>
      window.zoomtime.startScreenCapture({
        kind: mode.value as 'display' | 'window',
        ids: Array.from(choices.selectedOptions, (option) =>
          Number(option.value),
        ),
        quality: get<HTMLSelectElement>('screen-quality')
          .value as ScreenQuality,
      }),
    );
  });
  stop.addEventListener('click', () => {
    void run(() => window.zoomtime.stopScreenCapture());
  });
  get('screen-reveal').addEventListener('click', () => {
    void run(() => window.zoomtime.revealScreenCapture());
  });
  get<HTMLDialogElement>('settings').addEventListener('close', () => {
    if (state.active || state.busy || discovering)
      void run(() => window.zoomtime.stopScreenCapture());
  });
  window.addEventListener('beforeunload', () => {
    if (state.active || state.busy || discovering)
      void window.zoomtime.stopScreenCapture();
  });
  window.zoomtime.onScreenCaptureState((next) => {
    state = next;
    render();
  });
  void run(async () => {
    state = await window.zoomtime.getScreenCaptureState();
    render();
  });
  render();
}
