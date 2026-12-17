/**
 * Pure binary pattern codec & beat-to-step helpers for the JamConnect browser demo.
 * Encodes 16-step patterns into compact 48-byte binary payloads (3 bytes per step:
 * [active, midiNote, velocity]) suitable for CBOR `PatternChange.payload`.
 */

export const PATTERN_STEPS = 16;
export const BYTES_PER_STEP = 3;
export const PATTERN_BYTE_LENGTH = PATTERN_STEPS * BYTES_PER_STEP;

export const DEMO_PERMISSIONS = {
  NONE: 0b0000_0000,
  CAN_TRANSPORT: 0b0000_0001,
  CAN_TEMPO: 0b0000_0010,
  CAN_SEND_CC: 0b0000_0100,
  CAN_SEND_NOTES: 0b0000_1000,
  CAN_SEND_PATTERN: 0b0001_0000,
  CAN_STREAM_AUDIO: 0b0010_0000,
  DEFAULT_GUEST: 0b0000_1100,
  ALL: 0b0011_1111,
};

export const DEMO_CC_SPECS = [
  { cc: 74, name: 'Cutoff', min: 0, max: 127, is_14bit: false },
  { cc: 71, name: 'Resonance', min: 0, max: 127, is_14bit: false },
  { cc: 75, name: 'Decay', min: 0, max: 127, is_14bit: false },
];

export const APP_PROFILES = {
  jam303: {
    appType: 'jam303',
    label: 'Acid 303 Bass',
    patternSchema: 'jam303.pattern.v1',
    defaultSteps: [
      { active: true, note: 36, velocity: 118 },
      { active: false, note: 36, velocity: 90 },
      { active: true, note: 36, velocity: 95 },
      { active: true, note: 48, velocity: 115 },
      { active: false, note: 36, velocity: 90 },
      { active: true, note: 39, velocity: 100 },
      { active: true, note: 43, velocity: 112 },
      { active: false, note: 36, velocity: 90 },
      { active: true, note: 36, velocity: 120 },
      { active: true, note: 46, velocity: 105 },
      { active: false, note: 36, velocity: 90 },
      { active: true, note: 48, velocity: 110 },
      { active: true, note: 43, velocity: 100 },
      { active: false, note: 39, velocity: 90 },
      { active: true, note: 39, velocity: 115 },
      { active: true, note: 41, velocity: 105 },
    ],
  },
  jam909: {
    appType: 'jam909',
    label: '909 Drum Machine',
    patternSchema: 'jam909.pattern.v1',
    defaultSteps: [
      { active: true, note: 36, velocity: 125 },
      { active: false, note: 42, velocity: 80 },
      { active: true, note: 42, velocity: 95 },
      { active: false, note: 42, velocity: 80 },
      { active: true, note: 38, velocity: 118 },
      { active: false, note: 42, velocity: 80 },
      { active: true, note: 42, velocity: 95 },
      { active: true, note: 42, velocity: 75 },
      { active: true, note: 36, velocity: 125 },
      { active: false, note: 42, velocity: 80 },
      { active: true, note: 42, velocity: 100 },
      { active: true, note: 36, velocity: 95 },
      { active: true, note: 39, velocity: 120 },
      { active: false, note: 42, velocity: 80 },
      { active: true, note: 42, velocity: 105 },
      { active: false, note: 42, velocity: 80 },
    ],
  },
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiNoteToFreq(note) {
  return 440 * 2 ** ((note - 69) / 12);
}

export function midiNoteName(note) {
  const clamped = Math.max(0, Math.min(127, Math.round(note)));
  const octave = Math.floor(clamped / 12) - 1;
  return `${NOTE_NAMES[clamped % 12]}${octave}`;
}

export function encodePatternBytes(steps) {
  const out = new Uint8Array(PATTERN_BYTE_LENGTH);
  for (let i = 0; i < PATTERN_STEPS; i += 1) {
    const step = steps[i] ?? { active: false, note: 36, velocity: 100 };
    const offset = i * BYTES_PER_STEP;
    out[offset] = step.active ? 1 : 0;
    out[offset + 1] = Math.max(0, Math.min(127, Math.round(step.note)));
    out[offset + 2] = Math.max(0, Math.min(127, Math.round(step.velocity)));
  }
  return out;
}

export function decodePatternBytes(bytes) {
  if (!bytes || bytes.length < PATTERN_BYTE_LENGTH) {
    return null;
  }
  const steps = [];
  for (let i = 0; i < PATTERN_STEPS; i += 1) {
    const offset = i * BYTES_PER_STEP;
    steps.push({
      active: bytes[offset] !== 0,
      note: bytes[offset + 1] & 0x7f,
      velocity: bytes[offset + 2] & 0x7f,
    });
  }
  return steps;
}

/**
 * Convert a continuous beat value into bar/beat/16th-step coordinates.
 */
export function beatToTransportPosition(beat, quantum = 4) {
  const safeQuantum = Math.max(1, Math.round(quantum));
  const safeBeat = Number.isFinite(beat) && beat >= 0 ? beat : 0;
  const totalStep = Math.floor(safeBeat * 4 + 1e-6);
  const stepsPerBar = safeQuantum * 4;
  const bar = Math.floor(totalStep / stepsPerBar) + 1;
  const stepInBar = totalStep % stepsPerBar;
  const beatInBar = Math.floor(stepInBar / 4) + 1;
  const sixteenthInBeat = (stepInBar % 4) + 1;
  return {
    totalStep,
    bar,
    beatInBar,
    sixteenthInBeat,
    stepIndex: totalStep % PATTERN_STEPS,
  };
}
