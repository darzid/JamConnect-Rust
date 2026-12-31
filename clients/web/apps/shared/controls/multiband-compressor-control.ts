import type { AudioParameterDefinition } from '../types.ts';

export type MultibandBandName = 'low' | 'mid' | 'high';

export const MULTIBAND_DIAGRAM_PARAMETER_IDS = [
  'multibandCompressor.lowFrequency',
  'multibandCompressor.highFrequency',
  'multibandCompressor.lowThreshold',
  'multibandCompressor.midThreshold',
  'multibandCompressor.highThreshold',
] as const;

export type MultibandDiagramParameterId = (typeof MULTIBAND_DIAGRAM_PARAMETER_IDS)[number];

const AXIS_MIN_HZ = 20;
const AXIS_MAX_HZ = 20000;
const AXIS_MIN_LOG = Math.log10(AXIS_MIN_HZ);
const AXIS_MAX_LOG = Math.log10(AXIS_MAX_HZ);

/**
 * Full-scale gain reduction in dB corresponding to 100% moving bar height.
 * 36 dB makes typical -2 to -24 dB reductions clearly visible and responsive.
 */
export const MULTIBAND_MAX_REDUCTION_DB = 36;
export const MULTIBAND_LED_FULL_SCALE_DB = 24;

export interface MultibandBandReductionSource {
  reduction?: number;
}

export interface MultibandReductionSource {
  low?: MultibandBandReductionSource;
  mid?: MultibandBandReductionSource;
  high?: MultibandBandReductionSource;
}

export interface MultibandCompressorControlOptions {
  compressor: MultibandReductionSource;
  parameterDefs: Partial<Record<MultibandDiagramParameterId, AudioParameterDefinition>>;
  onParameterChange: (
    parameterId: MultibandDiagramParameterId,
    value: number,
    displayValue: string,
  ) => void;
  idPrefix?: string;
}

/**
 * Map a frequency in Hz onto the logarithmic 20 Hz .. 20 kHz horizontal axis (`0..100%`).
 */
export function freqToAxisPct(hz: number): number {
  const safeHz = Math.max(AXIS_MIN_HZ, Math.min(AXIS_MAX_HZ, Number.isFinite(hz) ? hz : AXIS_MIN_HZ));
  return ((Math.log10(safeHz) - AXIS_MIN_LOG) / (AXIS_MAX_LOG - AXIS_MIN_LOG)) * 100;
}

/**
 * Inverse of `freqToAxisPct`: map an axis percentage (`0..100`) to Hz.
 */
export function axisPctToFreq(pct: number): number {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 0));
  return Math.pow(10, AXIS_MIN_LOG + (clamped / 100) * (AXIS_MAX_LOG - AXIS_MIN_LOG));
}

/**
 * Compact crossover badge formatting matching the mobile UI (`200Hz`, `2.0k`).
 */
export function formatCompactFreq(hz: number): string {
  if (!Number.isFinite(hz)) return '0Hz';
  if (hz >= 1000) return `${(hz / 1000).toFixed(1)}k`;
  return `${Math.round(hz)}Hz`;
}

/**
 * Convert Web Audio / Tone.js `Compressor.reduction` (0 or negative dB) into
 * positive gain reduction magnitude in dB.
 */
export function readReductionMagnitudeDb(rawReduction: unknown): number {
  const numeric = Number(rawReduction ?? 0);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, -numeric);
}

/**
 * Map gain reduction magnitude in dB to a moving bar height percentage (`0..100`).
 */
export function reductionDbToBarPct(
  rawReduction: unknown,
  maxReductionDb = MULTIBAND_MAX_REDUCTION_DB,
): number {
  if (maxReductionDb <= 0) return 0;
  const magnitude = readReductionMagnitudeDb(rawReduction);
  return Math.max(0, Math.min(100, (magnitude / maxReductionDb) * 100));
}

/**
 * Map peak reduction in dB across all bands to the count of lit cyan LED dots (`0..totalLeds`).
 */
export function reductionDbToLitLedCount(
  peakReductionDb: number,
  totalLeds = 5,
  fullScaleDb = MULTIBAND_LED_FULL_SCALE_DB,
): number {
  if (!Number.isFinite(peakReductionDb) || peakReductionDb <= 0.2 || fullScaleDb <= 0) {
    return 0;
  }
  return Math.min(totalLeds, Math.max(1, Math.ceil((peakReductionDb / fullScaleDb) * totalLeds)));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Interactive 3-band Multiband Compressor diagram & real-time per-band gain reduction meter.
 *
 * Manages:
 * - Vertically draggable band threshold bars (`lowThreshold`, `midThreshold`, `highThreshold`)
 * - Horizontally draggable logarithmic crossover separators (`lowFrequency`, `highFrequency`)
 * - Real-time per-band gain reduction moving bars (`low.reduction`, `mid.reduction`, `high.reduction`)
 * - Header 5-LED peak gain reduction indicator strip
 */
export class MultibandCompressorControl {
  private readonly _compressor: MultibandReductionSource;
  private readonly _parameterDefs: Partial<Record<MultibandDiagramParameterId, AudioParameterDefinition>>;
  private readonly _onParameterChange: MultibandCompressorControlOptions['onParameterChange'];
  private readonly _prefix: string;

  private readonly _values: Record<MultibandDiagramParameterId, number>;
  private readonly _smoothedReductionPct: Record<MultibandBandName, number> = {
    low: 0,
    mid: 0,
    high: 0,
  };

  private _isRunning = false;
  private _rafId: number | null = null;
  private _lastFrameMs = 0;
  private _boundLoop: (timestamp: number) => void;

  private _meterBay: HTMLElement | null = null;
  private _ledDots: HTMLElement[] = [];
  private _meterEls: Record<MultibandBandName, HTMLElement | null> = {
    low: null,
    mid: null,
    high: null,
  };
  private _lastMeterHeightText: Record<MultibandBandName, string> = {
    low: '',
    mid: '',
    high: '',
  };
  private _lastLitLeds = -1;

  constructor(options: MultibandCompressorControlOptions) {
    this._compressor = options.compressor;
    this._parameterDefs = options.parameterDefs;
    this._onParameterChange = options.onParameterChange;
    this._prefix = options.idPrefix ?? 'mb';

    this._values = {
      'multibandCompressor.lowFrequency': this._getDefault('multibandCompressor.lowFrequency', 200),
      'multibandCompressor.highFrequency': this._getDefault('multibandCompressor.highFrequency', 2000),
      'multibandCompressor.lowThreshold': this._getDefault('multibandCompressor.lowThreshold', 0),
      'multibandCompressor.midThreshold': this._getDefault('multibandCompressor.midThreshold', 0),
      'multibandCompressor.highThreshold': this._getDefault('multibandCompressor.highThreshold', -12),
    };

    this._boundLoop = (timestamp: number) => {
      if (!this._isRunning) return;
      this._rafId = requestAnimationFrame(this._boundLoop);
      if (timestamp - this._lastFrameMs < 33) return;
      this._lastFrameMs = timestamp;
      // Skip DOM updates when the meter bay is hidden inside an inactive tab.
      if (this._meterBay && 'offsetParent' in this._meterBay && this._meterBay.offsetParent === null) {
        return;
      }
      this.updateMeters();
    };

    this._bindDom();
    this.renderDiagram();
    this.updateMeters(false);
  }

  static handlesParameter(parameterId: string): parameterId is MultibandDiagramParameterId {
    return (MULTIBAND_DIAGRAM_PARAMETER_IDS as readonly string[]).includes(parameterId);
  }

  handlesParameter(parameterId: string): parameterId is MultibandDiagramParameterId {
    return MultibandCompressorControl.handlesParameter(parameterId);
  }

  getParameterValue(parameterId: MultibandDiagramParameterId): number {
    return this._values[parameterId];
  }

  setParameterValue(
    parameterId: MultibandDiagramParameterId,
    rawValue: number,
    emitChange = true,
  ): number {
    const { min, max } = this._getRange(parameterId);
    let clamped = clamp(Number.isFinite(rawValue) ? rawValue : min, min, max);
    if (
      parameterId === 'multibandCompressor.lowThreshold' ||
      parameterId === 'multibandCompressor.midThreshold' ||
      parameterId === 'multibandCompressor.highThreshold'
    ) {
      clamped = Math.round(clamped);
    } else {
      clamped = Math.round(clamped * 10) / 10;
    }

    // Keep low and high crossovers ordered if custom ranges overlap.
    if (parameterId === 'multibandCompressor.lowFrequency') {
      const highFreq = this._values['multibandCompressor.highFrequency'];
      if (clamped >= highFreq) {
        clamped = Math.max(min, highFreq - 10);
      }
    } else if (parameterId === 'multibandCompressor.highFrequency') {
      const lowFreq = this._values['multibandCompressor.lowFrequency'];
      if (clamped <= lowFreq) {
        clamped = Math.min(max, lowFreq + 10);
      }
    }

    this._values[parameterId] = clamped;
    this.renderDiagram();

    if (emitChange) {
      const displayValue = this._formatDisplayValue(parameterId, clamped);
      this._onParameterChange(parameterId, clamped, displayValue);
    }
    return clamped;
  }

  start(): void {
    if (this._isRunning) return;
    this._isRunning = true;
    this._lastFrameMs = 0;
    this.updateMeters(false);
    if (typeof requestAnimationFrame === 'function') {
      this._rafId = requestAnimationFrame(this._boundLoop);
    }
  }

  stop(): void {
    this._isRunning = false;
    if (this._rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  /**
   * Sample `low.reduction`, `mid.reduction`, and `high.reduction` and update the
   * moving per-band gain reduction bars and header LED strip.
   */
  updateMeters(smooth = true): { lowPct: number; midPct: number; highPct: number; litLeds: number } {
    const rawLowDb = readReductionMagnitudeDb(this._compressor.low?.reduction);
    const rawMidDb = readReductionMagnitudeDb(this._compressor.mid?.reduction);
    const rawHighDb = readReductionMagnitudeDb(this._compressor.high?.reduction);

    const targets: Record<MultibandBandName, number> = {
      low: reductionDbToBarPct(this._compressor.low?.reduction),
      mid: reductionDbToBarPct(this._compressor.mid?.reduction),
      high: reductionDbToBarPct(this._compressor.high?.reduction),
    };

    const bands: MultibandBandName[] = ['low', 'mid', 'high'];
    for (const band of bands) {
      const target = targets[band];
      if (!smooth || target >= this._smoothedReductionPct[band]) {
        // Fast attack so transient peaks immediately register.
        this._smoothedReductionPct[band] = target;
      } else {
        // Smooth release decay for readable studio-style bar motion.
        const decayed = this._smoothedReductionPct[band] * 0.84;
        this._smoothedReductionPct[band] = decayed < 0.15 ? 0 : decayed;
      }

      const meterEl = this._meterEls[band] ?? this._getEl(`meter-${band}`);
      if (meterEl) {
        this._meterEls[band] = meterEl;
        const nextHeight = `${this._smoothedReductionPct[band].toFixed(1)}%`;
        if (nextHeight !== this._lastMeterHeightText[band]) {
          this._lastMeterHeightText[band] = nextHeight;
          meterEl.style.height = nextHeight;
        }
      }
    }

    const peakDb = Math.max(rawLowDb, rawMidDb, rawHighDb);
    const litLeds = reductionDbToLitLedCount(peakDb, this._ledDots.length || 5);
    if (litLeds !== this._lastLitLeds) {
      this._lastLitLeds = litLeds;
      for (let i = 0; i < this._ledDots.length; i += 1) {
        const dot = this._ledDots[i];
        const active = i < litLeds;
        dot.classList.toggle('bg-led-cyan', active);
        dot.classList.toggle('bg-led-cyan-dim', !active);
      }
    }

    return {
      lowPct: this._smoothedReductionPct.low,
      midPct: this._smoothedReductionPct.mid,
      highPct: this._smoothedReductionPct.high,
      litLeds,
    };
  }

  renderDiagram(): void {
    const lowFreq = this._values['multibandCompressor.lowFrequency'];
    const highFreq = this._values['multibandCompressor.highFrequency'];
    const xover1Pct = freqToAxisPct(lowFreq);
    const xover2Pct = freqToAxisPct(highFreq);

    const bandLow = this._getEl('band-low');
    const bandMid = this._getEl('band-mid');
    if (bandLow) bandLow.style.width = `${xover1Pct.toFixed(2)}%`;
    if (bandMid) bandMid.style.width = `${Math.max(4, xover2Pct - xover1Pct).toFixed(2)}%`;

    const xover1Label = this._getEl('xover-1-label');
    const xover2Label = this._getEl('xover-2-label');
    const axisXover1 = this._getEl('axis-xover-1');
    const axisXover2 = this._getEl('axis-xover-2');

    if (xover1Label) xover1Label.textContent = formatCompactFreq(lowFreq);
    if (xover2Label) xover2Label.textContent = formatCompactFreq(highFreq);
    if (axisXover1) axisXover1.textContent = `${lowFreq.toFixed(1)} Hz`;
    if (axisXover2) axisXover2.textContent = `${highFreq.toFixed(1)} Hz`;

    const xover1El = this._getEl('xover-1');
    const xover2El = this._getEl('xover-2');
    if (xover1El) {
      xover1El.setAttribute('aria-valuenow', String(Math.round(lowFreq)));
    }
    if (xover2El) {
      xover2El.setAttribute('aria-valuenow', String(Math.round(highFreq)));
      const badge = xover2Label?.parentElement;
      if (badge) {
        // Keep the high crossover pill inside the right edge near 15 kHz.
        badge.style.right = xover2Pct > 86 ? '4px' : '';
        badge.style.left = xover2Pct > 86 ? 'auto' : '';
      }
    }

    const bandThresholdMap: Array<{ band: MultibandBandName; paramId: MultibandDiagramParameterId }> = [
      { band: 'low', paramId: 'multibandCompressor.lowThreshold' },
      { band: 'mid', paramId: 'multibandCompressor.midThreshold' },
      { band: 'high', paramId: 'multibandCompressor.highThreshold' },
    ];

    for (const { band, paramId } of bandThresholdMap) {
      const threshold = this._values[paramId];
      const isEngaged = threshold < 0;
      const bar = this._getEl(`bar-${band}`);
      const handle = this._getEl(`handle-${band}`);
      const readout = this._getEl(`thresh-readout-${band}`);
      const label = this._getEl(`band-label-${band}`);
      const bandEl = this._getEl(`band-${band}`);

      if (bar) {
        const pctHeight = Math.max(4, Math.min(100, 100 + threshold));
        bar.style.height = `${pctHeight}%`;
        bar.classList.toggle('bg-led-cyan/25', isEngaged);
        bar.classList.toggle('border-led-cyan', isEngaged);
        bar.classList.toggle('bg-led-cyan/10', !isEngaged);
        bar.classList.toggle('border-aluminum-dark', !isEngaged);
      }

      if (handle) {
        // Keep handle fully visible inside the overflow-hidden bay when threshold is near 0 dB.
        handle.style.top = threshold > -5 ? '2px' : '-10px';
        handle.classList.toggle('bg-led-cyan', isEngaged);
        handle.classList.toggle('bg-aluminum-dark', !isEngaged);
      }

      if (label) {
        label.classList.toggle('text-led-cyan', isEngaged);
        label.classList.toggle('text-aluminum', !isEngaged);
      }

      if (readout) {
        readout.textContent = `${Math.round(threshold)} dB`;
      }

      if (bandEl) {
        bandEl.setAttribute('aria-valuenow', String(Math.round(threshold)));
      }
    }
  }

  private _getEl(suffix: string): HTMLElement | null {
    if (typeof document === 'undefined') return null;
    return document.getElementById(`${this._prefix}-${suffix}`);
  }

  private _getRange(parameterId: MultibandDiagramParameterId): { min: number; max: number } {
    const def = this._parameterDefs[parameterId];
    if (parameterId === 'multibandCompressor.lowFrequency') {
      return { min: def?.range?.min ?? 100, max: def?.range?.max ?? 500 };
    }
    if (parameterId === 'multibandCompressor.highFrequency') {
      return { min: def?.range?.min ?? 600, max: def?.range?.max ?? 15000 };
    }
    return { min: def?.range?.min ?? -100, max: def?.range?.max ?? 0 };
  }

  private _getDefault(parameterId: MultibandDiagramParameterId, fallback: number): number {
    const raw = this._parameterDefs[parameterId]?.value;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
  }

  private _formatDisplayValue(parameterId: MultibandDiagramParameterId, value: number): string {
    if (
      parameterId === 'multibandCompressor.lowFrequency' ||
      parameterId === 'multibandCompressor.highFrequency'
    ) {
      return `${value.toFixed(1)} Hz`;
    }
    return `${Math.round(value)} dB`;
  }

  private _bindDom(): void {
    this._meterBay = this._getEl('meter-bay');
    const ledStrip = this._getEl('led-strip');
    if (ledStrip) {
      this._ledDots = Array.from(ledStrip.querySelectorAll<HTMLElement>('span'));
    }

    const bands: Array<{ band: MultibandBandName; paramId: MultibandDiagramParameterId }> = [
      { band: 'low', paramId: 'multibandCompressor.lowThreshold' },
      { band: 'mid', paramId: 'multibandCompressor.midThreshold' },
      { band: 'high', paramId: 'multibandCompressor.highThreshold' },
    ];

    for (const { band, paramId } of bands) {
      const bandEl = this._getEl(`band-${band}`);
      if (!bandEl) continue;

      bandEl.addEventListener('pointerdown', (e: PointerEvent) => {
        e.preventDefault();
        bandEl.setPointerCapture?.(e.pointerId);
        this._updateThresholdFromClientY(paramId, e.clientY);

        const onMove = (ev: PointerEvent) => {
          if (ev.pointerId !== e.pointerId) return;
          this._updateThresholdFromClientY(paramId, ev.clientY);
        };
        const onUp = (ev: PointerEvent) => {
          if (ev.pointerId !== e.pointerId) return;
          bandEl.releasePointerCapture?.(e.pointerId);
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });

      bandEl.addEventListener('keydown', (e: KeyboardEvent) => {
        const step = e.shiftKey ? 5 : 1;
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          this.setParameterValue(paramId, this._values[paramId] + step);
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          this.setParameterValue(paramId, this._values[paramId] - step);
        }
      });
    }

    this._bindCrossover(
      this._getEl('xover-1'),
      'multibandCompressor.lowFrequency',
    );
    this._bindCrossover(
      this._getEl('xover-2'),
      'multibandCompressor.highFrequency',
    );
  }

  private _updateThresholdFromClientY(
    paramId: MultibandDiagramParameterId,
    clientY: number,
  ): void {
    if (!this._meterBay) return;
    const rect = this._meterBay.getBoundingClientRect();
    if (rect.height <= 0) return;
    const relY = clamp(clientY - rect.top, 0, rect.height);
    const thresholdDb = -Math.round((relY / rect.height) * 100);
    this.setParameterValue(paramId, thresholdDb);
  }

  private _bindCrossover(
    el: HTMLElement | null,
    paramId: 'multibandCompressor.lowFrequency' | 'multibandCompressor.highFrequency',
  ): void {
    if (!el) return;

    el.addEventListener('pointerdown', (e: PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      el.setPointerCapture?.(e.pointerId);
      this._updateCrossoverFromClientX(paramId, e.clientX);

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        this._updateCrossoverFromClientX(paramId, ev.clientX);
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        el.releasePointerCapture?.(e.pointerId);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    el.addEventListener('keydown', (e: KeyboardEvent) => {
      const deltaPct = e.shiftKey ? 3 : 1;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const curPct = freqToAxisPct(this._values[paramId]);
        this.setParameterValue(paramId, axisPctToFreq(curPct - deltaPct));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const curPct = freqToAxisPct(this._values[paramId]);
        this.setParameterValue(paramId, axisPctToFreq(curPct + deltaPct));
      }
    });
  }

  private _updateCrossoverFromClientX(
    paramId: 'multibandCompressor.lowFrequency' | 'multibandCompressor.highFrequency',
    clientX: number,
  ): void {
    if (!this._meterBay) return;
    const rect = this._meterBay.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = clamp(((clientX - rect.left) / rect.width) * 100, 0, 100);
    const freqHz = axisPctToFreq(pct);
    this.setParameterValue(paramId, freqHz);
  }
}
