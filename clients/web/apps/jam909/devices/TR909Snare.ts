export interface TR909SnareOptions {
  volume?: number;
  pan?: number;
}

export type NoiseColor = 'white' | 'pink' | 'brown';

export class TR909Snare {
  bodySynth: ToneSynthLike;
  noiseSynth: ToneNoiseSynthLike;
  filter: ToneFilterNode;
  output: ToneChannelNode;

  note?: string;
  padNote?: string;
  duration?: string;

  constructor(options: TR909SnareOptions = {}) {
    // 1. Body (tone / shell of the snare, typically around G2 / F#2)
    this.bodySynth = new Tone.MembraneSynth({
      pitchDecay: 0.01,
      octaves: 3,
      oscillator: { type: 'triangle' },
      envelope: {
        attack: 0.001,
        decay: 0.18,
        sustain: 0,
        release: 0.1,
      },
    });

    // 2. Snappy (noise / snare wires)
    this.noiseSynth = new Tone.NoiseSynth({
      noise: { type: 'pink' },
      envelope: {
        attack: 0.001,
        decay: 0.15,
        sustain: 0,
        release: 0.1,
      },
    });

    // Filter to shape the snare noise (typical 909)
    this.filter = new Tone.Filter({
      frequency: 2500,
      type: 'highpass',
    });

    // Master channel for balancing snare output
    this.output = new Tone.Channel({
      volume: options.volume || 0,
      pan: options.pan || 0,
    });

    // Routing
    this.bodySynth.connect(this.output);
    this.noiseSynth.connect(this.filter);
    this.filter.connect(this.output);
  }

  get name(): string {
    return 'DAWSome.TR909Snare';
  }

  get detune(): number {
    return this.bodySynth.detune.value;
  }
  set detune(value: number) {
    if (value < -1200 || value > 1200) {
      throw new Error('Detune must be between -1200 and 1200');
    }
    this.bodySynth.detune.value = value;
  }

  get noiseType(): NoiseColor {
    return this.noiseSynth.noise.type;
  }
  set noiseType(value: NoiseColor) {
    this.noiseSynth.noise.type = value;
  }

  get cutoff(): number {
    return this.filter.frequency.value;
  }
  set cutoff(value: number) {
    this.filter.frequency.value = value;
  }

  get decay(): number {
    return this.noiseSynth.envelope.decay;
  }
  set decay(value: number) {
    if (value < 0.001 || value > 1.2) {
      throw new Error('Decay must be between 0.001 and 1.2');
    }
    this.noiseSynth.envelope.decay = value;
    this.bodySynth.envelope.decay = value + 0.03;
  }

  get volume(): number {
    return this.output.volume.value;
  }
  set volume(value: number) {
    if (value < -100 || value > 0) {
      throw new Error('Volume must be between -100 and 0');
    }
    this.output.volume.value = value;
  }

  toDestination(): this {
    this.output.toDestination();
    return this;
  }

  connect(destination: unknown): this {
    this.output.connect(destination);
    return this;
  }

  triggerAttackRelease(
    note: string | number = 'G2',
    duration: string | number = '16n',
    time: number | string = Tone.now(),
    velocity = 1,
  ): void {
    this.bodySynth.triggerAttackRelease(note, duration, time, velocity);
    this.noiseSynth.triggerAttackRelease(duration, time, velocity);
  }

  triggerRelease(time: number | string = Tone.now()): void {
    this.bodySynth.triggerRelease(time);
    this.noiseSynth.triggerRelease(time);
  }

  dispose(): void {
    this.bodySynth.dispose();
    this.noiseSynth.dispose();
    this.filter.dispose();
    this.output.dispose();
  }
}
