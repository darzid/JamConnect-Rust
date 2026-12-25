import type { InstrumentPatterns, PatternCodec, PatternPayloadState } from '../shared/types.ts';

export type DrumInstrumentName =
  | 'BD'
  | 'SD'
  | 'CP'
  | 'LT'
  | 'MT'
  | 'HT'
  | 'RS'
  | 'CH'
  | 'OH'
  | 'RC';

export const JAM909_STEPS = 16;

export const DRUM_TRACKS: readonly DrumInstrumentName[] = [
  'BD',
  'SD',
  'CP',
  'LT',
  'MT',
  'HT',
  'RS',
  'CH',
  'OH',
  'RC',
] as const;

/** Chromatic pad note names matching Jam909 UI (`data-pad-note`) and device `padNote`. */
export const DRUM_PAD_NOTE_NAMES: Record<DrumInstrumentName, string> = {
  BD: 'C2',
  SD: 'C#2',
  CP: 'D2',
  LT: 'D#2',
  MT: 'E2',
  HT: 'F2',
  RS: 'F#2',
  CH: 'G2',
  OH: 'G#2',
  RC: 'A2',
};

/** Canonical MIDI note numbers corresponding to `DRUM_PAD_NOTE_NAMES` (`C2` = 36 .. `A2` = 45). */
export const DRUM_TO_MIDI_NOTE: Record<DrumInstrumentName, number> = {
  BD: 36,
  SD: 37,
  CP: 38,
  LT: 39,
  MT: 40,
  HT: 41,
  RS: 42,
  CH: 43,
  OH: 44,
  RC: 45,
};

/** Reverse lookup from MIDI note number (`36..45`) to Jam909 drum track name. */
export const MIDI_NOTE_TO_DRUM: Record<number, DrumInstrumentName> = {
  36: 'BD',
  37: 'SD',
  38: 'CP',
  39: 'LT',
  40: 'MT',
  41: 'HT',
  42: 'RS',
  43: 'CH',
  44: 'OH',
  45: 'RC',
};

/** Reverse lookup from pad note name (`C2..A2`) to Jam909 drum track name. */
export const PAD_NOTE_NAME_TO_DRUM: Record<string, DrumInstrumentName> = {
  C2: 'BD',
  'C#2': 'SD',
  D2: 'CP',
  'D#2': 'LT',
  E2: 'MT',
  F2: 'HT',
  'F#2': 'RS',
  G2: 'CH',
  'G#2': 'OH',
  A2: 'RC',
};

export function isDrumInstrumentName(name: string): name is DrumInstrumentName {
  return Object.prototype.hasOwnProperty.call(DRUM_TO_MIDI_NOTE, name);
}

export function drumToMidiNote(drum: DrumInstrumentName): number {
  return DRUM_TO_MIDI_NOTE[drum];
}

export function midiNoteToDrum(note: number | string): DrumInstrumentName | null {
  if (typeof note === 'number') {
    if (!Number.isInteger(note)) return null;
    return MIDI_NOTE_TO_DRUM[note] ?? null;
  }
  const trimmed = note.trim();
  if (PAD_NOTE_NAME_TO_DRUM[trimmed]) {
    return PAD_NOTE_NAME_TO_DRUM[trimmed];
  }
  const parsed = Number(trimmed);
  if (Number.isInteger(parsed)) {
    return MIDI_NOTE_TO_DRUM[parsed] ?? null;
  }
  return null;
}

export function padNoteToMidiNote(padNote: string | number): number | null {
  if (typeof padNote === 'number') {
    return Number.isInteger(padNote) && padNote >= 0 && padNote <= 127 ? padNote : null;
  }
  const drum = midiNoteToDrum(padNote);
  return drum ? DRUM_TO_MIDI_NOTE[drum] : null;
}

export const JAM909_PATTERN_SCHEMA_VERSION = 'jam909.full.v1';
export const JAM909_PATTERN_FORMAT_VERSION = 0x01;
/**
 * Binary wire layout (`42` bytes total):
 * - Byte `0`: format version (`0x01`)
 * - Byte `1`: `swingPct` integer (`0..100`)
 * - Bytes `2..41`: 10 tracks (`DRUM_TRACKS`) × 4 bytes each:
 *   - 2 bytes LE uint16: `gate` bitmask (bit `0` = step 0 .. bit `15` = step 15)
 *   - 2 bytes LE uint16: `accent` bitmask (bit `0` = step 0 .. bit `15` = step 15)
 */
export const JAM909_PATTERN_HEADER_BYTES = 2;
export const JAM909_BYTES_PER_TRACK = 4;
export const JAM909_PATTERN_BYTE_LENGTH =
  JAM909_PATTERN_HEADER_BYTES + DRUM_TRACKS.length * JAM909_BYTES_PER_TRACK;

export function clampSwingPct(swingPct: number): number {
  if (!Number.isFinite(swingPct)) return 0;
  return Math.max(0, Math.min(100, Math.round(swingPct)));
}

export function encodeJam909Pattern(state: PatternPayloadState): Uint8Array {
  const bytes = new Uint8Array(JAM909_PATTERN_BYTE_LENGTH);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  bytes[0] = JAM909_PATTERN_FORMAT_VERSION;
  bytes[1] = clampSwingPct(state.swingPct);

  for (let t = 0; t < DRUM_TRACKS.length; t++) {
    const trackName = DRUM_TRACKS[t];
    const steps = state.patterns[trackName];
    let gateMask = 0;
    let accentMask = 0;
    if (Array.isArray(steps)) {
      for (let s = 0; s < JAM909_STEPS; s++) {
        const step = steps[s];
        if (!step) continue;
        if (step.gate) gateMask |= 1 << s;
        if (step.accent) accentMask |= 1 << s;
      }
    }
    const offset = JAM909_PATTERN_HEADER_BYTES + t * JAM909_BYTES_PER_TRACK;
    view.setUint16(offset, gateMask, true);
    view.setUint16(offset + 2, accentMask, true);
  }

  return bytes;
}

export function decodeJam909Pattern(
  bytes: Uint8Array,
  schemaVersion?: string,
): PatternPayloadState | null {
  if (schemaVersion !== undefined && schemaVersion !== JAM909_PATTERN_SCHEMA_VERSION) {
    return null;
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== JAM909_PATTERN_BYTE_LENGTH) {
    return null;
  }
  if (bytes[0] !== JAM909_PATTERN_FORMAT_VERSION) {
    return null;
  }
  const swingPct = bytes[1];
  if (swingPct > 100) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const patterns: InstrumentPatterns = {};

  for (let t = 0; t < DRUM_TRACKS.length; t++) {
    const trackName = DRUM_TRACKS[t];
    const offset = JAM909_PATTERN_HEADER_BYTES + t * JAM909_BYTES_PER_TRACK;
    const gateMask = view.getUint16(offset, true);
    const accentMask = view.getUint16(offset + 2, true);

    patterns[trackName] = Array.from({ length: JAM909_STEPS }, (_, s) => ({
      gate: (gateMask & (1 << s)) !== 0,
      accent: (accentMask & (1 << s)) !== 0,
    }));
  }

  return { patterns, swingPct };
}

export const jam909PatternCodec: PatternCodec = {
  schemaVersion: JAM909_PATTERN_SCHEMA_VERSION,
  encode: encodeJam909Pattern,
  decode: decodeJam909Pattern,
};
