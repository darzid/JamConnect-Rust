import { AudioGraphBase } from '../shared/audiograph-base.ts';
import type { AudioDeviceLike } from '../shared/types.ts';
import { parameters, type Jam303Parameters } from './jam303-audiograph-params.ts';

interface ToneParamValue {
  value: number | string;
  setValueAtTime?(value: number, time: number): void;
}

interface ToneVolumeParam {
  value: number;
  setValueAtTime(value: number, time: number): void;
}

interface TB303SynthLike extends ToneAudioNodeLike {
  oscillator: { type: string; detune: ToneParamValue };
  envelope: { attack: number; decay: number; sustain: number; release: number };
  filter: { Q: ToneParamValue; type: string; rolloff: number };
  filterEnvelope: {
    attack: number;
    decay: number;
    sustain: number;
    release: number;
    baseFrequency: number;
    octaves: number;
    exponent: number;
  };
  volume: ToneVolumeParam;
  portamento: number;
  _accent: number;
  _envMod: number;
  decay: number;
  envMod: number;
  accent: number;
  drive: number;
  chain(...nodes: unknown[]): this;
  triggerAttackRelease(note: string | number, duration: string | number, time?: number): void;
  triggerAttack(note: string | number, time?: number): void;
  triggerRelease(time?: number): void;
}

interface TonePingPongDelayLike extends ToneAudioNodeLike {
  delayTime: ToneParamValue;
  feedback: ToneParamValue;
  wet: ToneParamValue;
}

interface ToneDistortionLike extends ToneAudioNodeLike {
  oversample: string;
  distortion: number;
  wet: ToneParamValue;
}

interface ToneFilterLike extends ToneAudioNodeLike {
  frequency: ToneParamValue;
}

interface ToneLFOLike extends ToneAudioNodeLike {
  frequency: ToneParamValue;
  amplitude: { value: number };
  phase: number;
  amount: number;
  state?: string;
  sync(): this;
  unsync(): this;
  start(time?: number | string): this;
  stop(time?: number | string): this;
}

interface ToneSynthConstructors {
  PingPongDelay: new (options: {
    delayTime: unknown;
    feedback: unknown;
    wet: unknown;
  }) => TonePingPongDelayLike;
  Distortion: new (options: {
    oversample: unknown;
    distortion: unknown;
    wet: unknown;
  }) => ToneDistortionLike;
  MonoSynth: new (options: Record<string, unknown>) => TB303SynthLike;
  Filter: new () => ToneFilterLike;
  LFO: new (frequency: unknown, min: number, max: number) => ToneLFOLike;
}

function getToneCtors(): ToneSynthConstructors {
  return Tone as unknown as ToneSynthConstructors;
}

export class Jam303AudioGraph extends AudioGraphBase {
  declare params: Jam303Parameters;

  readonly tb303: TB303SynthLike;
  readonly delay: TonePingPongDelayLike;
  readonly distortion: ToneDistortionLike;
  readonly filter: ToneFilterLike;
  readonly cutoffLfo: ToneLFOLike;
  readonly resonanceLfo: ToneLFOLike;

  constructor() {
    super(parameters);
    const toneCtors = getToneCtors();

    // Ping Pong Delay Unit
    this.delay = new toneCtors.PingPongDelay({
      delayTime: this.params.delay.rate.value,
      feedback: this.params.delay.feedback.value,
      wet: this.params.delay.amount.value,
    });
    this.devices.effects.delay = this.delay;

    // Saturation / Distortion Unit
    this.distortion = new toneCtors.Distortion({
      oversample: this.params.distortion.oversample.value,
      distortion: this.params.distortion.drive.value,
      wet: this.params.distortion.dryWet.value,
    });
    this.devices.effects.distortion = this.distortion;

    // TB-303 MonoSynth
    this.tb303 = new toneCtors.MonoSynth({
      oscillator: {
        type: this.params.tb303.waveform.value,
      },
      envelope: {
        attack: 0.003,
        decay: this.params.tb303.decay.value,
        sustain: 0,
        release: 0.05,
      },
      filter: {
        Q: this.params.tb303.resonance.value,
        type: 'lowpass',
        rolloff: -24,
      },
      filterEnvelope: {
        attack: 0.003,
        decay: this.params.tb303.decay.value,
        sustain: 0.0,
        release: 0.1,
        baseFrequency: this.params.tb303.cutoff.value,
        octaves: Number(this.params.tb303.envMod.value) * 5,
        exponent: 2,
      },
    });
    this.devices.instruments.tb303 = this.tb303 as unknown as AudioDeviceLike;

    this.tb303._accent = Number(this.params.tb303.accent.value);

    Object.defineProperty(this.tb303, 'decay', {
      get: () => this.tb303.envelope.decay,
      set: (val: number) => {
        this.tb303.envelope.decay = val;
        this.tb303.filterEnvelope.decay = val;
      },
    });

    this.tb303._envMod = Number(this.params.tb303.envMod.value);
    Object.defineProperty(this.tb303, 'envMod', {
      get: () => this.tb303._envMod,
      set: (val: number) => {
        this.tb303._envMod = val;
        this.tb303.filterEnvelope.octaves = val * 5;
      },
    });

    Object.defineProperty(this.tb303, 'accent', {
      get: () => this.tb303._accent,
      set: (val: number) => {
        this.tb303._accent = val;
      },
    });

    Object.defineProperty(this.tb303, 'drive', {
      get: () => this.distortion.distortion,
      set: (val: number) => {
        this.distortion.distortion = val;
      },
    });

    // Modulated Filter + LFOs
    this.filter = new toneCtors.Filter();
    this.devices.modules.filter = this.filter;

    const cutoffMin = this.params.tb303.cutoff.range?.min ?? 100;
    const cutoffMax = this.params.tb303.cutoff.range?.max ?? 8000;
    this.cutoffLfo = new toneCtors.LFO(this.params.cutoffLfo.rate.value, cutoffMin, cutoffMax);
    this.devices.modules.cutoffLfo = this.cutoffLfo;

    Object.defineProperty(this.cutoffLfo, 'amount', {
      get: () => this.cutoffLfo.amplitude.value,
      set: (val: number) => {
        this.cutoffLfo.amplitude.value = val;
      },
    });

    this.cutoffLfo.amount = 0;
    this.cutoffLfo.phase = Number(this.params.cutoffLfo.phase.value ?? 0);
    this.cutoffLfo.connect(this.filter.frequency);

    const resMin = this.params.tb303.resonance.range?.min ?? 1;
    const resMax = this.params.tb303.resonance.range?.max ?? 20;
    this.resonanceLfo = new toneCtors.LFO(this.params.resonanceLfo.rate.value, resMin, resMax);
    this.devices.modules.resonanceLfo = this.resonanceLfo;

    Object.defineProperty(this.resonanceLfo, 'amount', {
      get: () => this.resonanceLfo.amplitude.value,
      set: (val: number) => {
        if (this.resonanceLfo.amplitude.value === 0 && val > 0) {
          this.resonanceLfo.connect(this.tb303.filter.Q);
        } else if (this.resonanceLfo.amplitude.value > 0 && val === 0) {
          this.resonanceLfo.disconnect?.(this.tb303.filter.Q);
        }
        this.resonanceLfo.amplitude.value = val;
      },
    });

    this.resonanceLfo.amount = 0;
    this.resonanceLfo.phase = Number(this.params.resonanceLfo.phase.value ?? 0);

    // Chain 303 Audio Routing into AudioGraphBase master compressor -> limiter -> output
    this.tb303.chain(this.filter, this.distortion, this.delay, this.groupBus);
  }

  override start(): boolean {
    if (!super.start()) return false;
    try {
      this.cutoffLfo.start();
      this.resonanceLfo.start();
    } catch {
      // Ignore if AudioContext is not yet running.
    }
    return true;
  }

  override stop(): boolean {
    if (!super.stop()) return false;
    try {
      this.cutoffLfo.stop();
      this.resonanceLfo.stop();
    } catch {
      // Ignore stop errors when LFO was not started.
    }
    return true;
  }

  override onMidiNoteOn(channel: number, note: string | number, velocity: number, time ? : number): void {
    this.start303Note(note, velocity < 100, time);
  }
  
  override onMidiNoteOff(channel: number, note ? : string | number, time ? : number): void {
    this.stop303Note(time);
  }
  
  play303StepNote(
    noteFreq: string | number,
    accent: boolean,
    slide: boolean,
    duration: string | number,
    time: number,
  ): void {
    try {
      const envMod = Number(this.params.tb303.envMod.value ?? 0);
      const accentAmt = Number(this.params.tb303.accent.value ?? 0.8);
      const decay = Number(this.params.tb303.decay.value ?? 0.3);

      if (accent) {
        this.tb303.volume.setValueAtTime(-4, time);
        this.tb303.filterEnvelope.octaves = envMod * 7.5 * accentAmt;
        this.tb303.envelope.decay = decay * 0.7;
      } else {
        this.tb303.volume.setValueAtTime(-8, time);
        this.tb303.filterEnvelope.octaves = envMod * 4.5;
        this.tb303.envelope.decay = decay;
      }

      this.tb303.portamento = slide ? 0.08 : 0;
      this.tb303.triggerAttackRelease(noteFreq, duration, time);
    } catch (err) {
      console.error('play303StepNote error', err);
    }
  }

  start303Note(
    noteFreq: string | number,
    accent: boolean,
    time: number,
    slide = false,
  ): void {
    try {
      const envMod = Number(this.params.tb303.envMod.value ?? 0);
      const accentAmt = Number(this.params.tb303.accent.value ?? 0.8);
      const decay = Number(this.params.tb303.decay.value ?? 0.3);

      if (accent) {
        this.tb303.volume.setValueAtTime(4, time);
        this.tb303.filterEnvelope.octaves = envMod * 7.5 * accentAmt;
        this.tb303.envelope.decay = decay * 0.7;
      } else {
        this.tb303.volume.setValueAtTime(0, time);
        this.tb303.filterEnvelope.octaves = envMod * 4.5;
        this.tb303.envelope.decay = decay;
      }

      this.tb303.portamento = slide ? 0.08 : 0;
      this.tb303.triggerAttack(noteFreq, time);
    } catch (err) {
      console.error('start303Note error', err);
    }
  }

  stop303Note(time: number): void {
    try {
      this.tb303.triggerRelease(time);
    } catch (err) {
      console.error('stop303Note error', err);
    }
  }
}
