import { callHistory, calling, confirmAction, dayKey, historyFilter, run, toneFor } from './store.ts';

const timeFmt = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat([], { month: 'short', day: 'numeric' });
const weekdayFmt = new Intl.DateTimeFormat([], { weekday: 'narrow' });

function fmtDuration(ms: number): string {
  if (!ms || ms <= 0) return '—';
  const s = Math.max(1, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : m > 0 ? `${m}m ${String(sec).padStart(2, '0')}s` : `${sec}s`;
}

function fmtTotal(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function fmtWhen(ts: number): string {
  const d = new Date(ts), now = new Date();
  const diff = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  const t = timeFmt.format(d);
  return diff === 0 ? `Today · ${t}` : diff === 1 ? `Yesterday · ${t}` : `${dateFmt.format(d)} · ${t}`;
}

export function CallHistory() {
  void dayKey.value;
  const entries = callHistory.value, filter = historyFilter.value;
  const missed = entries.filter((e) => e.outcome === 'missed').length;
  const totalMs = entries.reduce((sum, e) => sum + e.durationMs, 0);
  const visible = filter === 'missed' ? entries.filter((e) => e.outcome === 'missed') : entries;

  const now = new Date(), y = now.getFullYear(), mo = now.getMonth(), d = now.getDate();
  const buckets = Array.from({ length: 14 }, (_, i) => {
    const start = new Date(y, mo, d - (13 - i)), end = new Date(y, mo, d - (12 - i));
    return { dayStart: start.getTime(), dayEnd: end.getTime(), date: start, minutes: 0, calls: 0 };
  });
  for (const e of entries) {
    for (const b of buckets) {
      if (e.startedAt >= b.dayStart && e.startedAt < b.dayEnd) { b.calls += 1; b.minutes += e.durationMs / 60_000; break; }
    }
  }
  const maxMin = Math.max(1, ...buckets.map((b) => Math.max(b.minutes, b.calls > 0 ? 1 : 0)));

  return (
    <section id="dashboard-row" class="dashboard-row" aria-label="Call history and activity" hidden={!calling.value.role}>
      <article id="history-card" class="card history-card">
        <div class="card-head">
          <div class="history-title-wrap">
            <h2>Recent calls</h2>
            <span id="history-missed-badge" class="missed-badge" hidden={missed === 0}>{`${missed} missed`}</span>
          </div>
          <div class="history-controls">
            <div class="segmented" role="group" aria-label="Filter call history">
              <button id="history-filter-all" type="button" class="seg-btn" aria-pressed={filter === 'all' ? 'true' : 'false'} onClick={() => { historyFilter.value = 'all'; }}>All</button>
              <button id="history-filter-missed" type="button" class="seg-btn" aria-pressed={filter === 'missed' ? 'true' : 'false'} onClick={() => { historyFilter.value = 'missed'; }}>Missed</button>
            </div>
            <button id="history-clear" type="button" class="ghost-btn" disabled={entries.length === 0} onClick={() => void (async () => {
              if (await confirmAction({ title: 'Clear call history', message: 'Delete all local call history from the last 90 days on this Mac?', confirmLabel: 'Clear', danger: true }))
                run(async () => { callHistory.value = await window.zoomtime.clearCallHistory(); });
            })()}>Clear</button>
          </div>
        </div>
        <div id="history-list" class="history-list" role="list">
          {visible.slice(0, 50).map((e) => {
            const who = e.participants.join(', ');
            const pill = e.outcome === 'completed' ? (e.direction === 'incoming' ? 'Incoming' : 'Outgoing')
              : e.outcome === 'missed' ? (e.direction === 'incoming' ? 'Missed' : 'No answer')
              : e.outcome === 'declined' ? 'Declined' : 'Cancelled';
            return (
              <div key={e.id} class="history-item" role="listitem">
                <span class="history-avatar" data-tone={toneFor(who)} aria-hidden="true">{(who.trim()[0] ?? '?').toUpperCase()}</span>
                <div class="history-main">
                  <span class="history-who">{who}</span>
                  <div class="history-meta"><span class="history-pill" data-outcome={e.outcome}>{pill}</span></div>
                </div>
                <div class="history-right">
                  <span class="history-duration">{fmtDuration(e.durationMs)}</span>
                  <span class="history-when">{fmtWhen(e.startedAt)}</span>
                </div>
              </div>
            );
          })}
        </div>
        <p id="history-empty" class="history-empty" hidden={visible.length > 0}>
          {filter === 'missed' ? 'No missed calls in the last 90 days.' : 'No calls recorded in the last 90 days.'}
        </p>
        <p class="card-sub history-note">Saved privately on this Mac and kept for 3 months.</p>
      </article>

      <article id="insights-card" class="card insights-card">
        <div class="card-head"><h2>Activity</h2><span class="card-meta">Last 90 days</span></div>
        <div class="insight-stats">
          <div class="stat-tile tone-lavender"><strong id="insight-total">{entries.length}</strong><span>Calls</span></div>
          <div class="stat-tile tone-sage"><strong id="insight-duration">{fmtTotal(totalMs)}</strong><span>Talk time</span></div>
          <div class="stat-tile tone-peach"><strong id="insight-missed">{missed}</strong><span>Missed</span></div>
        </div>
        <div class="chart-head"><span>Daily talk time</span><span id="insight-chart-range" class="card-meta">Past 14 days</span></div>
        <div id="insight-chart" class="insight-chart" role="img" aria-label="Daily call minutes over the past 14 days">
          {buckets.map((b, i) => {
            const active = b.calls > 0;
            const pct = active ? Math.max(16, Math.round((Math.max(b.minutes, 1) / maxMin) * 100)) : 8;
            return (
              <div key={b.dayStart} class="chart-col" title={active ? `${dateFmt.format(b.date)}: ${b.calls} ${b.calls === 1 ? 'call' : 'calls'} · ${Math.round(b.minutes)}m` : `${dateFmt.format(b.date)}: No calls`}>
                <div class="chart-track"><div class="chart-bar" data-active={String(active)} style={{ height: `${pct}%` }} /></div>
                <span class="chart-day">{i === 13 ? 'Now' : i % 3 === 0 ? weekdayFmt.format(b.date) : ''}</span>
              </div>
            );
          })}
        </div>
      </article>
    </section>
  );
}
