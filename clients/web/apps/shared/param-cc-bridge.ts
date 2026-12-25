import type { CcParameterSpec } from './sdk.ts';
import type { AudioGraphParameters, AudioParameterDefinition } from './types.ts';

export const MAX_CC_SLOTS = 128;
const MAX_7BIT = 127;
const MAX_14BIT = 16_383;

export interface ParameterCcEntry {
  parameterId: string;
  deviceName: string;
  paramName: string;
  spec: CcParameterSpec;
  kind: 'range' | 'options' | 'boolean';
  min: number;
  max: number;
  step: number | null;
  optionValues: string[];
  explicitMidiCc: number | null;
}

export interface EncodedCcMessage {
  cc: number;
  value: number;
  is14bit: boolean;
}

export interface DecodedParamUpdate {
  parameterId: string;
  value: number | string | boolean;
}

function extractOptionValues(def: AudioParameterDefinition): string[] {
  if (!def.options) return [];
  if (Array.isArray(def.options)) {
    return def.options.map((v) => String(v));
  }
  return Object.keys(def.options);
}

function isContinuous14Bit(def: AudioParameterDefinition, min: number, max: number): boolean {
  const step = def.range?.step;
  if (typeof step === 'number' && Number.isFinite(step) && step >= 1) {
    return max - min > 127;
  }
  return true;
}

/**
 * Automatically derives `CcParameterSpec[]` and bidirectional CC <-> parameter
 * mapping directly from an app's `AudioGraphParameters` definition.
 *
 * Pass 1 reserves every explicit hardware `midiControlMapping` (`0..127`).
 * Pass 2 deterministically assigns remaining free CC numbers (`0..127`) on channel `0`.
 */
export class ParameterCcBridge {
  readonly specs: CcParameterSpec[] = [];
  private _byParamId = new Map<string, ParameterCcEntry>();
  private _byCc = new Map<number, ParameterCcEntry>();

  constructor(params: AudioGraphParameters) {
    const usedCcs = new Set<number>();
    const pending: Array<{
      parameterId: string;
      deviceName: string;
      paramName: string;
      def: AudioParameterDefinition;
      explicitCc: number | null;
    }> = [];

    for (const deviceName of Object.keys(params)) {
      const deviceParams = params[deviceName];
      for (const paramName of Object.keys(deviceParams)) {
        const def = deviceParams[paramName];
        const parameterId = `${deviceName}.${paramName}`;
        const rawCc = def.midiControlMapping;
        let explicitCc: number | null = null;
        if (
          typeof rawCc === 'number' &&
          Number.isInteger(rawCc) &&
          rawCc >= 0 &&
          rawCc < MAX_CC_SLOTS &&
          !usedCcs.has(rawCc)
        ) {
          explicitCc = rawCc;
          usedCcs.add(rawCc);
        }
        pending.push({ parameterId, deviceName, paramName, def, explicitCc });
      }
    }

    if (pending.length > MAX_CC_SLOTS) {
      throw new Error(
        `ParameterCcBridge exceeded MAX_CC_SLOTS (${MAX_CC_SLOTS}): got ${pending.length} parameters`,
      );
    }

    let nextFreeCc = 0;
    const allocFreeCc = (): number => {
      while (usedCcs.has(nextFreeCc) && nextFreeCc < MAX_CC_SLOTS) {
        nextFreeCc += 1;
      }
      if (nextFreeCc >= MAX_CC_SLOTS) {
        throw new Error(`No free MIDI CC slots remaining (max ${MAX_CC_SLOTS})`);
      }
      const cc = nextFreeCc;
      usedCcs.add(cc);
      nextFreeCc += 1;
      return cc;
    };

    for (const item of pending) {
      const cc = item.explicitCc !== null ? item.explicitCc : allocFreeCc();
      const { def, parameterId, deviceName, paramName } = item;

      let entry: ParameterCcEntry;
      if (def.range) {
        const min = Number.isFinite(def.range.min) ? Number(def.range.min) : Number(def.min ?? 0);
        const max = Number.isFinite(def.range.max) ? Number(def.range.max) : Number(def.max ?? 1);
        const step =
          typeof def.range.step === 'number' && Number.isFinite(def.range.step) && def.range.step > 0
            ? def.range.step
            : null;
        const is14bit = isContinuous14Bit(def, min, max);
        entry = {
          parameterId,
          deviceName,
          paramName,
          kind: 'range',
          min,
          max,
          step,
          optionValues: [],
          explicitMidiCc: item.explicitCc,
          spec: {
            cc,
            name: parameterId,
            min: 0,
            max: is14bit ? MAX_14BIT : MAX_7BIT,
            is_14bit: is14bit,
          },
        };
      } else if (def.options) {
        const optionValues = extractOptionValues(def);
        const maxIdx = Math.max(0, optionValues.length - 1);
        entry = {
          parameterId,
          deviceName,
          paramName,
          kind: 'options',
          min: 0,
          max: maxIdx,
          step: 1,
          optionValues,
          explicitMidiCc: item.explicitCc,
          spec: {
            cc,
            name: parameterId,
            min: 0,
            max: maxIdx,
            is_14bit: false,
          },
        };
      } else {
        entry = {
          parameterId,
          deviceName,
          paramName,
          kind: 'boolean',
          min: 0,
          max: 1,
          step: 1,
          optionValues: [],
          explicitMidiCc: item.explicitCc,
          spec: {
            cc,
            name: parameterId,
            min: 0,
            max: 1,
            is_14bit: false,
          },
        };
      }

      this._byParamId.set(parameterId, entry);
      this._byCc.set(cc, entry);
      this.specs.push(entry.spec);
    }
  }

  getEntryByParamId(parameterId: string): ParameterCcEntry | undefined {
    return this._byParamId.get(parameterId);
  }

  getEntryByCc(cc: number): ParameterCcEntry | undefined {
    return this._byCc.get(cc);
  }

  getSupportedCc(): CcParameterSpec[] {
    return this.specs.map((s) => ({ ...s }));
  }

  encodeParamToCc(parameterId: string, rawValue: unknown): EncodedCcMessage | null {
    const entry = this._byParamId.get(parameterId);
    if (!entry) return null;

    if (entry.kind === 'range') {
      const numeric = typeof rawValue === 'number' ? rawValue : Number(rawValue);
      if (!Number.isFinite(numeric)) return null;
      const span = entry.max - entry.min;
      const norm = span === 0 ? 0 : Math.max(0, Math.min(1, (numeric - entry.min) / span));
      const scale = entry.spec.is_14bit ? MAX_14BIT : MAX_7BIT;
      return {
        cc: entry.spec.cc,
        value: Math.round(norm * scale),
        is14bit: entry.spec.is_14bit,
      };
    }

    if (entry.kind === 'options') {
      const idx = entry.optionValues.indexOf(String(rawValue ?? ''));
      const clampedIdx = idx >= 0 ? idx : 0;
      return {
        cc: entry.spec.cc,
        value: clampedIdx,
        is14bit: false,
      };
    }

    return {
      cc: entry.spec.cc,
      value: rawValue ? 1 : 0,
      is14bit: false,
    };
  }

  decodeCcToParam(cc: number, rawValue: number, is14bit: boolean): DecodedParamUpdate | null {
    const entry = this._byCc.get(cc);
    if (!entry || !Number.isFinite(rawValue)) return null;

    if (entry.kind === 'range') {
      const scale = is14bit ? MAX_14BIT : MAX_7BIT;
      const norm = Math.max(0, Math.min(1, rawValue / scale));
      let value = entry.min + norm * (entry.max - entry.min);
      if (entry.step !== null) {
        value = Math.round(value / entry.step) * entry.step;
        value = Math.max(entry.min, Math.min(entry.max, value));
      }
      return { parameterId: entry.parameterId, value };
    }

    if (entry.kind === 'options') {
      if (entry.optionValues.length === 0) return null;
      const idx = Math.max(0, Math.min(entry.optionValues.length - 1, Math.round(rawValue)));
      return { parameterId: entry.parameterId, value: entry.optionValues[idx] };
    }

    return { parameterId: entry.parameterId, value: rawValue > 0 };
  }
}
