import type { PatternCodec, PatternPayloadState, SequencerStep } from '../shared/types.ts';

export const JAMFM_NOTES = [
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

export const JAMFM_DURATIONS = ['32n', '16n', '16n.', '8n', '8n.', '4n', '2n'] as const;

export type JamFMNoteName = (typeof JAMFM_NOTES)[number];
export type JamFMDuration = (typeof JAMFM_DURATIONS)[number];

export interface JamFMStep extends SequencerStep {
  note: string;
  octave: number;
  gate: boolean;
  velocity?: number;
  duration?: string;
  accent?: boolean;
  slide?: boolean;
}

export const JAMFM_SCHEMA_VERSION = 'jam-fm.full.v1';
export const JAMFM_ACCEPTED_SCHEMA_VERSIONS = ['jamfm.full.v1'] as const;
export const JAMFM_STEP_COUNT = 16;

const HEADER_BYTES = 4;
const BYTES_PER_STEP = 3;
export const JAMFM_PAYLOAD_BYTES = HEADER_BYTES + JAMFM_STEP_COUNT * BYTES_PER_STEP; // 52 bytes

const MAGIC_0 = 0x4a; // 'J'
const MAGIC_1 = 0x46; // 'F'
const FORMAT_VERSION = 0x01;

const FLAG_GATE = 0x01;
const FLAG_ACCENT = 0x02;
const FLAG_SLIDE = 0x04;
const FLAG_RESERVED_MASK = 0x08;

const MIN_OCTAVE = 0;
const MAX_OCTAVE = 8;

const ACCEPTED_SCHEMAS = new Set<string>([
  JAMFM_SCHEMA_VERSION,
  ...JAMFM_ACCEPTED_SCHEMA_VERSIONS,
]);

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Convert a MIDI note number (`0..127`) to a note-octave string (e.g. `60 -> "C4"`).
 */
export function midiNoteToName(midiNote: number): string {
  const clamped = clampInt(midiNote, 0, 127);
  const noteName = JAMFM_NOTES[clamped % 12];
  const octave = Math.floor(clamped / 12) - 1;
  return `${noteName}${octave}`;
}

/**
 * Convert a note-octave string (e.g. `"C#3"`) to a MIDI note number (`0..127`), or `null` if invalid.
 */
export function noteNameToMidi(noteStr: string): number | null {
  const match = /^([A-G]#?)(-?\d+)$/.exec(noteStr.trim());
  if (!match) return null;
  const noteIdx = JAMFM_NOTES.indexOf(match[1] as JamFMNoteName);
  if (noteIdx < 0) return null;
  const octave = parseInt(match[2], 10);
  const midi = (octave + 1) * 12 + noteIdx;
  if (midi < 0 || midi > 127) return null;
  return midi;
}

/**
 * Encode a 16-step JamFM pattern (`note`, `octave`, `gate`, `duration`, `velocity`,
 * `accent`, `slide`) and `swingPct` into a compact 52-byte binary payload.
 *
 * Layout:
 * - Byte 0..1: magic `'J'`, `'F'` (`0x4a`, `0x46`)
 * - Byte 2: format version (`0x01`)
 * - Byte 3: `swingPct` (`0..100`)
 * - Bytes 4..51: 16 steps × 3 bytes:
 *   - `[0]`: `(noteIndex << 4) | (octave & 0x0f)`
 *   - `[1]`: `(flags << 4) | (durationIndex & 0x0f)` where flags = gate(1) | accent(2) | slide(4)
 *   - `[2]`: `velocity` quantized to `0..255` (`0.8 -> 204` exact)
 */
export function encodeJamFmPattern(state: PatternPayloadState): Uint8Array {
  const buf = new Uint8Array(JAMFM_PAYLOAD_BYTES);
  buf[0] = MAGIC_0;
  buf[1] = MAGIC_1;
  buf[2] = FORMAT_VERSION;
  buf[3] = clampInt(state.swingPct, 0, 100);

  const steps = state.patterns.fm ?? [];
  for (let i = 0; i < JAMFM_STEP_COUNT; i += 1) {
    const step = (steps[i] ?? {}) as Partial<JamFMStep>;
    const rawNoteIdx =
      typeof step.note === 'string' ? JAMFM_NOTES.indexOf(step.note as JamFMNoteName) : -1;
    const noteIdx = rawNoteIdx >= 0 ? rawNoteIdx : 0;

    const rawOctave =
      typeof step.octave === 'number'
        ? step.octave
        : typeof step.octave === 'string'
          ? parseInt(step.octave, 10)
          : 2;
    const octave = Number.isFinite(rawOctave) ? clampInt(rawOctave, MIN_OCTAVE, MAX_OCTAVE) : 2;

    const rawDurIdx =
      typeof step.duration === 'string'
        ? JAMFM_DURATIONS.indexOf(step.duration as JamFMDuration)
        : -1;
    const durationIdx = rawDurIdx >= 0 ? rawDurIdx : 1; // default '16n'

    const accent = Boolean(step.accent);
    const flags =
      (step.gate ? FLAG_GATE : 0) |
      (accent ? FLAG_ACCENT : 0) |
      (step.slide ? FLAG_SLIDE : 0);

    const rawVelocity =
      typeof step.velocity === 'number' && Number.isFinite(step.velocity)
        ? step.velocity
        : accent
          ? 1.0
          : 0.8;
    const velocityByte = clampInt(rawVelocity * 255, 0, 255);

    const offset = HEADER_BYTES + i * BYTES_PER_STEP;
    buf[offset] = (noteIdx << 4) | (octave & 0x0f);
    buf[offset + 1] = (flags << 4) | (durationIdx & 0x0f);
    buf[offset + 2] = velocityByte;
  }

  return buf;
}

/**
 * Decode a 52-byte `jam-fm.full.v1` (or legacy alias `jamfm.full.v1`) payload.
 * Returns `null` for malformed, wrong-length, or unknown-schema buffers.
 */
export function decodeJamFmPattern(
  bytes: Uint8Array,
  schemaVersion?: string,
): PatternPayloadState | null {
  if (schemaVersion !== undefined && !ACCEPTED_SCHEMAS.has(schemaVersion)) {
    return null;
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== JAMFM_PAYLOAD_BYTES) {
    return null;
  }
  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1 || bytes[2] !== FORMAT_VERSION) {
    return null;
  }
  const swingPct = bytes[3];
  if (swingPct > 100) {
    return null;
  }

  const steps: JamFMStep[] = [];
  for (let i = 0; i < JAMFM_STEP_COUNT; i += 1) {
    const offset = HEADER_BYTES + i * BYTES_PER_STEP;
    const b0 = bytes[offset];
    const b1 = bytes[offset + 1];
    const b2 = bytes[offset + 2];

    const noteIdx = (b0 >> 4) & 0x0f;
    const octave = b0 & 0x0f;
    const flags = (b1 >> 4) & 0x0f;
    const durationIdx = b1 & 0x0f;

    if (noteIdx >= JAMFM_NOTES.length) return null;
    if (octave > MAX_OCTAVE) return null;
    if ((flags & FLAG_RESERVED_MASK) !== 0) return null;
    if (durationIdx >= JAMFM_DURATIONS.length) return null;

    steps.push({
      note: JAMFM_NOTES[noteIdx],
      octave,
      gate: (flags & FLAG_GATE) !== 0,
      accent: (flags & FLAG_ACCENT) !== 0,
      slide: (flags & FLAG_SLIDE) !== 0,
      duration: JAMFM_DURATIONS[durationIdx],
      velocity: b2 / 255,
    });
  }

  return {
    patterns: { fm: steps },
    swingPct,
  };
}

export const jamFmPatternCodec: PatternCodec = {
  schemaVersion: JAMFM_SCHEMA_VERSION,
  acceptedSchemaVersions: [...JAMFM_ACCEPTED_SCHEMA_VERSIONS],
  encode: encodeJamFmPattern,
  decode: decodeJamFmPattern,
};
