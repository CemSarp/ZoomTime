// Map an Electron desktopCapturer source id to the native helper's CaptureSelection.
//
// On macOS, desktopCapturer ids encode the same CoreGraphics identifiers the
// ScreenCaptureKit helper consumes: a screen source is `screen:<CGDirectDisplayID>:<0>` and a
// window source is `window:<CGWindowID>:<ownerPid>`. Verified on this Mac — desktopCapturer
// `screen:1:0` / `window:13964:0` match the helper's `discover` output `displayID: 1` /
// `windowID: 13964`, and CGMainDisplayID() == 1. The native helper re-validates the selection
// (captureSelection + Selection.validate), so this only parses the ids it was handed; anything
// unrecognized returns null and the caller surfaces a friendly error.
import type { CaptureSelection } from './screen-capture.ts';

export function desktopSourceToSelection(id: string): CaptureSelection | null {
  const screen = /^screen:(\d+):/.exec(id);
  if (screen) return { kind: 'display', ids: [Number(screen[1])] };
  const window = /^window:(\d+):/.exec(id);
  if (window) return { kind: 'window', ids: [Number(window[1])] };
  return null;
}
