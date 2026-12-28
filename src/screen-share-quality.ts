import type { ScreenQuality, VideoQuality } from './preferences.ts';

export interface BitrateLimits {
  bandwidthLimitKbps?: number;
  cameraBitrateKbps?: number;
  screenBitrateKbps?: number;
}

const screenProfiles = {
  '480p': { width: 854, height: 480, kbps: 1000 },
  '720p': { width: 1280, height: 720, kbps: 2200 },
  '1080p': { width: 1920, height: 1080, kbps: 4500 },
  '1440p': { width: 2560, height: 1440, kbps: 7500 },
};
const cameraKbps = { '360p': 350, '720p': 600, '1080p': 900 };
export const DEFAULT_UPLOAD_BUDGET_KBPS = 12_000;

export function screenShareConstraints(
  quality: ScreenQuality,
  includeAudio = false,
): MediaStreamConstraints {
  const { width, height } = screenProfiles[quality];
  return {
    audio: includeAudio,
    video: {
      width: { max: width },
      height: { max: height },
      frameRate: { ideal: 24, max: 30 },
    },
  };
}

export function screenStartBitrateKbps(
  screen: ScreenQuality,
  limits?: BitrateLimits,
): number {
  const desired = limits?.screenBitrateKbps && limits.screenBitrateKbps > 0
    ? limits.screenBitrateKbps
    : screenProfiles[screen].kbps;
  const budget = limits?.bandwidthLimitKbps && limits.bandwidthLimitKbps > 0
    ? limits.bandwidthLimitKbps
    : DEFAULT_UPLOAD_BUDGET_KBPS;
  return Math.max(600, Math.min(2500, desired, budget));
}

export function cameraBitrate(
  camera: VideoQuality | null,
  peers: number,
  limits?: BitrateLimits,
): number | undefined {
  if (!camera) return undefined;
  const budget = limits?.bandwidthLimitKbps && limits.bandwidthLimitKbps > 0 ? limits.bandwidthLimitKbps : 0;
  const manual = limits?.cameraBitrateKbps && limits.cameraBitrateKbps > 0 ? limits.cameraBitrateKbps : 0;
  if (!budget && !manual) return undefined;
  const perPeer = budget ? Math.floor(budget / Math.max(1, peers)) : Infinity;
  const kbps = Math.min(manual || perPeer, perPeer);
  return Math.max(100, kbps) * 1000;
}

export function shareBitrates(
  screen: ScreenQuality,
  camera: VideoQuality | null,
  peers: number,
  limits?: BitrateLimits,
) {
  const budget = limits?.bandwidthLimitKbps && limits.bandwidthLimitKbps > 0
    ? limits.bandwidthLimitKbps
    : DEFAULT_UPLOAD_BUDGET_KBPS;
  const perPeer = Math.floor(budget / Math.max(1, peers));
  const desiredCam = camera
    ? (limits?.cameraBitrateKbps && limits.cameraBitrateKbps > 0 ? limits.cameraBitrateKbps : cameraKbps[camera])
    : 0;
  const cameraLimit = camera ? Math.min(Math.floor(perPeer / 4), desiredCam) : 0;
  const desiredScreen = limits?.screenBitrateKbps && limits.screenBitrateKbps > 0
    ? limits.screenBitrateKbps
    : screenProfiles[screen].kbps;
  return {
    camera: cameraLimit * 1000,
    screen: Math.max(0, Math.min(desiredScreen, perPeer - cameraLimit)) * 1000,
  };
}
