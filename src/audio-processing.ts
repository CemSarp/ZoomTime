export type SpeakerEchoStatus = 'standard' | 'all' | 'unavailable';
export function microphoneConstraints(enabled: boolean): MediaTrackConstraints {
  return {
    echoCancellation: { ideal: enabled ? 'all' : 'remote-only' },
    noiseSuppression: true,
    autoGainControl: true,
  };
}
export function speakerEchoStatus(
  track: Pick<MediaStreamTrack, 'getSettings'>,
  enabled: boolean,
): SpeakerEchoStatus {
  if (!enabled) return 'standard';
  return track.getSettings().echoCancellation === 'all' ? 'all' : 'unavailable';
}
export function appliedAudioProcessing(
  track: Pick<MediaStreamTrack, 'getSettings'> | undefined,
): Record<string, string | boolean> {
  if (!track) return {};
  const settings = track.getSettings();
  const result: Record<string, string | boolean> = {};
  if (
    typeof settings.echoCancellation === 'string' ||
    typeof settings.echoCancellation === 'boolean'
  )
    result.audioEchoCancellation = settings.echoCancellation;
  if (typeof settings.noiseSuppression === 'boolean')
    result.audioNoiseSuppression = settings.noiseSuppression;
  if (typeof settings.autoGainControl === 'boolean')
    result.audioAutoGainControl = settings.autoGainControl;
  return result;
}
export async function requestMicrophone(
  enabled: boolean,
  current?: Pick<MediaStreamTrack, 'getCapabilities'>,
): Promise<MediaStream> {
  let expired = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const audio = microphoneConstraints(enabled),
    mode = enabled ? 'all' : 'remote-only';
  const exact = !!current?.getCapabilities?.().echoCancellation?.includes(mode);
  if (exact) audio.echoCancellation = { exact: mode };
  const capture = navigator.mediaDevices
    .getUserMedia({ audio, video: false })
    .catch((error) => {
      if (
        !expired &&
        exact &&
        error instanceof Error &&
        error.name === 'OverconstrainedError'
      )
        return navigator.mediaDevices.getUserMedia({
          audio: microphoneConstraints(enabled),
          video: false,
        });
      throw error;
    })
    .then((stream) => {
      if (
        expired ||
        !stream.getAudioTracks().length ||
        (!enabled &&
          stream.getAudioTracks()[0].getSettings().echoCancellation === 'all')
      ) {
        stream.getTracks().forEach((track) => track.stop());
        throw new Error('Microphone mode could not change.');
      }
      return stream;
    });
  try {
    // Optional audio changes must not time out the established call or leak late tracks.
    return await Promise.race([
      capture,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Microphone change timed out.')),
          60_000,
        );
      }),
    ]);
  } finally {
    expired = true;
    clearTimeout(timer);
    void capture.catch(() => {});
  }
}
