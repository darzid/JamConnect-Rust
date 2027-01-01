/**
 * Shared BPM input, +/- stepping, and tap-tempo helpers for JamConnect apps.
 *
 * Ensures typed BPM values are never prematurely validated or clamped while
 * typing (e.g., typing "1" on the way to "126") and only validated/committed
 * on Enter, blur, or change.
 */

export function filterOutliers(valuesInput: number[]): { filtered: number[]; outliers: number[] } {
  if (valuesInput.length === 0) {
    return { filtered: [], outliers: [] };
  }
  const values = valuesInput.slice().sort((a, b) => a - b);
  const q1 = values[Math.floor((values.length - 1) * 0.25)];
  const q3 = values[Math.floor((values.length - 1) * 0.75)];
  const iqr = q3 - q1;
  const maxValue = q3 + iqr * 1.5;
  const minValue = q1 - iqr * 1.5;
  const outliers = values.filter((x) => x < minValue || x > maxValue);
  const filtered = values.filter((x) => x <= maxValue && x >= minValue);
  return { filtered: filtered.length > 0 ? filtered : values, outliers };
}

export interface BindBpmTextInputOptions {
  input: HTMLInputElement;
  getCurrentBpm: () => number;
  minBpm: number;
  maxBpm: number;
  canEdit?: () => boolean;
  onCommitBpm: (bpm: number) => void;
}

/**
 * Parse a raw typed BPM string and clamp to `[minBpm, maxBpm]`, or return `null`
 * if empty / non-numeric.
 */
export function parseClampedBpmInput(
  raw: string,
  minBpm: number,
  maxBpm: number,
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(minBpm, Math.min(maxBpm, Math.round(parsed)));
}

/**
 * Update a BPM text input from external/programmatic state without clobbering
 * in-progress user typing while the input has focus.
 */
export function syncBpmTextInput(input: HTMLInputElement | null, bpm: number): void {
  if (!input) return;
  if (typeof document !== 'undefined' && document.activeElement === input) {
    return;
  }
  input.value = String(Math.round(bpm));
}

/**
 * Bind deferred-validation BPM typing behavior to an `<input>` element.
 *
 * - Never validates or rewrites `input.value` on `input` events (while typing).
 * - Commits and clamps on `Enter`, `change`, or `blur`.
 * - Reverts to `getCurrentBpm()` on `Escape` or when committed with empty/invalid text.
 * - Supports `ArrowUp` (+1) and `ArrowDown` (-1) keyboard stepping.
 */
export function bindBpmTextInput(options: BindBpmTextInputOptions): () => void {
  const { input, getCurrentBpm, minBpm, maxBpm, canEdit, onCommitBpm } = options;

  let skipNextBlurCommit = false;

  const revert = (): void => {
    input.value = String(Math.round(getCurrentBpm()));
  };

  const commit = (): void => {
    if (canEdit && !canEdit()) {
      revert();
      return;
    }
    const clamped = parseClampedBpmInput(input.value, minBpm, maxBpm);
    if (clamped === null) {
      revert();
      return;
    }
    input.value = String(clamped);
    onCommitBpm(clamped);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
      skipNextBlurCommit = true;
      input.blur?.();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      revert();
      skipNextBlurCommit = true;
      input.blur?.();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (canEdit && !canEdit()) return;
      const delta = e.key === 'ArrowUp' ? 1 : -1;
      const base = parseClampedBpmInput(input.value, minBpm, maxBpm) ?? Math.round(getCurrentBpm());
      const next = Math.max(minBpm, Math.min(maxBpm, base + delta));
      input.value = String(next);
      onCommitBpm(next);
    }
  };

  const onChange = (): void => {
    commit();
  };

  const onBlur = (): void => {
    if (skipNextBlurCommit) {
      skipNextBlurCommit = false;
      return;
    }
    commit();
  };

  input.addEventListener('keydown', onKeyDown);
  input.addEventListener('change', onChange);
  input.addEventListener('blur', onBlur);

  return () => {
    input.removeEventListener('keydown', onKeyDown);
    input.removeEventListener('change', onChange);
    input.removeEventListener('blur', onBlur);
  };
}

export interface BindTapTempoOptions {
  target: HTMLElement;
  canSetTempo?: () => boolean;
  onPreviewBpm?: (bpm: number) => void;
  onCommitBpm: (bpm: number) => void;
  resetThresholdMs?: number;
  nowMs?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface TapTempoBinding {
  dispose(): void;
  reset(): void;
}

/**
 * Bind tap-tempo behavior to a label/button element (e.g., `#tempo-label`).
 *
 * Mirrors Jam303's outlier-filtered tap-tempo algorithm:
 * - Pulses the `.beat` CSS animation on each tap.
 * - Previews the computed BPM after the initial taps.
 * - Commits the averaged BPM after `resetThresholdMs` (default 1000 ms) of inactivity.
 */
export function bindTapTempo(options: BindTapTempoOptions): TapTempoBinding {
  const {
    target,
    canSetTempo,
    onPreviewBpm,
    onCommitBpm,
    resetThresholdMs = 1000,
    nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer = (id) => globalThis.clearTimeout(id),
  } = options;

  let clicks: number[] = [];
  let clickIntervals: number[] = [];
  let previousOutliers: number[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const reset = (): void => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    clicks = [];
    clickIntervals = [];
    previousOutliers = [];
  };

  const onClick = (e: Event): void => {
    e.preventDefault();
    if (canSetTempo && !canSetTempo()) return;

    if (target.style) {
      target.style.animation = 'none';
      void target.offsetHeight;
      target.style.animation = '';
    }
    target.classList?.add('beat');

    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }

    const timestamp = nowMs();
    let averageBpm: number | null = null;

    if (clicks.length > 1) {
      const lastClick = clicks[clicks.length - 1];
      const interval = timestamp - lastClick;
      if (interval > 0) {
        clickIntervals.push(interval);

        let intervals = clickIntervals;
        if (clickIntervals.length > 4) {
          const result = filterOutliers(clickIntervals);
          intervals = result.filtered;
          for (const outlier of result.outliers) {
            if (previousOutliers.includes(outlier)) {
              const idx = clickIntervals.indexOf(outlier);
              if (idx >= 0) {
                clickIntervals.splice(idx, 1);
              }
            }
          }
          previousOutliers = result.outliers;
        }

        const avgInterval = intervals.reduce((sum, val) => sum + val, 0) / intervals.length;
        if (avgInterval > 0) {
          averageBpm = Math.round(60_000 / avgInterval);
          onPreviewBpm?.(averageBpm);
        }
      }
    }

    clicks.push(timestamp);

    timer = setTimer(() => {
      clicks = [];
      clickIntervals = [];
      previousOutliers = [];
      timer = null;
      if (averageBpm !== null && (!canSetTempo || canSetTempo())) {
        onCommitBpm(averageBpm);
      }
    }, resetThresholdMs);
  };

  target.addEventListener('click', onClick);

  return {
    reset,
    dispose(): void {
      reset();
      target.removeEventListener('click', onClick);
    },
  };
}
