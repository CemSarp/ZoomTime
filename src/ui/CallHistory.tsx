import {
  callHistory,
  calling,
  clearHistoryAction,
  dayKey,
  historyFilter,
  toneFor,
} from './store.ts';

const timeFormatter = new Intl.DateTimeFormat([], {
  hour: 'numeric',
  minute: '2-digit',
});
const shortDateFormatter = new Intl.DateTimeFormat([], {
  month: 'short',
  day: 'numeric',
});
const weekdayFormatter = new Intl.DateTimeFormat([], { weekday: 'narrow' });

function formatCallDuration(durationMs: number): string {
  if (!durationMs || durationMs <= 0) return '—';
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

function formatTotalDuration(durationMs: number): string {
  const totalMinutes = Math.round(durationMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

function formatCallTimestamp(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfEntry = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
  const dayDiff = Math.round((startOfToday - startOfEntry) / 86_400_000);
  const time = timeFormatter.format(date);
  if (dayDiff === 0) return `Today · ${time}`;
  if (dayDiff === 1) return `Yesterday · ${time}`;
  return `${shortDateFormatter.format(date)} · ${time}`;
}

export function CallHistory() {
  void dayKey.value;
  const entries = callHistory.value;
  const filter = historyFilter.value;
  const missedCount = entries.filter((e) => e.outcome === 'missed').length;
  const totalDurationMs = entries.reduce((sum, e) => sum + e.durationMs, 0);
  const visible =
    filter === 'missed'
      ? entries.filter((e) => e.outcome === 'missed')
      : entries;

  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const buckets = Array.from({ length: 14 }, (_, index) => {
    const startDate = new Date(year, month, day - (13 - index));
    const endDate = new Date(year, month, day - (12 - index));
    return {
      dayStart: startDate.getTime(),
      dayEnd: endDate.getTime(),
      date: startDate,
      minutes: 0,
      calls: 0,
    };
  });
  for (const entry of entries) {
    for (const bucket of buckets) {
      if (entry.startedAt >= bucket.dayStart && entry.startedAt < bucket.dayEnd) {
        bucket.calls += 1;
        bucket.minutes += entry.durationMs / 60_000;
        break;
      }
    }
  }
  const maxMinutes = Math.max(
    1,
    ...buckets.map((b) => Math.max(b.minutes, b.calls > 0 ? 1 : 0)),
  );

  return (
    <section
      id="dashboard-row"
      class="dashboard-row"
      aria-label="Call history and activity"
      hidden={!calling.value.role}
    >
      <article id="history-card" class="card history-card">
        <div class="card-head">
          <div class="history-title-wrap">
            <h2>Recent calls</h2>
            <span
              id="history-missed-badge"
              class="missed-badge"
              hidden={missedCount === 0}
            >
              {`${missedCount} missed`}
            </span>
          </div>
          <div class="history-controls">
            <div class="segmented" role="group" aria-label="Filter call history">
              <button
                id="history-filter-all"
                type="button"
                class="seg-btn"
                aria-pressed={filter === 'all' ? 'true' : 'false'}
                onClick={() => {
                  historyFilter.value = 'all';
                }}
              >
                All
              </button>
              <button
                id="history-filter-missed"
                type="button"
                class="seg-btn"
                aria-pressed={filter === 'missed' ? 'true' : 'false'}
                onClick={() => {
                  historyFilter.value = 'missed';
                }}
              >
                Missed
              </button>
            </div>
            <button
              id="history-clear"
              type="button"
              class="ghost-btn"
              disabled={entries.length === 0}
              onClick={clearHistoryAction}
            >
              Clear
            </button>
          </div>
        </div>
        <div id="history-list" class="history-list" role="list">
          {visible.slice(0, 50).map((entry) => {
            const whoText = entry.participants.join(', ');
            const pillText =
              entry.outcome === 'completed'
                ? entry.direction === 'incoming'
                  ? 'Incoming'
                  : 'Outgoing'
                : entry.outcome === 'missed'
                  ? entry.direction === 'incoming'
                    ? 'Missed'
                    : 'No answer'
                  : entry.outcome === 'declined'
                    ? 'Declined'
                    : 'Cancelled';
            return (
              <div key={entry.id} class="history-item" role="listitem">
                <span
                  class="history-avatar"
                  data-tone={toneFor(whoText)}
                  aria-hidden="true"
                >
                  {(whoText.trim()[0] ?? '?').toUpperCase()}
                </span>
                <div class="history-main">
                  <span class="history-who">{whoText}</span>
                  <div class="history-meta">
                    <span class="history-pill" data-outcome={entry.outcome}>
                      {pillText}
                    </span>
                  </div>
                </div>
                <div class="history-right">
                  <span class="history-duration">
                    {formatCallDuration(entry.durationMs)}
                  </span>
                  <span class="history-when">
                    {formatCallTimestamp(entry.startedAt)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
        <p id="history-empty" class="history-empty" hidden={visible.length > 0}>
          {filter === 'missed'
            ? 'No missed calls in the last 90 days.'
            : 'No calls recorded in the last 90 days.'}
        </p>
        <p class="card-sub history-note">
          Saved privately on this Mac and kept for 3 months.
        </p>
      </article>

      <article id="insights-card" class="card insights-card">
        <div class="card-head">
          <h2>Activity</h2>
          <span class="card-meta">Last 90 days</span>
        </div>
        <div class="insight-stats">
          <div class="stat-tile tone-lavender">
            <strong id="insight-total">{entries.length}</strong>
            <span>Calls</span>
          </div>
          <div class="stat-tile tone-sage">
            <strong id="insight-duration">
              {formatTotalDuration(totalDurationMs)}
            </strong>
            <span>Talk time</span>
          </div>
          <div class="stat-tile tone-peach">
            <strong id="insight-missed">{missedCount}</strong>
            <span>Missed</span>
          </div>
        </div>
        <div class="chart-head">
          <span>Daily talk time</span>
          <span id="insight-chart-range" class="card-meta">
            Past 14 days
          </span>
        </div>
        <div
          id="insight-chart"
          class="insight-chart"
          role="img"
          aria-label="Daily call minutes over the past 14 days"
        >
          {buckets.map((bucket, i) => {
            const active = bucket.calls > 0;
            const heightPct = active
              ? Math.max(
                  16,
                  Math.round(
                    (Math.max(bucket.minutes, 1) / maxMinutes) * 100,
                  ),
                )
              : 8;
            const dayLabel = shortDateFormatter.format(bucket.date);
            const mins = Math.round(bucket.minutes);
            return (
              <div
                key={bucket.dayStart}
                class="chart-col"
                title={
                  active
                    ? `${dayLabel}: ${bucket.calls} ${bucket.calls === 1 ? 'call' : 'calls'} · ${mins}m`
                    : `${dayLabel}: No calls`
                }
              >
                <div class="chart-track">
                  <div
                    class="chart-bar"
                    data-active={String(active)}
                    style={{ height: `${heightPct}%` }}
                  />
                </div>
                <span class="chart-day">
                  {i === 13
                    ? 'Now'
                    : i % 3 === 0
                      ? weekdayFormatter.format(bucket.date)
                      : ''}
                </span>
              </div>
            );
          })}
        </div>
      </article>
    </section>
  );
}
