import type { ClockReading } from './sdk.ts';

export const LOOKAHEAD_INTERVAL_MS = 25;
export const LOOKAHEAD_WINDOW_SEC = 0.1;
export const STEPS_PER_BEAT = 4;
export const STEPS_PER_BAR = 16;
export const MIDI_PPQN = 24;

/**
 * Convert a continuous beat position into a 16th-note step index (`0..15`).
 */
export function beatToStepIndex(beat: number, totalSteps = STEPS_PER_BAR): number {
  if (!Number.isFinite(beat) || totalSteps <= 0) {
    return 0;
  }
  const sixteenth = Math.floor(Math.max(0, beat) * STEPS_PER_BEAT);
  return ((sixteenth % totalSteps) + totalSteps) % totalSteps;
}

/**
 * Convert a continuous beat position into a monotonic 16th-note index.
 */
export function beatToSixteenthIndex(beat: number): number {
  if (!Number.isFinite(beat)) {
    return 0;
  }
  return Math.floor(Math.max(0, beat) * STEPS_PER_BEAT);
}

/**
 * Convert a continuous beat position into a monotonic 24-PPQN MIDI clock pulse index.
 */
export function beatToClockPulseIndex(beat: number): number {
  if (!Number.isFinite(beat)) {
    return 0;
  }
  return Math.floor(Math.max(0, beat) * MIDI_PPQN);
}

/**
 * Compute the Web Audio delay (in seconds) for a given target 16th-note step,
 * applying 16th-note swing to odd steps and `audioLatencyCompUs`.
 */
export function computeStepDelaySeconds(params: {
  targetSixteenth: number;
  currentBeat: number;
  bpm: number;
  swingPct: number;
  audioLatencyCompUs?: number;
}): number {
  const safeBpm = Number.isFinite(params.bpm) && params.bpm > 0 ? params.bpm : 120;
  const safeSwing = Number.isFinite(params.swingPct)
    ? Math.max(0, Math.min(100, params.swingPct))
    : 0;
  const stepDurationSec = 60 / safeBpm / STEPS_PER_BEAT;
  const baseTargetBeat = params.targetSixteenth / STEPS_PER_BEAT;
  const deltaBeats = baseTargetBeat - params.currentBeat;
  let delaySec = deltaBeats * (60 / safeBpm);

  // Odd 16th-note steps are delayed proportionally to swingPct (0..100%).
  const isOddStep = Math.abs(params.targetSixteenth % 2) === 1;
  if (isOddStep && safeSwing > 0) {
    delaySec += stepDurationSec * (safeSwing / 100) * 0.5;
  }

  // Positive audioLatencyCompUs shifts local audio earlier (smaller delay);
  // negative shifts it later (larger delay).
  const compSec = (params.audioLatencyCompUs ?? 0) / 1_000_000;
  delaySec -= compSec;

  return Math.max(0, delaySec);
}

/**
 * Convert a `scheduledLocalTimeUs` timestamp (from `MidiEvent` relative to
 * `performance.now() * 1000`) into a Web Audio clock timestamp.
 */
export function computeScheduledLocalAudioTime(
  scheduledLocalTimeUs: number,
  nowPerfUs: number,
  audioNowSec: number,
): number {
  if (!Number.isFinite(scheduledLocalTimeUs) || !Number.isFinite(nowPerfUs)) {
    return audioNowSec;
  }
  const deltaSec = (scheduledLocalTimeUs - nowPerfUs) / 1_000_000;
  return audioNowSec + Math.max(0, deltaSec);
}

export interface ClockSource {
  getClockReading(): ClockReading;
  getAudioLatencyCompUs(): number;
}

export interface ClockLookaheadSchedulerOptions {
  /** Returns active JamConnector clock source when connected, or `null` when standalone offline. */
  getClockSource: () => ClockSource | null;
  getOfflineState: () => { isPlaying: boolean; bpm: number };
  getSwingPct: () => number;
  getAudioNowSec: () => number;
  getNowPerfMs?: () => number;
  onMirrorBpm?: (bpm: number) => void;
  onStep: (stepIdx: number, audioTimeSec: number, sixteenthIdx: number) => void;
  onDrawStep?: (stepIdx: number, audioTimeSec: number) => void;
  onPlayingChanged?: (isPlaying: boolean) => void;
  /** Fired once when transport transitions from stopped to playing (before pulse 0). */
  onClockStart?: (perfTimeMs: number, sixteenthPosition: number) => void;
  /** Fired for each 24-PPQN MIDI Timing Clock pulse inside the lookahead window. */
  onClockPulse?: (perfTimeMs: number, pulseIdx: number) => void;
  /** Fired once when transport transitions from playing to stopped. */
  onClockStop?: (perfTimeMs: number) => void;
  intervalMs?: number;
  lookaheadSec?: number;
}

/**
 * Unified 16th-note & 24-PPQN MIDI clock lookahead scheduler driven by
 * `JamConnector.getClockReading()` when connected, falling back seamlessly to a
 * monotonic local clock when offline.
 */
export class ClockLookaheadScheduler {
  private _opts: ClockLookaheadSchedulerOptions;
  private _timerId: ReturnType<typeof setInterval> | null = null;
  private _started = false;
  private _lastPlaying = false;
  private _lastScheduledSixteenth = -1;
  private _lastScheduledClockPulse = -1;
  private _lastMirroredBpm = -1;
  private _offlineAnchorPerfMs = 0;
  private _offlineAnchorBeat = 0;
  private _offlineBpm = 120;
  private _offlinePlaying = false;

  constructor(options: ClockLookaheadSchedulerOptions) {
    this._opts = options;
  }

  private _nowMs(): number {
    return this._opts.getNowPerfMs ? this._opts.getNowPerfMs() : performance.now();
  }

  private _ensurePolling(active: boolean): void {
    if (active && this._started) {
      if (this._timerId === null) {
        const interval = this._opts.intervalMs ?? LOOKAHEAD_INTERVAL_MS;
        this._timerId = setInterval(() => this.tick(), interval);
      }
    } else if (!active && this._timerId !== null) {
      clearInterval(this._timerId);
      this._timerId = null;
    }
  }

  get isRunning(): boolean {
    return this._started;
  }

  /** True when the 25ms lookahead interval timer is actively armed (false while idle offline). */
  get isPolling(): boolean {
    return this._timerId !== null;
  }

  start(): void {
    if (this._started) return;
    this._started = true;
    const source = this._opts.getClockSource();
    const isOfflinePlaying = !source && this._opts.getOfflineState().isPlaying;
    this._ensurePolling(Boolean(source || isOfflinePlaying));
  }

  stop(): void {
    this._started = false;
    this._ensurePolling(false);
  }

  /** Reset scheduling cursors (e.g., on transport stop or disconnect). */
  reset(): void {
    this._lastScheduledSixteenth = -1;
    this._lastScheduledClockPulse = -1;
    this._offlineAnchorBeat = 0;
    this._offlineAnchorPerfMs = this._nowMs();
  }

  /** Advance or sample the current clock once and schedule 16th-note steps & 24-PPQN MIDI clock pulses. */
  tick(): void {
    const source = this._opts.getClockSource();
    if (!source) {
      const offline = this._opts.getOfflineState();
      if (!offline.isPlaying && !this._lastPlaying && !this._offlinePlaying) {
        const idleBpm = offline.bpm > 0 ? offline.bpm : 120;
        if (idleBpm !== this._lastMirroredBpm) {
          this._lastMirroredBpm = idleBpm;
          this._opts.onMirrorBpm?.(idleBpm);
        }
        this._ensurePolling(false);
        return;
      }
    }

    const nowMs = this._nowMs();
    const audioNow = this._opts.getAudioNowSec();
    const lookaheadSec = this._opts.lookaheadSec ?? LOOKAHEAD_WINDOW_SEC;

    let isPlaying: boolean;
    let bpm: number;
    let currentBeat: number;
    let audioLatencyCompUs = 0;

    if (source) {
      const reading = source.getClockReading();
      isPlaying = reading.isPlaying;
      bpm = reading.bpm > 0 ? reading.bpm : 120;
      currentBeat = Math.max(0, reading.beat);
      audioLatencyCompUs = source.getAudioLatencyCompUs();
      this._offlinePlaying = false;
    } else {
      const offline = this._opts.getOfflineState();
      isPlaying = offline.isPlaying;
      bpm = offline.bpm > 0 ? offline.bpm : 120;

      if (isPlaying && !this._offlinePlaying) {
        this._offlinePlaying = true;
        this._offlineAnchorPerfMs = nowMs;
        this._offlineAnchorBeat = 0;
        this._offlineBpm = bpm;
      } else if (!isPlaying && this._offlinePlaying) {
        this._offlinePlaying = false;
        this._offlineAnchorBeat = 0;
        this._offlineAnchorPerfMs = nowMs;
      } else if (isPlaying && bpm !== this._offlineBpm) {
        const elapsedMin = Math.max(0, nowMs - this._offlineAnchorPerfMs) / 60_000;
        this._offlineAnchorBeat += elapsedMin * this._offlineBpm;
        this._offlineAnchorPerfMs = nowMs;
        this._offlineBpm = bpm;
      }

      if (isPlaying) {
        const elapsedMin = Math.max(0, nowMs - this._offlineAnchorPerfMs) / 60_000;
        currentBeat = this._offlineAnchorBeat + elapsedMin * this._offlineBpm;
      } else {
        currentBeat = 0;
      }
    }

    if (bpm !== this._lastMirroredBpm) {
      this._lastMirroredBpm = bpm;
      this._opts.onMirrorBpm?.(bpm);
    }

    if (isPlaying !== this._lastPlaying) {
      this._lastPlaying = isPlaying;
      if (!isPlaying) {
        this._lastScheduledSixteenth = -1;
        this._lastScheduledClockPulse = -1;
        this._opts.onClockStop?.(nowMs);
      } else {
        const startSixteenth = beatToSixteenthIndex(currentBeat);
        const startPulse = beatToClockPulseIndex(currentBeat);
        this._lastScheduledSixteenth = startSixteenth - 1;
        this._lastScheduledClockPulse = startPulse - 1;
        const firstPulseDelayMs = Math.max(
          0,
          (startPulse / MIDI_PPQN - currentBeat) * (60_000 / bpm),
        );
        this._opts.onClockStart?.(nowMs + firstPulseDelayMs, startSixteenth);
      }
      this._opts.onPlayingChanged?.(isPlaying);
    }

    this._ensurePolling(Boolean(source || isPlaying));

    if (!isPlaying) {
      return;
    }

    const beatsPerSec = bpm / 60;
    const horizonBeat = currentBeat + lookaheadSec * beatsPerSec;
    const currentSixteenth = beatToSixteenthIndex(currentBeat);
    const maxSixteenth = Math.floor(horizonBeat * STEPS_PER_BEAT);

    // Prevent runaway catch-up after tab throttling or large backward jumps.
    if (
      this._lastScheduledSixteenth < currentSixteenth - 2 ||
      this._lastScheduledSixteenth > maxSixteenth + 16
    ) {
      this._lastScheduledSixteenth = currentSixteenth - 1;
    }

    const swingPct = this._opts.getSwingPct();
    while (this._lastScheduledSixteenth < maxSixteenth) {
      const nextSixteenth = this._lastScheduledSixteenth + 1;
      this._lastScheduledSixteenth = nextSixteenth;
      const stepIdx = ((nextSixteenth % STEPS_PER_BAR) + STEPS_PER_BAR) % STEPS_PER_BAR;
      const delaySec = computeStepDelaySeconds({
        targetSixteenth: nextSixteenth,
        currentBeat,
        bpm,
        swingPct,
        audioLatencyCompUs,
      });
      const scheduledTime = audioNow + delaySec;
      this._opts.onStep(stepIdx, scheduledTime, nextSixteenth);
      this._opts.onDrawStep?.(stepIdx, scheduledTime);
    }

    if (this._opts.onClockPulse) {
      const currentPulse = beatToClockPulseIndex(currentBeat);
      const maxPulse = Math.floor(horizonBeat * MIDI_PPQN);

      if (
        this._lastScheduledClockPulse < currentPulse - 12 ||
        this._lastScheduledClockPulse > maxPulse + 96
      ) {
        this._lastScheduledClockPulse = currentPulse - 1;
      }

      const msPerBeat = 60_000 / bpm;
      while (this._lastScheduledClockPulse < maxPulse) {
        const nextPulse = this._lastScheduledClockPulse + 1;
        this._lastScheduledClockPulse = nextPulse;
        const delayMs = Math.max(0, (nextPulse / MIDI_PPQN - currentBeat) * msPerBeat);
        this._opts.onClockPulse(nowMs + delayMs, nextPulse);
      }
    }
  }
}
