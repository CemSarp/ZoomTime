// Detect macOS DRM protected-content markers reported by the native capture helper.
// Matches both SCStream's sample-buffer attachment ("detected:...") and Stealth mode's
// NV12 Y-plane black-video-region heuristic ("suspected:...").
export function protectedContentDetected(statistics?: Record<string, unknown>): boolean {
  const value = statistics?.protectedContent;
  if (typeof value === 'string' && (value.startsWith('detected') || value.startsWith('suspected'))) {
    return true;
  }
  const sources = statistics?.sources;
  return Array.isArray(sources) && sources.some((s) => typeof s === 'string' && s.endsWith(': protected'));
}
