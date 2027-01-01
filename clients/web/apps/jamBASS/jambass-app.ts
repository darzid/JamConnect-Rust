import {
  JamSessionBridge,
  createMasterAudioTap,
  type JamSessionPermissions,
  type MasterAudioTap,
} from '../shared/jam-session-bridge.ts';
import type { SavedAppSnapshot } from '../shared/sdk.ts';
import { bindBpmTextInput, syncBpmTextInput } from '../shared/tempo-controls.ts';
import type { PatternPayloadState, RemoteMidiNoteInput } from '../shared/types.ts';
import {
  DynamicEQBand,
  EQ_BAND_COLORS,
  MAX_DB as EQ_MAX_DB,
  MAX_FREQ as EQ_MAX_FREQ,
  MIN_DB as EQ_MIN_DB,
  MIN_FREQ as EQ_MIN_FREQ,
  type DynamicEQBandConfig,
  type DynamicEQBandSource,
  type DynamicEQBandType,
  type JamBassFilterNode,
  type JamBassGainNode,
  type JamBassNumericParam,
} from './DynamicEQBand.ts';
import {
  JAMBASS_MAX_OCTAVE,
  JAMBASS_MIN_OCTAVE,
  JAMBASS_NOTES,
  createJamBassPatternPayload,
  extractJamBassPatternState,
  jamBassPatternCodec,
  type JamBassRootKey,
  type JamBassStep,
} from './jambass-codec.ts';
import { jamBassParameters } from './jambass-params.ts';

// ---------------------------------------------------------------------------
// App-local Tone.js interfaces (prefixed with JamBass to avoid global merges)
// ---------------------------------------------------------------------------

interface JamBassOscNode extends ToneAudioNodeLike {
  type: string;
  frequency: JamBassNumericParam;
  phase: number;
  spread?: number;
  state?: string;
  start(time?: number | string): this;
  stop(time?: number | string): this;
  dispose?(): void;
}

interface JamBassEnvNode extends ToneAudioNodeLike {
  attack: number;
  decay: number;
  sustain: number;
  release: number;
  baseFrequency?: number;
  octaves?: number;
  triggerAttackRelease(duration: string | number, time?: number, velocity?: number): this;
  triggerAttack?(time?: number, velocity?: number): this;
  triggerRelease?(time?: number): this;
}

interface JamBassDistortionNode extends ToneAudioNodeLike {
  distortion: number;
}

interface JamBassDelayNode extends ToneAudioNodeLike {
  delayTime: JamBassNumericParam;
}

interface JamBassVolumeNode extends ToneAudioNodeLike {
  volume: JamBassNumericParam;
}

interface JamBassMembraneSynthNode extends ToneAudioNodeLike {
  pitchDecay: number;
  triggerAttackRelease(
    note: string | number,
    duration: string | number,
    time?: number,
    velocity?: number,
  ): this;
}

interface JamBassNoiseSynthNode extends ToneAudioNodeLike {
  triggerAttackRelease(duration: string | number, time?: number, velocity?: number): this;
}

interface JamBassOfflineBuffer {
  get(): AudioBuffer;
}

interface JamBassToneCtors {
  Filter: new (options?: Record<string, unknown>) => JamBassFilterNode;
  MembraneSynth: new (options?: Record<string, unknown>) => JamBassMembraneSynthNode;
  NoiseSynth: new (options?: Record<string, unknown>) => JamBassNoiseSynthNode;
  Distortion: new (options?: Record<string, unknown>) => JamBassDistortionNode;
  Offline: (
    callback: (context: { transport: ToneTransportGlobal }) => void | Promise<void>,
    duration: number,
    channels?: number,
    sampleRate?: number,
  ) => Promise<JamBassOfflineBuffer>;
}

function getToneCtors(): JamBassToneCtors {
  return Tone as unknown as JamBassToneCtors;
}

// ---------------------------------------------------------------------------
// Data models & factory libraries
// ---------------------------------------------------------------------------

type JamBassWaveform = 'sawtooth' | 'square' | 'fatsawtooth';
type SidechainCurve = 'exponential' | 'linear';
type ActiveTab = 'sequencer' | 'sound' | 'jam';
type ScopeMode = 'dual' | 'sum';
type SaveTarget = 'sequence' | 'voice' | null;

interface SidechainEQConfig {
  bypass: boolean;
  bands: DynamicEQBandConfig[];
}

interface SynthParams {
  waveform: JamBassWaveform;
  fatSpread: number;
  subMix: number;
  phaseRetrig: boolean;
  cutoff: number;
  resonance: number;
  envAmt: number;
  fltDecay: number;
  accentBoost: number;
  ampAttack: number;
  ampDecay: number;
  ampSustain: number;
  ampRelease: number;
  drive: number;
  hpf: number;
  midCut: number;
  bassVol: number;
  sidechainEQ: SidechainEQConfig;
  scEnabled: boolean;
  scDepth: number;
  scAttack: number;
  scHold: number;
  scRelease: number;
  scCurve: SidechainCurve;
  startPhase: number;
  microDelay: number;
  phaseInvert: boolean;
}

interface SequencePreset {
  id: string;
  name: string;
  factory: boolean;
  bpm: number;
  rootKey: JamBassRootKey;
  octave: number;
  steps: JamBassStep[];
}

interface VoicePreset {
  id: string;
  name: string;
  factory: boolean;
  params: Omit<SynthParams, 'sidechainEQ'> & { sidechainEQ?: SidechainEQConfig };
}

interface AppState {
  isPlaying: boolean;
  audioInitialized: boolean;
  activeTab: ActiveTab;
  bpm: number;
  swingPct: number;
  rootKey: JamBassRootKey;
  octave: number;
  currentStep: number;
  lastStepRendered: number;
  scopeMode: ScopeMode;
  activeSeqId: string;
  activeVoiceId: string;
  userSequences: SequencePreset[];
  userVoices: VoicePreset[];
  saveDialogTarget: SaveTarget;
  wavOptions: {
    bars: number;
    stem: 'bass' | 'mix';
    includeTail: boolean;
  };
  kickEnabled: boolean;
  kickVol: number;
  kickPunch: number;
  kickDecay: number;
  steps: JamBassStep[];
  synth: SynthParams;
}

interface AudioEngine {
  lastScScheduleEnd: number;
  sidechainEQ: SidechainEQ;
  masterLimiter: ToneAudioNodeLike | null;
  masterTap: MasterAudioTap | null;
  stdOsc: JamBassOscNode | null;
  fatOsc: JamBassOscNode | null;
  stdOscGain: JamBassGainNode | null;
  fatOscGain: JamBassGainNode | null;
  subOsc: JamBassOscNode | null;
  subGain: JamBassGainNode | null;
  lastAppliedPhase: number;
  filter: JamBassFilterNode | null;
  filterEnv: JamBassEnvNode | null;
  ampEnv: JamBassEnvNode | null;
  distortion: JamBassDistortionNode | null;
  hpf: JamBassFilterNode | null;
  midEQ: JamBassFilterNode | null;
  sidechainGain: JamBassGainNode | null;
  polarityGain: JamBassGainNode | null;
  microDelay: JamBassDelayNode | null;
  bassVol: JamBassVolumeNode | null;
  bassAnalyser: ToneAnalyserLike | null;
  kickBus: JamBassGainNode | null;
  kickMuteGain: JamBassGainNode | null;
  kickVol: JamBassVolumeNode | null;
  kickAnalyser: ToneAnalyserLike | null;
  kickSynth: JamBassMembraneSynthNode | null;
  kickClick: JamBassNoiseSynthNode | null;
  kickClickGain: JamBassGainNode | null;
}

const DEFAULT_BPM = 142;
const MIN_SESSION_BPM = 30;
const MAX_SESSION_BPM = 300;
const SLIDER_MIN_BPM = 60;
const SLIDER_MAX_BPM = 180;

const STORAGE_KEYS = {
  SEQUENCES: 'psy_bass_mk3_sequences',
  VOICES: 'psy_bass_mk3_voices',
} as const;

const FACTORY_SEQUENCES: SequencePreset[] = [
  {
    id: 'factory_seq_fullon_f#1',
    name: 'Full-on F#1',
    factory: true,
    bpm: 145,
    rootKey: 'F#',
    octave: 1,
    steps: [
      { active: false, accent: false, semitone: 0, gate: 0.1 },
      { active: true, accent: false, semitone: 0, gate: 0.68 },
      { active: true, accent: true, semitone: 3, gate: 1 },
      { active: true, accent: false, semitone: 0, gate: 0.3 },
      { active: false, accent: false, semitone: 0, gate: 0.68 },
      { active: true, accent: false, semitone: 0, gate: 0.68 },
      { active: true, accent: true, semitone: 5, gate: 0.7 },
      { active: true, accent: false, semitone: 3, gate: 0.7 },
      { active: false, accent: false, semitone: 0, gate: 0.68 },
      { active: true, accent: false, semitone: 0, gate: 0.68 },
      { active: true, accent: false, semitone: 2, gate: 0.5 },
      { active: true, accent: true, semitone: 6, gate: 0.1 },
      { active: false, accent: false, semitone: 0, gate: 0.68 },
      { active: true, accent: false, semitone: 0, gate: 0.68 },
      { active: true, accent: false, semitone: 3, gate: 0.5 },
      { active: true, accent: false, semitone: 0, gate: 1 },
    ],
  },
  {
    id: 'factory_seq_rolling',
    name: 'Rolling 16th',
    factory: true,
    bpm: 142,
    rootKey: 'F',
    octave: 1,
    steps: Array.from({ length: 16 }, (_, i) => ({
      active: i % 4 !== 0,
      accent: i % 4 === 2,
      semitone: 0,
      gate: 0.72,
    })),
  },
  {
    id: 'factory_seq_offbeat',
    name: 'Offbeat Classic',
    factory: true,
    bpm: 138,
    rootKey: 'F',
    octave: 1,
    steps: Array.from({ length: 16 }, (_, i) => ({
      active: i % 4 === 2,
      accent: i % 4 === 2,
      semitone: 0,
      gate: 0.85,
    })),
  },
  {
    id: 'factory_seq_gallop',
    name: 'Gallop',
    factory: true,
    bpm: 144,
    rootKey: 'G',
    octave: 1,
    steps: Array.from({ length: 16 }, (_, i) => ({
      active: i % 4 === 2 || i % 4 === 3,
      accent: i % 4 === 2,
      semitone: 0,
      gate: 0.68,
    })),
  },
  {
    id: 'factory_seq_acid',
    name: 'Syncopated Acid',
    factory: true,
    bpm: 145,
    rootKey: 'F#',
    octave: 1,
    steps: [
      { active: false, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: true, semitone: 12, gate: 0.65 },
      { active: true, accent: false, semitone: 0, gate: 0.75 },
      { active: false, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: true, semitone: 7, gate: 0.65 },
      { active: true, accent: false, semitone: 0, gate: 0.75 },
      { active: false, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: true, semitone: 12, gate: 0.65 },
      { active: true, accent: false, semitone: 3, gate: 0.75 },
      { active: false, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: false, semitone: 0, gate: 0.7 },
      { active: true, accent: true, semitone: 10, gate: 0.75 },
      { active: true, accent: true, semitone: 12, gate: 0.85 },
    ],
  },
];

const FACTORY_VOICES: VoicePreset[] = [
  {
    id: 'factory_voice_fullon_deep',
    name: 'Full-on Deep',
    factory: true,
    params: {
      waveform: 'sawtooth',
      fatSpread: 18,
      subMix: 28,
      phaseRetrig: true,
      cutoff: 249,
      resonance: 0.5,
      envAmt: 0,
      fltDecay: 15,
      accentBoost: 73,
      ampAttack: 2,
      ampDecay: 321,
      ampSustain: 0.38,
      ampRelease: 152,
      drive: 20,
      hpf: 37,
      midCut: -2,
      bassVol: -0.5,
      scEnabled: true,
      scDepth: 85,
      scAttack: 0.5,
      scHold: 91,
      scRelease: 10,
      scCurve: 'exponential',
      startPhase: 0,
      microDelay: 0,
      phaseInvert: false,
    },
  },
  {
    id: 'factory_voice_fullon_deep2',
    name: 'Full-on Deep2',
    factory: true,
    params: {
      waveform: 'sawtooth',
      fatSpread: 18,
      subMix: 32,
      phaseRetrig: true,
      cutoff: 133,
      resonance: 0.5,
      envAmt: 0,
      fltDecay: 15,
      accentBoost: 35,
      ampAttack: 2,
      ampDecay: 152,
      ampSustain: 0.32,
      ampRelease: 45,
      drive: 27,
      hpf: 39,
      midCut: -1.5,
      bassVol: -1.5,
      scEnabled: true,
      scDepth: 85,
      scAttack: 2,
      scHold: 15,
      scRelease: 75,
      scCurve: 'exponential',
      startPhase: 0,
      microDelay: 0,
      phaseInvert: false,
    },
  },
  {
    id: 'factory_voice_classic',
    name: 'Classic Rolling Saw',
    factory: true,
    params: {
      waveform: 'sawtooth',
      fatSpread: 18,
      subMix: 32,
      phaseRetrig: true,
      cutoff: 135,
      resonance: 4.5,
      envAmt: 2400,
      fltDecay: 82,
      accentBoost: 35,
      ampAttack: 2,
      ampDecay: 125,
      ampSustain: 0.2,
      ampRelease: 22,
      drive: 18,
      hpf: 30,
      midCut: -3.5,
      bassVol: -1.5,
      scEnabled: true,
      scDepth: 85,
      scAttack: 2.0,
      scHold: 15,
      scRelease: 75,
      scCurve: 'exponential',
      startPhase: 0,
      microDelay: 0.0,
      phaseInvert: false,
    },
  },
  {
    id: 'factory_voice_fullon',
    name: 'Full-On Punch',
    factory: true,
    params: {
      waveform: 'fatsawtooth',
      fatSpread: 22,
      subMix: 42,
      phaseRetrig: true,
      cutoff: 110,
      resonance: 2.8,
      envAmt: 1650,
      fltDecay: 115,
      accentBoost: 25,
      ampAttack: 4,
      ampDecay: 165,
      ampSustain: 0.35,
      ampRelease: 32,
      drive: 14,
      hpf: 28,
      midCut: -2.5,
      bassVol: -1.5,
      scEnabled: true,
      scDepth: 90,
      scAttack: 1.5,
      scHold: 18,
      scRelease: 80,
      scCurve: 'exponential',
      startPhase: 0,
      microDelay: 0.0,
      phaseInvert: false,
    },
  },
  {
    id: 'factory_voice_forest',
    name: 'Dark Forest Sub',
    factory: true,
    params: {
      waveform: 'square',
      fatSpread: 18,
      subMix: 45,
      phaseRetrig: true,
      cutoff: 95,
      resonance: 6.8,
      envAmt: 2850,
      fltDecay: 65,
      accentBoost: 45,
      ampAttack: 2,
      ampDecay: 105,
      ampSustain: 0.15,
      ampRelease: 18,
      drive: 34,
      hpf: 34,
      midCut: -5.0,
      bassVol: -1.5,
      scEnabled: true,
      scDepth: 88,
      scAttack: 2.0,
      scHold: 12,
      scRelease: 65,
      scCurve: 'exponential',
      startPhase: 0,
      microDelay: 0.0,
      phaseInvert: false,
    },
  },
  {
    id: 'factory_voice_acid',
    name: 'Acid Squelch',
    factory: true,
    params: {
      waveform: 'sawtooth',
      fatSpread: 18,
      subMix: 16,
      phaseRetrig: true,
      cutoff: 220,
      resonance: 10.5,
      envAmt: 3900,
      fltDecay: 110,
      accentBoost: 55,
      ampAttack: 2,
      ampDecay: 145,
      ampSustain: 0.2,
      ampRelease: 24,
      drive: 28,
      hpf: 36,
      midCut: -1.5,
      bassVol: -1.5,
      scEnabled: true,
      scDepth: 80,
      scAttack: 2.5,
      scHold: 10,
      scRelease: 70,
      scCurve: 'exponential',
      startPhase: 0,
      microDelay: 0.0,
      phaseInvert: false,
    },
  },
];

// ---------------------------------------------------------------------------
// Math & music helpers
// ---------------------------------------------------------------------------

function clampBpmSession(bpm: number): number {
  if (!Number.isFinite(bpm)) return DEFAULT_BPM;
  return Math.max(MIN_SESSION_BPM, Math.min(MAX_SESSION_BPM, Math.round(bpm)));
}

function getMidiNote(rootKey: string, octave: number, semitoneOffset = 0): number {
  const rootIdx = JAMBASS_NOTES.indexOf(rootKey as JamBassRootKey);
  return (octave + 1) * 12 + (rootIdx >= 0 ? rootIdx : 5) + semitoneOffset;
}

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function freqToNoteLabel(midi: number): string {
  const name = JAMBASS_NOTES[((midi % 12) + 12) % 12];
  const oct = Math.floor(midi / 12) - 1;
  return `${name}${oct}`;
}

function hzToOctaves(baseHz: number, envHz: number): number {
  const safeBase = Math.max(20, baseHz);
  return Math.max(0.01, Math.min(8, Math.log2((safeBase + Math.max(0, envHz)) / safeBase)));
}

function slugify(str: string): string {
  return (str || 'preset').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'preset';
}

function clearChildren(el: Element): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createDefaultSidechainEQ(): SidechainEQConfig {
  return {
    bypass: false,
    bands: [
      {
        number: 1,
        color: EQ_BAND_COLORS[0],
        frequency: 65,
        type: 'peaking',
        Q: 1.4,
        defaultGain: 0,
        sidechainAmount: -12,
        sidechainDrive: 1.2,
        smoothing: 0.04,
        source: 'kick',
        bypass: false,
      },
      {
        number: 2,
        color: EQ_BAND_COLORS[1],
        frequency: 240,
        type: 'peaking',
        Q: 1.8,
        defaultGain: 0,
        sidechainAmount: -6,
        sidechainDrive: 1.0,
        smoothing: 0.05,
        source: 'kick',
        bypass: false,
      },
      {
        number: 3,
        color: EQ_BAND_COLORS[2],
        frequency: 2800,
        type: 'highshelf',
        Q: 0.8,
        defaultGain: 0,
        sidechainAmount: 4,
        sidechainDrive: 1.2,
        smoothing: 0.03,
        source: 'bass',
        bypass: false,
      },
    ],
  };
}

function cloneSidechainEQConfig(cfg?: Partial<SidechainEQConfig> | null): SidechainEQConfig {
  if (!cfg || !Array.isArray(cfg.bands)) return createDefaultSidechainEQ();
  const validTypes: DynamicEQBandType[] = ['peaking', 'lowshelf', 'highshelf'];
  const validSources: DynamicEQBandSource[] = ['none', 'kick', 'bass'];
  return {
    bypass: Boolean(cfg.bypass),
    bands: cfg.bands.map((b, idx) => ({
      number: typeof b.number === 'number' ? b.number : idx + 1,
      color:
        typeof b.color === 'string' && b.color.startsWith('#')
          ? b.color
          : EQ_BAND_COLORS[idx % EQ_BAND_COLORS.length],
      frequency: Math.max(EQ_MIN_FREQ, Math.min(EQ_MAX_FREQ, Number(b.frequency) || 1000)),
      type: validTypes.includes(b.type as DynamicEQBandType)
        ? (b.type as DynamicEQBandType)
        : 'peaking',
      Q: Math.max(0.2, Math.min(12, Number(b.Q) || 1.5)),
      defaultGain: Math.max(-18, Math.min(18, Number(b.defaultGain) || 0)),
      sidechainAmount: Math.max(-24, Math.min(24, Number(b.sidechainAmount ?? -12))),
      sidechainDrive: Math.max(0.2, Math.min(4.0, Number(b.sidechainDrive) || 1.0)),
      smoothing: Math.max(0.005, Math.min(0.4, Number(b.smoothing) || 0.04)),
      source: validSources.includes(b.source as DynamicEQBandSource)
        ? (b.source as DynamicEQBandSource)
        : 'none',
      bypass: Boolean(b.bypass),
    })),
  };
}

function cloneSynthParams(
  params: Omit<SynthParams, 'sidechainEQ'> & { sidechainEQ?: SidechainEQConfig },
): SynthParams {
  return {
    ...params,
    sidechainEQ: cloneSidechainEQConfig(params?.sidechainEQ),
  };
}

function cloneSteps(steps: JamBassStep[]): JamBassStep[] {
  return steps.map((s) => ({
    active: Boolean(s.active),
    accent: Boolean(s.accent),
    semitone: Math.max(0, Math.min(12, parseInt(String(s.semitone), 10) || 0)),
    gate: Math.max(0.1, Math.min(1.0, parseFloat(String(s.gate)) || 0.72)),
  }));
}

function computeBiquadMagnitudeDb(
  type: DynamicEQBandType,
  f0: number,
  Q: number,
  dBgain: number,
  freq: number,
  sampleRate: number,
): number {
  if (Math.abs(dBgain) < 0.001) return 0;
  const A = Math.pow(10, dBgain / 40);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  let b0: number;
  let b1: number;
  let b2: number;
  let a0: number;
  let a1: number;
  let a2: number;

  if (type === 'peaking') {
    const alpha = sinW0 / (2 * Q);
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  } else if (type === 'lowshelf') {
    const alpha = sinW0 / Math.SQRT2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
    b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (A - 1 + (A + 1) * cosW0);
    a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
  } else {
    const alpha = sinW0 / Math.SQRT2;
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
    b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (A - 1 - (A + 1) * cosW0);
    a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
  }

  b0 /= a0;
  b1 /= a0;
  b2 /= a0;
  a1 /= a0;
  a2 /= a0;
  const w = (2 * Math.PI * freq) / sampleRate;
  const phi = Math.pow(Math.sin(w / 2), 2);
  const num =
    Math.pow(b0 + b1 + b2, 2) -
    4 * (b0 * b1 + 4 * b0 * b2 + b1 * b2) * phi +
    16 * b0 * b2 * phi * phi;
  const den =
    Math.pow(1 + a1 + a2, 2) -
    4 * (a1 + 4 * a2 + a1 * a2) * phi +
    16 * a2 * phi * phi;
  if (den <= 0 || num <= 0) return 0;
  return 10 * Math.log10(num / den);
}

// ---------------------------------------------------------------------------
// Dynamic Sidechain EQ Controller
// ---------------------------------------------------------------------------

interface CurveBuffers {
  numPts: number;
  freqs: Float32Array | null;
  xs: Float32Array | null;
  staticTotalDb: Float32Array | null;
  dynamicTotalDb: Float32Array | null;
  selStaticDb: Float32Array | null;
  selDynamicDb: Float32Array | null;
}

class SidechainEQ {
  bands: DynamicEQBand[] = [];
  nextBandNumber = 1;
  selectedBandId: string | null = null;
  masterBypass = false;
  onChange: ((cfg: SidechainEQConfig) => void) | null;
  initialized = false;
  input: JamBassGainNode | null = null;
  eqChainOut: JamBassGainNode | null = null;
  masterWet: JamBassGainNode | null = null;
  masterDry: JamBassGainNode | null = null;
  output: JamBassGainNode | null = null;
  fft: ToneAnalyserLike | null = null;
  scBuses: Record<'kick' | 'bass', JamBassGainNode | null> = { kick: null, bass: null };

  private uiBound = false;
  private canvasW = 0;
  private canvasH = 0;
  private readonly PAD_LEFT = 42;
  private readonly PAD_RIGHT = 16;
  private readonly PAD_TOP = 18;
  private readonly PAD_BOTTOM = 26;
  private smoothedFFT: Float32Array | null = null;
  private draggingBand: DynamicEQBand | null = null;
  private hoveredBand: DynamicEQBand | null = null;
  private _curveBuf: CurveBuffers = {
    numPts: 0,
    freqs: null,
    xs: null,
    staticTotalDb: null,
    dynamicTotalDb: null,
    selStaticDb: null,
    selDynamicDb: null,
  };

  private canvasWrap: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private dragTooltip: HTMLElement | null = null;
  private elBtnBypass: HTMLButtonElement | null = null;
  private elBtnAddBand: HTMLButtonElement | null = null;
  private elBandPills: HTMLElement | null = null;
  private elEditorContent: HTMLElement | null = null;
  private elNoBandMsg: HTMLElement | null = null;
  private elBandDot: HTMLElement | null = null;
  private elBandTitle: HTMLElement | null = null;
  private elBtnBandBypass: HTMLButtonElement | null = null;
  private elBtnBandDelete: HTMLButtonElement | null = null;
  private elFilterBtns: NodeListOf<HTMLButtonElement> | null = null;
  private elSourceSelect: HTMLSelectElement | null = null;
  private elSliderFreq: HTMLInputElement | null = null;
  private elValFreq: HTMLElement | null = null;
  private elSliderGain: HTMLInputElement | null = null;
  private elValGain: HTMLElement | null = null;
  private elSliderQ: HTMLInputElement | null = null;
  private elValQ: HTMLElement | null = null;
  private elSliderAmount: HTMLInputElement | null = null;
  private elValAmount: HTMLElement | null = null;
  private elSliderDrive: HTMLInputElement | null = null;
  private elValDrive: HTMLElement | null = null;
  private elSliderSmooth: HTMLInputElement | null = null;
  private elValSmooth: HTMLElement | null = null;
  private elModBar: HTMLElement | null = null;
  private elModReadout: HTMLElement | null = null;

  constructor(initialConfig: SidechainEQConfig, onChange?: (cfg: SidechainEQConfig) => void) {
    this.onChange = onChange ?? null;
    this.loadConfig(initialConfig, false);
  }

  initAudio(): void {
    if (this.initialized) return;
    this.input = new Tone.Gain(1) as unknown as JamBassGainNode;
    this.eqChainOut = new Tone.Gain(1) as unknown as JamBassGainNode;
    this.masterWet = new Tone.Gain(this.masterBypass ? 0 : 1) as unknown as JamBassGainNode;
    this.masterDry = new Tone.Gain(this.masterBypass ? 1 : 0) as unknown as JamBassGainNode;
    this.output = new Tone.Gain(1) as unknown as JamBassGainNode;
    this.fft = new Tone.FFT({ size: 1024 });
    this.scBuses.kick = new Tone.Gain(1) as unknown as JamBassGainNode;
    this.scBuses.bass = new Tone.Gain(1) as unknown as JamBassGainNode;

    this.eqChainOut.connect(this.masterWet);
    this.masterWet.connect(this.output);
    this.masterDry.connect(this.output);
    this.output.connect(this.fft);
    this.initialized = true;
    this.rebuildChain();
  }

  rebuildChain(): void {
    if (!this.initialized || !this.input || !this.eqChainOut || !this.masterDry) return;
    this.input.disconnect?.();
    this.input.connect(this.masterDry);
    if (this.scBuses.bass) this.input.connect(this.scBuses.bass);

    this.bands.forEach((b) => {
      b.initAudio();
      b.output?.disconnect?.();
    });

    if (this.bands.length === 0) {
      this.input.connect(this.eqChainOut);
    } else {
      if (this.bands[0].input) this.input.connect(this.bands[0].input);
      for (let i = 0; i < this.bands.length - 1; i += 1) {
        const out = this.bands[i].output;
        const nextIn = this.bands[i + 1].input;
        if (out && nextIn) out.connect(nextIn);
      }
      const lastOut = this.bands[this.bands.length - 1].output;
      if (lastOut) lastOut.connect(this.eqChainOut);
    }

    (['kick', 'bass'] as const).forEach((k) => {
      this.scBuses[k]?.disconnect?.();
    });
    this.bands.forEach((b) => {
      if (b.source !== 'none' && b.sidechainInput) {
        const bus = this.scBuses[b.source];
        if (bus) bus.connect(b.sidechainInput);
      }
    });
  }

  notifyChange(): void {
    this.onChange?.(this.serialize());
    if (!state.isPlaying && state.activeTab === 'sound') {
      this.renderFrame();
    }
  }

  serialize(): SidechainEQConfig {
    return {
      bypass: this.masterBypass,
      bands: this.bands.map((b) => b.toJSON()),
    };
  }

  loadConfig(config: SidechainEQConfig, notify = false): void {
    const cfg = cloneSidechainEQConfig(config);
    this.bands.forEach((b) => b.dispose());
    this.bands = cfg.bands.map((bOpts) => new DynamicEQBand(bOpts));
    this.nextBandNumber = this.bands.reduce((acc, b) => Math.max(acc, b.number), 0) + 1;
    this.selectedBandId = this.bands.length > 0 ? this.bands[0].id : null;
    this.setMasterBypass(cfg.bypass, false);
    if (this.initialized) this.rebuildChain();
    if (this.uiBound) {
      this.renderBandPills();
      this.syncEditorToSelectedBand();
    }
    if (notify) this.notifyChange();
  }

  setMasterBypass(bypass: boolean, notify = true): void {
    this.masterBypass = Boolean(bypass);
    if (this.initialized && this.masterWet && this.masterDry) {
      if (this.masterWet.gain.rampTo) {
        this.masterWet.gain.rampTo(this.masterBypass ? 0 : 1, 0.03);
      } else {
        this.masterWet.gain.value = this.masterBypass ? 0 : 1;
      }
      if (this.masterDry.gain.rampTo) {
        this.masterDry.gain.rampTo(this.masterBypass ? 1 : 0, 0.03);
      } else {
        this.masterDry.gain.value = this.masterBypass ? 1 : 0;
      }
    }
    if (this.uiBound && this.elBtnBypass) {
      this.elBtnBypass.textContent = this.masterBypass ? 'BYPASS' : 'ACTIVE';
      this.elBtnBypass.className = this.masterBypass
        ? 'px-2.5 py-1 rounded font-mono text-[10px] font-bold bg-oled-surface-elevated text-slate-400 border border-oled-outline transition cursor-pointer'
        : 'px-2.5 py-1 rounded font-mono text-[10px] font-bold bg-oled-gold text-oled-on-gold led-amber transition cursor-pointer';
    }
    if (notify) this.notifyChange();
  }

  getSelectedBand(): DynamicEQBand | null {
    return this.bands.find((b) => b.id === this.selectedBandId) ?? null;
  }

  addBandAt(frequency = 600, defaultGain = 0): void {
    const color = EQ_BAND_COLORS[(this.nextBandNumber - 1) % EQ_BAND_COLORS.length];
    const newBand = new DynamicEQBand({
      number: this.nextBandNumber++,
      color,
      frequency: Math.round(frequency),
      type: 'peaking',
      Q: 1.5,
      defaultGain: Math.max(-18, Math.min(18, Math.round(defaultGain * 10) / 10)),
      sidechainAmount: -8,
      sidechainDrive: 1.0,
      smoothing: 0.04,
      source: 'kick',
      bypass: false,
    });
    this.bands.push(newBand);
    this.selectedBandId = newBand.id;
    if (this.initialized) this.rebuildChain();
    if (this.uiBound) {
      this.renderBandPills();
      this.syncEditorToSelectedBand();
    }
    this.notifyChange();
  }

  deleteBand(id: string): void {
    const idx = this.bands.findIndex((b) => b.id === id);
    if (idx === -1) return;
    const [removed] = this.bands.splice(idx, 1);
    removed.dispose();
    if (this.selectedBandId === id) {
      this.selectedBandId =
        this.bands.length > 0 ? this.bands[Math.max(0, idx - 1)].id : null;
    }
    if (this.initialized) this.rebuildChain();
    if (this.uiBound) {
      this.renderBandPills();
      this.syncEditorToSelectedBand();
    }
    this.notifyChange();
  }

  resizeCanvas(): void {
    if (!this.canvasWrap || !this.canvas || !this.ctx) return;
    const rect = this.canvasWrap.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    this.canvasW = rect.width;
    this.canvasH = rect.height;
    this._curveBuf.numPts = 0;
    this.canvas.width = Math.floor(this.canvasW * dpr);
    this.canvas.height = Math.floor(this.canvasH * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private freqToX(freq: number): number {
    const plotW = this.canvasW - this.PAD_LEFT - this.PAD_RIGHT;
    return (
      this.PAD_LEFT +
      (Math.log10(freq / EQ_MIN_FREQ) / Math.log10(EQ_MAX_FREQ / EQ_MIN_FREQ)) * plotW
    );
  }

  private xToFreq(x: number): number {
    const plotW = this.canvasW - this.PAD_LEFT - this.PAD_RIGHT;
    return (
      EQ_MIN_FREQ *
      Math.pow(
        EQ_MAX_FREQ / EQ_MIN_FREQ,
        Math.max(0, Math.min(1, (x - this.PAD_LEFT) / plotW)),
      )
    );
  }

  private dbToY(db: number): number {
    const plotH = this.canvasH - this.PAD_TOP - this.PAD_BOTTOM;
    return this.PAD_TOP + ((EQ_MAX_DB - db) / (EQ_MAX_DB - EQ_MIN_DB)) * plotH;
  }

  private yToDb(y: number): number {
    const plotH = this.canvasH - this.PAD_TOP - this.PAD_BOTTOM;
    return EQ_MAX_DB - ((y - this.PAD_TOP) / plotH) * (EQ_MAX_DB - EQ_MIN_DB);
  }

  private formatFreq(f: number): string {
    return f >= 1000
      ? `${(f / 1000).toFixed(f >= 10000 ? 1 : 2)} kHz`
      : `${Math.round(f)} Hz`;
  }

  private formatDb(db: number): string {
    return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
  }

  private hexToRgba(hex: string, alpha: number): string {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  private getSampleRate(): number {
    const ctx = Tone.getContext() as { sampleRate?: number };
    return (this.initialized && ctx.sampleRate) || 48000;
  }

  private drawGrid(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const plotW = this.canvasW - this.PAD_LEFT - this.PAD_RIGHT;
    const plotH = this.canvasH - this.PAD_TOP - this.PAD_BOTTOM;
    ctx.fillStyle = '#0A0E14';
    ctx.fillRect(0, 0, this.canvasW, this.canvasH);
    const freqTicks = [
      { f: 20, label: '20' },
      { f: 50, label: '50' },
      { f: 100, label: '100' },
      { f: 200, label: '200' },
      { f: 500, label: '500' },
      { f: 1000, label: '1k' },
      { f: 2000, label: '2k' },
      { f: 5000, label: '5k' },
      { f: 10000, label: '10k' },
      { f: 20000, label: '20k' },
    ];
    ctx.font = '10px "Spline Sans Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    freqTicks.forEach(({ f, label }) => {
      const x = Math.round(this.freqToX(f)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, this.PAD_TOP);
      ctx.lineTo(x, this.PAD_TOP + plotH);
      ctx.strokeStyle = 'rgba(40, 50, 66, 0.8)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#64748b';
      ctx.fillText(label, x, this.PAD_TOP + plotH + 6);
    });
    const dbTicks = [-18, -12, -6, 0, 6, 12, 18];
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    dbTicks.forEach((db) => {
      const y = Math.round(this.dbToY(db)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(this.PAD_LEFT, y);
      ctx.lineTo(this.PAD_LEFT + plotW, y);
      ctx.strokeStyle =
        db === 0 ? 'rgba(125, 211, 252, 0.25)' : 'rgba(40, 50, 66, 0.6)';
      ctx.lineWidth = db === 0 ? 1.2 : 1;
      ctx.stroke();
      ctx.fillStyle = db === 0 ? '#94a3b8' : '#64748b';
      ctx.fillText(`${db > 0 ? '+' : ''}${db}`, this.PAD_LEFT - 7, y);
    });
    ctx.strokeStyle = '#283242';
    ctx.lineWidth = 1;
    ctx.strokeRect(this.PAD_LEFT + 0.5, this.PAD_TOP + 0.5, plotW, plotH);
  }

  private drawSpectrumAnalyzer(): void {
    if (!this.initialized || !this.fft || !this.ctx) return;
    const rawFFT = this.fft.getValue();
    if (!rawFFT || rawFFT.length === 0) return;
    if (!this.smoothedFFT || this.smoothedFFT.length !== rawFFT.length) {
      this.smoothedFFT = new Float32Array(rawFFT.length).fill(-100);
    }
    for (let i = 0; i < rawFFT.length; i += 1) {
      const val = Number.isFinite(rawFFT[i]) ? rawFFT[i] : -100;
      this.smoothedFFT[i] =
        val > this.smoothedFFT[i]
          ? this.smoothedFFT[i] * 0.4 + val * 0.6
          : this.smoothedFFT[i] * 0.85 + val * 0.15;
    }
    const ctx = this.ctx;
    const sampleRate = this.getSampleRate();
    const binCount = this.smoothedFFT.length;
    const plotBottom = this.canvasH - this.PAD_BOTTOM;
    const plotH = this.canvasH - this.PAD_TOP - this.PAD_BOTTOM;
    ctx.save();
    ctx.beginPath();
    ctx.rect(
      this.PAD_LEFT,
      this.PAD_TOP,
      this.canvasW - this.PAD_LEFT - this.PAD_RIGHT,
      plotH,
    );
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(this.PAD_LEFT, plotBottom);
    for (let px = this.PAD_LEFT; px <= this.canvasW - this.PAD_RIGHT; px += 3) {
      const bin = Math.max(
        1,
        Math.min(
          binCount - 1,
          Math.round((this.xToFreq(px) / (sampleRate / 2)) * binCount),
        ),
      );
      const norm = Math.max(0, Math.min(1, (this.smoothedFFT[bin] + 95) / 85));
      ctx.lineTo(px, plotBottom - norm * plotH * 0.88);
    }
    ctx.lineTo(this.canvasW - this.PAD_RIGHT, plotBottom);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, this.PAD_TOP, 0, plotBottom);
    grad.addColorStop(0, 'rgba(125, 211, 252, 0.25)');
    grad.addColorStop(1, 'rgba(125, 211, 252, 0.02)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  private drawEQCurvesAndNodes(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const sampleRate = this.getSampleRate();
    const plotW = this.canvasW - this.PAD_LEFT - this.PAD_RIGHT;
    const plotH = this.canvasH - this.PAD_TOP - this.PAD_BOTTOM;
    const zeroY = this.dbToY(0);
    this.bands.forEach((b) => b.updateLiveMetrics());

    const step = 4;
    const numPts = Math.ceil(plotW / step) + 1;
    if (this._curveBuf.numPts !== numPts) {
      this._curveBuf.numPts = numPts;
      this._curveBuf.freqs = new Float32Array(numPts);
      this._curveBuf.xs = new Float32Array(numPts);
      this._curveBuf.staticTotalDb = new Float32Array(numPts);
      this._curveBuf.dynamicTotalDb = new Float32Array(numPts);
      this._curveBuf.selStaticDb = new Float32Array(numPts);
      this._curveBuf.selDynamicDb = new Float32Array(numPts);
      for (let i = 0; i < numPts; i += 1) {
        const x = Math.min(this.PAD_LEFT + plotW, this.PAD_LEFT + i * step);
        this._curveBuf.xs[i] = x;
        this._curveBuf.freqs[i] = this.xToFreq(x);
      }
    }

    const freqs = this._curveBuf.freqs!;
    const xs = this._curveBuf.xs!;
    const staticTotalDb = this._curveBuf.staticTotalDb!;
    const dynamicTotalDb = this._curveBuf.dynamicTotalDb!;
    const selStaticDb = this._curveBuf.selStaticDb!;
    const selDynamicDb = this._curveBuf.selDynamicDb!;
    staticTotalDb.fill(0);
    dynamicTotalDb.fill(0);

    const selectedBand = this.getSelectedBand();
    let hasSelectedCurve = false;
    this.bands.forEach((band) => {
      if (band.bypass) return;
      const isSel = selectedBand !== null && band.id === selectedBand.id;
      if (isSel) hasSelectedCurve = true;
      const staticSameAsDyn = Math.abs(band.currentGain - band.defaultGain) < 0.01;
      for (let i = 0; i < numPts; i += 1) {
        const sDb = computeBiquadMagnitudeDb(
          band.type,
          band.frequency,
          band.Q,
          band.defaultGain,
          freqs[i],
          sampleRate,
        );
        const dDb = staticSameAsDyn
          ? sDb
          : computeBiquadMagnitudeDb(
              band.type,
              band.frequency,
              band.Q,
              band.currentGain,
              freqs[i],
              sampleRate,
            );
        staticTotalDb[i] += sDb;
        dynamicTotalDb[i] += dDb;
        if (isSel) {
          selStaticDb[i] = sDb;
          selDynamicDb[i] = dDb;
        }
      }
    });

    ctx.save();
    ctx.beginPath();
    ctx.rect(this.PAD_LEFT, this.PAD_TOP, plotW, plotH);
    ctx.clip();
    if (selectedBand && !selectedBand.bypass && hasSelectedCurve) {
      ctx.beginPath();
      ctx.moveTo(xs[0], zeroY);
      for (let i = 0; i < numPts; i += 1) {
        ctx.lineTo(xs[i], this.dbToY(selDynamicDb[i]));
      }
      ctx.lineTo(xs[numPts - 1], zeroY);
      ctx.closePath();
      ctx.fillStyle = this.hexToRgba(selectedBand.color, 0.16);
      ctx.fill();
    }
    ctx.beginPath();
    for (let i = 0; i < numPts; i += 1) {
      const y = this.dbToY(staticTotalDb[i]);
      if (i === 0) ctx.moveTo(xs[i], y);
      else ctx.lineTo(xs[i], y);
    }
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = this.masterBypass
      ? 'rgba(148,163,184,0.25)'
      : 'rgba(251,191,36,0.4)';
    ctx.lineWidth = 1.25;
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.beginPath();
    for (let i = 0; i < numPts; i += 1) {
      const y = this.dbToY(dynamicTotalDb[i]);
      if (i === 0) ctx.moveTo(xs[i], y);
      else ctx.lineTo(xs[i], y);
    }
    ctx.strokeStyle = this.masterBypass ? 'rgba(148,163,184,0.45)' : '#FBBF24';
    ctx.lineWidth = 2.4;
    ctx.stroke();
    ctx.restore();

    this.bands.forEach((band) => {
      const x = this.freqToX(band.frequency);
      const yStatic = this.dbToY(band.defaultGain);
      const yTarget = this.dbToY(
        Math.max(EQ_MIN_DB, Math.min(EQ_MAX_DB, band.defaultGain + band.sidechainAmount)),
      );
      const yLive = this.dbToY(
        Math.max(EQ_MIN_DB, Math.min(EQ_MAX_DB, band.currentGain)),
      );
      const isSel = selectedBand !== null && band.id === selectedBand.id;
      ctx.save();
      ctx.globalAlpha = band.bypass ? 0.35 : 1.0;
      if (Math.abs(band.sidechainAmount) > 0.1 && band.source !== 'none') {
        ctx.beginPath();
        ctx.moveTo(x, yStatic);
        ctx.lineTo(x, yTarget);
        ctx.strokeStyle = this.hexToRgba(band.color, 0.35);
        ctx.lineWidth = 2.5;
        ctx.stroke();
        if (Math.abs(band.currentModDb) > 0.08 && !this.masterBypass) {
          ctx.beginPath();
          ctx.moveTo(x, yStatic);
          ctx.lineTo(x, yLive);
          ctx.strokeStyle = band.color;
          ctx.lineWidth = 3;
          ctx.stroke();
        }
      }
      ctx.beginPath();
      ctx.arc(x, yStatic, isSel ? 11 : 9.5, 0, Math.PI * 2);
      ctx.fillStyle = isSel ? band.color : '#151B24';
      ctx.fill();
      ctx.strokeStyle = band.color;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.font = 'bold 10px "Spline Sans Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = isSel ? '#0A0E14' : band.color;
      ctx.fillText(String(band.number), x, yStatic + 0.5);
      ctx.restore();
    });
    this.updateLiveMeterUI(selectedBand);
  }

  renderFrame(): void {
    if (!this.uiBound || !this.canvasWrap || this.canvasW === 0 || this.canvasH === 0) {
      return;
    }
    this.drawGrid();
    this.drawSpectrumAnalyzer();
    this.drawEQCurvesAndNodes();
  }

  private getCanvasPoint(e: MouseEvent | TouchEvent): { x: number; y: number } {
    if (!this.canvas) return { x: 0, y: 0 };
    const rect = this.canvas.getBoundingClientRect();
    const isTouch = 'touches' in e && e.touches.length > 0;
    const clientX = isTouch ? e.touches[0].clientX : (e as MouseEvent).clientX;
    const clientY = isTouch ? e.touches[0].clientY : (e as MouseEvent).clientY;
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  private findBandAt(x: number, y: number, radius = 18): DynamicEQBand | null {
    for (let i = this.bands.length - 1; i >= 0; i -= 1) {
      const b = this.bands[i];
      if (Math.hypot(x - this.freqToX(b.frequency), y - this.dbToY(b.defaultGain)) <= radius) {
        return b;
      }
    }
    return null;
  }

  private showTooltip(band: DynamicEQBand, x: number, y: number): void {
    if (!this.dragTooltip) return;
    this.dragTooltip.classList.remove('hidden');
    clearChildren(this.dragTooltip);

    const badge = document.createElement('span');
    badge.style.color = band.color;
    badge.textContent = `B${band.number}`;
    this.dragTooltip.appendChild(badge);

    const detail = document.createTextNode(
      `  ${this.formatFreq(band.frequency)}  |  ${this.formatDb(band.defaultGain)}  |  Q ${band.Q.toFixed(2)}`,
    );
    this.dragTooltip.appendChild(detail);

    this.dragTooltip.style.left = `${Math.min(this.canvasW - 210, Math.max(10, x + 16))}px`;
    this.dragTooltip.style.top = `${Math.max(10, y - 34)}px`;
  }

  private hideTooltip(): void {
    this.dragTooltip?.classList.add('hidden');
  }

  renderBandPills(): void {
    const container = this.elBandPills;
    if (!container) return;
    clearChildren(container);
    this.bands.forEach((b) => {
      const isSel = b.id === this.selectedBandId;
      const btn = document.createElement('button');
      btn.className = `flex items-center gap-1.5 px-2.5 py-1 rounded font-mono text-[11px] font-bold border transition cursor-pointer ${
        isSel
          ? 'bg-oled-surface text-oled-on-surface border-oled-gold'
          : 'bg-oled-surface-elevated text-slate-300 border-oled-outline hover:text-oled-on-surface'
      } ${b.bypass ? 'opacity-45 line-through' : ''}`;

      const dot = document.createElement('span');
      dot.className = 'w-2 h-2 rounded-full';
      dot.style.backgroundColor = b.color;
      btn.appendChild(dot);

      const num = document.createElement('span');
      num.textContent = `B${b.number}`;
      btn.appendChild(num);

      const freq = document.createElement('span');
      freq.className = 'text-[10px] opacity-80';
      freq.textContent = this.formatFreq(b.frequency);
      btn.appendChild(freq);

      btn.addEventListener('click', () => {
        this.selectedBandId = b.id;
        this.renderBandPills();
        this.syncEditorToSelectedBand();
        if (!state.isPlaying && state.activeTab === 'sound') this.renderFrame();
      });
      container.appendChild(btn);
    });
  }

  syncEditorToSelectedBand(): void {
    if (!this.uiBound) return;
    const band = this.getSelectedBand();
    if (!band) {
      this.elEditorContent?.classList.add('hidden');
      this.elNoBandMsg?.classList.remove('hidden');
      return;
    }
    this.elEditorContent?.classList.remove('hidden');
    this.elNoBandMsg?.classList.add('hidden');
    if (this.elBandDot) this.elBandDot.style.backgroundColor = band.color;
    if (this.elBandTitle) this.elBandTitle.textContent = `Band ${band.number}`;
    if (this.elBtnBandBypass) {
      this.elBtnBandBypass.textContent = band.bypass ? 'BYPASSED' : 'ACTIVE';
      this.elBtnBandBypass.className = band.bypass
        ? 'px-2 py-0.5 rounded font-mono text-[10px] font-bold border cursor-pointer bg-oled-surface text-oled-gold border-oled-gold'
        : 'px-2 py-0.5 rounded font-mono text-[10px] font-bold border cursor-pointer bg-oled-surface text-oled-green border-oled-green';
    }
    this.elFilterBtns?.forEach((btn) => {
      btn.className = `sceq-filter-btn py-1 rounded font-mono text-[10px] font-bold transition cursor-pointer ${
        btn.dataset.filterType === band.type
          ? 'bg-oled-blue text-oled-on-blue'
          : 'text-oled-on-surface hover:text-oled-blue'
      }`;
    });
    if (this.elSourceSelect) this.elSourceSelect.value = band.source;
    if (this.elSliderFreq) {
      this.elSliderFreq.value = String(
        Math.round(
          (Math.log10(band.frequency / EQ_MIN_FREQ) /
            Math.log10(EQ_MAX_FREQ / EQ_MIN_FREQ)) *
            1000,
        ),
      );
    }
    if (this.elValFreq) this.elValFreq.textContent = this.formatFreq(band.frequency);
    if (this.elSliderGain) this.elSliderGain.value = String(band.defaultGain);
    if (this.elValGain) this.elValGain.textContent = this.formatDb(band.defaultGain);
    if (this.elSliderQ) this.elSliderQ.value = String(band.Q);
    if (this.elValQ) this.elValQ.textContent = band.Q.toFixed(2);
    if (this.elSliderAmount) this.elSliderAmount.value = String(band.sidechainAmount);
    if (this.elValAmount) {
      this.elValAmount.textContent = this.formatDb(band.sidechainAmount);
      this.elValAmount.className = `font-bold ${
        band.sidechainAmount < 0
          ? 'text-oled-amber'
          : band.sidechainAmount > 0
            ? 'text-oled-green'
            : 'text-slate-300'
      }`;
    }
    if (this.elSliderDrive) this.elSliderDrive.value = String(band.sidechainDrive);
    if (this.elValDrive) this.elValDrive.textContent = `${band.sidechainDrive.toFixed(2)}x`;
    if (this.elSliderSmooth) this.elSliderSmooth.value = String(band.smoothing);
    if (this.elValSmooth) {
      this.elValSmooth.textContent = `${Math.round(band.smoothing * 1000)} ms`;
    }
  }

  private updateLiveMeterUI(band: DynamicEQBand | null): void {
    if (!this.elModBar || !this.elModReadout) return;
    if (!band || this.masterBypass || band.bypass) {
      this.elModReadout.textContent = '0.0 dB';
      this.elModBar.style.left = '50%';
      this.elModBar.style.width = '0%';
      return;
    }
    const mod = band.currentModDb;
    this.elModReadout.textContent = `${mod >= 0 ? '+' : ''}${mod.toFixed(1)} dB`;
    const pct = Math.min(50, (Math.abs(mod) / 24) * 50);
    this.elModBar.style.left = mod < 0 ? `${50 - pct}%` : '50%';
    this.elModBar.style.width = `${pct}%`;
    this.elModBar.style.backgroundColor = mod < 0 ? '#FF8C56' : '#62DF7D';
  }

  bindUI(): void {
    if (this.uiBound) return;
    this.canvasWrap = document.getElementById('sceq-canvas-wrap');
    this.canvas = document.getElementById('canvas-sceq') as HTMLCanvasElement | null;
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;
    this.dragTooltip = document.getElementById('sceq-drag-tooltip');
    this.elBtnBypass = document.getElementById('btn-sceq-bypass') as HTMLButtonElement | null;
    this.elBtnAddBand = document.getElementById('btn-sceq-add-band') as HTMLButtonElement | null;
    this.elBandPills = document.getElementById('sceq-band-pills');
    this.elEditorContent = document.getElementById('sceq-editor-content');
    this.elNoBandMsg = document.getElementById('sceq-no-band-msg');
    this.elBandDot = document.getElementById('sceq-band-dot');
    this.elBandTitle = document.getElementById('sceq-band-title');
    this.elBtnBandBypass = document.getElementById(
      'btn-sceq-band-bypass',
    ) as HTMLButtonElement | null;
    this.elBtnBandDelete = document.getElementById(
      'btn-sceq-band-delete',
    ) as HTMLButtonElement | null;
    this.elFilterBtns = document.querySelectorAll<HTMLButtonElement>('.sceq-filter-btn');
    this.elSourceSelect = document.getElementById(
      'select-sceq-source',
    ) as HTMLSelectElement | null;
    this.elSliderFreq = document.getElementById('input-sceq-freq') as HTMLInputElement | null;
    this.elValFreq = document.getElementById('val-sceq-freq');
    this.elSliderGain = document.getElementById('input-sceq-gain') as HTMLInputElement | null;
    this.elValGain = document.getElementById('val-sceq-gain');
    this.elSliderQ = document.getElementById('input-sceq-q') as HTMLInputElement | null;
    this.elValQ = document.getElementById('val-sceq-q');
    this.elSliderAmount = document.getElementById(
      'input-sceq-amount',
    ) as HTMLInputElement | null;
    this.elValAmount = document.getElementById('val-sceq-amount');
    this.elSliderDrive = document.getElementById('input-sceq-drive') as HTMLInputElement | null;
    this.elValDrive = document.getElementById('val-sceq-drive');
    this.elSliderSmooth = document.getElementById(
      'input-sceq-smooth',
    ) as HTMLInputElement | null;
    this.elValSmooth = document.getElementById('val-sceq-smooth');
    this.elModBar = document.getElementById('sceq-mod-bar');
    this.elModReadout = document.getElementById('sceq-mod-readout');

    const canvas = this.canvas;
    if (canvas) {
      const handleDown = (e: MouseEvent | TouchEvent): void => {
        const pt = this.getCanvasPoint(e);
        const hit = this.findBandAt(pt.x, pt.y);
        if (hit) {
          this.selectedBandId = hit.id;
          this.draggingBand = hit;
          canvas.style.cursor = 'grabbing';
          this.renderBandPills();
          this.syncEditorToSelectedBand();
          this.showTooltip(hit, pt.x, pt.y);
        }
      };
      const handleMove = (e: MouseEvent | TouchEvent): void => {
        if (this.draggingBand) {
          if (e.cancelable) e.preventDefault();
          const pt = this.getCanvasPoint(e);
          this.draggingBand.frequency = this.xToFreq(pt.x);
          this.draggingBand.defaultGain =
            Math.round(Math.max(-18, Math.min(18, this.yToDb(pt.y))) * 10) / 10;
          this.syncEditorToSelectedBand();
          this.renderBandPills();
          this.showTooltip(this.draggingBand, pt.x, pt.y);
          this.notifyChange();
        } else if (e.target === canvas) {
          const pt = this.getCanvasPoint(e);
          this.hoveredBand = this.findBandAt(pt.x, pt.y);
          canvas.style.cursor = this.hoveredBand ? 'grab' : 'crosshair';
        }
      };
      const handleUp = (): void => {
        if (this.draggingBand) {
          this.draggingBand = null;
          canvas.style.cursor = this.hoveredBand ? 'grab' : 'crosshair';
          this.hideTooltip();
        }
      };

      canvas.addEventListener('mousedown', handleDown);
      window.addEventListener('mousemove', handleMove);
      window.addEventListener('mouseup', handleUp);
      canvas.addEventListener('touchstart', handleDown, { passive: false });
      window.addEventListener('touchmove', handleMove, { passive: false });
      window.addEventListener('touchend', handleUp);
      canvas.addEventListener(
        'wheel',
        (e: WheelEvent) => {
          const target = this.hoveredBand ?? this.getSelectedBand();
          if (!target) return;
          e.preventDefault();
          target.Q =
            Math.round(
              (target.Q + (e.deltaY < 0 ? 0.15 : -0.15) * (target.Q > 3 ? 2.5 : 1)) * 100,
            ) / 100;
          if (target.id === this.selectedBandId) this.syncEditorToSelectedBand();
          this.notifyChange();
        },
        { passive: false },
      );
      canvas.addEventListener('dblclick', (e: MouseEvent) => {
        const pt = this.getCanvasPoint(e);
        if (this.findBandAt(pt.x, pt.y)) return;
        this.addBandAt(
          this.xToFreq(pt.x),
          Math.max(-18, Math.min(18, this.yToDb(pt.y))),
        );
      });
    }

    this.elBtnBypass?.addEventListener('click', () =>
      this.setMasterBypass(!this.masterBypass, true),
    );
    this.elBtnAddBand?.addEventListener('click', () => this.addBandAt(600, 0));
    this.elBtnBandBypass?.addEventListener('click', () => {
      const b = this.getSelectedBand();
      if (!b) return;
      b.bypass = !b.bypass;
      this.renderBandPills();
      this.syncEditorToSelectedBand();
      this.notifyChange();
    });
    this.elBtnBandDelete?.addEventListener('click', () => {
      const b = this.getSelectedBand();
      if (b) this.deleteBand(b.id);
    });
    this.elFilterBtns?.forEach((btn) =>
      btn.addEventListener('click', () => {
        const b = this.getSelectedBand();
        if (!b || !btn.dataset.filterType) return;
        b.type = btn.dataset.filterType as DynamicEQBandType;
        this.syncEditorToSelectedBand();
        this.notifyChange();
      }),
    );
    this.elSourceSelect?.addEventListener('change', (e) => {
      const b = this.getSelectedBand();
      if (!b) return;
      b.source = (e.target as HTMLSelectElement).value as DynamicEQBandSource;
      if (this.initialized) this.rebuildChain();
      this.notifyChange();
    });
    this.elSliderFreq?.addEventListener('input', (e) => {
      const b = this.getSelectedBand();
      if (!b) return;
      const val = parseFloat((e.target as HTMLInputElement).value);
      b.frequency = EQ_MIN_FREQ * Math.pow(EQ_MAX_FREQ / EQ_MIN_FREQ, val / 1000);
      if (this.elValFreq) this.elValFreq.textContent = this.formatFreq(b.frequency);
      this.renderBandPills();
      this.notifyChange();
    });
    this.elSliderGain?.addEventListener('input', (e) => {
      const b = this.getSelectedBand();
      if (!b) return;
      b.defaultGain = parseFloat((e.target as HTMLInputElement).value);
      if (this.elValGain) this.elValGain.textContent = this.formatDb(b.defaultGain);
      this.notifyChange();
    });
    this.elSliderQ?.addEventListener('input', (e) => {
      const b = this.getSelectedBand();
      if (!b) return;
      b.Q = parseFloat((e.target as HTMLInputElement).value);
      if (this.elValQ) this.elValQ.textContent = b.Q.toFixed(2);
      this.notifyChange();
    });
    this.elSliderAmount?.addEventListener('input', (e) => {
      const b = this.getSelectedBand();
      if (!b) return;
      b.sidechainAmount = parseFloat((e.target as HTMLInputElement).value);
      this.syncEditorToSelectedBand();
      this.notifyChange();
    });
    this.elSliderDrive?.addEventListener('input', (e) => {
      const b = this.getSelectedBand();
      if (!b) return;
      b.sidechainDrive = parseFloat((e.target as HTMLInputElement).value);
      if (this.elValDrive) this.elValDrive.textContent = `${b.sidechainDrive.toFixed(2)}x`;
      this.notifyChange();
    });
    this.elSliderSmooth?.addEventListener('input', (e) => {
      const b = this.getSelectedBand();
      if (!b) return;
      b.smoothing = parseFloat((e.target as HTMLInputElement).value);
      if (this.elValSmooth) {
        this.elValSmooth.textContent = `${Math.round(b.smoothing * 1000)} ms`;
      }
      this.notifyChange();
    });

    this.uiBound = true;
    this.resizeCanvas();
    this.setMasterBypass(this.masterBypass, false);
    this.renderBandPills();
    this.syncEditorToSelectedBand();
  }
}

// ---------------------------------------------------------------------------
// Application State & Audio Engine
// ---------------------------------------------------------------------------

const state: AppState = {
  isPlaying: false,
  audioInitialized: false,
  activeTab: 'sequencer',
  bpm: DEFAULT_BPM,
  swingPct: 0,
  rootKey: 'F',
  octave: 1,
  currentStep: -1,
  lastStepRendered: -1,
  scopeMode: 'dual',
  activeSeqId: 'factory_seq_fullon_f#1',
  activeVoiceId: 'factory_voice_fullon_deep2',
  userSequences: [],
  userVoices: [],
  saveDialogTarget: null,
  wavOptions: { bars: 4, stem: 'bass', includeTail: false },
  kickEnabled: true,
  kickVol: -2.0,
  kickPunch: 65,
  kickDecay: 36,
  steps: Array.from({ length: 16 }, (_, i) => ({
    active: i % 4 !== 0,
    accent: i % 4 === 2,
    semitone: 0,
    gate: 0.72,
  })),
  synth: {
    waveform: 'sawtooth',
    fatSpread: 18,
    subMix: 32,
    phaseRetrig: true,
    cutoff: 135,
    resonance: 4.5,
    envAmt: 2400,
    fltDecay: 82,
    accentBoost: 35,
    ampAttack: 2,
    ampDecay: 125,
    ampSustain: 0.2,
    ampRelease: 22,
    drive: 18,
    hpf: 30,
    midCut: -3.5,
    bassVol: -1.5,
    sidechainEQ: createDefaultSidechainEQ(),
    scEnabled: true,
    scDepth: 85,
    scAttack: 2.0,
    scHold: 15,
    scRelease: 75,
    scCurve: 'exponential',
    startPhase: 0,
    microDelay: 0.0,
    phaseInvert: false,
  },
};

const sidechainEQ = new SidechainEQ(state.synth.sidechainEQ, (serialized) => {
  state.synth.sidechainEQ = serialized;
});

const audio: AudioEngine = {
  lastScScheduleEnd: 0,
  sidechainEQ,
  masterLimiter: null,
  masterTap: null,
  stdOsc: null,
  fatOsc: null,
  stdOscGain: null,
  fatOscGain: null,
  subOsc: null,
  subGain: null,
  lastAppliedPhase: 0,
  filter: null,
  filterEnv: null,
  ampEnv: null,
  distortion: null,
  hpf: null,
  midEQ: null,
  sidechainGain: null,
  polarityGain: null,
  microDelay: null,
  bassVol: null,
  bassAnalyser: null,
  kickBus: null,
  kickMuteGain: null,
  kickVol: null,
  kickAnalyser: null,
  kickSynth: null,
  kickClick: null,
  kickClickGain: null,
};

let btContextConfigured = false;
let initAudioPromise: Promise<void> | null = null;

function ensureBluetoothSafeContext(): void {
  if (btContextConfigured || typeof Tone === 'undefined') return;
  const ctx = Tone.getContext() as { lookAhead?: number; updateInterval?: number };
  ctx.lookAhead = 0.16;
  ctx.updateInterval = 0.05;
  btContextConfigured = true;
}

async function initAudioEngine(): Promise<void> {
  if (initAudioPromise) return initAudioPromise;
  initAudioPromise = (async () => {
    ensureBluetoothSafeContext();
    if (state.audioInitialized) {
      const ctx = Tone.getContext() as { state?: string; resume?: () => Promise<void> };
      if (ctx.state !== 'running' && typeof ctx.resume === 'function') {
        await ctx.resume();
      }
      return;
    }

    await Tone.start();
    const ctors = getToneCtors();

    // Tap masterLimiter through createMasterAudioTap; NEVER connect straight to destination.
    audio.masterLimiter = new Tone.Limiter(-1.0);
    audio.masterTap = createMasterAudioTap(audio.masterLimiter);

    const isFat = state.synth.waveform === 'fatsawtooth';
    audio.stdOsc = new Tone.Oscillator({
      type: isFat ? 'sawtooth' : state.synth.waveform,
      frequency: 43.65,
      phase: state.synth.startPhase,
    }) as unknown as JamBassOscNode;
    audio.fatOsc = new Tone.FatOscillator({
      type: 'sawtooth',
      frequency: 43.65,
      count: 3,
      spread: state.synth.fatSpread,
      phase: state.synth.startPhase,
    }) as unknown as JamBassOscNode;
    if (isFat) audio.fatOsc.start();
    else audio.stdOsc.start();

    audio.stdOscGain = new Tone.Gain(isFat ? 0 : 1) as unknown as JamBassGainNode;
    audio.fatOscGain = new Tone.Gain(isFat ? 1 : 0) as unknown as JamBassGainNode;
    audio.subOsc = new Tone.Oscillator({
      type: 'sine',
      frequency: 21.825,
      phase: state.synth.startPhase,
    }) as unknown as JamBassOscNode;
    if (state.synth.subMix > 0) audio.subOsc.start();
    audio.subGain = new Tone.Gain((state.synth.subMix / 100) * 0.6) as unknown as JamBassGainNode;
    audio.lastAppliedPhase = state.synth.startPhase;

    audio.filter = new ctors.Filter({
      type: 'lowpass',
      frequency: state.synth.cutoff,
      rolloff: -24,
      Q: state.synth.resonance,
    });
    audio.filterEnv = new Tone.FrequencyEnvelope({
      attack: 0.002,
      decay: Math.max(0.005, state.synth.fltDecay / 1000),
      sustain: 0.0,
      release: 0.025,
      baseFrequency: state.synth.cutoff,
      octaves: hzToOctaves(state.synth.cutoff, state.synth.envAmt),
      exponent: 2.6,
    }) as unknown as JamBassEnvNode;
    audio.filterEnv.connect(audio.filter.frequency);

    audio.ampEnv = new Tone.AmplitudeEnvelope({
      attack: Math.max(0.001, state.synth.ampAttack / 1000),
      decay: Math.max(0.01, state.synth.ampDecay / 1000),
      sustain: state.synth.ampSustain,
      release: Math.max(0.005, state.synth.ampRelease / 1000),
    }) as unknown as JamBassEnvNode;

    audio.distortion = new ctors.Distortion({
      distortion: (state.synth.drive / 100) * 0.45,
      oversample: 'none',
    });
    audio.hpf = new ctors.Filter({
      type: 'highpass',
      frequency: state.synth.hpf,
      rolloff: -12,
    });
    audio.midEQ = new ctors.Filter({
      type: 'peaking',
      frequency: 300,
      Q: 1.6,
      gain: state.synth.midCut,
    });
    audio.sidechainEQ.initAudio();
    audio.sidechainGain = new Tone.Gain(1.0) as unknown as JamBassGainNode;
    audio.polarityGain = new Tone.Gain(
      state.synth.phaseInvert ? -1 : 1,
    ) as unknown as JamBassGainNode;
    audio.microDelay = new Tone.Delay({
      delayTime: Math.min(0.05, Math.max(0, state.synth.microDelay / 1000)),
      maxDelay: 0.1,
    }) as unknown as JamBassDelayNode;
    audio.bassVol = new Tone.Volume(state.synth.bassVol) as unknown as JamBassVolumeNode;
    audio.bassAnalyser = new Tone.Analyser('waveform', 256);

    audio.stdOsc.connect(audio.stdOscGain);
    audio.fatOsc.connect(audio.fatOscGain);
    audio.stdOscGain.connect(audio.filter);
    audio.fatOscGain.connect(audio.filter);
    audio.subOsc.connect(audio.subGain);
    audio.subGain.connect(audio.filter);
    audio.filter.connect(audio.ampEnv);
    audio.ampEnv.connect(audio.distortion);
    audio.distortion.connect(audio.hpf);
    audio.hpf.connect(audio.midEQ);
    if (audio.sidechainEQ.input && audio.sidechainEQ.output) {
      audio.midEQ.connect(audio.sidechainEQ.input);
      audio.sidechainEQ.output.connect(audio.sidechainGain);
    } else {
      audio.midEQ.connect(audio.sidechainGain);
    }
    audio.sidechainGain.connect(audio.polarityGain);
    audio.polarityGain.connect(audio.microDelay);
    audio.microDelay.connect(audio.bassVol);
    audio.bassVol.connect(audio.bassAnalyser);
    audio.bassVol.connect(audio.masterLimiter);

    audio.kickBus = new Tone.Gain(1.0) as unknown as JamBassGainNode;
    audio.kickMuteGain = new Tone.Gain(
      state.kickEnabled ? 1.0 : 0.0,
    ) as unknown as JamBassGainNode;
    audio.kickVol = new Tone.Volume(state.kickVol) as unknown as JamBassVolumeNode;
    audio.kickAnalyser = new Tone.Analyser('waveform', 256);
    audio.kickSynth = new ctors.MembraneSynth({
      pitchDecay: Math.max(0.01, state.kickDecay / 1000),
      octaves: 5.5,
      oscillator: { type: 'sine' },
      envelope: { attack: 0.001, decay: 0.21, sustain: 0.0, release: 0.04 },
    });
    audio.kickSynth.connect(audio.kickBus);

    audio.kickClick = new ctors.NoiseSynth({
      noise: { type: 'white' },
      envelope: { attack: 0.0005, decay: 0.011, sustain: 0, release: 0.004 },
    });
    const clickFilter = new ctors.Filter({ type: 'bandpass', frequency: 3600, Q: 2.0 });
    audio.kickClickGain = new Tone.Gain(
      (state.kickPunch / 100) * 0.4,
    ) as unknown as JamBassGainNode;
    audio.kickClick.connect(clickFilter);
    clickFilter.connect(audio.kickClickGain);
    audio.kickClickGain.connect(audio.kickBus);

    if (audio.sidechainEQ.scBuses.kick) {
      audio.kickBus.connect(audio.sidechainEQ.scBuses.kick);
    }
    audio.kickBus.connect(audio.kickMuteGain);
    audio.kickMuteGain.connect(audio.kickVol);
    audio.kickVol.connect(audio.kickAnalyser);
    audio.kickVol.connect(audio.masterLimiter);

    state.audioInitialized = true;
    syncAudioEngineToState();
  })();

  try {
    await initAudioPromise;
  } finally {
    initAudioPromise = null;
  }
}

function triggerSidechainDuck(time: number): void {
  if (!audio.sidechainGain) return;
  const g = audio.sidechainGain.gain;
  if (!state.synth.scEnabled || state.synth.scDepth <= 0) {
    g.cancelScheduledValues?.(time);
    g.setValueAtTime?.(1.0, time);
    return;
  }
  const t0 = Math.max(time, audio.lastScScheduleEnd + 0.0001);
  const floorGain = Math.max(
    0.0001,
    1 - Math.min(1, Math.max(0, state.synth.scDepth / 100)) * 0.9999,
  );
  const tAttackEnd = t0 + Math.max(0.0005, state.synth.scAttack / 1000);
  const tHoldEnd = tAttackEnd + Math.max(0, state.synth.scHold / 1000);
  const tReleaseEnd = tHoldEnd + Math.max(0.01, state.synth.scRelease / 1000);
  audio.lastScScheduleEnd = tReleaseEnd;

  g.cancelScheduledValues?.(t0);
  g.setValueAtTime?.(1.0, t0);
  g.linearRampToValueAtTime?.(floorGain, tAttackEnd);
  g.setValueAtTime?.(floorGain, tHoldEnd);
  if (state.synth.scCurve === 'exponential') {
    g.exponentialRampToValueAtTime?.(1.0, tReleaseEnd);
  } else {
    g.linearRampToValueAtTime?.(1.0, tReleaseEnd);
  }
}

function triggerBassFrequency(freq: number, time: number): void {
  const isFat = state.synth.waveform === 'fatsawtooth';
  if (isFat) {
    audio.fatOsc?.frequency.setValueAtTime?.(freq, time);
  } else {
    audio.stdOsc?.frequency.setValueAtTime?.(freq, time);
  }
  if (state.synth.subMix > 0) {
    audio.subOsc?.frequency.setValueAtTime?.(freq * 0.5, time);
  }
  if (state.synth.phaseRetrig && audio.lastAppliedPhase !== state.synth.startPhase) {
    if (audio.stdOsc) audio.stdOsc.phase = state.synth.startPhase;
    if (audio.fatOsc) audio.fatOsc.phase = state.synth.startPhase;
    if (audio.subOsc) audio.subOsc.phase = state.synth.startPhase;
    audio.lastAppliedPhase = state.synth.startPhase;
  }
}

function handleStepTrigger(time: number, stepIdx: number): void {
  if (!state.audioInitialized) return;
  if (stepIdx % 4 === 0) {
    if (audio.kickSynth) {
      audio.kickSynth.triggerAttackRelease(
        Math.max(40, Math.min(58, midiToFreq(getMidiNote(state.rootKey, 1, 0)))),
        '16n',
        time,
        0.95,
      );
      if (state.kickPunch > 0 && audio.kickClick) {
        audio.kickClick.triggerAttackRelease('64n', time, 0.85);
      }
    }
    triggerSidechainDuck(time);
  }

  const stepData = state.steps[stepIdx];
  if (stepData && stepData.active && audio.filterEnv && audio.ampEnv) {
    const midiNote = getMidiNote(state.rootKey, state.octave, stepData.semitone);
    const freq = midiToFreq(midiNote);
    triggerBassFrequency(freq, time);
    const boostMult = stepData.accent ? 1 + (state.synth.accentBoost / 100) * 0.65 : 1.0;
    audio.filterEnv.baseFrequency = state.synth.cutoff;
    audio.filterEnv.octaves = hzToOctaves(state.synth.cutoff, state.synth.envAmt * boostMult);
    const gateSec = Math.max(0.015, (60 / state.bpm / 4) * stepData.gate);
    audio.filterEnv.triggerAttackRelease(gateSec, time);
    audio.ampEnv.triggerAttackRelease(gateSec, time, stepData.accent ? 1.0 : 0.84);
    bridge.hardwareMidi.sendNoteTrigger(midiNote, stepData.accent ? 127 : 107, gateSec, 0, time);
  }
}

let activeHardwareMidiNote: number | null = null;

function handleHardwareMidiNote(input: {
  channel: number;
  note: number;
  velocity: number;
  isOn: boolean;
  scheduledAudioTimeSec: number;
}): void {
  if (!state.audioInitialized || !audio.filterEnv || !audio.ampEnv) return;
  if (input.isOn) {
    activeHardwareMidiNote = input.note;
    const freq = midiToFreq(input.note);
    const normVel = Math.max(0.1, Math.min(1, input.velocity / 127));
    const isAccent = input.velocity > 100;
    const boostMult = isAccent ? 1 + (state.synth.accentBoost / 100) * 0.65 : 1.0;
    triggerBassFrequency(freq, input.scheduledAudioTimeSec);
    audio.filterEnv.baseFrequency = state.synth.cutoff;
    audio.filterEnv.octaves = hzToOctaves(state.synth.cutoff, state.synth.envAmt * boostMult);
    audio.filterEnv.triggerAttack?.(input.scheduledAudioTimeSec, 1);
    audio.ampEnv.triggerAttack?.(input.scheduledAudioTimeSec, normVel);
  } else if (activeHardwareMidiNote === null || activeHardwareMidiNote === input.note) {
    activeHardwareMidiNote = null;
    audio.filterEnv.triggerRelease?.(input.scheduledAudioTimeSec);
    audio.ampEnv.triggerRelease?.(input.scheduledAudioTimeSec);
  }
}

function handleRemoteMidiNote(input: RemoteMidiNoteInput): void {
  if (!state.audioInitialized || !audio.filterEnv || !audio.ampEnv) return;
  if (input.isOn) {
    // Active-sequencer guard: do not override a running non-empty bass sequence.
    if (input.isSequencerPlaying && state.steps.some((s) => s.active)) {
      return;
    }
    const freq = midiToFreq(input.note);
    const normVel = Math.max(0.1, Math.min(1, input.velocity / 127));
    const isAccent = input.velocity > 100;
    const boostMult = isAccent ? 1 + (state.synth.accentBoost / 100) * 0.65 : 1.0;
    triggerBassFrequency(freq, input.scheduledAudioTimeSec);
    audio.filterEnv.baseFrequency = state.synth.cutoff;
    audio.filterEnv.octaves = hzToOctaves(state.synth.cutoff, state.synth.envAmt * boostMult);
    audio.filterEnv.triggerAttack?.(input.scheduledAudioTimeSec, 1);
    audio.ampEnv.triggerAttack?.(input.scheduledAudioTimeSec, normVel);
  } else {
    audio.filterEnv.triggerRelease?.(input.scheduledAudioTimeSec);
    audio.ampEnv.triggerRelease?.(input.scheduledAudioTimeSec);
  }
}

function syncAudioEngineToState(): void {
  if (!state.audioInitialized) return;
  const s = state.synth;
  if (typeof Tone !== 'undefined' && Tone.Transport?.bpm) {
    Tone.Transport.bpm.value = state.bpm;
  }
  const isFat = s.waveform === 'fatsawtooth';
  if (audio.stdOsc && !isFat) audio.stdOsc.type = s.waveform;
  if (audio.fatOsc) audio.fatOsc.spread = s.fatSpread;
  if (isFat) {
    if (audio.fatOsc && audio.fatOsc.state !== 'started') audio.fatOsc.start();
    if (audio.stdOsc && audio.stdOsc.state === 'started') audio.stdOsc.stop();
  } else {
    if (audio.stdOsc && audio.stdOsc.state !== 'started') audio.stdOsc.start();
    if (audio.fatOsc && audio.fatOsc.state === 'started') audio.fatOsc.stop();
  }
  if (audio.subOsc) {
    if (s.subMix > 0) {
      if (audio.subOsc.state !== 'started') audio.subOsc.start();
    } else if (audio.subOsc.state === 'started') {
      audio.subOsc.stop();
    }
  }
  if (audio.lastAppliedPhase !== s.startPhase) {
    if (audio.stdOsc) audio.stdOsc.phase = s.startPhase;
    if (audio.fatOsc) audio.fatOsc.phase = s.startPhase;
    if (audio.subOsc) audio.subOsc.phase = s.startPhase;
    audio.lastAppliedPhase = s.startPhase;
  }
  if (audio.stdOscGain) audio.stdOscGain.gain.value = isFat ? 0 : 1;
  if (audio.fatOscGain) audio.fatOscGain.gain.value = isFat ? 1 : 0;
  if (audio.subGain) audio.subGain.gain.value = (s.subMix / 100) * 0.6;
  if (audio.filter) {
    audio.filter.frequency.value = s.cutoff;
    audio.filter.Q.value = s.resonance;
  }
  if (audio.filterEnv) {
    audio.filterEnv.baseFrequency = s.cutoff;
    audio.filterEnv.decay = Math.max(0.005, s.fltDecay / 1000);
    audio.filterEnv.octaves = hzToOctaves(s.cutoff, s.envAmt);
  }
  if (audio.ampEnv) {
    audio.ampEnv.attack = Math.max(0.001, s.ampAttack / 1000);
    audio.ampEnv.decay = Math.max(0.01, s.ampDecay / 1000);
    audio.ampEnv.sustain = s.ampSustain;
    audio.ampEnv.release = Math.max(0.005, s.ampRelease / 1000);
  }
  if (audio.distortion) audio.distortion.distortion = (s.drive / 100) * 0.45;
  if (audio.hpf) audio.hpf.frequency.value = s.hpf;
  if (audio.midEQ) audio.midEQ.gain.value = s.midCut;
  if (audio.bassVol) audio.bassVol.volume.value = s.bassVol;
  audio.sidechainEQ.setMasterBypass(Boolean(s.sidechainEQ?.bypass), false);
  if (!s.scEnabled && audio.sidechainGain) {
    const now = Tone.now();
    audio.sidechainGain.gain.cancelScheduledValues?.(now);
    audio.sidechainGain.gain.setValueAtTime?.(1.0, now);
  }
  if (audio.polarityGain) audio.polarityGain.gain.value = s.phaseInvert ? -1 : 1;
  if (audio.microDelay) {
    audio.microDelay.delayTime.value = Math.min(0.09, Math.max(0, s.microDelay / 1000));
  }
  if (audio.kickMuteGain) {
    if (audio.kickMuteGain.gain.rampTo) {
      audio.kickMuteGain.gain.rampTo(state.kickEnabled ? 1.0 : 0.0, 0.01);
    } else {
      audio.kickMuteGain.gain.value = state.kickEnabled ? 1.0 : 0.0;
    }
  }
  if (audio.kickVol) audio.kickVol.volume.value = state.kickVol;
  if (audio.kickClickGain) audio.kickClickGain.gain.value = (state.kickPunch / 100) * 0.4;
  if (audio.kickSynth) audio.kickSynth.pitchDecay = Math.max(0.01, state.kickDecay / 1000);
}

// ---------------------------------------------------------------------------
// DOM Cache & UI Rendering (strictly textContent / createElement — no innerHTML)
// ---------------------------------------------------------------------------

const domCache = {
  hudStep: null as HTMLElement | null,
  valPhaseCorr: null as HTMLElement | null,
  scopeCanvas: null as HTMLCanvasElement | null,
  scopeCtx: null as CanvasRenderingContext2D | null,
  scopeW: 0,
  scopeH: 0,
  oledProg: new Array<HTMLElement | null>(16).fill(null),
  stepLed: new Array<HTMLElement | null>(16).fill(null),
  stepCol: new Array<HTMLElement | null>(16).fill(null),
};

function cacheStaticDomRefs(): void {
  domCache.hudStep = document.getElementById('hud-step');
  domCache.valPhaseCorr = document.getElementById('val-phase-corr');
  domCache.scopeCanvas = document.getElementById('canvas-scope') as HTMLCanvasElement | null;
  domCache.scopeCtx = domCache.scopeCanvas ? domCache.scopeCanvas.getContext('2d') : null;
  resizeScopeCanvas();
}

function resizeScopeCanvas(): void {
  const canvas = domCache.scopeCanvas;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  const dpr = window.devicePixelRatio || 1;
  domCache.scopeW = rect.width;
  domCache.scopeH = rect.height;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  domCache.scopeCtx?.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function renderOledProgressBar(): void {
  const bar = document.getElementById('oled-progress-grid');
  if (!bar) return;
  clearChildren(bar);
  for (let i = 0; i < 16; i += 1) {
    const seg = document.createElement('span');
    seg.id = `oled-prog-${i}`;
    seg.className = 'h-2 rounded-sm bg-oled-outline';
    bar.appendChild(seg);
    domCache.oledProg[i] = seg;
  }
}

function renderSequencerGrid(): void {
  const grid = document.getElementById('sequencer-grid');
  if (!grid) return;
  clearChildren(grid);

  for (let beat = 0; beat < 4; beat += 1) {
    const beatCard = document.createElement('div');
    beatCard.className =
      'rounded brushed-gunmetal-recess border border-metal-gunmetal-border p-3 flex flex-col gap-2.5';

    const header = document.createElement('div');
    header.className =
      'flex items-center justify-between px-1 pb-1.5 border-b border-metal-gunmetal-border';

    const headerLeft = document.createElement('div');
    headerLeft.className = 'flex items-center gap-2';

    const beatTitle = document.createElement('span');
    beatTitle.className = 'font-mono text-[11px] font-bold text-oled-on-surface';
    beatTitle.textContent = `BEAT ${beat + 1}`;
    headerLeft.appendChild(beatTitle);

    const kickTag = document.createElement('span');
    kickTag.className =
      'px-1.5 py-0.5 rounded bg-oled-surface border border-oled-gold font-mono text-[9px] font-bold text-oled-gold';
    kickTag.textContent = '4x4 KICK .1';
    headerLeft.appendChild(kickTag);

    const stepsSpan = document.createElement('span');
    stepsSpan.className = 'font-mono text-[10px] text-oled-on-surface';
    stepsSpan.textContent = `STEPS ${beat * 4 + 1}–${beat * 4 + 4}`;

    header.appendChild(headerLeft);
    header.appendChild(stepsSpan);
    beatCard.appendChild(header);

    const stepsRow = document.createElement('div');
    stepsRow.className = 'grid grid-cols-4 gap-2 flex-1';

    for (let sub = 0; sub < 4; sub += 1) {
      const stepIdx = beat * 4 + sub;
      const step = state.steps[stepIdx];
      const isDownbeat = sub === 0;

      const col = document.createElement('div');
      col.id = `step-col-${stepIdx}`;
      col.className =
        'rounded bg-oled-surface border border-oled-outline p-2 flex flex-col justify-between gap-2 transition-colors oled-bezel';

      const topBar = document.createElement('div');
      topBar.className = 'flex items-center justify-between';

      const idxLabel = document.createElement('span');
      idxLabel.className = `font-mono text-[10px] font-bold ${
        isDownbeat ? 'text-oled-amber' : 'text-slate-300'
      }`;
      idxLabel.textContent = `${String(stepIdx + 1).padStart(2, '0')}${isDownbeat ? '·K' : ''}`;

      const led = document.createElement('span');
      led.id = `step-led-${stepIdx}`;
      led.className = 'w-2 h-2 rounded-full bg-oled-outline transition-all';

      topBar.appendChild(idxLabel);
      topBar.appendChild(led);
      col.appendChild(topBar);

      const gateBtn = document.createElement('button');
      gateBtn.type = 'button';
      gateBtn.className = `w-full py-2.5 rounded font-mono text-xs font-bold transition-all cursor-pointer ${
        step.active
          ? 'bg-oled-blue text-oled-on-blue led-cyan'
          : 'bg-oled-surface-elevated text-slate-400 border border-oled-outline hover:text-oled-on-surface'
      }`;
      gateBtn.textContent = step.active
        ? freqToNoteLabel(getMidiNote(state.rootKey, state.octave, step.semitone))
        : 'REST';
      gateBtn.addEventListener('click', () => {
        step.active = !step.active;
        renderSequencerGrid();
        notifyPatternEdited();
      });
      col.appendChild(gateBtn);

      const accBtn = document.createElement('button');
      accBtn.type = 'button';
      accBtn.className = `w-full py-1 rounded font-mono text-[10px] font-bold transition-all cursor-pointer ${
        step.accent
          ? 'bg-oled-gold text-oled-on-gold led-amber'
          : 'bg-oled-surface-elevated text-slate-300 border border-oled-outline hover:text-oled-on-surface'
      }`;
      accBtn.textContent = step.accent ? 'ACCENT ★' : 'ACCENT';
      accBtn.addEventListener('click', () => {
        step.accent = !step.accent;
        if (step.accent && !step.active) step.active = true;
        renderSequencerGrid();
        notifyPatternEdited();
      });
      col.appendChild(accBtn);

      const pitchWrap = document.createElement('div');
      const pitchLbl = document.createElement('div');
      pitchLbl.className = 'text-[9px] font-mono text-slate-400 mb-0.5';
      pitchLbl.textContent = 'PITCH';
      pitchWrap.appendChild(pitchLbl);

      const pitchSel = document.createElement('select');
      pitchSel.className =
        'w-full bg-oled-surface-elevated text-oled-on-surface font-mono text-[10px] font-semibold rounded px-1 py-1 border border-oled-outline focus:outline-none focus:border-oled-blue cursor-pointer';
      for (let st = 0; st <= 12; st += 1) {
        const opt = document.createElement('option');
        opt.value = String(st);
        opt.textContent = st === 0 ? '0 st (Root)' : `+${st} st`;
        if (step.semitone === st) opt.selected = true;
        pitchSel.appendChild(opt);
      }
      pitchSel.addEventListener('change', (e) => {
        step.semitone = parseInt((e.target as HTMLSelectElement).value, 10);
        renderSequencerGrid();
        notifyPatternEdited();
      });
      pitchWrap.appendChild(pitchSel);
      col.appendChild(pitchWrap);

      const gatePct = Math.round(step.gate * 100);
      const gateWrap = document.createElement('div');
      const gateHeader = document.createElement('div');
      gateHeader.className = 'flex justify-between text-[9px] font-mono text-slate-400 mb-0.5';
      const gateText = document.createElement('span');
      gateText.textContent = 'GATE';
      const gateVal = document.createElement('span');
      gateVal.id = `step-gate-val-${stepIdx}`;
      gateVal.className = 'text-oled-blue';
      gateVal.textContent = `${gatePct}%`;
      gateHeader.appendChild(gateText);
      gateHeader.appendChild(gateVal);
      gateWrap.appendChild(gateHeader);

      const gateRange = document.createElement('input');
      gateRange.type = 'range';
      gateRange.min = '10';
      gateRange.max = '100';
      gateRange.step = '5';
      gateRange.value = String(gatePct);
      gateRange.className = 'w-full';
      gateRange.addEventListener('input', (e) => {
        const v = parseInt((e.target as HTMLInputElement).value, 10);
        step.gate = v / 100;
        const lbl = document.getElementById(`step-gate-val-${stepIdx}`);
        if (lbl) lbl.textContent = `${v}%`;
        notifyPatternEdited();
      });
      gateWrap.appendChild(gateRange);
      col.appendChild(gateWrap);

      stepsRow.appendChild(col);
    }

    beatCard.appendChild(stepsRow);
    grid.appendChild(beatCard);
  }

  for (let i = 0; i < 16; i += 1) {
    domCache.stepLed[i] = document.getElementById(`step-led-${i}`);
    domCache.stepCol[i] = document.getElementById(`step-col-${i}`);
  }
  state.lastStepRendered = -1;
  if (state.currentStep >= 0) updatePlayheadUI(state.currentStep);
}

function updatePlayheadUI(activeIdx: number): void {
  if (domCache.hudStep) {
    domCache.hudStep.textContent =
      activeIdx >= 0 ? String(activeIdx + 1).padStart(2, '0') : '--';
  }
  const prevIdx = state.lastStepRendered;
  state.lastStepRendered = activeIdx;

  if (activeIdx < 0 || prevIdx < 0 || activeIdx < prevIdx) {
    for (let i = 0; i < 16; i += 1) {
      const prog = domCache.oledProg[i];
      if (!prog) continue;
      prog.className =
        i === activeIdx
          ? 'h-2 rounded-sm bg-oled-green led-emerald'
          : activeIdx >= 0 && i < activeIdx
            ? 'h-2 rounded-sm bg-oled-blue'
            : 'h-2 rounded-sm bg-oled-outline';
    }
  } else {
    const prevProg = domCache.oledProg[prevIdx];
    const curProg = domCache.oledProg[activeIdx];
    if (prevProg) prevProg.className = 'h-2 rounded-sm bg-oled-blue';
    if (curProg) curProg.className = 'h-2 rounded-sm bg-oled-green led-emerald';
  }

  if (prevIdx >= 0 && prevIdx !== activeIdx) {
    const prevLed = domCache.stepLed[prevIdx];
    const prevCol = domCache.stepCol[prevIdx];
    if (prevLed) prevLed.className = 'w-2 h-2 rounded-full bg-oled-outline';
    if (prevCol) {
      prevCol.classList.remove('border-oled-green');
      prevCol.classList.add('border-oled-outline');
    }
  }
  if (activeIdx >= 0) {
    const curLed = domCache.stepLed[activeIdx];
    const curCol = domCache.stepCol[activeIdx];
    if (curLed) {
      curLed.className = 'w-2.5 h-2.5 rounded-full bg-oled-green led-emerald scale-110';
    }
    if (curCol) {
      curCol.classList.add('border-oled-green');
      curCol.classList.remove('border-oled-outline');
    }
  }
}

function setText(id: string, value: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function setInputValue(id: string, value: string | number): void {
  const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
  if (el) el.value = String(value);
}

function updateHeaderHUD(): void {
  const rootFreq = midiToFreq(getMidiNote(state.rootKey, state.octave, 0));
  const periodMs = 1000 / rootFreq;
  setText('hud-root-freq', `${rootFreq.toFixed(1)} Hz`);
  setText('hud-step-ms', `${((60 / state.bpm / 4) * 1000).toFixed(1)} ms`);
  setText('hud-root-period', `${periodMs.toFixed(2)} ms`);
  const delayDeg = ((state.synth.microDelay / periodMs) * 360) % 360;
  const totalDeg = Math.round(
    (state.synth.startPhase + delayDeg + (state.synth.phaseInvert ? 180 : 0)) % 360,
  );
  setText(
    'val-micro-delay',
    `${state.synth.microDelay.toFixed(2)} ms (Δ ${Math.round(delayDeg)}°)`,
  );
  setText('hud-total-phase', `${totalDeg}°`);
}

function syncKickUI(): void {
  const kickToggleBtn = document.getElementById('btn-kick-toggle');
  if (kickToggleBtn) {
    kickToggleBtn.textContent = state.kickEnabled ? '4x4 KICK: ON' : '4x4 KICK: OFF';
    kickToggleBtn.className = state.kickEnabled
      ? 'px-2.5 py-1.5 rounded font-mono text-[11px] font-bold bg-oled-gold text-oled-on-gold led-amber transition cursor-pointer'
      : 'px-2.5 py-1.5 rounded font-mono text-[11px] font-bold bg-oled-surface text-oled-on-surface border border-oled-outline transition cursor-pointer';
  }
  setInputValue('input-kick-vol', state.kickVol);
  setText('val-kick-vol', `${state.kickVol.toFixed(1)}dB`);
  setInputValue('input-kick-punch', state.kickPunch);
  setText('val-kick-punch', `${state.kickPunch}%`);
  setInputValue('input-kick-decay', state.kickDecay);
  setText('val-kick-decay', `${state.kickDecay}ms`);
}

function syncOctaveUI(): void {
  document.querySelectorAll<HTMLButtonElement>('.oct-btn').forEach((b) => {
    b.className =
      parseInt(b.dataset.oct ?? '1', 10) === state.octave
        ? 'oct-btn px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-oled-blue text-oled-on-blue cursor-pointer'
        : 'oct-btn px-2 py-0.5 rounded font-mono text-[11px] font-bold text-oled-on-surface hover:text-oled-blue cursor-pointer';
  });
}

function syncSynthUIToState(): void {
  const s = state.synth;
  document.querySelectorAll<HTMLButtonElement>('.wave-btn').forEach((btn) => {
    btn.className =
      btn.dataset.wave === s.waveform
        ? 'wave-btn py-1.5 rounded font-mono text-xs font-bold bg-oled-blue text-oled-on-blue cursor-pointer'
        : 'wave-btn py-1.5 rounded font-mono text-xs font-bold text-oled-on-surface hover:text-oled-blue cursor-pointer';
  });
  const waveNames: Record<JamBassWaveform, string> = {
    sawtooth: 'SAWTOOTH',
    square: 'SQUARE',
    fatsawtooth: 'FAT UNISON SAW',
  };
  setText('val-wave-label', waveNames[s.waveform] ?? s.waveform.toUpperCase());

  const fatInput = document.getElementById('input-fat-spread') as HTMLInputElement | null;
  if (fatInput) {
    fatInput.value = String(s.fatSpread);
    fatInput.disabled = s.waveform !== 'fatsawtooth';
  }
  setText('val-fat-spread', `${s.fatSpread} cents`);
  setInputValue('input-sub-mix', s.subMix);
  setText('val-sub-mix', `${s.subMix}%`);

  const retrigBtn = document.getElementById('btn-phase-retrig');
  if (retrigBtn) {
    retrigBtn.textContent = s.phaseRetrig ? 'PHASE RETRIG: ON' : 'PHASE RETRIG: OFF';
    retrigBtn.className = s.phaseRetrig
      ? 'px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-oled-surface-elevated text-oled-green border border-oled-green cursor-pointer'
      : 'px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-oled-surface-elevated text-slate-400 border border-oled-outline cursor-pointer';
  }

  setInputValue('input-cutoff', s.cutoff);
  setText('val-cutoff', `${s.cutoff} Hz`);
  setInputValue('input-res', s.resonance);
  setText('val-res', s.resonance.toFixed(1));
  setInputValue('input-env-amt', s.envAmt);
  setText('val-env-amt', `${s.envAmt} Hz`);
  setInputValue('input-flt-decay', s.fltDecay);
  setText('val-flt-decay', `${s.fltDecay} ms`);
  setInputValue('input-accent-boost', s.accentBoost);
  setText('val-accent-boost', `${s.accentBoost}%`);

  setInputValue('input-amp-atk', s.ampAttack);
  setText('val-amp-atk', `${s.ampAttack} ms`);
  setInputValue('input-amp-dec', s.ampDecay);
  setText('val-amp-dec', `${s.ampDecay} ms`);
  const susPct = Math.round(s.ampSustain * 100);
  setInputValue('input-amp-sus', susPct);
  setText('val-amp-sus', `${susPct}%`);
  setInputValue('input-amp-rel', s.ampRelease);
  setText('val-amp-rel', `${s.ampRelease} ms`);

  setInputValue('input-drive', s.drive);
  setText('val-drive', `${s.drive}%`);
  setInputValue('input-hpf', s.hpf);
  setText('val-hpf', `${s.hpf} Hz`);
  setInputValue('input-mid-cut', s.midCut);
  setText('val-mid-cut', `${s.midCut.toFixed(1)} dB`);
  setInputValue('input-bass-vol', s.bassVol);
  setText('val-bass-vol', `${s.bassVol.toFixed(1)} dB`);

  const scBtn = document.getElementById('btn-sc-toggle');
  if (scBtn) {
    scBtn.textContent = s.scEnabled ? 'ACTIVE' : 'BYPASS';
    scBtn.className = s.scEnabled
      ? 'px-2.5 py-0.5 rounded font-mono text-[10px] font-bold bg-oled-amber text-oled-on-amber led-rose cursor-pointer'
      : 'px-2.5 py-0.5 rounded font-mono text-[10px] font-bold bg-oled-surface-elevated text-slate-400 border border-oled-outline cursor-pointer';
  }
  setText('btn-sc-curve', s.scCurve === 'exponential' ? 'EXP' : 'LIN');

  const floorGain = Math.max(0.001, 1 - (s.scDepth / 100) * 0.999);
  const dbAtten = s.scDepth === 0 ? 0 : 20 * Math.log10(floorGain);
  setInputValue('input-sc-depth', s.scDepth);
  setText('val-sc-depth', `${s.scDepth}% (${dbAtten.toFixed(1)} dB)`);
  setInputValue('input-sc-atk', s.scAttack);
  setText('val-sc-atk', `${s.scAttack.toFixed(1)}ms`);
  setInputValue('input-sc-hold', s.scHold);
  setText('val-sc-hold', `${s.scHold}ms`);
  setInputValue('input-sc-rel', s.scRelease);
  setText('val-sc-rel', `${s.scRelease}ms`);

  setInputValue('input-start-phase', s.startPhase);
  setText('val-start-phase', `${s.startPhase}°`);
  setInputValue('input-micro-delay', s.microDelay);

  const invBtn = document.getElementById('btn-phase-invert');
  if (invBtn) {
    invBtn.textContent = s.phaseInvert ? 'Ø POLARITY: 180°' : 'Ø POLARITY: 0°';
    invBtn.className = s.phaseInvert
      ? 'px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-oled-gold text-oled-on-gold led-amber cursor-pointer'
      : 'px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-oled-surface-elevated text-oled-on-surface border border-oled-outline cursor-pointer';
  }

  syncKickUI();
  updateHeaderHUD();
  drawVcaEnvelopeCanvas();
  drawSidechainCanvas();
}

function drawVcaEnvelopeCanvas(): void {
  const canvas = document.getElementById('canvas-vca-env') as HTMLCanvasElement | null;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = '#283242';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h * 0.5);
  ctx.lineTo(w, h * 0.5);
  ctx.stroke();

  const s = state.synth;
  const padX = 8;
  const padY = 10;
  const plotW = w - padX * 2;
  const plotH = h - padY * 2;
  const x0 = padX;
  const y0 = h - padY;
  const x1 = x0 + Math.max(4, (s.ampAttack / 30) * (plotW * 0.22));
  const x2 = x1 + Math.max(10, (s.ampDecay / 350) * (plotW * 0.42));
  const x3 = x2 + plotW * 0.16;
  const x4 = Math.min(w - padX, x3 + Math.max(6, (s.ampRelease / 200) * (plotW * 0.2)));
  const susY = padY + (1 - s.ampSustain) * plotH;

  const grad = ctx.createLinearGradient(0, padY, 0, h - padY);
  grad.addColorStop(0, 'rgba(98, 223, 125, 0.3)');
  grad.addColorStop(1, 'rgba(98, 223, 125, 0.0)');
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, padY);
  ctx.lineTo(x2, susY);
  ctx.lineTo(x3, susY);
  ctx.lineTo(x4, y0);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, padY);
  ctx.lineTo(x2, susY);
  ctx.lineTo(x3, susY);
  ctx.lineTo(x4, y0);
  ctx.strokeStyle = '#62DF7D';
  ctx.lineWidth = 2;
  ctx.stroke();
}

function drawSidechainCanvas(): void {
  const canvas = document.getElementById('canvas-sc-curve') as HTMLCanvasElement | null;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = rect.width * dpr;
  canvas.height = rect.height * dpr;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  const w = rect.width;
  const h = rect.height;
  ctx.clearRect(0, 0, w, h);
  const beatMs = (60 / state.bpm) * 1000;
  for (let sub = 1; sub <= 3; sub += 1) {
    const sx = (sub / 4) * w;
    ctx.strokeStyle = sub === 1 ? 'rgba(125, 211, 252, 0.45)' : '#283242';
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, h);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  const s = state.synth;
  const padY = 10;
  const plotH = h - padY * 2;
  const floorY = padY + (s.scEnabled ? s.scDepth / 100 : 0) * plotH;
  const xAtk = Math.min(w, (s.scAttack / beatMs) * w);
  const xHold = Math.min(w, ((s.scAttack + s.scHold) / beatMs) * w);
  const relSpanW = (s.scRelease / beatMs) * w;
  ctx.beginPath();
  ctx.moveTo(0, padY);
  ctx.lineTo(xAtk, floorY);
  ctx.lineTo(xHold, floorY);
  for (let i = 1; i <= 28; i += 1) {
    const t = i / 28;
    const curve = s.scCurve === 'exponential' ? Math.pow(t, 2.2) : t;
    ctx.lineTo(Math.min(w, xHold + t * relSpanW), floorY - curve * (floorY - padY));
  }
  if (xHold + relSpanW < w) ctx.lineTo(w, padY);
  ctx.strokeStyle = s.scEnabled ? '#FF8C56' : '#64748b';
  ctx.lineWidth = 2;
  ctx.stroke();
}

let lastVisualFrameMs = 0;
const VISUAL_FRAME_INTERVAL_MS = 33;

function drawIdleScope(): void {
  const ctx = domCache.scopeCtx;
  const w = domCache.scopeW;
  const h = domCache.scopeH;
  if (!ctx || w === 0 || h === 0) return;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = '#283242';
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(0, h * 0.5);
  ctx.lineTo(w, h * 0.5);
  ctx.stroke();
  ctx.setLineDash([]);
}

function renderOscilloscopeLoop(now: number): void {
  if (
    state.isPlaying &&
    !document.hidden &&
    now - lastVisualFrameMs >= VISUAL_FRAME_INTERVAL_MS
  ) {
    lastVisualFrameMs = now;
    const ctx = domCache.scopeCtx;
    const w = domCache.scopeW;
    const h = domCache.scopeH;
    if (ctx && w > 0 && h > 0) {
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = '#283242';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, h * 0.5);
      ctx.lineTo(w, h * 0.5);
      ctx.stroke();
      ctx.setLineDash([]);

      if (state.audioInitialized && audio.bassAnalyser && audio.kickAnalyser) {
        const bassBuf = audio.bassAnalyser.getValue();
        const kickBuf = audio.kickAnalyser.getValue();
        const len = Math.min(bassBuf.length, kickBuf.length);
        let sumBK = 0;
        let sumB2 = 0;
        let sumK2 = 0;
        for (let i = 0; i < len; i += 1) {
          const b = bassBuf[i];
          const k = kickBuf[i];
          sumBK += b * k;
          sumB2 += b * b;
          sumK2 += k * k;
        }
        const denom = Math.sqrt(sumB2 * sumK2);
        const corrEl = domCache.valPhaseCorr;
        if (corrEl && denom > 0.0005) {
          const corr = Math.max(-1, Math.min(1, sumBK / denom));
          corrEl.textContent = `${corr >= 0 ? '+' : ''}${corr.toFixed(2)}`;
          corrEl.className =
            corr >= 0.2
              ? 'text-xs font-mono font-bold text-oled-green'
              : corr >= -0.2
                ? 'text-xs font-mono font-bold text-oled-gold'
                : 'text-xs font-mono font-bold text-oled-amber';
        }
        if (state.scopeMode === 'dual') {
          ctx.beginPath();
          for (let i = 0; i < len; i += 2) {
            const x = (i / (len - 1)) * w;
            const y = h * 0.5 - kickBuf[i] * (h * 0.42);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = 'rgba(255, 140, 86, 0.85)';
          ctx.lineWidth = 1.5;
          ctx.stroke();

          ctx.beginPath();
          for (let i = 0; i < len; i += 2) {
            const x = (i / (len - 1)) * w;
            const y = h * 0.5 - bassBuf[i] * (h * 0.42);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = '#7DD3FC';
          ctx.lineWidth = 1.6;
          ctx.stroke();
        } else {
          ctx.beginPath();
          for (let i = 0; i < len; i += 2) {
            const x = (i / (len - 1)) * w;
            const y = h * 0.5 - (bassBuf[i] + kickBuf[i]) * 0.5 * (h * 0.45);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = '#62DF7D';
          ctx.lineWidth = 1.8;
          ctx.stroke();
        }
      }
    }
    if (state.activeTab === 'sound') sidechainEQ.renderFrame();
  }
  requestAnimationFrame(renderOscilloscopeLoop);
}

let toastTimer: number | null = null;
function showToast(msg: string, isError = false): void {
  const toast = document.getElementById('studio-toast');
  if (!toast) return;
  setText('studio-toast-msg', msg);
  toast.className = `fixed bottom-4 right-4 z-50 bg-oled-surface border ${
    isError ? 'border-oled-amber text-oled-amber' : 'border-oled-blue text-oled-on-surface'
  } font-mono text-xs px-4 py-2.5 rounded shadow-2xl flex items-center gap-2 oled-bezel`;
  toast.classList.remove('hidden');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.add('hidden'), 2600);
}

// ---------------------------------------------------------------------------
// Preset Management
// ---------------------------------------------------------------------------

function loadLibrariesFromStorage(): void {
  try {
    const rawSeq = localStorage.getItem(STORAGE_KEYS.SEQUENCES);
    if (rawSeq) {
      const parsed: unknown = JSON.parse(rawSeq);
      if (Array.isArray(parsed)) state.userSequences = parsed as SequencePreset[];
    }
  } catch {
    // Ignore storage parse errors.
  }
  try {
    const rawVoice = localStorage.getItem(STORAGE_KEYS.VOICES);
    if (rawVoice) {
      const parsed: unknown = JSON.parse(rawVoice);
      if (Array.isArray(parsed)) state.userVoices = parsed as VoicePreset[];
    }
  } catch {
    // Ignore storage parse errors.
  }
}

function persistLibrariesToStorage(): void {
  try {
    localStorage.setItem(STORAGE_KEYS.SEQUENCES, JSON.stringify(state.userSequences));
    localStorage.setItem(STORAGE_KEYS.VOICES, JSON.stringify(state.userVoices));
  } catch {
    showToast('Browser storage full', true);
  }
}

function renderSequenceSelector(): void {
  const select = document.getElementById('select-seq-preset') as HTMLSelectElement | null;
  if (!select) return;
  clearChildren(select);
  const fGroup = document.createElement('optgroup');
  fGroup.label = 'Factory Sequences';
  FACTORY_SEQUENCES.forEach((seq) => {
    const o = document.createElement('option');
    o.value = seq.id;
    o.textContent = seq.name;
    if (seq.id === state.activeSeqId) o.selected = true;
    fGroup.appendChild(o);
  });
  select.appendChild(fGroup);
  if (state.userSequences.length > 0) {
    const uGroup = document.createElement('optgroup');
    uGroup.label = 'User Saved Sequences';
    state.userSequences.forEach((seq) => {
      const o = document.createElement('option');
      o.value = seq.id;
      o.textContent = `★ ${seq.name}`;
      if (seq.id === state.activeSeqId) o.selected = true;
      uGroup.appendChild(o);
    });
    select.appendChild(uGroup);
  }
  const delBtn = document.getElementById('btn-seq-delete') as HTMLButtonElement | null;
  if (delBtn) delBtn.disabled = !state.userSequences.some((s) => s.id === state.activeSeqId);
}

function renderVoiceSelector(): void {
  const select = document.getElementById('select-voice-preset') as HTMLSelectElement | null;
  if (!select) return;
  clearChildren(select);
  const fGroup = document.createElement('optgroup');
  fGroup.label = 'Factory Voice Patches';
  FACTORY_VOICES.forEach((v) => {
    const o = document.createElement('option');
    o.value = v.id;
    o.textContent = v.name;
    if (v.id === state.activeVoiceId) o.selected = true;
    fGroup.appendChild(o);
  });
  select.appendChild(fGroup);
  if (state.userVoices.length > 0) {
    const uGroup = document.createElement('optgroup');
    uGroup.label = 'User Saved Voices';
    state.userVoices.forEach((v) => {
      const o = document.createElement('option');
      o.value = v.id;
      o.textContent = `★ ${v.name}`;
      if (v.id === state.activeVoiceId) o.selected = true;
      uGroup.appendChild(o);
    });
    select.appendChild(uGroup);
  }
  const delBtn = document.getElementById('btn-voice-delete') as HTMLButtonElement | null;
  if (delBtn) delBtn.disabled = !state.userVoices.some((v) => v.id === state.activeVoiceId);
}

function loadSequenceById(id: string): void {
  const found = [...FACTORY_SEQUENCES, ...state.userSequences].find((s) => s.id === id);
  if (!found) return;
  state.activeSeqId = found.id;
  state.steps = cloneSteps(found.steps);
  if (typeof found.bpm === 'number') {
    bridge.setBpm(clampBpmSession(found.bpm));
  }
  if (found.rootKey && JAMBASS_NOTES.includes(found.rootKey)) {
    state.rootKey = found.rootKey;
    setInputValue('select-key', state.rootKey);
  }
  if (
    found.octave >= JAMBASS_MIN_OCTAVE &&
    found.octave <= JAMBASS_MAX_OCTAVE
  ) {
    state.octave = found.octave;
    syncOctaveUI();
  }
  renderSequenceSelector();
  renderSequencerGrid();
  updateHeaderHUD();
  syncAudioEngineToState();
  notifyPatternEdited();
}

function loadVoiceById(id: string): void {
  const found = [...FACTORY_VOICES, ...state.userVoices].find((v) => v.id === id);
  if (!found) return;
  state.activeVoiceId = found.id;
  const cloned = cloneSynthParams(found.params);
  Object.assign(state.synth, cloned);
  sidechainEQ.loadConfig(state.synth.sidechainEQ, false);
  renderVoiceSelector();
  syncSynthUIToState();
  syncAudioEngineToState();

  // Notify peers of updated voice parameters.
  (Object.keys(jamBassParameters.synth) as Array<keyof typeof jamBassParameters.synth>).forEach(
    (key) => {
      const value = state.synth[key as keyof SynthParams];
      bridge.notifyParameterChanged(`synth.${key}`, value);
    },
  );
}

function openSaveNameModal(target: 'sequence' | 'voice'): void {
  state.saveDialogTarget = target;
  const modal = document.getElementById('modal-save-name');
  const title = document.getElementById('save-modal-title');
  const input = document.getElementById('input-preset-name') as HTMLInputElement | null;
  const confirmBtn = document.getElementById('btn-confirm-save-modal');
  if (!modal || !title || !input || !confirmBtn) return;

  if (target === 'sequence') {
    title.textContent = 'Save Sequence Preset';
    title.className = 'text-xs font-mono font-bold uppercase tracking-wider text-oled-blue';
    confirmBtn.className =
      'px-4 py-2 rounded font-mono text-xs font-bold bg-oled-blue text-oled-on-blue hover:brightness-110 cursor-pointer';
    const cur = [...FACTORY_SEQUENCES, ...state.userSequences].find(
      (s) => s.id === state.activeSeqId,
    );
    input.value =
      cur && !cur.factory
        ? cur.name
        : `${state.rootKey}${state.octave} Groove ${state.userSequences.length + 1}`;
  } else {
    title.textContent = 'Save Voice Patch';
    title.className = 'text-xs font-mono font-bold uppercase tracking-wider text-oled-green';
    confirmBtn.className =
      'px-4 py-2 rounded font-mono text-xs font-bold bg-oled-green text-oled-on-green hover:brightness-110 cursor-pointer';
    const cur = [...FACTORY_VOICES, ...state.userVoices].find(
      (v) => v.id === state.activeVoiceId,
    );
    input.value =
      cur && !cur.factory ? cur.name : `Psy Voice ${state.userVoices.length + 1}`;
  }
  modal.classList.remove('hidden');
  window.setTimeout(() => {
    input.focus();
    input.select();
  }, 20);
}

function closeSaveNameModal(): void {
  document.getElementById('modal-save-name')?.classList.add('hidden');
  state.saveDialogTarget = null;
}

function commitSavePreset(name: string): void {
  const cleanName = (name || '').trim();
  if (!cleanName) {
    showToast('Enter a valid preset name', true);
    return;
  }
  if (state.saveDialogTarget === 'sequence') {
    const newId = `user_seq_${Date.now()}`;
    state.userSequences.push({
      id: newId,
      name: cleanName,
      factory: false,
      bpm: state.bpm,
      rootKey: state.rootKey,
      octave: state.octave,
      steps: cloneSteps(state.steps),
    });
    state.activeSeqId = newId;
    persistLibrariesToStorage();
    renderSequenceSelector();
    showToast(`Saved sequence "${cleanName}"`);
  } else if (state.saveDialogTarget === 'voice') {
    const newId = `user_voice_${Date.now()}`;
    state.userVoices.push({
      id: newId,
      name: cleanName,
      factory: false,
      params: cloneSynthParams(state.synth),
    });
    state.activeVoiceId = newId;
    persistLibrariesToStorage();
    renderVoiceSelector();
    showToast(`Saved voice "${cleanName}"`);
  }
  closeSaveNameModal();
}

function downloadJsonFile(payload: unknown, filename: string): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------------------
// Offline 16-bit Stereo WAV Export
// ---------------------------------------------------------------------------

function updateWavModalSpecs(): { totalSec: number; filename: string } {
  const bars = state.wavOptions.bars;
  const includeTail = state.wavOptions.includeTail;
  const beatSec = 60 / state.bpm;
  const totalSec = bars * 4 * beatSec + (includeTail ? beatSec : 0);
  const activeSeq = [...FACTORY_SEQUENCES, ...state.userSequences].find(
    (s) => s.id === state.activeSeqId,
  );
  const filename = `jambass-${slugify(activeSeq ? activeSeq.name : 'pattern')}-${state.bpm}bpm${
    state.wavOptions.stem === 'mix' ? '-kick-bass' : ''
  }.wav`;
  setText('wav-spec-tempo', `${state.bpm} BPM · ${state.rootKey}${state.octave}`);
  setText(
    'wav-spec-duration',
    `${totalSec.toFixed(2)} sec (${bars} ${bars === 1 ? 'Bar' : 'Bars'}${
      includeTail ? ' + 1 Beat Tail' : ''
    })`,
  );
  setText('wav-spec-filename', filename);
  return { totalSec, filename };
}

function encodeAudioBufferToWav(audioBuffer: AudioBuffer): Blob {
  const numChannels = Math.min(2, audioBuffer.numberOfChannels);
  const sampleRate = audioBuffer.sampleRate;
  const numFrames = audioBuffer.length;
  const dataSize = numFrames * numChannels * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (o: number, s: string): void => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(o + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = numChannels > 1 ? audioBuffer.getChannelData(1) : ch0;
  let offset = 44;
  for (let i = 0; i < numFrames; i += 1) {
    const s0 = Math.max(-1, Math.min(1, ch0[i]));
    const s1 = Math.max(-1, Math.min(1, ch1[i]));
    view.setInt16(offset, s0 < 0 ? s0 * 0x8000 : s0 * 0x7fff, true);
    view.setInt16(offset + 2, s1 < 0 ? s1 * 0x8000 : s1 * 0x7fff, true);
    offset += 4;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function renderAndDownloadWav(): Promise<void> {
  const renderBtn = document.getElementById('btn-render-wav') as HTMLButtonElement | null;
  const progressWrap = document.getElementById('wav-progress-wrap');
  const progressBar = document.getElementById('wav-progress-bar');
  const progressPct = document.getElementById('wav-progress-pct');
  if (renderBtn) renderBtn.disabled = true;
  progressWrap?.classList.remove('hidden');
  if (progressBar) progressBar.style.width = '30%';
  if (progressPct) progressPct.textContent = '30%';

  const { totalSec, filename } = updateWavModalSpecs();
  const totalSteps = state.wavOptions.bars * 16;
  const includeKick = state.wavOptions.stem === 'mix';
  const bpmSnap = state.bpm;
  const keySnap = state.rootKey;
  const octSnap = state.octave;
  const kickVolSnap = state.kickVol;
  const kickPunchSnap = state.kickPunch;
  const kickDecaySnap = state.kickDecay;
  const stepsSnap = cloneSteps(state.steps);
  const synthSnap = cloneSynthParams(state.synth);

  try {
    const ctors = getToneCtors();
    const renderedBuffer = await ctors.Offline(
      ({ transport }) => {
        transport.bpm.value = bpmSnap;
        const limiter = new Tone.Limiter(-1.0).toDestination();
        const isFat = synthSnap.waveform === 'fatsawtooth';
        const stdOsc = new Tone.Oscillator({
          type: isFat ? 'sawtooth' : synthSnap.waveform,
          frequency: 43.65,
          phase: synthSnap.startPhase,
        }) as unknown as JamBassOscNode;
        stdOsc.start(0);
        const fatOsc = new Tone.FatOscillator({
          type: 'sawtooth',
          frequency: 43.65,
          count: 3,
          spread: synthSnap.fatSpread,
          phase: synthSnap.startPhase,
        }) as unknown as JamBassOscNode;
        fatOsc.start(0);
        const stdOscGain = new Tone.Gain(isFat ? 0 : 1) as unknown as JamBassGainNode;
        const fatOscGain = new Tone.Gain(isFat ? 1 : 0) as unknown as JamBassGainNode;
        const subOsc = new Tone.Oscillator({
          type: 'sine',
          frequency: 21.825,
          phase: synthSnap.startPhase,
        }) as unknown as JamBassOscNode;
        subOsc.start(0);
        const subGain = new Tone.Gain((synthSnap.subMix / 100) * 0.6) as unknown as JamBassGainNode;
        const filter = new ctors.Filter({
          type: 'lowpass',
          frequency: synthSnap.cutoff,
          rolloff: -24,
          Q: synthSnap.resonance,
        });
        const filterEnv = new Tone.FrequencyEnvelope({
          attack: 0.002,
          decay: Math.max(0.005, synthSnap.fltDecay / 1000),
          sustain: 0.0,
          release: 0.025,
          baseFrequency: synthSnap.cutoff,
          octaves: hzToOctaves(synthSnap.cutoff, synthSnap.envAmt),
          exponent: 2.6,
        }) as unknown as JamBassEnvNode;
        filterEnv.connect(filter.frequency);
        const ampEnv = new Tone.AmplitudeEnvelope({
          attack: Math.max(0.001, synthSnap.ampAttack / 1000),
          decay: Math.max(0.01, synthSnap.ampDecay / 1000),
          sustain: synthSnap.ampSustain,
          release: Math.max(0.005, synthSnap.ampRelease / 1000),
        }) as unknown as JamBassEnvNode;
        const distortion = new ctors.Distortion({
          distortion: (synthSnap.drive / 100) * 0.45,
          oversample: '2x',
        });
        const hpf = new ctors.Filter({ type: 'highpass', frequency: synthSnap.hpf, rolloff: -12 });
        const midEQ = new ctors.Filter({
          type: 'peaking',
          frequency: 300,
          Q: 1.6,
          gain: synthSnap.midCut,
        });
        const sidechainGain = new Tone.Gain(1.0) as unknown as JamBassGainNode;
        const polarityGain = new Tone.Gain(
          synthSnap.phaseInvert ? -1 : 1,
        ) as unknown as JamBassGainNode;
        const microDelay = new Tone.Delay({
          delayTime: Math.min(0.09, Math.max(0, synthSnap.microDelay / 1000)),
          maxDelay: 0.1,
        }) as unknown as JamBassDelayNode;
        const bassVolNode = new Tone.Volume(synthSnap.bassVol) as unknown as JamBassVolumeNode;

        stdOsc.connect(stdOscGain);
        fatOsc.connect(fatOscGain);
        stdOscGain.connect(filter);
        fatOscGain.connect(filter);
        subOsc.connect(subGain);
        subGain.connect(filter);
        filter.connect(ampEnv);
        ampEnv.connect(distortion);
        distortion.connect(hpf);
        hpf.connect(midEQ);

        const kickBus = new Tone.Gain(1.0) as unknown as JamBassGainNode;
        const kickSynth = new ctors.MembraneSynth({
          pitchDecay: Math.max(0.01, kickDecaySnap / 1000),
          octaves: 5.5,
          oscillator: { type: 'sine' },
          envelope: { attack: 0.001, decay: 0.21, sustain: 0.0, release: 0.04 },
        });
        kickSynth.connect(kickBus);
        const kickClick = new ctors.NoiseSynth({
          noise: { type: 'white' },
          envelope: { attack: 0.0005, decay: 0.011, sustain: 0, release: 0.004 },
        });
        const clickFilter = new ctors.Filter({ type: 'bandpass', frequency: 3600, Q: 2.0 });
        const kickClickGain = new Tone.Gain(
          (kickPunchSnap / 100) * 0.4,
        ) as unknown as JamBassGainNode;
        kickClick.connect(clickFilter);
        clickFilter.connect(kickClickGain);
        kickClickGain.connect(kickBus);
        if (includeKick) {
          const kv = new Tone.Volume(kickVolSnap);
          kv.connect(limiter);
          kickBus.connect(kv);
        }

        const eqCfg = cloneSidechainEQConfig(synthSnap.sidechainEQ);
        const activeEqBands = eqCfg.bypass ? [] : eqCfg.bands.filter((b) => !b.bypass);
        if (activeEqBands.length === 0) {
          midEQ.connect(sidechainGain);
        } else {
          const eqFilters = activeEqBands.map((b) => {
            const flt = new ctors.Filter({
              frequency: b.frequency,
              type: b.type,
              Q: b.Q,
              gain: 0,
            });
            const src = b.source === 'kick' ? kickBus : b.source === 'bass' ? midEQ : null;
            if (src && Math.abs(b.sidechainAmount) > 0.001) {
              const scIn = new Tone.Gain(b.sidechainDrive) as unknown as JamBassGainNode;
              src.connect(scIn);
              scIn.chain(
                new Tone.Follower(b.smoothing),
                new Tone.Multiply(b.sidechainAmount),
                new Tone.Add(b.defaultGain),
                flt.gain,
              );
            } else {
              flt.gain.value = b.defaultGain;
            }
            return flt;
          });
          midEQ.connect(eqFilters[0]);
          for (let i = 0; i < eqFilters.length - 1; i += 1) {
            eqFilters[i].connect(eqFilters[i + 1]);
          }
          eqFilters[eqFilters.length - 1].connect(sidechainGain);
        }
        sidechainGain.connect(polarityGain);
        polarityGain.connect(microDelay);
        microDelay.connect(bassVolNode);
        bassVolNode.connect(limiter);

        const sixteenthSec = 60 / bpmSnap / 4;
        let lastScTime = -1;
        for (let stepNum = 0; stepNum < totalSteps; stepNum += 1) {
          const time = stepNum * sixteenthSec;
          const stepIdx = stepNum % 16;
          if (stepIdx % 4 === 0) {
            kickSynth.triggerAttackRelease(
              Math.max(40, Math.min(58, midiToFreq(getMidiNote(keySnap, 1, 0)))),
              '16n',
              time,
              0.95,
            );
            if (kickPunchSnap > 0) kickClick.triggerAttackRelease('64n', time, 0.85);
            if (synthSnap.scEnabled && synthSnap.scDepth > 0) {
              const t0 = Math.max(time, lastScTime + 0.0001);
              const floorGain = Math.max(
                0.0001,
                1 - Math.min(1, Math.max(0, synthSnap.scDepth / 100)) * 0.9999,
              );
              const tA = t0 + Math.max(0.0005, synthSnap.scAttack / 1000);
              const tH = tA + Math.max(0, synthSnap.scHold / 1000);
              const tR = tH + Math.max(0.01, synthSnap.scRelease / 1000);
              lastScTime = tR;
              const g = sidechainGain.gain;
              g.cancelScheduledValues?.(t0);
              g.setValueAtTime?.(1.0, t0);
              g.linearRampToValueAtTime?.(floorGain, tA);
              g.setValueAtTime?.(floorGain, tH);
              if (synthSnap.scCurve === 'exponential') {
                g.exponentialRampToValueAtTime?.(1.0, tR);
              } else {
                g.linearRampToValueAtTime?.(1.0, tR);
              }
            }
          }
          const stepData = stepsSnap[stepIdx];
          if (stepData && stepData.active) {
            const freq = midiToFreq(getMidiNote(keySnap, octSnap, stepData.semitone));
            stdOsc.frequency.setValueAtTime?.(freq, time);
            fatOsc.frequency.setValueAtTime?.(freq, time);
            subOsc.frequency.setValueAtTime?.(freq * 0.5, time);
            if (synthSnap.phaseRetrig) {
              stdOsc.phase = synthSnap.startPhase;
              fatOsc.phase = synthSnap.startPhase;
              subOsc.phase = synthSnap.startPhase;
            }
            const boostMult = stepData.accent
              ? 1 + (synthSnap.accentBoost / 100) * 0.65
              : 1.0;
            filterEnv.baseFrequency = synthSnap.cutoff;
            filterEnv.octaves = hzToOctaves(
              synthSnap.cutoff,
              synthSnap.envAmt * boostMult,
            );
            const gateSec = Math.max(0.015, sixteenthSec * stepData.gate);
            filterEnv.triggerAttackRelease(gateSec, time);
            ampEnv.triggerAttackRelease(gateSec, time, stepData.accent ? 1.0 : 0.84);
          }
        }
        transport.start(0);
      },
      totalSec,
      2,
      44100,
    );

    if (progressBar) progressBar.style.width = '100%';
    if (progressPct) progressPct.textContent = '100%';
    const url = URL.createObjectURL(encodeAudioBufferToWav(renderedBuffer.get()));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    document.getElementById('modal-wav')?.classList.add('hidden');
    showToast(`Exported ${filename}`);
  } catch (err) {
    console.error(err);
    showToast('WAV render failed', true);
  } finally {
    if (renderBtn) renderBtn.disabled = false;
    progressWrap?.classList.add('hidden');
    if (progressBar) progressBar.style.width = '0%';
  }
}

// ---------------------------------------------------------------------------
// JamSessionBridge integration
// ---------------------------------------------------------------------------

function applyBpmToUiAndAudio(bpm: number): void {
  const clamped = clampBpmSession(bpm);
  state.bpm = clamped;
  const sliderVal = Math.max(SLIDER_MIN_BPM, Math.min(SLIDER_MAX_BPM, clamped));
  setInputValue('input-bpm', sliderVal);
  syncBpmTextInput(document.getElementById('input-bpm-val') as HTMLInputElement | null, clamped);
  setText('val-bpm', String(clamped));
  updateHeaderHUD();
  drawSidechainCanvas();
  syncAudioEngineToState();
}

function applyTransportUIState(isPlaying: boolean): void {
  const iconPlay = document.getElementById('icon-play');
  const iconStop = document.getElementById('icon-stop');
  const seqLed = document.getElementById('seq-led');
  state.isPlaying = Boolean(isPlaying);
  if (state.isPlaying) {
    audio.lastScScheduleEnd = 0;
    iconPlay?.classList.add('hidden');
    iconStop?.classList.remove('hidden');
    setText('label-play', 'STOP');
    if (seqLed) seqLed.className = 'w-2.5 h-2.5 rounded-full bg-oled-blue led-cyan shrink-0';
  } else {
    state.currentStep = -1;
    updatePlayheadUI(-1);
    drawIdleScope();
    if (state.activeTab === 'sound') sidechainEQ.renderFrame();
    iconPlay?.classList.remove('hidden');
    iconStop?.classList.add('hidden');
    setText('label-play', 'PLAY');
    if (seqLed) seqLed.className = 'w-2.5 h-2.5 rounded-full bg-oled-outline shrink-0';
  }
}

function applyPermissionsToUi(perms: JamSessionPermissions): void {
  const playBtn = document.getElementById('btn-play') as HTMLButtonElement | null;
  const bpmSlider = document.getElementById('input-bpm') as HTMLInputElement | null;
  const bpmInput = document.getElementById('input-bpm-val') as HTMLInputElement | null;
  const bpmDec = document.getElementById('btn-bpm-dec') as HTMLButtonElement | null;
  const bpmInc = document.getElementById('btn-bpm-inc') as HTMLButtonElement | null;
  if (playBtn) playBtn.disabled = !perms.canTransport;
  if (bpmSlider) bpmSlider.disabled = !perms.canTempo;
  if (bpmInput) bpmInput.disabled = !perms.canTempo;
  if (bpmDec) bpmDec.disabled = !perms.canTempo;
  if (bpmInc) bpmInc.disabled = !perms.canTempo;
}

function updateJamStatusBadges(): void {
  const modalState = bridge.controller.getState();
  const jamBadge = document.getElementById('jam-badge');
  const jamStatus = document.getElementById('jam-status-label');
  if (!jamBadge) return;

  if (modalState.role === 'host') {
    jamBadge.classList.remove('hidden');
    const peerCount = modalState.peers.length;
    jamBadge.textContent = peerCount > 0 ? `HOST (${peerCount})` : 'HOST';
    if (jamStatus) jamStatus.textContent = `HOSTING (${peerCount} PEERS)`;
  } else if (modalState.role === 'guest') {
    jamBadge.classList.remove('hidden');
    jamBadge.textContent = modalState.connected ? 'LIVE JAM' : 'CONNECTING';
    if (jamStatus) {
      jamStatus.textContent = modalState.connected ? 'CONNECTED TO HOST' : 'CONNECTING TO HOST';
    }
  } else {
    jamBadge.classList.add('hidden');
    if (jamStatus) jamStatus.textContent = 'STANDALONE';
  }
}

function notifyPatternEdited(): void {
  if (!bridge.isApplyingRemoteUpdate) {
    bridge.notifyPatternChanged();
  }
}

function notifyParamEdited(paramId: string, value: unknown): void {
  if (!bridge.isApplyingRemoteUpdate) {
    bridge.notifyParameterChanged(paramId, value);
  }
}

function applyRemotePattern(payload: PatternPayloadState): void {
  const decoded = extractJamBassPatternState(payload);
  state.rootKey = decoded.rootKey;
  state.octave = decoded.octave;
  state.kickEnabled = decoded.kickEnabled;
  state.swingPct = decoded.swingPct;
  state.steps = cloneSteps(decoded.steps);
  setInputValue('select-key', state.rootKey);
  syncOctaveUI();
  syncKickUI();
  renderSequencerGrid();
  updateHeaderHUD();
  syncAudioEngineToState();
}

function applyRemoteParam(parameterId: string, value: unknown): void {
  const [group, key] = parameterId.split('.');
  if (group === 'kick') {
    if (key === 'kickVol' && typeof value === 'number') state.kickVol = value;
    else if (key === 'kickPunch' && typeof value === 'number') state.kickPunch = Math.round(value);
    else if (key === 'kickDecay' && typeof value === 'number') state.kickDecay = Math.round(value);
    syncKickUI();
    syncAudioEngineToState();
    return;
  }

  if (group === 'synth') {
    switch (key) {
      case 'waveform':
        if (value === 'sawtooth' || value === 'square' || value === 'fatsawtooth') {
          state.synth.waveform = value;
        }
        break;
      case 'fatSpread':
      case 'subMix':
      case 'cutoff':
      case 'envAmt':
      case 'fltDecay':
      case 'accentBoost':
      case 'ampAttack':
      case 'ampDecay':
      case 'ampRelease':
      case 'drive':
      case 'hpf':
      case 'scDepth':
      case 'scHold':
      case 'scRelease':
      case 'startPhase':
        if (typeof value === 'number') state.synth[key] = Math.round(value);
        break;
      case 'resonance':
      case 'ampSustain':
      case 'midCut':
      case 'bassVol':
      case 'scAttack':
      case 'microDelay':
        if (typeof value === 'number') state.synth[key] = value;
        break;
      case 'phaseRetrig':
      case 'scEnabled':
      case 'phaseInvert':
        state.synth[key] = Boolean(value);
        break;
      case 'scCurve':
        if (value === 'exponential' || value === 'linear') {
          state.synth.scCurve = value;
        }
        break;
      default:
        break;
    }
    syncSynthUIToState();
    syncAudioEngineToState();
  }
}

const bridge = new JamSessionBridge({
  appType: 'jam-bass',
  defaultDisplayName: 'JamBASS',
  defaultBpm: DEFAULT_BPM,
  themeColorName: 'sky',
  jamTabContainerId: 'jam-tab-root',
  recordButtonId: 'btn-record',
  params: jamBassParameters,
  patternCodec: jamBassPatternCodec,
  callbacks: {
    ensureAudioReady: () => initAudioEngine(),
    getMasterAudioTap: () => audio.masterTap,
    getSwingPct: () => state.swingPct,
    onStep: (stepIdx, audioTimeSec) => handleStepTrigger(audioTimeSec, stepIdx),
    onDrawStep: (stepIdx) => {
      state.currentStep = stepIdx;
      updatePlayheadUI(stepIdx);
    },
    onBpmChanged: (bpm) => applyBpmToUiAndAudio(bpm),
    onPlayingChanged: (isPlaying) => applyTransportUIState(isPlaying),
    onPermissionsChanged: (perms) => applyPermissionsToUi(perms),
    getCurrentPatternState: () =>
      createJamBassPatternPayload({
        rootKey: state.rootKey,
        octave: state.octave,
        kickEnabled: state.kickEnabled,
        swingPct: state.swingPct,
        steps: state.steps,
      }),
    applyRemotePatternState: (payload) => applyRemotePattern(payload),
    applyRemoteParameter: (paramId, value) => applyRemoteParam(paramId, value),
    onRemoteMidiNote: (input) => handleRemoteMidiNote(input),
    onHardwareMidiNote: (input) => handleHardwareMidiNote(input),
    captureAppSnapshot: (): SavedAppSnapshot => ({
      appType: 'jam-bass',
      bpm: state.bpm,
      swingPct: state.swingPct,
      state: {
        rootKey: state.rootKey,
        octave: state.octave,
        kickEnabled: state.kickEnabled,
        kickVol: state.kickVol,
        kickPunch: state.kickPunch,
        kickDecay: state.kickDecay,
        steps: cloneSteps(state.steps),
        synth: cloneSynthParams(state.synth),
        activeSeqId: state.activeSeqId,
        activeVoiceId: state.activeVoiceId,
      },
    }),
    restoreAppSnapshot: (snapshot: SavedAppSnapshot): void => {
      const s = snapshot.state;
      if (typeof snapshot.bpm === 'number' && Number.isFinite(snapshot.bpm)) {
        applyBpmToUiAndAudio(snapshot.bpm);
      }
      if (typeof snapshot.swingPct === 'number' && Number.isFinite(snapshot.swingPct)) {
        state.swingPct = Math.max(0, Math.min(100, Math.round(snapshot.swingPct)));
      }
      if (typeof s?.rootKey === 'string' && JAMBASS_NOTES.includes(s.rootKey as JamBassRootKey)) {
        state.rootKey = s.rootKey as JamBassRootKey;
        setInputValue('select-key', state.rootKey);
      }
      if (
        typeof s?.octave === 'number' &&
        Number.isFinite(s.octave) &&
        s.octave >= JAMBASS_MIN_OCTAVE &&
        s.octave <= JAMBASS_MAX_OCTAVE
      ) {
        state.octave = Math.round(s.octave);
        syncOctaveUI();
      }
      if (typeof s?.kickEnabled === 'boolean') state.kickEnabled = s.kickEnabled;
      if (typeof s?.kickVol === 'number' && Number.isFinite(s.kickVol)) {
        state.kickVol = Math.max(-36, Math.min(6, s.kickVol));
      }
      if (typeof s?.kickPunch === 'number' && Number.isFinite(s.kickPunch)) {
        state.kickPunch = Math.max(0, Math.min(100, s.kickPunch));
      }
      if (typeof s?.kickDecay === 'number' && Number.isFinite(s.kickDecay)) {
        state.kickDecay = Math.max(10, Math.min(200, s.kickDecay));
      }
      if (Array.isArray(s?.steps) && s.steps.length === 16) {
        state.steps = cloneSteps(s.steps as JamBassStep[]);
      }
      if (s?.synth && typeof s.synth === 'object' && !Array.isArray(s.synth)) {
        const merged: SynthParams = {
          ...state.synth,
          ...(s.synth as Partial<SynthParams>),
        };
        const cloned = cloneSynthParams(merged);
        Object.assign(state.synth, cloned);
        sidechainEQ.loadConfig(state.synth.sidechainEQ, false);
      }
      if (typeof s?.activeSeqId === 'string') state.activeSeqId = s.activeSeqId;
      if (typeof s?.activeVoiceId === 'string') state.activeVoiceId = s.activeVoiceId;

      syncKickUI();
      syncSynthUIToState();
      renderSequenceSelector();
      renderVoiceSelector();
      renderSequencerGrid();
      updateHeaderHUD();
      syncAudioEngineToState();
    },
  },
});

async function togglePlayback(): Promise<void> {
  if (!bridge.hasTransportPermission) return;
  if (!state.isPlaying) {
    audio.lastScScheduleEnd = 0;
    await bridge.play();
  } else {
    bridge.stop();
  }
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------

function bindUIEvents(): void {
  document.getElementById('btn-play')?.addEventListener('click', () => {
    void togglePlayback();
  });

  document.getElementById('input-bpm')?.addEventListener('input', (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    if (!Number.isFinite(val)) return;
    bridge.setBpm(clampBpmSession(val));
  });

  document.getElementById('btn-bpm-dec')?.addEventListener('click', () => {
    if (!bridge.permissions.canTempo) return;
    bridge.setBpm(clampBpmSession(state.bpm - 1));
  });

  document.getElementById('btn-bpm-inc')?.addEventListener('click', () => {
    if (!bridge.permissions.canTempo) return;
    bridge.setBpm(clampBpmSession(state.bpm + 1));
  });

  const bpmTextInput = document.getElementById('input-bpm-val') as HTMLInputElement | null;
  if (bpmTextInput) {
    bindBpmTextInput({
      input: bpmTextInput,
      getCurrentBpm: () => state.bpm,
      minBpm: MIN_SESSION_BPM,
      maxBpm: MAX_SESSION_BPM,
      canEdit: () => bridge.permissions.canTempo,
      onCommitBpm: (bpm) => bridge.setBpm(clampBpmSession(bpm)),
    });
  }

  document.getElementById('select-key')?.addEventListener('change', (e) => {
    const raw = (e.target as HTMLSelectElement).value;
    if (JAMBASS_NOTES.includes(raw as JamBassRootKey)) {
      state.rootKey = raw as JamBassRootKey;
      updateHeaderHUD();
      renderSequencerGrid();
      notifyPatternEdited();
    }
  });

  document.querySelectorAll<HTMLButtonElement>('.oct-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      const oct = parseInt(btn.dataset.oct ?? '1', 10);
      state.octave = Math.max(JAMBASS_MIN_OCTAVE, Math.min(JAMBASS_MAX_OCTAVE, oct));
      syncOctaveUI();
      updateHeaderHUD();
      renderSequencerGrid();
      notifyPatternEdited();
    }),
  );

  const kickToggleBtn = document.getElementById('btn-kick-toggle');
  kickToggleBtn?.addEventListener('click', () => {
    state.kickEnabled = !state.kickEnabled;
    syncKickUI();
    syncAudioEngineToState();
    notifyPatternEdited();
  });

  document.getElementById('input-kick-vol')?.addEventListener('input', (e) => {
    state.kickVol = parseFloat((e.target as HTMLInputElement).value);
    syncKickUI();
    syncAudioEngineToState();
    notifyParamEdited('kick.kickVol', state.kickVol);
  });
  document.getElementById('input-kick-punch')?.addEventListener('input', (e) => {
    state.kickPunch = parseInt((e.target as HTMLInputElement).value, 10);
    syncKickUI();
    syncAudioEngineToState();
    notifyParamEdited('kick.kickPunch', state.kickPunch);
  });
  document.getElementById('input-kick-decay')?.addEventListener('input', (e) => {
    state.kickDecay = parseInt((e.target as HTMLInputElement).value, 10);
    syncKickUI();
    syncAudioEngineToState();
    notifyParamEdited('kick.kickDecay', state.kickDecay);
  });

  document.getElementById('btn-scope-mode')?.addEventListener('click', (e) => {
    state.scopeMode = state.scopeMode === 'dual' ? 'sum' : 'dual';
    (e.target as HTMLButtonElement).textContent = state.scopeMode.toUpperCase();
  });

  const tabSeq = document.getElementById('tab-sequencer');
  const tabSound = document.getElementById('tab-sound');
  const tabJam = document.getElementById('tab-jam');
  const viewSeq = document.getElementById('view-sequencer');
  const viewSound = document.getElementById('view-sound');
  const viewJam = document.getElementById('view-jam');
  const activeTabCls =
    'tactile-key-active px-4 py-2 rounded font-label text-xs font-bold uppercase tracking-wider text-oled-on-surface border-t-2 border-oled-blue cursor-pointer';
  const inactiveTabCls =
    'tactile-key-dark px-4 py-2 rounded font-label text-xs font-bold uppercase tracking-wider text-oled-on-surface border border-oled-outline cursor-pointer';

  function switchTab(target: ActiveTab): void {
    state.activeTab = target;
    if (tabSeq) tabSeq.className = target === 'sequencer' ? activeTabCls : inactiveTabCls;
    if (tabSound) tabSound.className = target === 'sound' ? activeTabCls : inactiveTabCls;
    if (tabJam) tabJam.className = target === 'jam' ? activeTabCls : inactiveTabCls;
    viewSeq?.classList.toggle('hidden', target !== 'sequencer');
    viewSound?.classList.toggle('hidden', target !== 'sound');
    viewJam?.classList.toggle('hidden', target !== 'jam');
    if (target === 'sound') {
      requestAnimationFrame(() => {
        drawVcaEnvelopeCanvas();
        drawSidechainCanvas();
        sidechainEQ.resizeCanvas();
        sidechainEQ.renderFrame();
      });
    }
  }
  tabSeq?.addEventListener('click', () => switchTab('sequencer'));
  tabSound?.addEventListener('click', () => switchTab('sound'));
  tabJam?.addEventListener('click', () => switchTab('jam'));

  // Sequence preset actions
  document.getElementById('select-seq-preset')?.addEventListener('change', (e) => {
    loadSequenceById((e.target as HTMLSelectElement).value);
  });
  document.getElementById('btn-seq-save')?.addEventListener('click', () => {
    const u = state.userSequences.find((s) => s.id === state.activeSeqId);
    if (u) {
      u.bpm = state.bpm;
      u.rootKey = state.rootKey;
      u.octave = state.octave;
      u.steps = cloneSteps(state.steps);
      persistLibrariesToStorage();
      showToast(`Updated "${u.name}"`);
    } else {
      openSaveNameModal('sequence');
    }
  });
  document.getElementById('btn-seq-save-as')?.addEventListener('click', () => {
    openSaveNameModal('sequence');
  });
  document.getElementById('btn-seq-delete')?.addEventListener('click', () => {
    const idx = state.userSequences.findIndex((s) => s.id === state.activeSeqId);
    if (idx === -1) return;
    const removed = state.userSequences.splice(idx, 1)[0];
    persistLibrariesToStorage();
    loadSequenceById(FACTORY_SEQUENCES[0].id);
    showToast(`Deleted "${removed.name}"`);
  });
  document.getElementById('btn-seq-export-json')?.addEventListener('click', () => {
    const cur = [...FACTORY_SEQUENCES, ...state.userSequences].find(
      (s) => s.id === state.activeSeqId,
    );
    const name = cur ? cur.name : 'Custom Sequence';
    downloadJsonFile(
      {
        type: 'psy-bass-sequence',
        version: 1,
        name,
        bpm: state.bpm,
        rootKey: state.rootKey,
        octave: state.octave,
        steps: cloneSteps(state.steps),
      },
      `psy-seq-${slugify(name)}.json`,
    );
    showToast('Exported sequence JSON');
  });
  const seqImportInput = document.getElementById(
    'input-seq-import-file',
  ) as HTMLInputElement | null;
  document.getElementById('btn-seq-import-json')?.addEventListener('click', () => {
    seqImportInput?.click();
  });
  seqImportInput?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result)) as {
          name?: string;
          bpm?: number;
          rootKey?: string;
          octave?: number;
          steps?: JamBassStep[];
        };
        if (!Array.isArray(data.steps) || data.steps.length !== 16) {
          throw new Error('Invalid steps');
        }
        const newId = `user_seq_${Date.now()}`;
        state.userSequences.push({
          id: newId,
          name: (data.name || file.name.replace(/\.json$/i, '')).slice(0, 40),
          factory: false,
          bpm: typeof data.bpm === 'number' ? clampBpmSession(data.bpm) : state.bpm,
          rootKey: JAMBASS_NOTES.includes(data.rootKey as JamBassRootKey)
            ? (data.rootKey as JamBassRootKey)
            : state.rootKey,
          octave:
            typeof data.octave === 'number' &&
            data.octave >= JAMBASS_MIN_OCTAVE &&
            data.octave <= JAMBASS_MAX_OCTAVE
              ? data.octave
              : state.octave,
          steps: cloneSteps(data.steps),
        });
        persistLibrariesToStorage();
        loadSequenceById(newId);
        showToast('Imported sequence JSON');
      } catch {
        showToast('Invalid sequence JSON', true);
      } finally {
        input.value = '';
      }
    };
    reader.readAsText(file);
  });

  document.getElementById('btn-shift-left')?.addEventListener('click', () => {
    const first = state.steps.shift();
    if (first) state.steps.push(first);
    renderSequencerGrid();
    notifyPatternEdited();
  });
  document.getElementById('btn-shift-right')?.addEventListener('click', () => {
    const last = state.steps.pop();
    if (last) state.steps.unshift(last);
    renderSequencerGrid();
    notifyPatternEdited();
  });
  document.getElementById('btn-clear-pattern')?.addEventListener('click', () => {
    state.steps.forEach((s) => {
      s.active = false;
      s.accent = false;
      s.semitone = 0;
    });
    renderSequencerGrid();
    notifyPatternEdited();
  });
  document.getElementById('btn-rand-pattern')?.addEventListener('click', () => {
    const intervals = [0, 0, 0, 0, 7, 10, 12];
    state.steps = Array.from({ length: 16 }, (_, i) =>
      i % 4 === 0
        ? { active: false, accent: false, semitone: 0, gate: 0.7 }
        : {
            active: Math.random() > 0.18,
            accent: Math.random() > 0.62,
            semitone: intervals[Math.floor(Math.random() * intervals.length)],
            gate: +(0.55 + Math.random() * 0.35).toFixed(2),
          },
    );
    renderSequencerGrid();
    notifyPatternEdited();
  });

  // Voice preset actions
  document.getElementById('select-voice-preset')?.addEventListener('change', (e) => {
    loadVoiceById((e.target as HTMLSelectElement).value);
  });
  document.getElementById('btn-voice-save')?.addEventListener('click', () => {
    const u = state.userVoices.find((v) => v.id === state.activeVoiceId);
    if (u) {
      u.params = cloneSynthParams(state.synth);
      persistLibrariesToStorage();
      showToast(`Updated "${u.name}"`);
    } else {
      openSaveNameModal('voice');
    }
  });
  document.getElementById('btn-voice-save-as')?.addEventListener('click', () => {
    openSaveNameModal('voice');
  });
  document.getElementById('btn-voice-delete')?.addEventListener('click', () => {
    const idx = state.userVoices.findIndex((v) => v.id === state.activeVoiceId);
    if (idx === -1) return;
    const removed = state.userVoices.splice(idx, 1)[0];
    persistLibrariesToStorage();
    loadVoiceById(FACTORY_VOICES[0].id);
    showToast(`Deleted "${removed.name}"`);
  });
  document.getElementById('btn-voice-export-json')?.addEventListener('click', () => {
    const cur = [...FACTORY_VOICES, ...state.userVoices].find(
      (v) => v.id === state.activeVoiceId,
    );
    const name = cur ? cur.name : 'Custom Voice';
    downloadJsonFile(
      {
        type: 'psy-bass-voice',
        version: 1,
        name,
        params: cloneSynthParams(state.synth),
      },
      `psy-voice-${slugify(name)}.json`,
    );
    showToast('Exported voice patch JSON');
  });
  const voiceImportInput = document.getElementById(
    'input-voice-import-file',
  ) as HTMLInputElement | null;
  document.getElementById('btn-voice-import-json')?.addEventListener('click', () => {
    voiceImportInput?.click();
  });
  voiceImportInput?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(String(reader.result)) as {
          name?: string;
          params?: Record<string, unknown>;
        };
        if (!data.params || typeof data.params !== 'object') {
          throw new Error('Invalid params');
        }
        const merged = cloneSynthParams(state.synth);
        (Object.keys(merged) as Array<keyof SynthParams>).forEach((k) => {
          if (data.params && k in data.params) {
            if (k === 'sidechainEQ') {
              merged.sidechainEQ = cloneSidechainEQConfig(
                data.params[k] as Partial<SidechainEQConfig>,
              );
            } else {
              (merged as unknown as Record<string, unknown>)[k] = data.params[k];
            }
          }
        });
        const newId = `user_voice_${Date.now()}`;
        state.userVoices.push({
          id: newId,
          name: (data.name || file.name.replace(/\.json$/i, '')).slice(0, 40),
          factory: false,
          params: merged,
        });
        persistLibrariesToStorage();
        loadVoiceById(newId);
        showToast('Imported voice patch JSON');
      } catch {
        showToast('Invalid voice JSON', true);
      } finally {
        input.value = '';
      }
    };
    reader.readAsText(file);
  });

  // Synth controls
  document.querySelectorAll<HTMLButtonElement>('.wave-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      const wave = btn.dataset.wave as JamBassWaveform | undefined;
      if (!wave) return;
      state.synth.waveform = wave;
      syncSynthUIToState();
      syncAudioEngineToState();
      notifyParamEdited('synth.waveform', state.synth.waveform);
    }),
  );

  const bindIntRange = (
    id: string,
    key: keyof SynthParams,
    syncAudio: boolean,
  ): void => {
    document.getElementById(id)?.addEventListener('input', (e) => {
      const val = parseInt((e.target as HTMLInputElement).value, 10);
      (state.synth as unknown as Record<string, unknown>)[key] = val;
      syncSynthUIToState();
      if (syncAudio) syncAudioEngineToState();
      notifyParamEdited(`synth.${key}`, val);
    });
  };
  const bindFloatRange = (
    id: string,
    key: keyof SynthParams,
    syncAudio: boolean,
  ): void => {
    document.getElementById(id)?.addEventListener('input', (e) => {
      const val = parseFloat((e.target as HTMLInputElement).value);
      (state.synth as unknown as Record<string, unknown>)[key] = val;
      syncSynthUIToState();
      if (syncAudio) syncAudioEngineToState();
      notifyParamEdited(`synth.${key}`, val);
    });
  };

  bindIntRange('input-fat-spread', 'fatSpread', true);
  bindIntRange('input-sub-mix', 'subMix', true);
  document.getElementById('btn-phase-retrig')?.addEventListener('click', () => {
    state.synth.phaseRetrig = !state.synth.phaseRetrig;
    syncSynthUIToState();
    notifyParamEdited('synth.phaseRetrig', state.synth.phaseRetrig);
  });
  bindIntRange('input-cutoff', 'cutoff', true);
  bindFloatRange('input-res', 'resonance', true);
  bindIntRange('input-env-amt', 'envAmt', true);
  bindIntRange('input-flt-decay', 'fltDecay', true);
  bindIntRange('input-accent-boost', 'accentBoost', false);
  bindIntRange('input-amp-atk', 'ampAttack', true);
  bindIntRange('input-amp-dec', 'ampDecay', true);
  document.getElementById('input-amp-sus')?.addEventListener('input', (e) => {
    state.synth.ampSustain = parseInt((e.target as HTMLInputElement).value, 10) / 100;
    syncSynthUIToState();
    syncAudioEngineToState();
    notifyParamEdited('synth.ampSustain', state.synth.ampSustain);
  });
  bindIntRange('input-amp-rel', 'ampRelease', true);
  bindIntRange('input-drive', 'drive', true);
  bindIntRange('input-hpf', 'hpf', true);
  bindFloatRange('input-mid-cut', 'midCut', true);
  bindFloatRange('input-bass-vol', 'bassVol', true);
  document.getElementById('btn-sc-toggle')?.addEventListener('click', () => {
    state.synth.scEnabled = !state.synth.scEnabled;
    syncSynthUIToState();
    syncAudioEngineToState();
    notifyParamEdited('synth.scEnabled', state.synth.scEnabled);
  });
  document.getElementById('btn-sc-curve')?.addEventListener('click', () => {
    state.synth.scCurve =
      state.synth.scCurve === 'exponential' ? 'linear' : 'exponential';
    syncSynthUIToState();
    notifyParamEdited('synth.scCurve', state.synth.scCurve);
  });
  bindIntRange('input-sc-depth', 'scDepth', false);
  bindFloatRange('input-sc-atk', 'scAttack', false);
  bindIntRange('input-sc-hold', 'scHold', false);
  bindIntRange('input-sc-rel', 'scRelease', false);
  bindIntRange('input-start-phase', 'startPhase', false);
  bindFloatRange('input-micro-delay', 'microDelay', true);
  document.getElementById('btn-phase-invert')?.addEventListener('click', () => {
    state.synth.phaseInvert = !state.synth.phaseInvert;
    syncSynthUIToState();
    syncAudioEngineToState();
    notifyParamEdited('synth.phaseInvert', state.synth.phaseInvert);
  });

  // WAV modal
  const wavModal = document.getElementById('modal-wav');
  document.getElementById('btn-open-wav')?.addEventListener('click', () => {
    updateWavModalSpecs();
    wavModal?.classList.remove('hidden');
  });
  document.getElementById('btn-close-wav')?.addEventListener('click', () => {
    wavModal?.classList.add('hidden');
  });
  document.getElementById('btn-cancel-wav')?.addEventListener('click', () => {
    wavModal?.classList.add('hidden');
  });
  document.getElementById('btn-render-wav')?.addEventListener('click', () => {
    void renderAndDownloadWav();
  });
  document.querySelectorAll<HTMLButtonElement>('.wav-bars-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.wavOptions.bars = parseInt(btn.dataset.bars ?? '4', 10);
      document.querySelectorAll<HTMLButtonElement>('.wav-bars-btn').forEach((b) => {
        b.className =
          parseInt(b.dataset.bars ?? '4', 10) === state.wavOptions.bars
            ? 'wav-bars-btn py-1.5 rounded font-mono text-xs font-bold bg-oled-blue text-oled-on-blue cursor-pointer'
            : 'wav-bars-btn py-1.5 rounded font-mono text-xs font-bold text-oled-on-surface hover:text-oled-blue cursor-pointer';
      });
      updateWavModalSpecs();
    }),
  );
  document.querySelectorAll<HTMLButtonElement>('.wav-stem-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.wavOptions.stem = btn.dataset.stem === 'mix' ? 'mix' : 'bass';
      document.querySelectorAll<HTMLButtonElement>('.wav-stem-btn').forEach((b) => {
        b.className =
          b.dataset.stem === state.wavOptions.stem
            ? 'wav-stem-btn py-2 rounded font-mono text-xs font-bold bg-oled-blue text-oled-on-blue cursor-pointer'
            : 'wav-stem-btn py-2 rounded font-mono text-xs font-bold text-oled-on-surface hover:text-oled-blue cursor-pointer';
      });
      updateWavModalSpecs();
    }),
  );
  document.getElementById('chk-wav-tail')?.addEventListener('change', (e) => {
    state.wavOptions.includeTail = (e.target as HTMLInputElement).checked;
    updateWavModalSpecs();
  });

  // Save preset modal
  document.getElementById('btn-close-save-modal')?.addEventListener('click', closeSaveNameModal);
  document.getElementById('btn-cancel-save-modal')?.addEventListener('click', closeSaveNameModal);
  document.getElementById('btn-confirm-save-modal')?.addEventListener('click', () => {
    const input = document.getElementById('input-preset-name') as HTMLInputElement | null;
    commitSavePreset(input?.value ?? '');
  });
  document.getElementById('input-preset-name')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitSavePreset((e.target as HTMLInputElement).value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeSaveNameModal();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      wavModal?.classList.add('hidden');
      closeSaveNameModal();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')
    ) {
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      void togglePlayback();
    } else if (e.key.toLowerCase() === 'k') {
      kickToggleBtn?.click();
    }
  });

  window.addEventListener('resize', () => {
    resizeScopeCanvas();
    if (!state.isPlaying) drawIdleScope();
    drawVcaEnvelopeCanvas();
    drawSidechainCanvas();
    sidechainEQ.resizeCanvas();
    if (state.activeTab === 'sound') sidechainEQ.renderFrame();
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

function bootstrap(): void {
  ensureBluetoothSafeContext();
  loadLibrariesFromStorage();
  cacheStaticDomRefs();
  drawIdleScope();
  renderOledProgressBar();
  renderSequenceSelector();
  renderVoiceSelector();
  renderSequencerGrid();
  sidechainEQ.bindUI();
  syncSynthUIToState();
  updateHeaderHUD();
  bindUIEvents();

  bridge.controller.subscribe(() => {
    updateJamStatusBadges();
  });
  updateJamStatusBadges();
  bridge.start();

  requestAnimationFrame(renderOscilloscopeLoop);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
