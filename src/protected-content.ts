// The native helper reports per-source status strings ("complete: protected" when a sample
// buffer carries a protected-content attachment) and a derived `protectedContent` statistic.
// macOS 15+ blanks DRM-tagged frames at the WindowServer compositor for every capture API,
// so the UI explains the black video region and offers the software-composited streaming
// browser (see streaming-browser.ts) instead of failing silently. Browser-safe: no node imports.
export function protectedContentDetected(statistics: Record<string, unknown> | undefined): boolean {
  if (!statistics) return false;
  const derived = statistics.protectedContent;
  if (typeof derived === 'string' && derived.startsWith('detected')) return true;
  const sources = statistics.sources;
  return Array.isArray(sources) && sources.some((s) => typeof s === 'string' && s.endsWith(': protected'));
}