/**
 * Tone.js type augmentations required by Jam909 and its TR-909 drum voice modules.
 * Works alongside ../shared/globals.d.ts.
 */

interface ToneDisposableNode extends ToneAudioNodeLike {
  dispose(): void;
  chain(...nodes: unknown[]): this;
}

interface ToneSignalLike {
  value: number;
  setValueAtTime?(value: number, time: number): void;
}

interface ToneFlexParamLike {
  value: number | string;
  setValueAtTime?(value: number, time: number): void;
}

interface ToneEnvelopeNode {
  attack: number;
  decay: number;
  sustain: number;
  release: number;
}

interface ToneSynthLike extends ToneDisposableNode {
  detune: ToneSignalLike;
  envelope: ToneEnvelopeNode;
  triggerAttackRelease(
    note: string | number,
    duration: string | number,
    time?: number | string,
    velocity?: number,
  ): void;
  triggerAttack(note: string | number, time?: number | string, velocity?: number): void;
  triggerRelease(time?: number | string): void;
  note?: string;
  padNote?: string;
  duration?: string;
}

interface ToneFMSynthLike extends ToneSynthLike {
  harmonicity: ToneFlexParamLike;
  modulationIndex: ToneFlexParamLike;
  modulationEnvelope: ToneEnvelopeNode;
  portamento: number;
}

interface ToneNoiseSynthLike extends ToneDisposableNode {
  noise: { type: 'white' | 'pink' | 'brown' };
  envelope: ToneEnvelopeNode;
  triggerAttackRelease(
    duration: string | number,
    time?: number | string,
    velocity?: number,
  ): void;
  triggerAttack(time?: number | string, velocity?: number): void;
  triggerRelease(time?: number | string): void;
  note?: string;
  padNote?: string;
  duration?: string;
}

interface ToneFilterNode extends ToneDisposableNode {
  frequency: ToneSignalLike;
  Q: ToneSignalLike;
  type: string;
  rolloff: number;
}

interface ToneChannelNode extends ToneDisposableNode {
  volume: ToneSignalLike;
  pan: ToneSignalLike;
}

interface ToneReverbNode extends ToneDisposableNode {
  preDelay: number;
  decay: number;
  wet: ToneSignalLike;
}

interface ToneDistortionNode extends ToneDisposableNode {
  distortion: number;
  oversample: 'none' | '2x' | '4x';
  wet: ToneSignalLike;
}

interface ToneBitCrusherNode extends ToneDisposableNode {
  bits: ToneSignalLike | number;
}

interface ToneWaveShaperNode extends ToneDisposableNode {
  oversample?: 'none' | '2x' | '4x';
  curve?: Float32Array | null;
}

interface ToneAudioBufferLike {
  duration: number;
  loaded: boolean;
  get?(): AudioBuffer | undefined;
  dispose?(): void;
}

interface TonePlayerNode extends ToneDisposableNode {
  buffer: ToneAudioBufferLike;
  loaded: boolean;
  start(
    time?: number | string,
    offset?: number | string,
    duration?: number | string,
    velocity?: number,
  ): this;
  stop(time?: number | string): this;
}

interface ToneGainLike {
  dispose(): void;
  chain(...nodes: unknown[]): this;
}

interface ToneGlobal {
  Synth: new (options?: Record<string, unknown>) => ToneSynthLike;
  FMSynth: new (options?: Record<string, unknown>) => ToneFMSynthLike;
  MembraneSynth: new (options?: Record<string, unknown>) => ToneSynthLike;
  MetalSynth: new (options?: Record<string, unknown>) => ToneSynthLike;
  NoiseSynth: new (options?: Record<string, unknown>) => ToneNoiseSynthLike;
  Filter: new (options?: Record<string, unknown>) => ToneFilterNode;
  Channel: new (options?: { volume?: number; pan?: number }) => ToneChannelNode;
  Reverb: new (options?: { preDelay?: number; decay?: number; wet?: number }) => ToneReverbNode;
  Distortion: new (
    options?: number | { distortion?: number; oversample?: 'none' | '2x' | '4x'; wet?: number },
  ) => ToneDistortionNode;
  BitCrusher: new (options?: number | { bits?: number }) => ToneBitCrusherNode;
  Player: new (url?: string | ToneAudioBufferLike) => TonePlayerNode;
  Offline(
    callback: () => void | Promise<void>,
    duration: number,
    channels?: number,
    sampleRate?: number,
  ): Promise<ToneAudioBufferLike>;
}
