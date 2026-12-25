import type {
  InstrumentPatterns,
  PatternCodec,
  PatternPayloadState,
  SequencerStep,
} from '../shared/types.ts';
import {
  MAX_STEPS,
  TRACK_META,
  TRACK_SHORTS,
  VOICE_RECIPE_NAMES,
  type JamBreakzRecipeName,
  type JamBreakzTrack,
  type JamBreakzTrackShort,
} from './constants.ts';

export const JAMBREAKZ_SCHEMA_VERSION = 'jam-breakz.full.v1';
export const JAMBREAKZ_FORMAT_VERSION = 0x01;
export const JAMBREAKZ_TRACK_COUNT = 6;
export const JAMBREAKZ_STEPS = MAX_STEPS;

/** Canonical MIDI note numbers for JamBREAKZ's 6 drum tracks. */
export const DRUM_TO_MIDI_NOTE: Record<JamBreakzTrackShort, number> = {
  BD: 36,
  SD: 38,
  GH: 40,
  CH: 42,
  OH: 46,
  PC: 48,
};

/** Reverse lookup from MIDI note number to JamBREAKZ track short name. */
export const MIDI_NOTE_TO_DRUM: Record<number, JamBreakzTrackShort> = {
  36: 'BD',
  38: 'SD',
  40: 'GH',
  42: 'CH',
  46: 'OH',
  48: 'PC',
};

export function trackShortToIndex(short: JamBreakzTrackShort): number {
  return TRACK_SHORTS.indexOf(short);
}

export function trackIndexToMidiNote(index: number): number | null {
  const short = TRACK_SHORTS[index];
  return short ? DRUM_TO_MIDI_NOTE[short] : null;
}

export function midiNoteToTrackIndex(note: number): number | null {
  if (!Number.isInteger(note)) return null;
  const short = MIDI_NOTE_TO_DRUM[note];
  if (!short) return null;
  const idx = TRACK_SHORTS.indexOf(short);
  return idx >= 0 ? idx : null;
}

/**
 * Binary wire layout (`494` bytes total):
 * - Header (`2` bytes):
 *   - Byte `0`: format version (`0x01`)
 *   - Byte `1`: `swingPct` integer (`0..100`)
 * - 6 tracks (`TRACK_SHORTS` order: `BD`, `SD`, `GH`, `CH`, `OH`, `PC`) × `82` bytes:
 *   - Track byte `0`: `(length - 1)` in bits `0..3` (`1..16`), bit `4` = `muted`, bit `5` = `solo`, bits `6..7` reserved (`0`)
 *   - Track byte `1`: `recipeIdx` (`0..11` indexing `VOICE_RECIPE_NAMES`)
 *   - 16 P-Lock steps × `5` bytes:
 *     - Step byte `0`: bit `0` = `active`, bit `1` = `reverse`, bits `2..3` = `ratchet - 1` (`1..4`), bits `4..7` reserved (`0`)
 *     - Step byte `1`: `velocityPct` (`0..100`, where `velocity = velocityPct / 100`)
 *     - Step byte `2`: `pitch + 12` (`0..24` => `-12..+12` semitones)
 *     - Step byte `3`: `prob` (`10..100` %)
 *     - Step byte `4`: `micro + 35` (`0..70` => `-35..+35` ms)
 */
export const JAMBREAKZ_HEADER_BYTES = 2;
export const JAMBREAKZ_TRACK_HEADER_BYTES = 2;
export const JAMBREAKZ_BYTES_PER_STEP = 5;
export const JAMBREAKZ_BYTES_PER_TRACK =
  JAMBREAKZ_TRACK_HEADER_BYTES + JAMBREAKZ_STEPS * JAMBREAKZ_BYTES_PER_STEP; // 82
export const JAMBREAKZ_PAYLOAD_BYTE_LENGTH =
  JAMBREAKZ_HEADER_BYTES + JAMBREAKZ_TRACK_COUNT * JAMBREAKZ_BYTES_PER_TRACK; // 494

const TRACK_FLAG_MUTED = 0x10;
const TRACK_FLAG_SOLO = 0x20;
const TRACK_RESERVED_MASK = 0xc0;

const STEP_FLAG_ACTIVE = 0x01;
const STEP_FLAG_REVERSE = 0x02;
const STEP_RATCHET_SHIFT = 2;
const STEP_RATCHET_MASK = 0x0c;
const STEP_RESERVED_MASK = 0xf0;

export interface JamBreakzTrackMetaPayload {
  length: number;
  muted: boolean;
  solo: boolean;
  recipe: JamBreakzRecipeName;
}

export interface JamBreakzEncodedStep extends SequencerStep {
  gate: boolean;
  active: boolean;
  velocity: number;
  ratchet: number;
  pitch: number;
  prob: number;
  micro: number;
  reverse: boolean;
}

export interface JamBreakzPatternPayloadState extends PatternPayloadState {
  trackMeta?: Partial<Record<JamBreakzTrackShort, Partial<JamBreakzTrackMetaPayload>>>;
}

export interface DecodedJamBreakzPatternPayloadState extends PatternPayloadState {
  patterns: Record<JamBreakzTrackShort, JamBreakzEncodedStep[]>;
  trackMeta: Record<JamBreakzTrackShort, JamBreakzTrackMetaPayload>;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function clampFloat(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function isRecipeName(value: unknown): value is JamBreakzRecipeName {
  return (
    typeof value === 'string' &&
    (VOICE_RECIPE_NAMES as readonly string[]).includes(value)
  );
}

/** Build a `JamBreakzPatternPayloadState` snapshot from live app tracks and swing percentage. */
export function buildJamBreakzPatternState(
  tracks: readonly JamBreakzTrack[],
  swingPct: number,
): JamBreakzPatternPayloadState {
  const patterns: InstrumentPatterns = {};
  const trackMeta: Partial<Record<JamBreakzTrackShort, JamBreakzTrackMetaPayload>> = {};

  for (let t = 0; t < JAMBREAKZ_TRACK_COUNT; t++) {
    const short = TRACK_SHORTS[t];
    const tr = tracks[t];
    if (!tr) continue;

    patterns[short] = tr.steps.slice(0, JAMBREAKZ_STEPS).map((st) => ({
      gate: Boolean(st.active),
      active: Boolean(st.active),
      velocity: st.velocity,
      ratchet: st.ratchet,
      pitch: st.pitch,
      prob: st.prob,
      micro: st.micro,
      reverse: Boolean(st.reverse),
    }));

    trackMeta[short] = {
      length: tr.length,
      muted: Boolean(tr.muted),
      solo: Boolean(tr.solo),
      recipe: isRecipeName(tr.recipe) ? tr.recipe : TRACK_META[t].recipe,
    };
  }

  return { patterns, swingPct, trackMeta };
}

export function encodeJamBreakzPattern(state: PatternPayloadState): Uint8Array {
  const extState = state as JamBreakzPatternPayloadState;
  const bytes = new Uint8Array(JAMBREAKZ_PAYLOAD_BYTE_LENGTH);
  bytes[0] = JAMBREAKZ_FORMAT_VERSION;
  bytes[1] = clampInt(state.swingPct, 0, 100, 0);

  for (let t = 0; t < JAMBREAKZ_TRACK_COUNT; t++) {
    const short = TRACK_SHORTS[t];
    const defaultRecipe = TRACK_META[t].recipe;
    const meta = extState.trackMeta?.[short];

    const length = clampInt(meta?.length, 1, JAMBREAKZ_STEPS, JAMBREAKZ_STEPS);
    const muted = Boolean(meta?.muted);
    const solo = Boolean(meta?.solo);
    const recipe: JamBreakzRecipeName = isRecipeName(meta?.recipe) ? meta.recipe : defaultRecipe;
    const recipeIdx = VOICE_RECIPE_NAMES.indexOf(recipe);

    const trackOffset = JAMBREAKZ_HEADER_BYTES + t * JAMBREAKZ_BYTES_PER_TRACK;
    bytes[trackOffset] =
      ((length - 1) & 0x0f) |
      (muted ? TRACK_FLAG_MUTED : 0) |
      (solo ? TRACK_FLAG_SOLO : 0);
    bytes[trackOffset + 1] = recipeIdx >= 0 ? recipeIdx : 0;

    const steps = Array.isArray(state.patterns?.[short]) ? state.patterns[short] : [];
    for (let s = 0; s < JAMBREAKZ_STEPS; s++) {
      const step = steps[s];
      const active = Boolean(step?.active ?? step?.gate);
      const reverse = Boolean(step?.reverse);
      const ratchet = clampInt(step?.ratchet, 1, 4, 1);
      const velocity = clampFloat(step?.velocity, 0, 1, 0.9);
      const velocityPct = clampInt(velocity * 100, 0, 100, 90);
      const pitch = clampInt(step?.pitch, -12, 12, 0);
      const prob = clampInt(step?.prob, 10, 100, 100);
      const micro = clampInt(step?.micro, -35, 35, 0);

      const stepOffset = trackOffset + JAMBREAKZ_TRACK_HEADER_BYTES + s * JAMBREAKZ_BYTES_PER_STEP;
      bytes[stepOffset] =
        (active ? STEP_FLAG_ACTIVE : 0) |
        (reverse ? STEP_FLAG_REVERSE : 0) |
        (((ratchet - 1) & 0x03) << STEP_RATCHET_SHIFT);
      bytes[stepOffset + 1] = velocityPct;
      bytes[stepOffset + 2] = pitch + 12;
      bytes[stepOffset + 3] = prob;
      bytes[stepOffset + 4] = micro + 35;
    }
  }

  return bytes;
}

export function decodeJamBreakzPattern(
  bytes: Uint8Array,
  schemaVersion?: string,
): DecodedJamBreakzPatternPayloadState | null {
  if (schemaVersion !== undefined && schemaVersion !== JAMBREAKZ_SCHEMA_VERSION) {
    return null;
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== JAMBREAKZ_PAYLOAD_BYTE_LENGTH) {
    return null;
  }
  if (bytes[0] !== JAMBREAKZ_FORMAT_VERSION) {
    return null;
  }
  const swingPct = bytes[1];
  if (swingPct > 100) {
    return null;
  }

  const patterns = {} as Record<JamBreakzTrackShort, JamBreakzEncodedStep[]>;
  const trackMeta = {} as Record<JamBreakzTrackShort, JamBreakzTrackMetaPayload>;

  for (let t = 0; t < JAMBREAKZ_TRACK_COUNT; t++) {
    const short = TRACK_SHORTS[t];
    const trackOffset = JAMBREAKZ_HEADER_BYTES + t * JAMBREAKZ_BYTES_PER_TRACK;
    const trackByte0 = bytes[trackOffset];
    const recipeIdx = bytes[trackOffset + 1];

    if ((trackByte0 & TRACK_RESERVED_MASK) !== 0) {
      return null;
    }
    if (recipeIdx >= VOICE_RECIPE_NAMES.length) {
      return null;
    }

    const length = (trackByte0 & 0x0f) + 1;
    const muted = (trackByte0 & TRACK_FLAG_MUTED) !== 0;
    const solo = (trackByte0 & TRACK_FLAG_SOLO) !== 0;
    const recipe = VOICE_RECIPE_NAMES[recipeIdx];

    trackMeta[short] = { length, muted, solo, recipe };

    const steps: JamBreakzEncodedStep[] = [];
    for (let s = 0; s < JAMBREAKZ_STEPS; s++) {
      const stepOffset = trackOffset + JAMBREAKZ_TRACK_HEADER_BYTES + s * JAMBREAKZ_BYTES_PER_STEP;
      const flags = bytes[stepOffset];
      const velocityPct = bytes[stepOffset + 1];
      const pitchBiased = bytes[stepOffset + 2];
      const prob = bytes[stepOffset + 3];
      const microBiased = bytes[stepOffset + 4];

      if ((flags & STEP_RESERVED_MASK) !== 0) {
        return null;
      }
      if (velocityPct > 100) {
        return null;
      }
      if (pitchBiased > 24) {
        return null;
      }
      if (prob < 10 || prob > 100) {
        return null;
      }
      if (microBiased > 70) {
        return null;
      }

      const active = (flags & STEP_FLAG_ACTIVE) !== 0;
      const reverse = (flags & STEP_FLAG_REVERSE) !== 0;
      const ratchet = ((flags & STEP_RATCHET_MASK) >> STEP_RATCHET_SHIFT) + 1;

      steps.push({
        gate: active,
        active,
        velocity: velocityPct / 100,
        ratchet,
        pitch: pitchBiased - 12,
        prob,
        micro: microBiased - 35,
        reverse,
      });
    }
    patterns[short] = steps;
  }

  return { patterns, swingPct, trackMeta };
}

export const jambreakzPatternCodec: PatternCodec = {
  schemaVersion: JAMBREAKZ_SCHEMA_VERSION,
  encode: encodeJamBreakzPattern,
  decode: decodeJamBreakzPattern,
};
