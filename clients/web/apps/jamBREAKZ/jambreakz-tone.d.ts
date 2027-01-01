/**
 * App-local Tone.js helper interfaces for JamBREAKZ.
 *
 * Intentionally prefixed with `JamBreakz` and does NOT merge onto `ToneGlobal`
 * or `ToneGainLike` to avoid declaration collisions across migrated apps.
 */

export interface JamBreakzParamLike {
  value: number | string;
  setValueAtTime?(value: number, time: number): void;
  rampTo?(value: number, rampTime?: number | string): void;
}

export interface JamBreakzGainNode extends ToneAudioNodeLike {
  gain: JamBreakzParamLike;
  chain(...nodes: unknown[]): this;
  disconnect(destination?: unknown): this;
}

export interface JamBreakzFilterNode extends ToneAudioNodeLike {
  type: BiquadFilterType | string;
  frequency: JamBreakzParamLike;
  Q: JamBreakzParamLike;
  chain(...nodes: unknown[]): this;
  disconnect?(destination?: unknown): this;
}

export interface JamBreakzReverbNode extends ToneAudioNodeLike {
  ready: Promise<void>;
  preDelay: number;
  decay: number;
  wet: JamBreakzParamLike;
  chain(...nodes: unknown[]): this;
  disconnect?(destination?: unknown): this;
}

export interface JamBreakzPingPongDelayNode extends ToneAudioNodeLike {
  delayTime: JamBreakzParamLike;
  feedback: JamBreakzParamLike;
  wet: JamBreakzParamLike;
  chain(...nodes: unknown[]): this;
  disconnect?(destination?: unknown): this;
}

export interface JamBreakzWaveShaperNode extends ToneAudioNodeLike {
  curve: Float32Array;
  oversample: OverSampleType;
}

export interface JamBreakzCompressorNode extends ToneAudioNodeLike {
  knee: JamBreakzParamLike;
  ratio: JamBreakzParamLike;
  attack: JamBreakzParamLike;
  release: JamBreakzParamLike;
  threshold: JamBreakzParamLike;
}

export interface JamBreakzLimiterNode extends ToneAudioNodeLike {
  threshold?: JamBreakzParamLike;
}

export interface JamBreakzContextWithMeta extends ToneContextLike {
  rawContext: AudioContext;
  sampleRate?: number;
  state?: AudioContextState | string;
  resume?: () => Promise<void>;
}

export interface JamBreakzTransportWithDraw {
  bpm: { value: number };
  swing: number;
  swingSubdivision: string;
}

export interface JamBreakzDrawLike {
  schedule(callback: () => void, time: number): void;
  cancel?(time?: number): void;
}
