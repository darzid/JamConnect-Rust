import type { TargetPeer } from './sdk.ts';

export interface ParameterRange {
  min?: number;
  max?: number;
  step?: number;
  displayValueMultiplier?: number;
  displayValueUnit?: string;
}

export interface AudioParameterDefinition {
  deviceParameter: string;
  value?: unknown;
  range?: ParameterRange;
  min?: number;
  max?: number;
  options?: string[] | Record<string, string>;
  optionNames?: string[];
  boolean?: boolean;
  midiControlMapping?: number;
  [key: string]: unknown;
}

export type AudioGraphParameters = Record<string, Record<string, AudioParameterDefinition>>;
export type AudioGraphParameterValues = Record<string, Record<string, unknown>>;

export interface AudioDeviceLike {
  name?: string;
  padNote?: string;
  connect(destination: unknown): unknown;
  triggerAttack?(note: string | number, velocity?: number, time?: number): void;
  triggerRelease?(note: string | number, time?: number): void;
  [key: string]: unknown;
}

export interface AudioDevicesRegistry {
  instruments: Record<string, AudioDeviceLike>;
  modules: Record<string, AudioDeviceLike>;
  effects: Record<string, AudioDeviceLike>;
}

export interface SequencerStep {
  gate?: boolean;
  note?: string;
  octave?: number | string;
  accent?: boolean;
  slide?: boolean;
  duration?: string;
  velocity?: number;
  [controlName: string]: unknown;
}

export type InstrumentPatterns = Record<string, SequencerStep[]>;

export interface SequencerPreset {
  name: string;
  bpm: number;
  swing: number;
  patterns: InstrumentPatterns;
  parameters: AudioGraphParameterValues;
}

export interface PatternPayloadState {
  patterns: InstrumentPatterns;
  swingPct: number;
}

export interface PatternCodec {
  /** Canonical schema version sent over `sendPattern` (e.g. `"jam303.full.v1"`). */
  schemaVersion: string;
  /** Optional alternate schema IDs accepted on decode (e.g. `"jamfm.full.v1"`). */
  acceptedSchemaVersions?: string[];
  encode(state: PatternPayloadState): Uint8Array;
  decode(bytes: Uint8Array, schemaVersion?: string): PatternPayloadState | null;
}

export interface RemoteMidiNoteInput {
  sender: number;
  channel: number;
  note: number;
  velocity: number;
  isOn: boolean;
  scheduledAudioTimeSec: number;
  isSequencerPlaying: boolean;
}

export interface NoteBridge {
  /** Trigger or release an incoming remote MIDI note at the scheduled Web Audio timestamp. */
  onRemoteMidiNote(input: RemoteMidiNoteInput): void;
  /** Optional helper to send a local live note over JamConnector. */
  toMidiMessage?(
    instrumentName: string,
    note: string | number,
    velocity: number,
    isOn: boolean,
  ): { target?: TargetPeer; channel: number; note: number; velocity: number; isOn: boolean } | null;
}

export interface JamAppProfileConfig {
  /** Canonical JamConnect `app_type` (e.g. `"jam303"`, `"jam909"`, `"jam-fm"`). */
  appType: string;
  /** Display name default shown in the JAM tab. */
  defaultDisplayName: string;
  /** Theme color token matching existing app Tailwind classes (`"emerald"`, `"amber"`, `"sky"`). */
  themeColorName?: string;
  visualizerStrokeColor?: string;
  visualizerBackgroundColor?: string;
  /** Default BPM when starting standalone before joining a session. */
  defaultBpm?: number;
  /** Binary pattern codec for `sendPattern` / `patternReceived`. */
  patternCodec?: PatternCodec;
  /** Remote MIDI note bridge. */
  noteBridge?: NoteBridge;
  /** LocalStorage key prefix for user presets (defaults to `appType`). */
  presetStoragePrefix?: string;
  /** Whether to mirror local step playback as outbound MIDI notes (default false to prevent echo/clutter). */
  broadcastSequencerNotes?: boolean;
  /** Optional DOM id of the container where the unified JAM tab mounts (defaults to `"jam-tab-root"`). */
  jamTabContainerId?: string;
  /** Optional DOM id of the live WAV Record button (defaults to `"record-btn"`). */
  recordButtonId?: string;
}
