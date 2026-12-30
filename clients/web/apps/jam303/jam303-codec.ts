import type { PatternCodec, PatternPayloadState, SequencerStep } from '../shared/types.ts';

export const JAM303_SCHEMA_VERSION = 'jam303.full.v1';
export const JAM303_NOTES = [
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

export const JAM303_STEPS = 16;
const HEADER_MAGIC = 0x33;
const HEADER_VERSION = 0x01;
const HEADER_BYTES = 3;
const BYTES_PER_STEP = 2;
export const JAM303_PAYLOAD_BYTE_LENGTH = HEADER_BYTES + JAM303_STEPS * BYTES_PER_STEP; // 35 bytes

const FLAG_GATE = 0x01;
const FLAG_ACCENT = 0x02;
const FLAG_SLIDE = 0x04;
const VALID_FLAGS_MASK = FLAG_GATE | FLAG_ACCENT | FLAG_SLIDE;

const MIN_OCTAVE = 0;
const MAX_OCTAVE = 7;

export interface Jam303Step extends SequencerStep {
  note: string;
  octave: number;
  gate: boolean;
  accent: boolean;
  slide: boolean;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Compact 35-byte binary codec for `jam303.full.v1`:
 * - Byte 0: magic `0x33`
 * - Byte 1: format version `0x01`
 * - Byte 2: `swingPct` (`0..100`)
 * - Bytes 3..34 (16 steps × 2 bytes):
 *   - byte 0: `(noteIndex & 0x0f) | ((octave & 0x07) << 4)`
 *   - byte 1: bit 0 = gate, bit 1 = accent, bit 2 = slide
 */
export const jam303PatternCodec: PatternCodec = {
  schemaVersion: JAM303_SCHEMA_VERSION,

  encode(state: PatternPayloadState): Uint8Array {
    const out = new Uint8Array(JAM303_PAYLOAD_BYTE_LENGTH);
    out[0] = HEADER_MAGIC;
    out[1] = HEADER_VERSION;
    out[2] = clampInt(state.swingPct, 0, 100);

    const steps = Array.isArray(state.patterns?.tb303) ? state.patterns.tb303 : [];
    for (let i = 0; i < JAM303_STEPS; i++) {
      const step = steps[i];
      const rawNote = typeof step?.note === 'string' ? step.note.toUpperCase() : 'C';
      const noteIdx = JAM303_NOTES.indexOf(rawNote as (typeof JAM303_NOTES)[number]);
      const safeNoteIdx = noteIdx >= 0 ? noteIdx : 0;

      const rawOctave =
        step?.octave !== undefined ? Number(step.octave) : 2;
      const safeOctave = Number.isFinite(rawOctave)
        ? clampInt(rawOctave, MIN_OCTAVE, MAX_OCTAVE)
        : 2;

      let flags = 0;
      if (step?.gate) flags |= FLAG_GATE;
      if (step?.accent) flags |= FLAG_ACCENT;
      if (step?.slide) flags |= FLAG_SLIDE;

      const offset = HEADER_BYTES + i * BYTES_PER_STEP;
      out[offset] = (safeNoteIdx & 0x0f) | ((safeOctave & 0x07) << 4);
      out[offset + 1] = flags;
    }

    return out;
  },

  decode(bytes: Uint8Array, schemaVersion?: string): PatternPayloadState | null {
    if (schemaVersion !== undefined && schemaVersion !== JAM303_SCHEMA_VERSION) {
      return null;
    }
    if (!(bytes instanceof Uint8Array) || bytes.length !== JAM303_PAYLOAD_BYTE_LENGTH) {
      return null;
    }
    if (bytes[0] !== HEADER_MAGIC || bytes[1] !== HEADER_VERSION) {
      return null;
    }

    const rawSwing = bytes[2];
    const swingPct = clampInt(rawSwing, 0, 100);
    const steps: Jam303Step[] = [];

    for (let i = 0; i < JAM303_STEPS; i++) {
      const offset = HEADER_BYTES + i * BYTES_PER_STEP;
      const pitchByte = bytes[offset];
      const flagsByte = bytes[offset + 1];

      // Reject reserved high bit in pitchByte or unknown bits in flagsByte.
      if ((pitchByte & 0x80) !== 0 || (flagsByte & ~VALID_FLAGS_MASK) !== 0) {
        return null;
      }

      const noteIdx = pitchByte & 0x0f;
      const octave = (pitchByte >> 4) & 0x07;
      if (noteIdx >= JAM303_NOTES.length || octave > MAX_OCTAVE) {
        return null;
      }

      steps.push({
        note: JAM303_NOTES[noteIdx],
        octave,
        gate: (flagsByte & FLAG_GATE) !== 0,
        accent: (flagsByte & FLAG_ACCENT) !== 0,
        slide: (flagsByte & FLAG_SLIDE) !== 0,
      });
    }

    return {
      patterns: { tb303: steps },
      swingPct,
    };
  },
};

/**
 * Convert a MIDI note number (`0..127`) to a Tone.js note name (e.g. `36 -> "C2"`, `60 -> "C4"`).
 */
export function midiNoteToName(midiNote: number): string {
  const clamped = clampInt(midiNote, 0, 127);
  const noteName = JAM303_NOTES[clamped % 12];
  const octave = Math.floor(clamped / 12) - 1;
  return `${noteName}${octave}`;
}

/**
 * Convert a Tone.js note name (e.g. `"C2"`, `"F#3"`) or MIDI number to a MIDI note (`0..127`).
 */
export function noteNameToMidi(note: string | number): number | null {
  if (typeof note === 'number') {
    return Number.isInteger(note) && note >= 0 && note <= 127 ? note : null;
  }
  const match = /^([A-Ga-g])(#?)(-?\d+)$/.exec(note.trim());
  if (!match) return null;
  const pitchName = `${match[1].toUpperCase()}${match[2]}`;
  const noteIdx = JAM303_NOTES.indexOf(pitchName as (typeof JAM303_NOTES)[number]);
  if (noteIdx < 0) return null;
  const octave = Number(match[3]);
  const midi = (octave + 1) * 12 + noteIdx;
  return midi >= 0 && midi <= 127 ? midi : null;
}
