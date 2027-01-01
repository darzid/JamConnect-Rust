import {
  JamConnectController,
  Permissions,
  initJamConnector,
  type AppEvent,
  type AudioRoutingState,
  type JamConnectorLike,
  type ModalViewState,
  type PeerInfo,
  type SavedAppSnapshot,
  type TargetPeer,
} from './sdk.ts';
import {
  ClockLookaheadScheduler,
  computeScheduledLocalAudioTime,
} from './clock-scheduler.ts';
import {
  HardwareMidiManager,
  type HardwareMidiElements,
  type MidiAccessLike,
} from './hardware-midi.ts';
import { JamTabController } from './jam-tab.ts';
import { isPatternTargetCompatible } from './jamconnect-app.ts';
import { ParameterCcBridge } from './param-cc-bridge.ts';
import {
  LiveWavRecorder,
  type PcmCaptureBackend,
  type RecordedWavResult,
} from './wav-recorder.ts';
import type {
  AudioGraphParameters,
  PatternCodec,
  PatternPayloadState,
  RemoteMidiNoteInput,
} from './types.ts';

/**
 * Decoupled master-bus output tap that separates local speaker monitoring from
 * outbound WebRTC `jam-audio` streaming and the local Audio Mixer Console strip.
 */
export interface MasterAudioTap {
  getAudioContext(): AudioContext | null;
  getAudioStream(): MediaStream | null;
  getMixerSourceNode(): AudioNode | null;
  setLocalSpeakerMuted(muted: boolean): void;
  isLocalSpeakerMuted(): boolean;
  dispose(): void;
}

export interface CreateMasterAudioTapOptions {
  /** Override destination node (defaults to `Tone.getDestination()`). */
  destination?: unknown;
  /** Override gain factory (defaults to `new Tone.Gain(gain)`). */
  createGain?: (gain?: number) => ToneGainLike;
}

/**
 * Wraps a pre-destination master audio node so local monitoring can be muted
 * (for example, when another peer holds the Mixer role) without silencing
 * outbound `jam-audio` WebRTC streaming or the local Mixer strip.
 *
 * Pass a `masterNode` that has not already been connected straight to the
 * audio destination; this helper connects `masterNode -> localSpeakerGain -> destination`.
 */
export function createMasterAudioTap(
  masterNode: ToneAudioNodeLike,
  rawCtx?: AudioContext | null,
  options?: CreateMasterAudioTapOptions,
): MasterAudioTap {
  const resolveContext = (): AudioContext | null => {
    if (rawCtx) return rawCtx;
    const toneCtx = typeof Tone !== 'undefined' && Tone.getContext ? Tone.getContext() : null;
    if (!toneCtx) return null;
    return toneCtx.rawContext ?? (toneCtx as unknown as AudioContext);
  };

  const makeGain =
    options?.createGain ??
    ((gain = 1): ToneGainLike => {
      if (typeof Tone === 'undefined' || !Tone.Gain) {
        throw new Error('Tone.Gain is required to create a MasterAudioTap');
      }
      return new Tone.Gain(gain);
    });

  const localSpeakerGain = makeGain(1);
  masterNode.connect(localSpeakerGain);

  const destination =
    options?.destination ??
    (typeof Tone !== 'undefined' && Tone.getDestination ? Tone.getDestination() : null);
  if (destination) {
    localSpeakerGain.connect(destination);
  } else if (typeof localSpeakerGain.toDestination === 'function') {
    localSpeakerGain.toDestination();
  }

  let streamDest: MediaStreamAudioDestinationNode | null = null;
  let mixerTap: GainNode | null = null;
  let localSpeakerMuted = false;

  const getAudioStream = (): MediaStream | null => {
    if (streamDest) {
      return streamDest.stream;
    }
    const ctx = resolveContext();
    if (!ctx || typeof ctx.createMediaStreamDestination !== 'function') {
      return null;
    }
    const dest = ctx.createMediaStreamDestination();
    masterNode.connect(dest);
    streamDest = dest;
    return dest.stream;
  };

  const getMixerSourceNode = (): AudioNode | null => {
    if (mixerTap) {
      return mixerTap;
    }
    const ctx = resolveContext();
    if (!ctx || typeof ctx.createGain !== 'function') {
      return null;
    }
    const tap = ctx.createGain();
    tap.gain.value = 1;
    masterNode.connect(tap);
    mixerTap = tap;
    return tap;
  };

  return {
    getAudioContext: resolveContext,
    getAudioStream,
    getMixerSourceNode,
    setLocalSpeakerMuted(muted: boolean): void {
      localSpeakerMuted = muted;
      localSpeakerGain.gain.value = muted ? 0 : 1;
    },
    isLocalSpeakerMuted(): boolean {
      return localSpeakerMuted;
    },
    dispose(): void {
      try {
        masterNode.disconnect?.(localSpeakerGain);
      } catch {
        // Ignore teardown errors.
      }
      try {
        localSpeakerGain.disconnect?.();
      } catch {
        // Ignore teardown errors.
      }
      if (streamDest) {
        try {
          masterNode.disconnect?.(streamDest);
        } catch {
          // Ignore teardown errors.
        }
        streamDest = null;
      }
      if (mixerTap) {
        try {
          masterNode.disconnect?.(mixerTap);
          mixerTap.disconnect();
        } catch {
          // Ignore teardown errors.
        }
        mixerTap = null;
      }
    },
  };
}

export interface JamSessionPermissions {
  canTransport: boolean;
  canTempo: boolean;
  canSendCc: boolean;
  canSendPattern: boolean;
  canSendNotes: boolean;
  canStreamAudio: boolean;
}

export interface JamSessionBridgeCallbacks {
  ensureAudioReady(): Promise<void> | void;
  getMasterAudioTap(): MasterAudioTap | null;
  getSwingPct(): number;
  onStep(stepIdx: number, audioTimeSec: number, sixteenthIdx: number): void;
  onDrawStep?(stepIdx: number, audioTimeSec: number): void;
  onBpmChanged(bpm: number): void;
  onPlayingChanged(isPlaying: boolean): void;
  onPermissionsChanged?(permissions: JamSessionPermissions): void;
  getCurrentPatternState(): PatternPayloadState;
  applyRemotePatternState(state: PatternPayloadState): void;
  applyRemoteParameter(parameterId: string, value: unknown): void;
  onRemoteMidiNote?(input: RemoteMidiNoteInput): void;
  onHardwareMidiNote?(input: {
    channel: number;
    note: number;
    velocity: number;
    isOn: boolean;
    scheduledAudioTimeSec: number;
  }): void;
  captureAppSnapshot?(): SavedAppSnapshot;
  restoreAppSnapshot?(snapshot: SavedAppSnapshot): Promise<void> | void;
}

export interface JamSessionBridgeOptions {
  appType: string;
  defaultDisplayName: string;
  defaultBpm: number;
  themeColorName?: string;
  jamTabContainerId?: string;
  jamTabContainer?: HTMLElement | null;
  /** Optional DOM id of the live WAV Record button (defaults to `"btn-record"` or `"record-btn"`). */
  recordButtonId?: string;
  /** Optional direct Record button reference (pass `null` to skip auto-binding). */
  recordButton?: HTMLButtonElement | null;
  /** Optional callback fired after a live WAV recording is saved. */
  onRecordingSaved?: (result: RecordedWavResult) => void;
  /** Optional callback fired if live WAV recording encounters an error. */
  onRecordingError?: (error: Error) => void;
  doc?: Document;
  params: AudioGraphParameters;
  patternCodec: PatternCodec;
  callbacks: JamSessionBridgeCallbacks;
  /** Optional injection hooks for unit testing without WASM or global Tone. */
  controller?: JamConnectController;
  getAudioNowSec?: () => number;
  getNowPerfMs?: () => number;
  midiElements?: HardwareMidiElements;
  requestMIDIAccess?: (options?: MIDIOptions) => Promise<MidiAccessLike>;
  createCaptureBackend?: (ctx: AudioContext, sourceNode: AudioNode) => Promise<PcmCaptureBackend>;
  downloadWav?: (blob: Blob, filename: string) => void;
  connectorFactory?: {
    createHost(config: Record<string, unknown>): JamConnectorLike;
    createGuest(config: Record<string, unknown>): JamConnectorLike;
  };
}

/**
 * Composition-based JamConnect-Rust adapter for standalone Tone.js apps that do
 * not inherit from the legacy `JamConnectApp` / `AudioGraphBase` / `SequencerBase`
 * hierarchy (such as JamBREAKZ and JamBASS).
 *
 * Composes `JamConnectController`, `JamTabController`, `ClockLookaheadScheduler`,
 * `ParameterCcBridge`, `HardwareMidiManager`, and `LiveWavRecorder` with consistent
 * cross-app `SchemaMismatch` protection, `#47` targeted CC consent gating, and
 * `#62`/mixer `jam-audio` lifecycle.
 */
export class JamSessionBridge {
  readonly appType: string;
  readonly defaultDisplayName: string;
  readonly controller: JamConnectController;
  readonly jamTab: JamTabController;
  readonly scheduler: ClockLookaheadScheduler;
  readonly ccBridge: ParameterCcBridge;
  readonly hardwareMidi: HardwareMidiManager;
  readonly recorder: LiveWavRecorder;

  private _patternCodec: PatternCodec;
  private _callbacks: JamSessionBridgeCallbacks;
  private _connector: JamConnectorLike | null = null;
  private _unsubscribeController: (() => void) | null = null;
  private _isApplyingRemoteUpdate = false;
  private _offlinePlaying = false;
  private _offlineBpm: number;
  private _activeAudioStreamTarget: number | null = null;
  private _pendingAudioStreamTarget: number | null = null;
  private _prevRole: ModalViewState['role'] = 'idle';
  private _sessionStartInFlight: Promise<void> | null = null;
  private _sessionStartGen = 0;
  private _getAudioNowSec: () => number;
  private _getNowPerfMs: () => number;
  private _connectorFactory?: JamSessionBridgeOptions['connectorFactory'];

  constructor(options: JamSessionBridgeOptions) {
    this.appType = options.appType;
    this.defaultDisplayName = options.defaultDisplayName;
    this._patternCodec = options.patternCodec;
    this._callbacks = options.callbacks;
    this._offlineBpm = clampBpm(options.defaultBpm);
    this._getAudioNowSec =
      options.getAudioNowSec ?? (() => (typeof Tone !== 'undefined' ? Tone.now() : 0));
    this._getNowPerfMs =
      options.getNowPerfMs ??
      (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this._connectorFactory = options.connectorFactory;

    this.ccBridge = new ParameterCcBridge(options.params);
    this.controller = options.controller ?? new JamConnectController();

    this.hardwareMidi = new HardwareMidiManager({
      themeColorName: options.themeColorName ?? 'emerald',
      elements: options.midiElements,
      doc: options.doc,
      requestMIDIAccess: options.requestMIDIAccess,
      getNowPerfMs: () => this._getNowPerfMs(),
      getAudioNowSec: () => this._getAudioNowSec(),
      getAudioContext: () => this._callbacks.getMasterAudioTap()?.getAudioContext() ?? null,
      callbacks: {
        onMidiStart: () => {
          void this.play();
        },
        onMidiContinue: () => {
          void this.play();
        },
        onMidiStop: () => {
          this.stop();
        },
        onMidiClockBpm: (bpm) => {
          this.setBpm(bpm);
        },
        onMidiNoteOn: (channel, note, velocity) => {
          void this._handleHardwareMidiNote(channel, note, velocity, true);
        },
        onMidiNoteOff: (channel, note) => {
          void this._handleHardwareMidiNote(channel, note, 0, false);
        },
        onMidiCC: (_channel, cc, value) => {
          const decoded = this.ccBridge.decodeCcToParam(cc, value, false);
          if (!decoded) return;
          this._callbacks.applyRemoteParameter(decoded.parameterId, decoded.value);
          this.notifyParameterChanged(decoded.parameterId, decoded.value);
        },
      },
    });

    const targetDoc = options.doc ?? (typeof document !== 'undefined' ? document : null);
    const container =
      options.jamTabContainer !== undefined
        ? options.jamTabContainer
        : targetDoc
          ? targetDoc.getElementById(options.jamTabContainerId ?? 'jam-tab-root')
          : null;

    this.jamTab = new JamTabController({
      container,
      appType: this.appType,
      defaultDisplayName: this.defaultDisplayName,
      controller: this.controller,
      doc: options.doc,
      callbacks: {
        onStartHost: (name) => this.startHostSession(name),
        onStartGuest: (name) => this.startGuestSession(name),
        onDisplayNameChanged: (name) => this.updateDisplayName(name),
        onDisconnect: () => this.disconnectSession(),
        onLatencyCompChanged: (ms) => this.controller.setAudioLatencyCompMs(ms),
        onAssignMixer: (mixerPeerId) => this.controller.setAudioRouting(mixerPeerId !== null, mixerPeerId),
        onRequestParamControl: (target) => this.controller.requestParamControl(target),
        onRespondParamControl: (reqId, accepted) =>
          this.controller.respondParamControl(reqId, accepted),
        onRevokeParamControl: (peerId) => this.controller.revokeParamControl(peerId),
        getAudioMixerSource: () => {
          const tap = this._callbacks.getMasterAudioTap();
          if (!tap) return null;
          const ctx = tap.getAudioContext();
          const sourceNode = tap.getMixerSourceNode();
          if (!ctx || !sourceNode) return null;
          return { ctx, sourceNode, label: `${this.jamTab.getDisplayName()} (Local)` };
        },
        getCurrentBpm: () => this.bpm,
        captureAppSnapshot: () => {
          if (this._callbacks.captureAppSnapshot) {
            return this._callbacks.captureAppSnapshot();
          }
          const pat = this._callbacks.getCurrentPatternState();
          return {
            appType: this.appType,
            bpm: this.bpm,
            swingPct: pat.swingPct,
            state: { pattern: pat },
          };
        },
        restoreAppSnapshot: async (snapshot) => {
          this._isApplyingRemoteUpdate = true;
          try {
            if (typeof snapshot.bpm === 'number' && Number.isFinite(snapshot.bpm)) {
              const clamped = clampBpm(snapshot.bpm);
              this._offlineBpm = clamped;
              this._mirrorBpm(clamped);
            }
            if (this._callbacks.restoreAppSnapshot) {
              await this._callbacks.restoreAppSnapshot(snapshot);
            } else if (
              snapshot.state?.pattern &&
              typeof snapshot.state.pattern === 'object'
            ) {
              this._callbacks.applyRemotePatternState(
                snapshot.state.pattern as PatternPayloadState,
              );
            }
          } finally {
            this._isApplyingRemoteUpdate = false;
          }
          if (this.isConnected && this.hasTempoPermission && typeof snapshot.bpm === 'number') {
            this.controller.setBpm(clampBpm(snapshot.bpm));
          }
          this.notifyPatternChanged();
        },
      },
    });

    this.recorder = new LiveWavRecorder({
      appName: this.appType,
      ensureAudioReady: () => this._callbacks.ensureAudioReady(),
      getAudioSource: () => {
        const tap = this._callbacks.getMasterAudioTap();
        if (!tap) return null;
        const ctx = tap.getAudioContext();
        const sourceNode = tap.getMixerSourceNode();
        return ctx && sourceNode ? { ctx, sourceNode } : null;
      },
      isPlaying: () => this.isPlaying,
      getBpm: () => this.bpm,
      getNowMs: options.getNowPerfMs,
      createCaptureBackend: options.createCaptureBackend,
      downloadWav: options.downloadWav,
      onSaved: options.onRecordingSaved,
      onError: (err) => {
        options.onRecordingError?.(err);
        this.jamTab.showError(`Recording error: ${err.message}`);
      },
      doc: options.doc,
    });

    const recordButton =
      options.recordButton !== undefined
        ? options.recordButton
        : targetDoc
          ? ((options.recordButtonId
              ? targetDoc.getElementById(options.recordButtonId)
              : targetDoc.getElementById('btn-record') ??
                targetDoc.getElementById('record-btn')) as HTMLButtonElement | null)
          : null;
    this.recorder.bindButton(recordButton);

    this._unsubscribeController = this.controller.subscribe((state) => this._onControllerState(state));

    this.scheduler = new ClockLookaheadScheduler({
      getClockSource: () => {
        if (!this._connector || this.controller.getState().role === 'idle') return null;
        return {
          getClockReading: () => this._connector!.getClockReading(),
          getAudioLatencyCompUs: () => this._connector!.getClockState().audioLatencyCompUs,
        };
      },
      getOfflineState: () => ({ isPlaying: this._offlinePlaying, bpm: this._offlineBpm }),
      getSwingPct: () => this._callbacks.getSwingPct(),
      getAudioNowSec: () => this._getAudioNowSec(),
      getNowPerfMs: options.getNowPerfMs,
      onMirrorBpm: (bpm) => this._mirrorBpm(bpm),
      onPlayingChanged: (isPlaying) => {
        this.recorder.onTransportPlayingChanged(isPlaying);
        this._callbacks.onPlayingChanged(isPlaying);
      },
      onClockStart: (perfTimeMs, sixteenthPosition) =>
        this.hardwareMidi.sendClockStart(perfTimeMs, sixteenthPosition),
      onClockPulse: (perfTimeMs) => this.hardwareMidi.sendClockPulse(perfTimeMs),
      onClockStop: (perfTimeMs) => this.hardwareMidi.sendClockStop(perfTimeMs),
      onStep: (stepIdx, audioTimeSec, sixteenthIdx) => {
        this.recorder.onStepScheduled(stepIdx, audioTimeSec);
        this._callbacks.onStep(stepIdx, audioTimeSec, sixteenthIdx);
      },
      onDrawStep: (stepIdx, audioTimeSec) => {
        if (!this._callbacks.onDrawStep) return;
        const draw = typeof Tone !== 'undefined' ? Tone.Draw : undefined;
        if (draw?.schedule) {
          draw.schedule(
            () => this._callbacks.onDrawStep?.(stepIdx, audioTimeSec),
            audioTimeSec,
          );
        } else {
          this._callbacks.onDrawStep(stepIdx, audioTimeSec);
        }
      },
    });
  }

  get connector(): JamConnectorLike | null {
    return this._connector;
  }

  get isApplyingRemoteUpdate(): boolean {
    return this._isApplyingRemoteUpdate;
  }

  get isConnected(): boolean {
    return Boolean(this._connector && this.controller.getState().role !== 'idle');
  }

  get isPlaying(): boolean {
    if (this.isConnected) {
      return this._connector!.getClockReading().isPlaying;
    }
    return this._offlinePlaying;
  }

  get bpm(): number {
    if (this.isConnected) {
      return this._connector!.getClockReading().bpm;
    }
    return this._offlineBpm;
  }

  get permissions(): JamSessionPermissions {
    const state = this.controller.getState();
    const isIdle = state.role === 'idle';
    const isHost = state.role === 'host';
    const perms = state.localPermissions;
    return {
      canTransport: isIdle || isHost || (perms & Permissions.CAN_TRANSPORT) !== 0,
      canTempo: isIdle || isHost || (perms & Permissions.CAN_TEMPO) !== 0,
      canSendCc: !isIdle && (isHost || (perms & Permissions.CAN_SEND_CC) !== 0),
      canSendPattern: !isIdle && (isHost || (perms & Permissions.CAN_SEND_PATTERN) !== 0),
      canSendNotes: !isIdle && (isHost || (perms & Permissions.CAN_SEND_NOTES) !== 0),
      canStreamAudio: !isIdle && (isHost || (perms & Permissions.CAN_STREAM_AUDIO) !== 0),
    };
  }

  get hasTransportPermission(): boolean {
    return this.permissions.canTransport;
  }

  get hasTempoPermission(): boolean {
    return this.permissions.canTempo;
  }

  get hasSendCcPermission(): boolean {
    return this.permissions.canSendCc;
  }

  get hasSendPatternPermission(): boolean {
    return this.permissions.canSendPattern;
  }

  /** Starts the lookahead scheduler loop, mirrors the initial BPM, and initializes hardware Web MIDI. */
  start(): void {
    this._mirrorBpm(this._offlineBpm);
    this._callbacks.onPermissionsChanged?.(this.permissions);
    this.scheduler.start();
    void this.hardwareMidi.init();
  }

  async startHostSession(displayName: string): Promise<void> {
    if (this._sessionStartInFlight) {
      return this._sessionStartInFlight;
    }
    if (this.controller.getState().role !== 'idle') {
      return;
    }
    const gen = ++this._sessionStartGen;
    const task = (async () => {
      try {
        await this._callbacks.ensureAudioReady();
        const factory = this._connectorFactory ?? (await initJamConnector()).JamConnector;
        if (this._sessionStartGen !== gen) return;
        const host = factory.createHost({
          displayName,
          appType: this.appType,
          appVersion: '0.1.0',
          supportedCc: this.ccBridge.getSupportedCc(),
          patternSchema: this._patternCodec.schemaVersion,
          initialBpm: this._offlineBpm,
          defaultGuestPermissions: Permissions.DEFAULT_GUEST | Permissions.CAN_STREAM_AUDIO,
          audioLatencyCompMs: this.controller.getState().audioLatencyCompMs,
        });
        if (this._sessionStartGen !== gen) {
          host.disconnect();
          return;
        }
        this._attachConnector('host', host);
        await this.controller.createInvite();
      } catch (err) {
        if (this._sessionStartGen === gen) {
          this.jamTab.showError(`Failed to start Host session: ${String(err)}`);
        }
      } finally {
        if (this._sessionStartGen === gen) {
          this._sessionStartInFlight = null;
        }
      }
    })();
    this._sessionStartInFlight = task;
    return task;
  }

  async startGuestSession(displayName: string): Promise<void> {
    if (this._sessionStartInFlight) {
      return this._sessionStartInFlight;
    }
    if (this.controller.getState().role !== 'idle') {
      return;
    }
    const gen = ++this._sessionStartGen;
    const task = (async () => {
      try {
        await this._callbacks.ensureAudioReady();
        const factory = this._connectorFactory ?? (await initJamConnector()).JamConnector;
        if (this._sessionStartGen !== gen) return;
        const guest = factory.createGuest({
          displayName,
          appType: this.appType,
          appVersion: '0.1.0',
          supportedCc: this.ccBridge.getSupportedCc(),
          patternSchema: this._patternCodec.schemaVersion,
          audioLatencyCompMs: this.controller.getState().audioLatencyCompMs,
        });
        if (this._sessionStartGen !== gen) {
          guest.disconnect();
          return;
        }
        this._attachConnector('guest', guest);
      } catch (err) {
        if (this._sessionStartGen === gen) {
          this.jamTab.showError(`Failed to start Guest session: ${String(err)}`);
        }
      } finally {
        if (this._sessionStartGen === gen) {
          this._sessionStartInFlight = null;
        }
      }
    })();
    this._sessionStartInFlight = task;
    return task;
  }

  updateDisplayName(displayName: string): void {
    if (!this.isConnected) return;
    this.controller.updatePeerProfile({
      displayName,
      appType: this.appType,
      supportedCc: this.ccBridge.getSupportedCc(),
      patternSchema: this._patternCodec.schemaVersion,
    });
  }

  disconnectSession(): void {
    this._sessionStartGen += 1;
    this._sessionStartInFlight = null;
    this._stopOutboundAudioStream();
    this._callbacks.getMasterAudioTap()?.setLocalSpeakerMuted(false);
    this._connector?.setRemoteAudioCallback(null);
    this._connector = null;
    this._offlinePlaying = false;
    this.scheduler.tick();
    this.scheduler.reset();
    this.controller.disconnect();
    this.jamTab.resetAudioMixer();
    this._callbacks.onPlayingChanged(false);
  }

  async play(): Promise<void> {
    await this._callbacks.ensureAudioReady();
    if (!this.hasTransportPermission) return;
    if (this.recorder.isArmed) {
      await this.recorder.ensureReady();
    }
    if (this.isConnected) {
      this.controller.play();
    } else {
      this._offlinePlaying = true;
      this.scheduler.reset();
      this._callbacks.onPlayingChanged(true);
      this.scheduler.tick();
    }
  }

  stop(): void {
    if (!this.hasTransportPermission) return;
    if (this.isConnected) {
      this.controller.stop();
    } else {
      this._offlinePlaying = false;
      this.scheduler.tick();
      this.scheduler.reset();
      this._callbacks.onPlayingChanged(false);
    }
  }

  setBpm(bpm: number | string): void {
    const numeric = typeof bpm === 'number' ? bpm : parseFloat(bpm);
    if (!Number.isFinite(numeric)) return;
    const clamped = clampBpm(numeric);
    if (this.isConnected && !this.hasTempoPermission && !this._isApplyingRemoteUpdate) {
      return;
    }
    this._offlineBpm = clamped;
    this._mirrorBpm(clamped);

    if (!this._isApplyingRemoteUpdate && this.isConnected && this.hasTempoPermission) {
      this.controller.setBpm(clamped);
    }
  }

  /**
   * Mirrors a local parameter change to the selected hardware MIDI output and,
   * when connected with `CAN_SEND_CC`, broadcasts over JamConnect CC and fans out
   * targeted CC messages to peers that granted `#47` parameter control.
   */
  notifyParameterChanged(parameterId: string, value: unknown): void {
    const encoded = this.ccBridge.encodeParamToCc(parameterId, value);
    if (!encoded) return;

    if (!this.hardwareMidi.isApplyingHardwareMidiInput) {
      const value7 = encoded.is14bit
        ? Math.round((encoded.value / 16_383) * 127)
        : encoded.value;
      this.hardwareMidi.sendControlChange(encoded.cc, value7, 0);
    }

    if (this._isApplyingRemoteUpdate || !this.isConnected || !this.hasSendCcPermission) return;

    this._connector?.sendMidiCC('broadcast', 0, encoded.cc, encoded.value, encoded.is14bit);
    const grantedTargets = this.controller.getState().paramControl.activeGrantsAsRequester;
    for (const targetId of grantedTargets) {
      const dest: TargetPeer = targetId === 0 ? 'host' : { peer: targetId };
      this._connector?.sendMidiCC(dest, 0, encoded.cc, encoded.value, encoded.is14bit);
    }
  }

  /**
   * Encodes and sends the current pattern + swing. Unicast sends are guarded
   * against cross-app `SchemaMismatch` errors via `isPatternTargetCompatible`.
   */
  notifyPatternChanged(target: TargetPeer = 'broadcast', knownPeer?: PeerInfo): void {
    if (this._isApplyingRemoteUpdate || !this.isConnected || !this.hasSendPatternPermission) {
      return;
    }
    const statePeers = this.controller.getState().peers;
    const peers =
      knownPeer && !statePeers.some((p) => p.peerId === knownPeer.peerId)
        ? [...statePeers, knownPeer]
        : statePeers;
    if (!isPatternTargetCompatible(this._patternCodec.schemaVersion, target, peers)) {
      return;
    }
    const bytes = this._patternCodec.encode(this._callbacks.getCurrentPatternState());
    this._connector?.sendPattern(target, this.appType, this._patternCodec.schemaVersion, bytes);
  }

  sendLiveMidiNote(
    note: number,
    velocity: number,
    isOn: boolean,
    channel = 0,
    target: TargetPeer = 'broadcast',
  ): void {
    if (!this.isConnected || !this.permissions.canSendNotes) return;
    this._connector?.sendMidiNote(target, channel, note, velocity, isOn);
  }

  onAppEvent(event: AppEvent): void {
    switch (event.type) {
      case 'peerJoined':
        if (
          this.controller.getState().role === 'host' &&
          event.peer.patternSchema === this._patternCodec.schemaVersion
        ) {
          this.notifyPatternChanged({ peer: event.peer.peerId }, event.peer);
        }
        break;
      case 'patternReceived':
        this._handlePatternReceived(event.schemaVersion, event.payload);
        break;
      case 'midiReceived':
        this._handleMidiReceived(event.event);
        break;
      case 'audioRoutingChanged':
        void this._syncOutboundAudioStream(event.routing);
        break;
      case 'transportChanged':
        this._mirrorBpm(event.transport.bpm);
        this._callbacks.onPlayingChanged(event.transport.isPlaying);
        this.scheduler.tick();
        break;
      case 'hostDisconnected':
        this.disconnectSession();
        break;
      default:
        break;
    }
  }

  dispose(): void {
    this.scheduler.stop();
    this.recorder.dispose();
    this.hardwareMidi.dispose();
    this._stopOutboundAudioStream();
    this._callbacks.getMasterAudioTap()?.setLocalSpeakerMuted(false);
    this._connector?.setRemoteAudioCallback(null);
    this._connector = null;
    this._unsubscribeController?.();
    this._unsubscribeController = null;
    this.jamTab.dispose();
  }

  private _attachConnector(role: 'host' | 'guest', connector: JamConnectorLike): void {
    this._connector = connector;
    this._offlinePlaying = false;
    connector.setRemoteAudioCallback((ev) => this.jamTab.handleRemoteAudioEvent(ev));
    this.controller.attachConnector(role, connector);
    connector.setEventCallback((ev) => {
      this.controller.handleEvent(ev);
      this.onAppEvent(ev);
    });
    this.scheduler.tick();
  }

  private _mirrorBpm(bpm: number): void {
    const rounded = clampBpm(bpm);
    if (typeof Tone !== 'undefined' && Tone.Transport?.bpm) {
      Tone.Transport.bpm.value = rounded;
    }
    this._callbacks.onBpmChanged(rounded);
  }

  private _handlePatternReceived(schemaVersion: string, payload: number[]): void {
    const accepted = [
      this._patternCodec.schemaVersion,
      ...(this._patternCodec.acceptedSchemaVersions ?? []),
    ];
    if (!accepted.includes(schemaVersion)) return;

    const decoded = this._patternCodec.decode(Uint8Array.from(payload), schemaVersion);
    if (!decoded) return;

    this._isApplyingRemoteUpdate = true;
    try {
      this._callbacks.applyRemotePatternState(decoded);
    } finally {
      this._isApplyingRemoteUpdate = false;
    }
  }

  private _handleMidiReceived(ev: Extract<AppEvent, { type: 'midiReceived' }>['event']): void {
    if (ev.kind === 'controlChange') {
      // Honor explicit peer-to-peer parameter control consent (#47): only mutate
      // local synth parameters when `isTargeted === true`.
      if (ev.isTargeted !== true) return;
      const update = this.ccBridge.decodeCcToParam(ev.cc, ev.value, ev.is14bit);
      if (!update) return;
      this._isApplyingRemoteUpdate = true;
      try {
        this._callbacks.applyRemoteParameter(update.parameterId, update.value);
      } finally {
        this._isApplyingRemoteUpdate = false;
      }
      const value7 = ev.is14bit ? Math.round((ev.value / 16_383) * 127) : ev.value;
      this.hardwareMidi.sendControlChange(ev.cc, value7, ev.channel);
    } else if (ev.kind === 'note' && this._callbacks.onRemoteMidiNote) {
      const nowPerfUs = this._getNowPerfMs() * 1000;
      const audioNowSec = this._getAudioNowSec();
      const scheduledAudioTimeSec = computeScheduledLocalAudioTime(
        ev.scheduledLocalTimeUs,
        nowPerfUs,
        audioNowSec,
      );
      this._callbacks.onRemoteMidiNote({
        sender: ev.sender,
        channel: ev.channel,
        note: ev.note,
        velocity: ev.velocity,
        isOn: ev.isOn,
        scheduledAudioTimeSec,
        isSequencerPlaying: this.isPlaying,
      });
    }
  }

  private async _handleHardwareMidiNote(
    channel: number,
    note: number,
    velocity: number,
    isOn: boolean,
  ): Promise<void> {
    if (isOn) {
      await this._callbacks.ensureAudioReady();
    }
    const audioNow = this._getAudioNowSec();
    const scheduledAudioTimeSec = Math.max(
      audioNow,
      audioNow + this.hardwareMidi.latencyCompensationMs / 1000,
    );
    if (this._callbacks.onHardwareMidiNote) {
      this._callbacks.onHardwareMidiNote({
        channel,
        note,
        velocity,
        isOn,
        scheduledAudioTimeSec,
      });
    } else if (this._callbacks.onRemoteMidiNote) {
      this._callbacks.onRemoteMidiNote({
        sender: 0,
        channel,
        note,
        velocity,
        isOn,
        scheduledAudioTimeSec,
        isSequencerPlaying: false,
      });
    }
    this.sendLiveMidiNote(note, isOn ? velocity : 0, isOn, channel);
  }

  private _onControllerState(state: ModalViewState): void {
    this._callbacks.onPermissionsChanged?.(this.permissions);

    if (this._prevRole !== 'idle' && state.role === 'idle') {
      this._stopOutboundAudioStream();
    }
    this._prevRole = state.role;

    void this._syncOutboundAudioStream(state.audioRouting);
  }

  private async _syncOutboundAudioStream(routing: AudioRoutingState): Promise<void> {
    const state = this.controller.getState();
    const canStream =
      Boolean(this._connector) &&
      state.role !== 'idle' &&
      routing.enabled &&
      routing.mixerPeerId !== null &&
      routing.mixerPeerId !== undefined &&
      state.assignedPeerId !== routing.mixerPeerId &&
      (state.role === 'host' || (state.localPermissions & Permissions.CAN_STREAM_AUDIO) !== 0);

    const tap = this._callbacks.getMasterAudioTap();
    if (!canStream || routing.mixerPeerId === null || routing.mixerPeerId === undefined) {
      this._stopOutboundAudioStream();
      tap?.setLocalSpeakerMuted(this.controller.isLocalMixer);
      return;
    }

    const target = routing.mixerPeerId;
    if (this._activeAudioStreamTarget === target || this._pendingAudioStreamTarget === target) {
      return;
    }

    if (this._activeAudioStreamTarget !== null && this._activeAudioStreamTarget !== target) {
      this._stopOutboundAudioStream();
    }

    const stream = tap?.getAudioStream();
    if (!stream || !this._connector) return;

    this._pendingAudioStreamTarget = target;
    try {
      await this._connector.startAudioStream(stream, target);
      if (this._pendingAudioStreamTarget === target) {
        this._activeAudioStreamTarget = target;
        tap?.setLocalSpeakerMuted(true);
      }
    } catch (err) {
      this.jamTab.showError(`Audio stream notice: ${String(err)}`);
    } finally {
      if (this._pendingAudioStreamTarget === target) {
        this._pendingAudioStreamTarget = null;
      }
    }
  }

  private _stopOutboundAudioStream(): void {
    if (this._activeAudioStreamTarget !== null) {
      try {
        this._connector?.stopAudioStream(this._activeAudioStreamTarget);
      } catch {
        // Ignore teardown errors.
      }
    }
    this._activeAudioStreamTarget = null;
    this._pendingAudioStreamTarget = null;
  }
}

function clampBpm(bpm: number): number {
  if (!Number.isFinite(bpm)) return 120;
  return Math.max(30, Math.min(300, Math.round(bpm)));
}
