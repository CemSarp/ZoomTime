import { requestMicrophone, speakerEchoStatus, type SpeakerEchoStatus } from './audio-processing.ts';

export function stopStream(stream: MediaStream | null | undefined): void {
  stream?.getTracks().forEach((track) => track.stop());
}

export interface SwapMicOptions {
  stream: MediaStream;
  enabled: boolean;
  muted?: boolean;
  isValid: () => boolean;
  authorize?: () => Promise<void>;
  onRetiring?: (stream: MediaStream | null) => void;
  apply: (track: MediaStreamTrack) => Promise<void>;
  rollback?: (original: MediaStreamTrack) => Promise<void>;
  onRollbackFailed?: () => void;
}

/**
 * Shared live microphone swap for speaker-echo switching (used by MediaCall & DeviceCheck).
 * Preserves mute state, stops late tracks if the caller's epoch is cancelled, and rolls back cleanly.
 */
export async function swapStreamMicrophone(opts: SwapMicOptions): Promise<SpeakerEchoStatus | null> {
  let acquired: MediaStream | null = null;
  let previous: MediaStream | null = null;
  let replacement: MediaStreamTrack | null = null;
  try {
    if (opts.authorize) {
      await opts.authorize();
      if (!opts.isValid()) return null;
    }
    acquired = await requestMicrophone(opts.enabled, opts.stream.getAudioTracks()[0]);
    if (!opts.isValid()) return null;
    const mic = acquired.getAudioTracks()[0];
    if (opts.muted !== undefined) mic.enabled = !opts.muted;
    replacement = mic;
    previous = new MediaStream(opts.stream.getAudioTracks());
    opts.onRetiring?.(previous);
    for (const t of previous.getTracks()) opts.stream.removeTrack(t);
    opts.stream.addTrack(mic);
    acquired = null;
    try {
      await opts.apply(mic);
      if (!opts.isValid()) return null;
    } catch (cause) {
      if (!opts.isValid()) return null;
      const original = previous.getAudioTracks()[0];
      opts.stream.removeTrack(mic);
      if (original) {
        if (opts.muted !== undefined) original.enabled = !opts.muted;
        opts.stream.addTrack(original);
      }
      previous = new MediaStream([mic]);
      opts.onRetiring?.(previous);
      if (original && opts.rollback) {
        try {
          await opts.rollback(original);
        } catch {
          opts.onRollbackFailed?.();
        }
      }
      throw cause;
    }
    return speakerEchoStatus(mic, opts.enabled);
  } finally {
    stopStream(acquired);
    stopStream(previous);
    if (replacement && !opts.stream.getAudioTracks().includes(replacement)) replacement.stop();
    opts.onRetiring?.(null);
  }
}
