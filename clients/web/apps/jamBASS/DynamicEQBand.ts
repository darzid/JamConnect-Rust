/**
 * Dynamic Sidechain EQ band model and Tone.js audio node wrapper for JamBASS.
 *
 * Uses `JamBass`-prefixed local interfaces to avoid conflicting global merges
 * on `ToneGlobal` or `ToneGainLike`.
 */

export const MIN_FREQ = 20;
export const MAX_FREQ = 20000;
export const MIN_DB = -24;
export const MAX_DB = 24;

export const EQ_BAND_COLORS = [
  '#FBBF24',
  '#7DD3FC',
  '#FF8C56',
  '#C084FC',
  '#62DF7D',
  '#F472B6',
  '#60A5FA',
  '#FB7185',
] as const;

export type DynamicEQBandType = 'peaking' | 'lowshelf' | 'highshelf';
export type DynamicEQBandSource = 'none' | 'kick' | 'bass';

export interface DynamicEQBandConfig {
  number: number;
  color: string;
  frequency: number;
  type: DynamicEQBandType;
  Q: number;
  defaultGain: number;
  sidechainAmount: number;
  sidechainDrive: number;
  smoothing: number;
  source: DynamicEQBandSource;
  bypass: boolean;
}

export interface DynamicEQBandOptions extends Partial<DynamicEQBandConfig> {
  id?: string;
}

export interface JamBassNumericParam {
  value: number;
  setValueAtTime?(value: number, time: number): void;
  cancelScheduledValues?(time: number): void;
  linearRampToValueAtTime?(value: number, endTime: number): void;
  exponentialRampToValueAtTime?(value: number, endTime: number): void;
  rampTo?(value: number, rampTime: number): void;
}

export interface JamBassFilterNode extends ToneAudioNodeLike {
  frequency: JamBassNumericParam;
  Q: JamBassNumericParam;
  gain: JamBassNumericParam;
  type: string;
  rolloff?: number;
  dispose(): void;
}

export interface JamBassGainNode extends ToneAudioNodeLike {
  gain: JamBassNumericParam;
  chain(...nodes: unknown[]): this;
  dispose(): void;
}

export interface JamBassFollowerNode extends ToneAudioNodeLike {
  smoothing: number;
  dispose(): void;
}

export interface JamBassScalarNode extends ToneAudioNodeLike {
  value: number;
  dispose(): void;
}

export interface JamBassWaveformNode extends ToneAnalyserLike {
  dispose(): void;
}

type JamBassFilterCtor = new (options?: Record<string, unknown>) => JamBassFilterNode;

function createToneFilter(options: Record<string, unknown>): JamBassFilterNode {
  const FilterCtor = (Tone as unknown as { Filter: JamBassFilterCtor }).Filter;
  return new FilterCtor(options);
}

function generateBandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `band_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export class DynamicEQBand {
  readonly id: string;
  number: number;
  color: string;

  private _frequency: number;
  private _type: DynamicEQBandType;
  private _Q: number;
  private _defaultGain: number;
  private _sidechainAmount: number;
  private _sidechainDrive: number;
  private _smoothing: number;
  private _source: DynamicEQBandSource;
  private _bypass: boolean;

  currentEnvelope = 0;
  currentModDb = 0;
  currentGain: number;

  nodesInitialized = false;
  input: JamBassFilterNode | null = null;
  output: JamBassFilterNode | null = null;
  sidechainInput: JamBassGainNode | null = null;
  follower: JamBassFollowerNode | null = null;
  amount: JamBassScalarNode | null = null;
  baseGain: JamBassScalarNode | null = null;
  meterTap: JamBassWaveformNode | null = null;

  constructor(options: DynamicEQBandOptions = {}) {
    this.id = options.id || generateBandId();
    this.number = options.number || 1;
    this.color = options.color || EQ_BAND_COLORS[0];

    this._frequency = Math.max(MIN_FREQ, Math.min(MAX_FREQ, options.frequency ?? 1000));
    this._type = options.type ?? 'peaking';
    this._Q = Math.max(0.2, Math.min(12, options.Q ?? 1.5));
    this._defaultGain = Math.max(-18, Math.min(18, options.defaultGain ?? 0));
    this._sidechainAmount = Math.max(-24, Math.min(24, options.sidechainAmount ?? -12));
    this._sidechainDrive = Math.max(0.2, Math.min(4.0, options.sidechainDrive ?? 1.0));
    this._smoothing = Math.max(0.005, Math.min(0.4, options.smoothing ?? 0.04));
    this._source = options.source ?? 'none';
    this._bypass = Boolean(options.bypass ?? false);

    this.currentGain = this._bypass ? 0 : this._defaultGain;
  }

  initAudio(): void {
    if (this.nodesInitialized) return;

    this.input = createToneFilter({
      frequency: this._frequency,
      type: this._type,
      Q: this._Q,
      gain: 0,
    });
    this.output = this.input;

    this.sidechainInput = new Tone.Gain(this._sidechainDrive) as unknown as JamBassGainNode;
    this.follower = new Tone.Follower(this._smoothing) as unknown as JamBassFollowerNode;
    this.amount = new Tone.Multiply(
      this._bypass ? 0 : this._sidechainAmount,
    ) as unknown as JamBassScalarNode;
    this.baseGain = new Tone.Add(
      this._bypass ? 0 : this._defaultGain,
    ) as unknown as JamBassScalarNode;

    this.sidechainInput.chain(this.follower, this.amount, this.baseGain, this.input.gain);

    this.meterTap = new Tone.Waveform(32) as unknown as JamBassWaveformNode;
    this.follower.connect(this.meterTap);

    this.nodesInitialized = true;
  }

  updateLiveMetrics(): void {
    if (!this.nodesInitialized || !this.meterTap) {
      this.currentEnvelope = 0;
      this.currentModDb = 0;
      this.currentGain = this._bypass ? 0 : this._defaultGain;
      return;
    }
    const values = this.meterTap.getValue();
    let sum = 0;
    for (let i = 0; i < values.length; i += 1) {
      sum += Math.abs(values[i]);
    }
    const env = values.length > 0 ? Math.min(1.5, sum / values.length) : 0;
    this.currentEnvelope = env;
    if (this._bypass) {
      this.currentModDb = 0;
      this.currentGain = 0;
    } else {
      this.currentModDb = env * this._sidechainAmount;
      this.currentGain = this._defaultGain + this.currentModDb;
    }
  }

  get frequency(): number {
    return this._frequency;
  }
  set frequency(val: number) {
    this._frequency = Math.max(MIN_FREQ, Math.min(MAX_FREQ, val));
    if (this.nodesInitialized && this.input) {
      this.input.frequency.value = this._frequency;
    }
  }

  get type(): DynamicEQBandType {
    return this._type;
  }
  set type(val: DynamicEQBandType) {
    this._type = val;
    if (this.nodesInitialized && this.input) {
      this.input.type = val;
    }
  }

  get Q(): number {
    return this._Q;
  }
  set Q(val: number) {
    this._Q = Math.max(0.2, Math.min(12, val));
    if (this.nodesInitialized && this.input) {
      this.input.Q.value = this._Q;
    }
  }

  get defaultGain(): number {
    return this._defaultGain;
  }
  set defaultGain(db: number) {
    this._defaultGain = Math.max(-18, Math.min(18, db));
    if (this.nodesInitialized && !this._bypass && this.baseGain) {
      this.baseGain.value = this._defaultGain;
    }
  }

  get sidechainAmount(): number {
    return this._sidechainAmount;
  }
  set sidechainAmount(db: number) {
    this._sidechainAmount = Math.max(-24, Math.min(24, db));
    if (this.nodesInitialized && !this._bypass && this.amount) {
      this.amount.value = this._sidechainAmount;
    }
  }

  get sidechainDrive(): number {
    return this._sidechainDrive;
  }
  set sidechainDrive(val: number) {
    this._sidechainDrive = Math.max(0.2, Math.min(4.0, val));
    if (this.nodesInitialized && this.sidechainInput) {
      this.sidechainInput.gain.value = this._sidechainDrive;
    }
  }

  get smoothing(): number {
    return this._smoothing;
  }
  set smoothing(sec: number) {
    this._smoothing = Math.max(0.005, Math.min(0.4, sec));
    if (this.nodesInitialized && this.follower) {
      this.follower.smoothing = this._smoothing;
    }
  }

  get source(): DynamicEQBandSource {
    return this._source;
  }
  set source(src: DynamicEQBandSource) {
    this._source = src;
  }

  get bypass(): boolean {
    return this._bypass;
  }
  set bypass(flag: boolean) {
    this._bypass = Boolean(flag);
    if (this.nodesInitialized && this.baseGain && this.amount) {
      this.baseGain.value = this._bypass ? 0 : this._defaultGain;
      this.amount.value = this._bypass ? 0 : this._sidechainAmount;
    }
  }

  toJSON(): DynamicEQBandConfig {
    return {
      number: this.number,
      color: this.color,
      frequency: Math.round(this._frequency * 10) / 10,
      type: this._type,
      Q: Math.round(this._Q * 100) / 100,
      defaultGain: Math.round(this._defaultGain * 10) / 10,
      sidechainAmount: Math.round(this._sidechainAmount * 10) / 10,
      sidechainDrive: Math.round(this._sidechainDrive * 100) / 100,
      smoothing: Math.round(this._smoothing * 1000) / 1000,
      source: this._source,
      bypass: this._bypass,
    };
  }

  dispose(): void {
    if (!this.nodesInitialized) return;
    try {
      this.input?.dispose();
      this.sidechainInput?.dispose();
      this.follower?.dispose();
      this.amount?.dispose();
      this.baseGain?.dispose();
      this.meterTap?.dispose();
    } catch {
      // Ignore audio teardown errors.
    }
    this.input = null;
    this.output = null;
    this.sidechainInput = null;
    this.follower = null;
    this.amount = null;
    this.baseGain = null;
    this.meterTap = null;
    this.nodesInitialized = false;
  }
}
