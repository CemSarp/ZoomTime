import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface StreamingBrowserLaunch {
  launched: boolean;
  browser: string | null;
  message: string;
}

// Browsers that can run as a software-composited instance. macOS 15+ replaces DRM-tagged video
// frames with a blank fill at the WindowServer compositor for every capture API (ScreenCaptureKit
// sample buffers carry a protected-content attachment); a browser composited in software
// composites video through the ordinary path, so shared capture shows real pixels. Verified on
// this Mac 2026-12-23: Chromium via --disable-gpu, Safari via WEBKIT_DISABLE_COMPOSITING_MODE=1.
export const STREAMING_BROWSERS = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Safari'] as const;

export interface StreamingBrowserDeps {
  isInstalled: (app: string) => boolean;
  isRunning: (bundleId: string) => Promise<boolean>;
  terminate: (bundleId: string) => Promise<void>;
  spawnSafari: (env: Record<string, string>) => void;
  openChromium: (app: string, profile: string) => Promise<void>;
}

const defaultDeps = (): StreamingBrowserDeps => {
  const isRunning = async (bundleId: string) => {
    const name = bundleId === 'com.apple.Safari' ? 'Safari' : bundleId;
    try {
      await execFileAsync('/usr/bin/pgrep', ['-x', name]);
      return true;
    } catch {
      return false;
    }
  };
  return {
    isInstalled: (app) => existsSync(join('/Applications', `${app}.app`)),
    isRunning,
    terminate: async (bundleId) => {
      const name = bundleId === 'com.apple.Safari' ? 'Safari' : bundleId;
      try {
        await execFileAsync('/usr/bin/pkill', ['-x', name]);
      } catch {
        // Process may already have exited between isRunning and pkill.
      }
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && (await isRunning(bundleId))) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    spawnSafari: (env) => {
      const child = spawn('/Applications/Safari.app/Contents/MacOS/Safari', [], {
        detached: true, stdio: 'ignore', env: { ...process.env, ...env },
      });
      child.on('error', () => {});
      child.unref();
    },
    openChromium: async (app, profile) => {
      await execFileAsync('/usr/bin/open', [
        '-na',
        app,
        '--args',
        `--user-data-dir=${profile}`,
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
      ]);
    },
  };
};

export function pickStreamingBrowser(isInstalled: (app: string) => boolean): string | null {
  return STREAMING_BROWSERS.find(isInstalled) ?? null;
}

// Launches an isolated software-composited browser instance. `target` selects the browser:
// 'auto' prefers the first installed Chromium-family browser (own persistent profile under
// userData, everyday browser keeps GPU acceleration); 'safari' restarts the single-instance
// Safari from its binary with WEBKIT_DISABLE_COMPOSITING_MODE=1 (Safari restores its session,
// so the streaming sign-in happens once).
export async function launchStreamingBrowser(
  userData: string,
  target: 'auto' | 'safari' = 'auto',
  overrides: Partial<StreamingBrowserDeps> = {},
): Promise<StreamingBrowserLaunch> {
  const deps = { ...defaultDeps(), ...overrides };
  const browser = target === 'safari' ? (deps.isInstalled('Safari') ? 'Safari' : null) : pickStreamingBrowser(deps.isInstalled);
  if (!browser) {
    return {
      launched: false,
      browser: null,
      message: target === 'safari'
        ? 'Safari is not installed.'
        : 'No supported browser found. Install Google Chrome, Microsoft Edge, Brave, Chromium or Safari.',
    };
  }
  if (browser === 'Safari') {
    try {
      if (await deps.isRunning('com.apple.Safari')) await deps.terminate('com.apple.Safari');
      deps.spawnSafari({ WEBKIT_DISABLE_COMPOSITING_MODE: '1' });
    } catch (cause) {
      return { launched: false, browser, message: `Could not restart Safari: ${(cause as Error).message}` };
    }
    return {
      launched: true,
      browser,
      message: 'Safari restarted with software compositing. Sign in to your streaming service there once, then play the title in that window so shared capture shows real video.',
    };
  }
  const profile = join(userData, 'stream-browser');
  try {
    await deps.openChromium(browser, profile);
  } catch (cause) {
    return { launched: false, browser, message: `Could not open ${browser}: ${(cause as Error).message}` };
  }
  return {
    launched: true,
    browser,
    message: `${browser} opened with software compositing in a separate profile. Sign in there once, then play the title in that window so shared capture shows real video.`,
  };
}