import type { ScreenQuality, VideoQuality } from './preferences.ts';

const screenProfiles = {
  '480p': { width: 854, height: 480, kbps: 900 },
  '720p': { width: 1280, height: 720, kbps: 1800 },
  '1080p': { width: 1920, height: 1080, kbps: 3200 },
  '1440p': { width: 2560, height: 1440, kbps: 5200 },
};
const cameraKbps = { '360p': 350, '720p': 600, '1080p': 900 };
const SHARE_VIDEO_BUDGET_KBPS = 12_000;

export function screenShareConstraints(
  quality: ScreenQuality,
): MediaStreamConstraints {
  const { width, height } = screenProfiles[quality];
  return {
    audio: false,
    video: {
      width: { max: width },
      height: { max: height },
      frameRate: { ideal: 24, max: 30 },
    },
  };
}

export function shareBitrates(
  screen: ScreenQuality,
  camera: VideoQuality | null,
  peers: number,
) {
  const perPeer = Math.floor(SHARE_VIDEO_BUDGET_KBPS / Math.max(1, peers));
  const cameraLimit = camera
    ? Math.min(Math.floor(perPeer / 4), cameraKbps[camera])
    : 0;
  return {
    camera: cameraLimit * 1000,
    screen: Math.min(screenProfiles[screen].kbps, perPeer - cameraLimit) * 1000,
  };
}
