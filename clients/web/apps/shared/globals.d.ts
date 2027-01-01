/**
 * Ambient declarations for CDN-loaded browser libraries used by migrated apps
 * (Tone.js, Lucide icons, WebMidi). No legacy PeerJS, SystemJS, QRCode,
 * Html5Qrcode, or eruda globals.
 */

interface ToneAudioNodeLike {
  connect(destination: unknown, outputNum?: number, inputNum?: number): this;
  disconnect?(destination?: unknown): this;
  toDestination(): this;
  numberOfOutputs?: number;
  reduction?: number | number[];
  [key: string]: unknown;
}

interface ToneGainLike extends ToneAudioNodeLike {
  gain: { value: number };
}

interface ToneCompressorBandLike extends ToneAudioNodeLike {
  threshold?: { value: number };
  attack?: { value: number };
  release?: { value: number };
  ratio?: { value: number };
  knee?: { value: number };
  reduction?: number;
}

interface ToneMultibandCompressorLike extends ToneAudioNodeLike {
  lowFrequency?: { value: number };
  highFrequency?: { value: number };
  low?: ToneCompressorBandLike;
  mid?: ToneCompressorBandLike;
  high?: ToneCompressorBandLike;
}

interface ToneMeterLike extends ToneAudioNodeLike {
  getValue(): number | number[];
}

interface ToneAnalyserLike extends ToneAudioNodeLike {
  getValue(): Float32Array;
}

interface ToneTimeLike {
  toTicks(): number;
  toSeconds(): number;
  toBarsBeatsSixteenths?(): string;
}

interface ToneTransportGlobal {
  state: 'started' | 'stopped' | 'paused' | string;
  bpm: { value: number };
  swing: number;
  swingSubdivision: string;
  ticks: number;
  seconds: number;
  position: string | number;
  PPQ?: number;
  start(time?: number | string, offset?: number | string): void;
  stop(time?: number | string): void;
  on(event: string, callback: (...args: unknown[]) => void): void;
  scheduleRepeat(callback: (time: number) => void, interval: string | number): number;
}

interface ToneContextLike {
  rawContext?: AudioContext;
  currentTime?: number;
  createMediaStreamDestination?(): MediaStreamAudioDestinationNode;
  addAudioWorkletModule?(url: string): Promise<void>;
  createAudioWorkletNode?(name: string, options?: AudioWorkletNodeOptions): AudioWorkletNode;
  [key: string]: unknown;
}

interface ToneGlobal {
  now(): number;
  immediate?(): number;
  start(): Promise<void>;
  getContext(): ToneContextLike;
  getDestination(): ToneAudioNodeLike;
  getTransport(): ToneTransportGlobal;
  getDraw(): {
    schedule(callback: () => void, time: number): void;
  };
  connect(source: unknown, destination: unknown, outputNum?: number, inputNum?: number): void;
  setContext(context: unknown): void;
  Transport: ToneTransportGlobal;
  Time(value: string | number): ToneTimeLike;
  Draw: {
    schedule(callback: () => void, time: number): void;
  };
  Context: new (options?: Record<string, unknown> | AudioContext) => ToneContextLike;
  Loop: new (callback: (time: number) => void, interval: string | number) => {
    start(time?: number | string): unknown;
    stop(time?: number | string): unknown;
    dispose?(): void;
    [key: string]: unknown;
  };
  Gain: new (gain?: number) => ToneGainLike;
  Split: new (channels?: number) => ToneAudioNodeLike;
  Merge: new (channels?: number) => ToneAudioNodeLike;
  Compressor: new (threshold?: number | Record<string, unknown>, ratio?: number) => ToneAudioNodeLike;
  MultibandCompressor: new (options?: {
    lowFrequency?: number;
    highFrequency?: number;
    low?: Record<string, unknown>;
    mid?: Record<string, unknown>;
    high?: Record<string, unknown>;
    Q?: number;
    [key: string]: unknown;
  }) => ToneMultibandCompressorLike;
  Limiter: new (threshold?: number) => ToneAudioNodeLike;
  Meter: new (options?: { smoothing?: number; normalRange?: boolean; channels?: number }) => ToneMeterLike;
  Waveform: new (size?: number) => ToneAnalyserLike;
  FFT: new (options?: { size?: number; normalRange?: boolean; smoothing?: number }) => ToneAnalyserLike;
  WaveShaper: new (
    mapping?: ((value: number, index: number) => number) | Float32Array | number[],
    length?: number,
  ) => ToneAudioNodeLike;
  Oscillator: new (options?: Record<string, unknown> | number | string) => ToneAudioNodeLike;
  FatOscillator: new (options?: Record<string, unknown>) => ToneAudioNodeLike;
  AmplitudeEnvelope: new (options?: Record<string, unknown>) => ToneAudioNodeLike;
  FrequencyEnvelope: new (options?: Record<string, unknown>) => ToneAudioNodeLike;
  Volume: new (volume?: number) => ToneAudioNodeLike;
  Analyser: new (type?: 'fft' | 'waveform' | Record<string, unknown>, size?: number) => ToneAnalyserLike;
  Delay: new (delayTime?: number | string | Record<string, unknown>, maxDelay?: number) => ToneAudioNodeLike;
  Add: new (value?: number) => ToneAudioNodeLike;
  Multiply: new (value?: number) => ToneAudioNodeLike;
  Follower: new (smoothing?: number | Record<string, unknown>) => ToneAudioNodeLike;
  [key: string]: unknown;
}

interface LucideGlobal {
  createIcons?: () => void;
}

interface WebMidiGlobal {
  enabled?: boolean;
  inputs?: Array<{
    id: string;
    name: string;
    addListener(event: string, channel: string | number, cb: (e: unknown) => void): void;
    removeListener(event?: string): void;
  }>;
  outputs?: Array<{
    id: string;
    name: string;
    send(data: number[], options?: unknown): void;
    sendControlChange?(cc: number, value: number, channel?: number | number[]): void;
  }>;
  enable(options?: { sysex?: boolean }): Promise<void>;
  addListener?(event: string, cb: (e: unknown) => void): void;
}

declare const Tone: ToneGlobal;
declare const lucide: LucideGlobal | undefined;
declare const WebMidi: WebMidiGlobal | undefined;
