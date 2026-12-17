/**
 * Pure binary pattern codec, app profiles, & beat-to-step helpers for the JamConnect browser demo.
 * - `jam303.pattern.v1` / `jam909.pattern.v1`: compact 48-byte binary payloads
 *   (16 steps x 3 bytes: [active, midiNote, velocity]).
 * - `jam-fm.pattern.v1`: 52-byte binary payload (48-byte step grid + 4-byte FM patch
 *   [fmIndex, fmRatio, attack, decay], each 0..127).
 */

export const PATTERN_STEPS = 16;
export const BYTES_PER_STEP = 3;
export const PATTERN_BYTE_LENGTH = PATTERN_STEPS * BYTES_PER_STEP;
export const FM_PATCH_BYTE_LENGTH = 4;
export const FM_PATTERN_BYTE_LENGTH = PATTERN_BYTE_LENGTH + FM_PATCH_BYTE_LENGTH;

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

export const DRUM_CC_SPECS = [
  { cc: 74, name: 'Tone', min: 0, max: 127, is_14bit: false },
  { cc: 71, name: 'Punch', min: 0, max: 127, is_14bit: false },
  { cc: 75, name: 'Decay', min: 0, max: 127, is_14bit: false },
];

export const FM_CC_SPECS = [
  { cc: 74, name: 'FM Index', min: 0, max: 127, is_14bit: false },
  { cc: 71, name: 'Harmonic Ratio', min: 0, max: 127, is_14bit: false },
  { cc: 75, name: 'Decay', min: 0, max: 127, is_14bit: false },
  { cc: 73, name: 'Attack', min: 0, max: 127, is_14bit: false },
  { cc: 76, name: 'Mod Detune', min: 0, max: 16383, is_14bit: true },
];

export const DEFAULT_FM_PATCH = {
  fmIndex: 57,
  fmRatio: 44,
  attack: 10,
  decay: 64,
};

export const APP_PROFILES = {
  jam303: {
    appType: 'jam303',
    label: 'Acid 303 Bass',
    mode: 'instrument',
    patternSchema: 'jam303.pattern.v1',
    supportedCc: DEMO_CC_SPECS,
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
    mode: 'instrument',
    patternSchema: 'jam909.pattern.v1',
    supportedCc: DRUM_CC_SPECS,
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
  'jam-fm': {
    appType: 'jam-fm',
    label: 'FM Synth (2-Op)',
    mode: 'instrument',
    patternSchema: 'jam-fm.pattern.v1',
    supportedCc: FM_CC_SPECS,
    defaultSteps: [
      { active: true, note: 60, velocity: 112 },
      { active: false, note: 63, velocity: 90 },
      { active: true, note: 67, velocity: 102 },
      { active: true, note: 70, velocity: 96 },
      { active: false, note: 60, velocity: 90 },
      { active: true, note: 72, velocity: 110 },
      { active: false, note: 67, velocity: 85 },
      { active: true, note: 63, velocity: 98 },
      { active: true, note: 65, velocity: 114 },
      { active: false, note: 67, velocity: 85 },
      { active: true, note: 70, velocity: 104 },
      { active: false, note: 72, velocity: 90 },
      { active: true, note: 67, velocity: 108 },
      { active: true, note: 63, velocity: 94 },
      { active: true, note: 62, velocity: 100 },
      { active: false, note: 60, velocity: 85 },
    ],
  },
  controller: {
    appType: 'controller',
    label: 'Remote CC Controller',
    mode: 'controller',
    patternSchema: null,
    supportedCc: [],
    defaultSteps: [],
  },
  visualizer: {
    appType: 'visualizer',
    label: 'Music Visualizer',
    mode: 'visualizer',
    patternSchema: null,
    supportedCc: [],
    defaultSteps: [],
  },
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function clamp7Bit(value, fallback = 0) {
  const num = Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.min(127, Math.round(num)));
}

export function midiNoteToFreq(note) {
  return 440 * 2 ** ((note - 69) / 12);
}

export function midiNoteName(note) {
  const clamped = clamp7Bit(note, 0);
  const octave = Math.floor(clamped / 12) - 1;
  return `${NOTE_NAMES[clamped % 12]}${octave}`;
}

export function encodePatternBytes(steps) {
  const out = new Uint8Array(PATTERN_BYTE_LENGTH);
  for (let i = 0; i < PATTERN_STEPS; i += 1) {
    const step = steps[i] ?? { active: false, note: 36, velocity: 100 };
    const offset = i * BYTES_PER_STEP;
    out[offset] = step.active ? 1 : 0;
    out[offset + 1] = clamp7Bit(step.note, 36);
    out[offset + 2] = clamp7Bit(step.velocity, 100);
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
 * Encode a `jam-fm.pattern.v1` payload (48-byte step grid + 4-byte FM timbre header).
 */
export function encodeFmPatternBytes(steps, fmPatch = DEFAULT_FM_PATCH) {
  const out = new Uint8Array(FM_PATTERN_BYTE_LENGTH);
  out.set(encodePatternBytes(steps), 0);
  out[PATTERN_BYTE_LENGTH] = clamp7Bit(fmPatch?.fmIndex, DEFAULT_FM_PATCH.fmIndex);
  out[PATTERN_BYTE_LENGTH + 1] = clamp7Bit(fmPatch?.fmRatio, DEFAULT_FM_PATCH.fmRatio);
  out[PATTERN_BYTE_LENGTH + 2] = clamp7Bit(fmPatch?.attack, DEFAULT_FM_PATCH.attack);
  out[PATTERN_BYTE_LENGTH + 3] = clamp7Bit(fmPatch?.decay, DEFAULT_FM_PATCH.decay);
  return out;
}

/**
 * Decode a `jam-fm.pattern.v1` payload into `{ steps, fmPatch }`.
 */
export function decodeFmPatternBytes(bytes) {
  if (!bytes || bytes.length < FM_PATTERN_BYTE_LENGTH) {
    return null;
  }
  const steps = decodePatternBytes(bytes);
  if (!steps) {
    return null;
  }
  return {
    steps,
    fmPatch: {
      fmIndex: bytes[PATTERN_BYTE_LENGTH] & 0x7f,
      fmRatio: bytes[PATTERN_BYTE_LENGTH + 1] & 0x7f,
      attack: bytes[PATTERN_BYTE_LENGTH + 2] & 0x7f,
      decay: bytes[PATTERN_BYTE_LENGTH + 3] & 0x7f,
    },
  };
}

/**
 * Encode pattern bytes matching the schema for a given profile key.
 */
export function encodePatternForProfile(profileKey, steps, fmPatch = DEFAULT_FM_PATCH) {
  if (profileKey === 'jam-fm') {
    return encodeFmPatternBytes(steps, fmPatch);
  }
  return encodePatternBytes(steps);
}

/**
 * Decode incoming pattern bytes according to `schemaVersion`.
 */
export function decodePatternForSchema(schemaVersion, bytes) {
  if (schemaVersion === 'jam-fm.pattern.v1') {
    return decodeFmPatternBytes(bytes);
  }
  const steps = decodePatternBytes(bytes);
  return steps ? { steps, fmPatch: null } : null;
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
