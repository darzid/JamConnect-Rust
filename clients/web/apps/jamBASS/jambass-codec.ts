import type { PatternCodec, PatternPayloadState, SequencerStep } from '../shared/types.ts';

export const JAMBASS_SCHEMA_VERSION = 'jam-bass.full.v1';

export const JAMBASS_NOTES = [
  'C',
  'C#',
  'D',
  'D#',
  'E',
  'F',
  'F#',
  'G',
  'G#',
  'A',
  'A#',
  'B',
] as const;

export type JamBassRootKey = (typeof JAMBASS_NOTES)[number];

export const JAMBASS_STEP_COUNT = 16;
export const JAMBASS_MIN_OCTAVE = 1;
export const JAMBASS_MAX_OCTAVE = 3;
export const JAMBASS_MIN_SEMITONE = 0;
export const JAMBASS_MAX_SEMITONE = 12;
export const JAMBASS_MIN_GATE_PCT = 10;
export const JAMBASS_MAX_GATE_PCT = 100;

const HEADER_MAGIC = 0xba;
const HEADER_VERSION = 0x01;
const HEADER_BYTES = 4;
const BYTES_PER_STEP = 2;
export const JAMBASS_PAYLOAD_BYTES = HEADER_BYTES + JAMBASS_STEP_COUNT * BYTES_PER_STEP; // 36 bytes

const META_KEY_MASK = 0x0f;
const META_OCTAVE_SHIFT = 4;
const META_OCTAVE_MASK = 0x03;
const META_KICK_BIT = 0x40;
const META_RESERVED_MASK = 0x80;

const STEP_SEMITONE_MASK = 0x0f;
const STEP_ACTIVE_BIT = 0x10;
const STEP_ACCENT_BIT = 0x20;
const STEP_RESERVED_MASK = 0xc0;

export interface JamBassStep {
  active: boolean;
  accent: boolean;
  semitone: number;
  gate: number;
}

export interface JamBassPatternState {
  rootKey: JamBassRootKey;
  octave: number;
  kickEnabled: boolean;
  swingPct: number;
  steps: JamBassStep[];
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function normalizeRootKey(raw: unknown): JamBassRootKey {
  if (typeof raw === 'string') {
    const upper = raw.toUpperCase();
    const idx = JAMBASS_NOTES.indexOf(upper as JamBassRootKey);
    if (idx >= 0) {
      return JAMBASS_NOTES[idx];
    }
  }
  return 'F';
}

function encodeStepsToPayload(steps: JamBassStep[]): SequencerStep[] {
  return steps.slice(0, JAMBASS_STEP_COUNT).map((step) => ({
    gate: Boolean(step.active),
    active: Boolean(step.active),
    accent: Boolean(step.accent),
    semitone: clampInt(Number(step.semitone), JAMBASS_MIN_SEMITONE, JAMBASS_MAX_SEMITONE),
    gateLen: clampInt(Number(step.gate) * 100, JAMBASS_MIN_GATE_PCT, JAMBASS_MAX_GATE_PCT) / 100,
  }));
}

export function createJamBassPatternPayload(state: JamBassPatternState): PatternPayloadState {
  return {
    swingPct: clampInt(state.swingPct, 0, 100),
    patterns: {
      bass: encodeStepsToPayload(state.steps),
      meta: [
        {
          rootKey: normalizeRootKey(state.rootKey),
          octave: clampInt(Number(state.octave), JAMBASS_MIN_OCTAVE, JAMBASS_MAX_OCTAVE),
          kickEnabled: Boolean(state.kickEnabled),
        },
      ],
    },
  };
}

export function extractJamBassPatternState(payload: PatternPayloadState): JamBassPatternState {
  const meta = payload.patterns?.meta?.[0];
  const rawSteps = Array.isArray(payload.patterns?.bass) ? payload.patterns.bass : [];
  const rootKey = normalizeRootKey(meta?.rootKey);
  const rawOctave = meta?.octave !== undefined ? Number(meta.octave) : 1;
  const octave = Number.isFinite(rawOctave)
    ? clampInt(rawOctave, JAMBASS_MIN_OCTAVE, JAMBASS_MAX_OCTAVE)
    : 1;
  const kickEnabled = meta?.kickEnabled !== undefined ? Boolean(meta.kickEnabled) : true;
  const swingPct = clampInt(payload.swingPct, 0, 100);

  const steps: JamBassStep[] = [];
  for (let i = 0; i < JAMBASS_STEP_COUNT; i += 1) {
    const raw = rawSteps[i];
    const rawSemitone = raw?.semitone !== undefined ? Number(raw.semitone) : 0;
    const rawGateLen =
      raw?.gateLen !== undefined
        ? Number(raw.gateLen)
        : typeof raw?.gate === 'number'
          ? raw.gate
          : 0.72;
    steps.push({
      active: Boolean(raw?.active ?? raw?.gate),
      accent: Boolean(raw?.accent),
      semitone: Number.isFinite(rawSemitone)
        ? clampInt(rawSemitone, JAMBASS_MIN_SEMITONE, JAMBASS_MAX_SEMITONE)
        : 0,
      gate: Number.isFinite(rawGateLen)
        ? clampInt(rawGateLen * 100, JAMBASS_MIN_GATE_PCT, JAMBASS_MAX_GATE_PCT) / 100
        : 0.72,
    });
  }

  return { rootKey, octave, kickEnabled, swingPct, steps };
}

/**
 * Compact 36-byte binary codec for `jam-bass.full.v1`:
 * - Byte 0: magic `0xBA`
 * - Byte 1: format version `0x01`
 * - Byte 2: `swingPct` (`0..100`)
 * - Byte 3: `(rootKeyIdx & 0x0F) | (((octave - 1) & 0x03) << 4) | (kickEnabled ? 0x40 : 0)`
 *   (reserved bit `0x80` must be 0; `rootKeyIdx` `0..11`; `octave - 1` `0..2`)
 * - Bytes 4..35 (16 steps × 2 bytes):
 *   - byte 0: `(semitone & 0x0F) | (active ? 0x10 : 0) | (accent ? 0x20 : 0)`
 *     (reserved bits `0xC0` must be 0; `semitone` `0..12`)
 *   - byte 1: `gatePct` (`10..100`)
 */
export function encodeJamBassPattern(payload: PatternPayloadState): Uint8Array {
  const state = extractJamBassPatternState(payload);
  const out = new Uint8Array(JAMBASS_PAYLOAD_BYTES);

  const rootKeyIdx = JAMBASS_NOTES.indexOf(state.rootKey);
  const octaveOffset = clampInt(state.octave, JAMBASS_MIN_OCTAVE, JAMBASS_MAX_OCTAVE) - 1;

  out[0] = HEADER_MAGIC;
  out[1] = HEADER_VERSION;
  out[2] = clampInt(state.swingPct, 0, 100);
  out[3] =
    ((rootKeyIdx >= 0 ? rootKeyIdx : 5) & META_KEY_MASK) |
    ((octaveOffset & META_OCTAVE_MASK) << META_OCTAVE_SHIFT) |
    (state.kickEnabled ? META_KICK_BIT : 0);

  for (let i = 0; i < JAMBASS_STEP_COUNT; i += 1) {
    const step = state.steps[i];
    const semitone = clampInt(step.semitone, JAMBASS_MIN_SEMITONE, JAMBASS_MAX_SEMITONE);
    const gatePct = clampInt(step.gate * 100, JAMBASS_MIN_GATE_PCT, JAMBASS_MAX_GATE_PCT);
    let flags = semitone & STEP_SEMITONE_MASK;
    if (step.active) flags |= STEP_ACTIVE_BIT;
    if (step.accent) flags |= STEP_ACCENT_BIT;

    const offset = HEADER_BYTES + i * BYTES_PER_STEP;
    out[offset] = flags;
    out[offset + 1] = gatePct;
  }

  return out;
}

export function decodeJamBassPattern(
  bytes: Uint8Array,
  schemaVersion?: string,
): PatternPayloadState | null {
  if (schemaVersion !== undefined && schemaVersion !== JAMBASS_SCHEMA_VERSION) {
    return null;
  }
  if (!(bytes instanceof Uint8Array) || bytes.length !== JAMBASS_PAYLOAD_BYTES) {
    return null;
  }
  if (bytes[0] !== HEADER_MAGIC || bytes[1] !== HEADER_VERSION) {
    return null;
  }

  const swingPct = bytes[2];
  if (swingPct > 100) {
    return null;
  }

  const metaByte = bytes[3];
  if ((metaByte & META_RESERVED_MASK) !== 0) {
    return null;
  }
  const rootKeyIdx = metaByte & META_KEY_MASK;
  const octaveOffset = (metaByte >> META_OCTAVE_SHIFT) & META_OCTAVE_MASK;
  if (rootKeyIdx >= JAMBASS_NOTES.length || octaveOffset > JAMBASS_MAX_OCTAVE - JAMBASS_MIN_OCTAVE) {
    return null;
  }
  const rootKey = JAMBASS_NOTES[rootKeyIdx];
  const octave = octaveOffset + JAMBASS_MIN_OCTAVE;
  const kickEnabled = (metaByte & META_KICK_BIT) !== 0;

  const steps: JamBassStep[] = [];
  for (let i = 0; i < JAMBASS_STEP_COUNT; i += 1) {
    const offset = HEADER_BYTES + i * BYTES_PER_STEP;
    const stepByte = bytes[offset];
    const gatePct = bytes[offset + 1];

    if ((stepByte & STEP_RESERVED_MASK) !== 0) {
      return null;
    }
    const semitone = stepByte & STEP_SEMITONE_MASK;
    if (semitone > JAMBASS_MAX_SEMITONE) {
      return null;
    }
    if (gatePct < JAMBASS_MIN_GATE_PCT || gatePct > JAMBASS_MAX_GATE_PCT) {
      return null;
    }

    steps.push({
      active: (stepByte & STEP_ACTIVE_BIT) !== 0,
      accent: (stepByte & STEP_ACCENT_BIT) !== 0,
      semitone,
      gate: gatePct / 100,
    });
  }

  return {
    swingPct,
    patterns: {
      bass: encodeStepsToPayload(steps),
      meta: [{ rootKey, octave, kickEnabled }],
    },
  };
}

export const jamBassPatternCodec: PatternCodec = {
  schemaVersion: JAMBASS_SCHEMA_VERSION,
  encode: encodeJamBassPattern,
  decode: decodeJamBassPattern,
};
