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
  [key: string]: unknown;
}

interface ToneGlobal {
  now(): number;
  start(): Promise<void>;
  getContext(): ToneContextLike;
  getDestination(): ToneAudioNodeLike;
  Transport: ToneTransportGlobal;
  Time(value: string | number): ToneTimeLike;
  Draw: {
    schedule(callback: () => void, time: number): void;
  };
  Gain: new (gain?: number) => ToneGainLike;
  Split: new (channels?: number) => ToneAudioNodeLike;
  Merge: new (channels?: number) => ToneAudioNodeLike;
  Compressor: new (threshold?: number, ratio?: number) => ToneAudioNodeLike;
  Limiter: new (threshold?: number) => ToneAudioNodeLike;
  Meter: new (options?: { smoothing?: number; normalRange?: boolean; channels?: number }) => ToneMeterLike;
  Waveform: new (size?: number) => ToneAnalyserLike;
  FFT: new (options?: { size?: number; normalRange?: boolean; smoothing?: number }) => ToneAnalyserLike;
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
