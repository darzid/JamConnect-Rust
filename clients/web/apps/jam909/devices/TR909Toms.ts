export type TomVoiceType = 'low' | 'mid' | 'hi';

export interface TomProfile {
  minFreq: number;
  maxFreq: number;
  detuneRatio: number;
  filterFreq: number;
  clickGain: number;
}

export interface TR909TomVoiceOptions {
  tune?: number;
  decay?: number;
  level?: number;
}

export interface TR909TomsOptions {
  low?: TR909TomVoiceOptions;
  mid?: TR909TomVoiceOptions;
  hi?: TR909TomVoiceOptions;
}

/**
 * Frequency specifications based on the original TR-909 voice circuit
 */
const TOM_PROFILES: Record<TomVoiceType, TomProfile> = {
  low: {
    minFreq: 60,
    maxFreq: 120,
    detuneRatio: 1.48, // ~fifth interval for inharmonic drum resonance
    filterFreq: 1200,
    clickGain: 0.25,
  },
  mid: {
    minFreq: 90,
    maxFreq: 180,
    detuneRatio: 1.5,
    filterFreq: 1600,
    clickGain: 0.3,
  },
  hi: {
    minFreq: 140,
    maxFreq: 270,
    detuneRatio: 1.52,
    filterFreq: 2200,
    clickGain: 0.35,
  },
};

/**
 * Individual TR-909 Tom Voice built with Tone.js synths
 */
export class TR909TomVoice {
  type: TomVoiceType;
  profile: TomProfile;

  body1!: ToneSynthLike;
  body2!: ToneSynthLike;
  body2Gain!: ToneGainLike;
  click!: ToneNoiseSynthLike;
  clickFilter!: ToneFilterNode;
  clickGain!: ToneGainLike;
  filter!: ToneFilterNode;
  output!: ToneGainLike;

  note?: string;
  padNote?: string;
  duration?: string;

  private _tune: number;
  private _decay: number;
  private _level: number;

  constructor(type: TomVoiceType = 'mid', options: TR909TomVoiceOptions = {}) {
    this.type = type;
    this.profile = TOM_PROFILES[type] || TOM_PROFILES.mid;

    this._tune = options.tune ?? 0.5;
    this._decay = options.decay ?? 0.4;
    this._level = options.level ?? 0.8;

    this._initAudioNodes();
  }

  private _initAudioNodes(): void {
    // 1. Main body (VCO1 pitch sweep)
    this.body1 = new Tone.MembraneSynth({
      pitchDecay: 0.04,
      octaves: 2.2,
      oscillator: { type: 'triangle' },
      envelope: {
        attack: 0.002,
        decay: this.decayDuration,
        sustain: 0,
        release: 0.05,
      },
    });

    // 2. Resonance body (VCO2 detuned interval, ~8dB lower in mix)
    this.body2 = new Tone.MembraneSynth({
      pitchDecay: 0.04,
      octaves: 2.2,
      oscillator: { type: 'triangle' },
      envelope: {
        attack: 0.002,
        decay: this.decayDuration,
        sustain: 0,
        release: 0.05,
      },
    });
    this.body2Gain = new Tone.Gain(0.4);
    this.body2.connect(this.body2Gain);

    // 3. Stick click transient (bandpass noise burst)
    this.click = new Tone.NoiseSynth({
      noise: { type: 'white' },
      envelope: {
        attack: 0.001,
        decay: 0.012,
        sustain: 0,
        release: 0.01,
      },
    });
    this.clickFilter = new Tone.Filter({
      frequency: 2400,
      type: 'bandpass',
      Q: 2.0,
    });
    this.clickGain = new Tone.Gain(this.profile.clickGain);
    this.click.chain(this.clickFilter, this.clickGain);

    // 4. Analog lowpass filter stage
    this.filter = new Tone.Filter({
      frequency: this.profile.filterFreq,
      type: 'lowpass',
      rolloff: -12,
    });

    // 5. Output stage
    this.output = new Tone.Gain(this._level * 0.8);

    this.body1.connect(this.filter);
    this.body2Gain.connect(this.filter);
    this.clickGain.connect(this.filter);
    this.filter.connect(this.output);
  }

  get baseFrequency(): number {
    return (
      this.profile.minFreq * Math.pow(this.profile.maxFreq / this.profile.minFreq, this._tune)
    );
  }

  get decayDuration(): number {
    return 0.1 + this._decay * 0.75;
  }

  // Parameter getters & setters for UI binding
  get tune(): number {
    return this._tune;
  }
  set tune(val: number) {
    this._tune = Math.max(0, Math.min(1, val));
  }

  get decay(): number {
    return this._decay;
  }
  set decay(val: number) {
    this._decay = Math.max(0, Math.min(1, val));
    const dur = this.decayDuration;
    this.body1.envelope.decay = dur;
    this.body2.envelope.decay = dur;
  }

  get level(): number {
    return this._level;
  }
  set level(val: number) {
    this._level = Math.max(0, Math.min(1, val));
    this.output.gain.value = this._level * 0.8;
  }

  triggerAttack(time: number | string = Tone.now(), velocity = 1.0): void {
    const baseFreq = this.baseFrequency;
    const baseFreq2 = baseFreq * this.profile.detuneRatio;
    const dur = this.decayDuration;

    this.body1.triggerAttackRelease(baseFreq, dur, time, velocity);
    this.body2.triggerAttackRelease(baseFreq2, dur, time, velocity * 0.4);
    this.click.triggerAttackRelease(0.012, time, velocity);
  }

  connect(destination: unknown): this {
    this.output.connect(destination);
    return this;
  }

  toDestination(): this {
    this.output.toDestination();
    return this;
  }

  dispose(): void {
    this.body1.dispose();
    this.body2.dispose();
    this.body2Gain.dispose();
    this.click.dispose();
    this.clickFilter.dispose();
    this.clickGain.dispose();
    this.filter.dispose();
    this.output.dispose();
  }
}

/**
 * TR-909 Complete Toms Module (Low, Mid & Hi)
 */
export class TR909Toms {
  output: ToneGainLike;
  low: TR909TomVoice;
  mid: TR909TomVoice;
  hi: TR909TomVoice;

  constructor(options: TR909TomsOptions = {}) {
    this.output = new Tone.Gain(1.0);

    this.low = new TR909TomVoice('low', options.low);
    this.mid = new TR909TomVoice('mid', options.mid);
    this.hi = new TR909TomVoice('hi', options.hi);

    this.low.connect(this.output);
    this.mid.connect(this.output);
    this.hi.connect(this.output);
  }

  triggerLow(time?: number | string, velocity = 1.0): void {
    this.low.triggerAttack(time, velocity);
  }

  triggerMid(time?: number | string, velocity = 1.0): void {
    this.mid.triggerAttack(time, velocity);
  }

  triggerHi(time?: number | string, velocity = 1.0): void {
    this.hi.triggerAttack(time, velocity);
  }

  connect(destination: unknown): this {
    this.output.connect(destination);
    return this;
  }

  toDestination(): this {
    this.output.toDestination();
    return this;
  }

  dispose(): void {
    this.low.dispose();
    this.mid.dispose();
    this.hi.dispose();
    this.output.dispose();
  }
}
