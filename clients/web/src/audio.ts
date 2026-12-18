/**
 * Musical audio capture constraints for `jam-audio` (ADR-003).
 *
 * Explicitly disables browser speech-oriented DSP (`echoCancellation`,
 * `autoGainControl`, `noiseSuppression`) so acoustic/electronic instruments
 * preserve transient attack, harmonic sustain, and stereo imaging.
 */
export const MUSICAL_AUDIO_TRACK_CONSTRAINTS = {
  echoCancellation: false,
  autoGainControl: false,
  noiseSuppression: false,
  channelCount: 2,
  sampleRate: 48_000,
} as const satisfies MediaTrackConstraints;

/**
 * Build a `MediaStreamConstraints` object tuned for live musical streaming.
 */
export function getMusicalAudioConstraints(
  overrides: Partial<MediaTrackConstraints> = {},
): MediaStreamConstraints {
  return {
    audio: {
      ...MUSICAL_AUDIO_TRACK_CONSTRAINTS,
      ...overrides,
    },
    video: false,
  };
}
