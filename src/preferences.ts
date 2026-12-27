export type VideoQuality = '360p' | '720p' | '1080p';
export type ScreenQuality = '480p' | '720p' | '1080p' | '1440p';
export type ScreenContentType = 'video' | 'text';
export type ScreenViewerFit = 'fit' | 'fill';
export type ThemePreference = 'system' | 'light' | 'dark';
export type NetworkMode = 'embedded' | 'system';
export interface Preferences {
  outputVolume: number;
  mirror: boolean;
  miniSelf: boolean;
  quality: VideoQuality;
  screenQuality: ScreenQuality;
  screenContentType: ScreenContentType;
  screenShowCursor: boolean;
  screenShareAudio: boolean;
  mediaAudioVolume: number;
  screenViewerFit: ScreenViewerFit;
  bandwidthLimitKbps: number;
  cameraBitrateKbps: number;
  screenBitrateKbps: number;
  previewSize: number;
  normalAlwaysOnTop: boolean;
  miniAlwaysOnTop: boolean;
  speakerEchoReduction: boolean;
  theme: ThemePreference;
  ringtone: boolean;
  ringtoneName: string | null;
  networkMode: NetworkMode;
  lastReadUpdate?: string;
}
function decodeBitrate(value: unknown, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(Math.min(max, Math.max(min, value)))
    : 0;
}
function decodeRingtoneName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = Array.from(value)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127 && ch !== '/' && ch !== '\\';
    })
    .join('')
    .trim()
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : null;
}
export function decodePreferences(value: unknown): Preferences {
  const p =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>)
      : {};
  return {
    outputVolume:
      typeof p.outputVolume === 'number' && Number.isFinite(p.outputVolume)
        ? Math.round(Math.min(100, Math.max(0, p.outputVolume)))
        : 100,
    speakerEchoReduction:
      typeof p.speakerEchoReduction === 'boolean'
        ? p.speakerEchoReduction
        : false,
    normalAlwaysOnTop:
      typeof p.normalAlwaysOnTop === 'boolean' ? p.normalAlwaysOnTop : false,
    miniAlwaysOnTop:
      typeof p.miniAlwaysOnTop === 'boolean' ? p.miniAlwaysOnTop : true,
    mirror: typeof p.mirror === 'boolean' ? p.mirror : true,
    miniSelf: typeof p.miniSelf === 'boolean' ? p.miniSelf : false,
    quality: p.quality === '360p' || p.quality === '1080p' ? p.quality : '720p',
    screenQuality:
      p.screenQuality === '480p' ||
      p.screenQuality === '1080p' ||
      p.screenQuality === '1440p'
        ? p.screenQuality
        : '720p',
    screenContentType: p.screenContentType === 'text' ? 'text' : 'video',
    screenShowCursor:
      typeof p.screenShowCursor === 'boolean' ? p.screenShowCursor : true,
    screenShareAudio:
      typeof p.screenShareAudio === 'boolean' ? p.screenShareAudio : true,
    mediaAudioVolume:
      typeof p.mediaAudioVolume === 'number' && Number.isFinite(p.mediaAudioVolume)
        ? Math.round(Math.min(100, Math.max(0, p.mediaAudioVolume)))
        : 85,
    screenViewerFit: p.screenViewerFit === 'fill' ? 'fill' : 'fit',
    bandwidthLimitKbps: decodeBitrate(p.bandwidthLimitKbps, 500, 50_000),
    cameraBitrateKbps: decodeBitrate(p.cameraBitrateKbps, 150, 10_000),
    screenBitrateKbps: decodeBitrate(p.screenBitrateKbps, 300, 25_000),
    previewSize:
      typeof p.previewSize === 'number' && Number.isFinite(p.previewSize)
        ? Math.round(Math.min(45, Math.max(18, p.previewSize)))
        : 24,
    theme: p.theme === 'light' || p.theme === 'dark' ? p.theme : 'system',
    ringtone: typeof p.ringtone === 'boolean' ? p.ringtone : true,
    ringtoneName: decodeRingtoneName(p.ringtoneName),
    networkMode: p.networkMode === 'system' ? 'system' : 'embedded',
    ...(typeof p.lastReadUpdate === 'string' &&
    /^\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(p.lastReadUpdate)
      ? { lastReadUpdate: p.lastReadUpdate }
      : {}),
  };
}
export function videoConstraints(quality: VideoQuality): MediaTrackConstraints {
  const [width, height, fps] =
    quality === '1080p'
      ? [1920, 1080, 30]
      : quality === '720p'
        ? [1280, 720, 30]
        : [640, 360, 24];
  return {
    width: { ideal: width },
    height: { ideal: height },
    frameRate: { ideal: fps, max: fps },
  };
}
