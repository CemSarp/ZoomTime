import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface StreamingBrowserLaunch {
  launched: boolean;
  browser: string | null;
  message: string;
}

// Browsers that can run as a second, software-composited instance. macOS 15+ replaces
// DRM-tagged video frames with black at the WindowServer compositor for every capture API
// (ScreenCaptureKit sample buffers carry kCMSampleAttachmentKey_ProtectedContent); a browser
// composited in software (--disable-gpu) composites video through the ordinary path, so
// shared capture shows real pixels. Verified on this Mac 2026-12-23 with Netflix playback.
export const STREAMING_BROWSERS = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'] as const;

export function pickStreamingBrowser(isInstalled: (app: string) => boolean): string | null {
  return STREAMING_BROWSERS.find(isInstalled) ?? null;
}

// Launches an isolated second instance with its own profile under userData so the everyday
// browser keeps GPU acceleration. The profile persists, so the streaming sign-in happens once.
export async function launchStreamingBrowser(
  userData: string,
  isInstalled: (app: string) => boolean = (app) => existsSync(join('/Applications', `${app}.app`)),
): Promise<StreamingBrowserLaunch> {
  const browser = pickStreamingBrowser(isInstalled);
  if (!browser) {
    return { launched: false, browser: null, message: 'No supported browser found. Install Google Chrome, Microsoft Edge, Brave or Chromium.' };
  }
  const profile = join(userData, 'stream-browser');
  try {
    await execFileAsync('/usr/bin/open', ['-na', browser, '--args', `--user-data-dir=${profile}`, '--disable-gpu']);
  } catch (cause) {
    return { launched: false, browser, message: `Could not open ${browser}: ${(cause as Error).message}` };
  }
  return {
    launched: true,
    browser,
    message: `${browser} opened with software compositing in a separate profile. Sign in there once, then play the title in that window so shared capture shows real video.`,
  };
}