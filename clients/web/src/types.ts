/**
 * TypeScript definitions mirroring `crates/jamconnector-bindings-wasm`.
 */

export const Permissions = {
  NONE: 0b0000_0000,
  CAN_TRANSPORT: 0b0000_0001,
  CAN_TEMPO: 0b0000_0010,
  CAN_SEND_CC: 0b0000_0100,
  CAN_SEND_NOTES: 0b0000_1000,
  CAN_SEND_PATTERN: 0b0001_0000,
  CAN_STREAM_AUDIO: 0b0010_0000,
  DEFAULT_GUEST: 0b0000_1100,
  ALL: 0b0011_1111,
} as const;

export const MIN_AUDIO_LATENCY_COMP_MS = -200;
export const MAX_AUDIO_LATENCY_COMP_MS = 200;

export function clampAudioLatencyCompMs(compMs: number): number {
  if (!Number.isFinite(compMs)) {
    return 0;
  }
  return Math.max(MIN_AUDIO_LATENCY_COMP_MS, Math.min(MAX_AUDIO_LATENCY_COMP_MS, Math.round(compMs)));
}

export type QuantizeGrid = 'immediate' | 'nextBeat' | 'nextBar';

export type TargetPeer = 'broadcast' | 'host' | { peer: number };

export interface CcParameterSpec {
  cc: number;
  name: string;
  min: number;
  max: number;
  is_14bit: boolean;
}

export interface HostConfig {
  displayName: string;
  appType: string;
  appVersion?: string;
  supportedCc?: CcParameterSpec[];
  patternSchema?: string | null;
  initialBpm?: number;
  quantum?: number;
  defaultGuestPermissions?: number;
  audioLatencyCompMs?: number;
  sessionId?: string;
  sessionName?: string;
  iceServers?: string[];
  iceGatherTimeoutMs?: number;
}

export interface GuestConfig {
  displayName: string;
  appType: string;
  appVersion?: string;
  supportedCc?: CcParameterSpec[];
  patternSchema?: string | null;
  audioLatencyCompMs?: number;
  iceServers?: string[];
  iceGatherTimeoutMs?: number;
}

export interface PeerProfileUpdate {
  displayName: string;
  appType: string;
  supportedCc?: CcParameterSpec[];
  patternSchema?: string | null;
}

export interface InvitePayload {
  peerId: number;
  payload: string;
  qrSvg: string;
}

export interface AnswerPayload {
  payload: string;
  qrSvg: string;
}

export interface TransportState {
  revision: number;
  isPlaying: boolean;
  bpm: number;
  anchorHostTimeUs: number;
  anchorBeat: number;
  quantum: number;
}

export interface ClockSnapshot {
  currentOffsetUs: number;
  audioLatencyCompUs: number;
  transport: TransportState;
}

export interface ClockReading {
  effectiveHostTimeUs: number;
  isPlaying: boolean;
  beat: number;
  phase: number;
  bpm: number;
  quantum: number;
}

export interface PeerInfo {
  peerId: number;
  displayName: string;
  appType: string;
  permissions: number;
  rttUs: number;
  patternSchema?: string | null;
  supportedCc: CcParameterSpec[];
}

export interface SyncQuality {
  locked: boolean;
  rttUs: number;
  jitterUs: number;
  offsetUs: number;
  driftRemainingUs: number;
}

export type MidiEvent =
  | {
      kind: 'note';
      sender: number;
      scheduledLocalTimeUs: number;
      channel: number;
      note: number;
      velocity: number;
      isOn: boolean;
    }
  | {
      kind: 'controlChange';
      sender: number;
      scheduledLocalTimeUs: number;
      channel: number;
      cc: number;
      value: number;
      is14bit: boolean;
      isTargeted: boolean;
    };

export type DisconnectReason =
  | { type: 'closed' }
  | { type: 'goodbye' }
  | { type: 'timedOut' }
  | { type: 'kicked'; reason: string };

export interface AudioRoutingState {
  enabled: boolean;
  mixerPeerId?: number | null;
}

export interface SessionMetadata {
  sessionId: string;
  sessionName: string;
}

export type AudioSignalKind =
  | { kind: 'offer'; sdp: string }
  | { kind: 'answer'; sdp: string }
  | {
      kind: 'iceCandidate';
      candidate: string;
      sdpMid?: string | null;
      sdpMlineIndex?: number | null;
    }
  | { kind: 'stop' };

export type RemoteAudioEvent =
  | { type: 'added'; peerId: number; stream: MediaStream }
  | { type: 'removed'; peerId: number };

export type AppEvent =
  | {
      type: 'welcomeReceived';
      assignedPeerId: number;
      permissions: number;
      transport: TransportState;
    }
  | { type: 'peerJoined'; peer: PeerInfo }
  | { type: 'peerLeft'; peerId: number; reason: DisconnectReason }
  | { type: 'hostDisconnected'; reason: DisconnectReason }
  | { type: 'rosterUpdated'; peers: PeerInfo[] }
  | { type: 'transportChanged'; transport: TransportState }
  | { type: 'permissionsChanged'; peerId: number; permissions: number }
  | { type: 'audioRoutingChanged'; routing: AudioRoutingState }
  | { type: 'sessionMetaChanged'; sessionId: string; sessionName: string }
  | { type: 'audioSignalReceived'; sender: number; signal: AudioSignalKind }
  | { type: 'paramControlRequested'; requester: number }
  | { type: 'paramControlResponded'; requester: number; target: number; accepted: boolean }
  | { type: 'paramControlRevoked'; requester: number; target: number }
  | { type: 'midiReceived'; event: MidiEvent }
  | {
      type: 'patternReceived';
      sender: number;
      appType: string;
      schemaVersion: string;
      applyAtBeat?: number | null;
      payload: number[];
    }
  | { type: 'syncQualityChanged'; quality: SyncQuality }
  | { type: 'protocolError'; peerId: number; code: string; detail: string };

/**
 * Minimal connector interface implemented by the compiled WASM `JamConnector`
 * and mock connectors in unit tests.
 */
export interface JamConnectorLike {
  getVersion(): string;
  setEventCallback(cb: (event: AppEvent) => void): void;
  createInvite(): Promise<InvitePayload>;
  acceptInvite(invitePayload: string): Promise<AnswerPayload>;
  completeHandshake(peerId: number, answerPayload: string): Promise<void>;
  play(quantize?: QuantizeGrid): void;
  pause(quantize?: QuantizeGrid): void;
  stop(quantize?: QuantizeGrid): void;
  setBpm(bpm: number, quantize?: QuantizeGrid): void;
  setAudioLatencyCompMs(compMs: number): void;
  getClockState(): ClockSnapshot;
  getClockReading(localTimeUs?: number): ClockReading;
  sendMidiNote(
    target: TargetPeer,
    channel: number,
    note: number,
    velocity: number,
    isOn: boolean,
    scheduledBeat?: number,
  ): void;
  sendMidiCC(
    target: TargetPeer,
    channel: number,
    cc: number,
    value: number,
    is14bit: boolean,
  ): void;
  sendPattern(
    target: TargetPeer,
    appType: string,
    schemaVersion: string,
    payload: Uint8Array,
    applyAtBeat?: number,
  ): void;
  updatePeerProfile?(profile: PeerProfileUpdate): void;
  requestParamControl?(target: TargetPeer): void;
  respondParamControl?(requesterPeerId: number, accepted: boolean): void;
  revokeParamControl?(peerId: number): void;
  setAudioRouting(enabled: boolean, mixerPeerId?: number | null): void;
  getAudioRouting(): AudioRoutingState;
  setSessionMeta?(sessionId: string, sessionName: string): void;
  getSessionMeta?(): SessionMetadata;
  startAudioStream(stream: MediaStream, targetPeerId?: number): Promise<void>;
  stopAudioStream(targetPeerId?: number): void;
  setRemoteAudioCallback(cb: ((event: RemoteAudioEvent) => void) | null): void;
  setPeerPermissions(peerId: number, permissionsBits: number): void;
  setDefaultGuestPermissions(permissionsBits: number): void;
  kickPeer(peerId: number, reason: string): void;
  disconnect(): void;
  tick?(): void;
  free?(): void;
}

/**
 * Constructor / static factory interface exported by the compiled WASM `JamConnector`.
 */
export interface JamConnectorConstructor {
  createHost(config: HostConfig): JamConnectorLike;
  createGuest(config: GuestConfig): JamConnectorLike;
}

/**
 * Low-level RGBA8 QR frame decoder (e.g., Rust/WASM `decodeQrRgba` powered by `rqrr`).
 */
export type RgbaQrDecoder = (
  rgba: Uint8Array,
  width: number,
  height: number,
) => string | null | undefined;

/**
 * High-level API returned by `initJamConnector()` after initializing the WASM module.
 */
export interface JamConnectorWasmModule {
  JamConnector: JamConnectorConstructor;
  getVersion(): string;
  renderQrSvg(payload: string): string;
  decodeQrRgba?: RgbaQrDecoder;
}

/**
 * Optional overrides for `initJamConnector()`.
 */
export interface InitJamConnectorOptions {
  /** Override URL or binary input for the compiled `.wasm` binary (defaults to bundled `pkg/jamconnector_bindings_wasm_bg.wasm`). */
  wasmUrl?: string | URL | Response | BufferSource | WebAssembly.Module;
  /** Override URL for the `wasm-bindgen` JS glue module (defaults to `defaultWasmModuleUrl()`). */
  moduleUrl?: string | URL;
}

/**
 * Optional pluggable QR frame decoder (e.g., built-in WASM `rqrr` decoder or custom decoder)
 * for browsers that do not expose the native `BarcodeDetector` API.
 */
export type QrFrameDecoder = (video: HTMLVideoElement) => Promise<string | null> | string | null;
