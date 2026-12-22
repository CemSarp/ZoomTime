import { Component, type ComponentChildren } from 'preact';

export class ImperativeHost extends Component<{ children: ComponentChildren }> {
  shouldComponentUpdate(): boolean { return false; }
  render() { return this.props.children; }
}

const ICONS = {
  brand: { fill: true, body: <><rect x="2.5" y="6.5" width="13" height="11" rx="3.5" /><path d="M16.5 10.2 21 7.6a1.1 1.1 0 0 1 1.65.95v6.9a1.1 1.1 0 0 1-1.65.95l-4.5-2.6Z" /></> },
  bell: { w: 1.7, body: <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" /> },
  gear: { w: 1.6, body: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></> },
  dots: { fill: true, body: <><circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" /></> },
  pip: { w: 1.8, body: <><rect x="3" y="4" width="18" height="16" rx="3" /><rect x="13" y="11" width="5" height="6" rx="1" /></> },
  restore: { w: 1.8, body: <path d="M14 4h6v6M20 4l-7 7M4 14v6h6M4 20l7-7" /> },
  fullscreen: { w: 1.8, body: <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" /> },
  hangup: { w: 1.8, body: <path d="M3 14v-3c5-5 13-5 18 0v3l-5 1v-4a13 13 0 0 0-8 0v4z" /> },
  close: { w: 1.8, body: <path d="m6 6 12 12M18 6 6 18" /> },
} as const;

export function Icon({ name, class: cls }: { name: keyof typeof ICONS; class?: string }) {
  const spec = ICONS[name];
  return 'fill' in spec ? (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="currentColor">{spec.body}</svg>
  ) : (
    <svg class={cls} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width={spec.w} stroke-linecap="round" stroke-linejoin="round">{spec.body}</svg>
  );
}

export function MediaButton(p: {
  id: string; kind: 'microphone' | 'camera'; off: boolean; disabled?: boolean; hidden?: boolean; onClick: () => void;
}) {
  const label = p.kind === 'microphone'
    ? (p.off ? 'Unmute microphone' : 'Mute microphone')
    : (p.off ? 'Turn camera on' : 'Turn camera off');
  return (
    <button
      id={p.id} type="button" class="media-button" title={label} aria-label={label}
      aria-pressed={p.off ? 'true' : 'false'} data-symbol={`${p.kind}-${p.off}`} data-off={String(p.off)}
      disabled={p.disabled} hidden={p.hidden} onClick={p.onClick}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        {p.kind === 'microphone'
          ? <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M6 10v2a6 6 0 0 0 12 0v-2M12 18v3M9 21h6" /></>
          : <><rect x="3" y="6" width="12" height="12" rx="3" /><path d="m15 10 6-3v10l-6-3" /></>}
        {p.off && <path data-slash="true" d="m3 3 18 18" />}
      </svg>
    </button>
  );
}

export function SwitchRow(p: {
  id: string; title: string; desc: string; checked: boolean; disabled?: boolean; describedBy?: string; onChange: (checked: boolean) => void;
}) {
  return (
    <label class="setting-row" for={p.id}>
      <span><strong>{p.title}</strong><small>{p.desc}</small></span>
      <input id={p.id} type="checkbox" role="switch" checked={p.checked} disabled={p.disabled} aria-describedby={p.describedBy} onChange={(e) => p.onChange(e.currentTarget.checked)} />
    </label>
  );
}

export function SelectRow<T extends string>(p: {
  id: string; title: string; desc: string; value: T; disabled?: boolean; options: readonly [T, string][]; onChange: (value: T) => void;
}) {
  return (
    <label class="setting-row" for={p.id}>
      <span><strong>{p.title}</strong><small>{p.desc}</small></span>
      <select id={p.id} value={p.value} disabled={p.disabled} onChange={(e) => p.onChange(e.currentTarget.value as T)}>
        {p.options.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
      </select>
    </label>
  );
}
