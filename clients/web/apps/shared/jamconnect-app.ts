import {
  JamConnectController,
  Permissions,
  initJamConnector,
  type AppEvent,
  type AudioRoutingState,
  type AutomationEvent,
  type JamConnectorLike,
  type ModalViewState,
  type PeerInfo,
  type SavedAppSnapshot,
  type TargetPeer,
} from './sdk.ts';
import type { AudioGraphBase } from './audiograph-base.ts';
import {
  ClockLookaheadScheduler,
  computeScheduledLocalAudioTime,
} from './clock-scheduler.ts';
import { Knob } from './controls/knob.ts';
import { LevelMeter } from './controls/level-meter.ts';
import { Switch } from './controls/switch.ts';
import { TabControl } from './controls/tabcontrol.ts';
import { Toggle } from './controls/toggle.ts';
import { Visualizer } from './controls/visualizer.ts';
import { JamTabController } from './jam-tab.ts';
import { ParameterCcBridge } from './param-cc-bridge.ts';
import type { SequencerBase } from './sequencer-base.ts';
import type {
  AudioParameterDefinition,
  InstrumentPatterns,
  JamAppProfileConfig,
  SequencerStep,
} from './types.ts';

export interface ParameterControlsRegistry {
  knobs: Record<string, Knob>;
  switches: Record<string, Switch>;
  toggles: Record<string, Toggle>;
}

/**
 * Returns whether a pattern payload with `localSchema` can be sent to `target`
 * without triggering a `SchemaMismatch` protocol error in `jamconnector-core`.
 *
 * Broadcasts are always safe when `localSchema` is set because the Host router
 * silently filters broadcasts to peers with matching `pattern_schema`.
 */
export function isPatternTargetCompatible(
  localSchema: string | null | undefined,
  target: TargetPeer,
  peers: ReadonlyArray<Pick<PeerInfo, 'peerId' | 'patternSchema'>>,
): boolean {
  if (!localSchema) return false;
  if (target === 'broadcast') return true;
  const targetPeerId = target === 'host' ? 0 : target.peer;
  const dest = peers.find((p) => p.peerId === targetPeerId);
  return dest?.patternSchema === localSchema;
}

/**
 * Unified JamConnect-Rust base application class for Jam303, Jam909, and JamFM.
 *
 * Replaces legacy PeerJS/SystemJS `JamConnectClient` with `JamConnector` +
 * `@jamconnect/web-client`, driving step playback from `ClockLookaheadScheduler`
 * and mapping all synth/FX parameters via `ParameterCcBridge`.
 */
export class JamConnectApp {
  readonly profile: JamAppProfileConfig;
  readonly appName: string;
  readonly audioGraph: AudioGraphBase;
  readonly themeColorName: string;
  readonly ccBridge: ParameterCcBridge;
  readonly controller: JamConnectController;
  readonly jamTab: JamTabController;
  readonly scheduler: ClockLookaheadScheduler;

  currentStep = 0;
  parameterControls: ParameterControlsRegistry = {
    knobs: {},
    switches: {},
    toggles: {},
  };

  /** Guard set while applying remote events to prevent echo broadcasts. */
  isApplyingRemoteUpdate = false;

  displayTempo: HTMLElement | null;
  playLed: HTMLElement | null;
  playBtn: HTMLButtonElement | null;
  stopBtn: HTMLButtonElement | null;
  volumeSlider: HTMLInputElement | null;
  volumeVal: HTMLElement | null;
  tempoSlider: HTMLInputElement | null;
  tempoVal: HTMLInputElement | null;
  swingSlider: HTMLInputElement | null;
  swingVal: HTMLElement | null;
  placeholder: HTMLElement | null;
  displayStep: HTMLElement | null;
  jamBadge: HTMLElement | null;
  midiInputSelect: HTMLSelectElement | null;
  midiInputDot: HTMLElement | null;
  midiOutputSelect: HTMLSelectElement | null;
  midiOutputDot: HTMLElement | null;

  tabControl: TabControl;
  visualizer: Visualizer | null = null;
  vuMeter: LevelMeter | null = null;

  private _sequencer: SequencerBase | null = null;
  private _connector: JamConnectorLike | null = null;
  private _offlinePlaying = false;
  private _offlineBpm: number;
  private _swingPct = 0;
  private _activeAudioStreamTarget: number | null = null;
  private _pendingAudioStreamTarget: number | null = null;
  private _prevRole: ModalViewState['role'] = 'idle';
  private _isRestoringSnapshot = false;
  private _isApplyingAutomation = false;
  private _lastNotifiedPlaying = false;

  constructor(audioGraph: AudioGraphBase, profile: JamAppProfileConfig) {
    this.profile = profile;
    this.appName = profile.appType;
    this.audioGraph = audioGraph;
    this.audioGraph.onAudioInitialized = () => this.onAudioInitialized();
    this.audioGraph.toDestination();

    this.themeColorName = profile.themeColorName || 'emerald';
    this._offlineBpm = profile.defaultBpm ?? 120;
    this.ccBridge = new ParameterCcBridge(this.audioGraph.params);
    this.controller = new JamConnectController();

    this.displayTempo = document.getElementById('display-tempo');
    this.playLed = document.getElementById('play-led');
    this.playBtn = document.getElementById('play-btn') as HTMLButtonElement | null;
    this.stopBtn = document.getElementById('stop-btn') as HTMLButtonElement | null;
    this.volumeSlider = document.getElementById('volume-slider') as HTMLInputElement | null;
    this.volumeVal = document.getElementById('volume-val');
    this.tempoSlider = document.getElementById('tempo-slider') as HTMLInputElement | null;
    this.tempoVal = document.getElementById('tempo-val') as HTMLInputElement | null;
    this.swingSlider = document.getElementById('swing-slider') as HTMLInputElement | null;
    this.swingVal = document.getElementById('swing-val');
    this.placeholder = document.getElementById('vis-placeholder');
    if (this.placeholder) {
      this.placeholder.textContent = '[AUDIO ENGINE INACTIVE]';
    }
    this.displayStep = document.getElementById('display-step');
    this.jamBadge = document.getElementById('jam-badge');

    this.midiInputSelect = document.getElementById('midi-input-select') as HTMLSelectElement | null;
    this.midiOutputSelect = document.getElementById('midi-output-select') as HTMLSelectElement | null;
    this.midiInputDot =
      document.getElementById('midi-input-dot') ?? document.getElementById('midi-dot');
    this.midiOutputDot = document.getElementById('midi-output-dot');

    this.tabControl = new TabControl();
    this.tabControl.render();

    const jamTabRoot = document.getElementById(profile.jamTabContainerId ?? 'jam-tab-root');
    this.jamTab = new JamTabController({
      container: jamTabRoot,
      appType: this.appName,
      defaultDisplayName: profile.defaultDisplayName,
      controller: this.controller,
      callbacks: {
        onStartHost: (name) => this.startHostSession(name),
        onStartGuest: (name) => this.startGuestSession(name),
        onDisplayNameChanged: (name) => this.updateDisplayName(name),
        onDisconnect: () => this.disconnectSession(),
        onLatencyCompChanged: (ms) => this.controller.setAudioLatencyCompMs(ms),
        onAssignMixer: (mixerPeerId) => this._assignMixer(mixerPeerId),
        onRequestParamControl: (target) => this.controller.requestParamControl(target),
        onRespondParamControl: (reqId, accepted) =>
          this.controller.respondParamControl(reqId, accepted),
        onRevokeParamControl: (peerId) => this.controller.revokeParamControl(peerId),
        getAudioMixerSource: () => {
          const ctx = this.audioGraph.getAudioContext();
          const sourceNode = this.audioGraph.getMixerSourceNode();
          if (!ctx || !sourceNode) return null;
          return { ctx, sourceNode, label: `${this.jamTab.getDisplayName()} (Local)` };
        },
        getCurrentBpm: () => (this.isConnected ? this._connector!.getClockReading().bpm : this._offlineBpm),
        isPlaying: () => this.isSequencerPlaying,
        getCurrentBeat: () => this.scheduler.getCurrentBeat(),
        applyAutomationEvent: (ev) => this.applyAutomationEvent(ev),
        captureAppSnapshot: () => this.captureAppSnapshot(),
        restoreAppSnapshot: (snapshot) => this.restoreAppSnapshot(snapshot),
      },
    });

    this.controller.subscribe((state) => this._onControllerState(state));

    this.scheduler = new ClockLookaheadScheduler({
      getClockSource: () => {
        if (!this._connector || this.controller.getState().role === 'idle') return null;
        return {
          getClockReading: () => this._connector!.getClockReading(),
          getAudioLatencyCompUs: () => this._connector!.getClockState().audioLatencyCompUs,
        };
      },
      getOfflineState: () => ({ isPlaying: this._offlinePlaying, bpm: this._offlineBpm }),
      getSwingPct: () => this._swingPct,
      getAudioNowSec: () => (typeof Tone !== 'undefined' ? Tone.now() : 0),
      onMirrorBpm: (bpm) => this._mirrorBpmToUiAndTone(bpm),
      onPlayingChanged: (isPlaying) => this.updateTransportUI(isPlaying),
      onBeatTick: (currentBeat) => this.jamTab.processReplayTick(currentBeat),
      onStep: (stepIdx, audioTimeSec) => this.playStep(stepIdx, audioTimeSec),
      onDrawStep: (stepIdx, audioTimeSec) => {
        if (typeof Tone !== 'undefined' && Tone.Draw?.schedule) {
          Tone.Draw.schedule(() => this.drawStep(stepIdx, audioTimeSec), audioTimeSec);
        } else {
          this.drawStep(stepIdx, audioTimeSec);
        }
      },
    });

    this.createParameterControls();
  }

  get sequencer(): SequencerBase | null {
    return this._sequencer;
  }
  set sequencer(value: SequencerBase | null) {
    this._sequencer = value;
    if (this._sequencer) {
      this._sequencer.onBpmChangeRequest = (bpm) => this.updateBpm(bpm);
      this._sequencer.onSwingChangeRequest = (swing) => this.updateSwing(swing);
      this._sequencer.onParameterChangeRequest = (deviceName, paramName, paramValue) =>
        this.onParameterChangeRequest(deviceName, paramName, paramValue);
      this._sequencer.onPatternChanged = () => this.broadcastCurrentPattern();
    }
  }

  get connector(): JamConnectorLike | null {
    return this._connector;
  }

  get isConnected(): boolean {
    return Boolean(this._connector && this.controller.getState().role !== 'idle');
  }

  get isSequencerPlaying(): boolean {
    if (this.isConnected) {
      return this._connector!.getClockReading().isPlaying;
    }
    return this._offlinePlaying;
  }

  get hasTransportPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle' || state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_TRANSPORT) !== 0;
  }

  get hasTempoPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle' || state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_TEMPO) !== 0;
  }

  get hasSendCcPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle') return false;
    if (state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_SEND_CC) !== 0;
  }

  get hasSendPatternPermission(): boolean {
    const state = this.controller.getState();
    if (state.role === 'idle') return false;
    if (state.role === 'host') return true;
    return (state.localPermissions & Permissions.CAN_SEND_PATTERN) !== 0;
  }

  /**
   * Initialize the WASM module and create a Host session.
   */
  async startHostSession(displayName: string): Promise<void> {
    try {
      await this.audioGraph.initializeAudio();
      const activeSession = this.jamTab.ensureHostSession();
      const { JamConnector } = await initJamConnector();
      const host = JamConnector.createHost({
        displayName,
        appType: this.appName,
        appVersion: '0.1.0',
        supportedCc: this.ccBridge.getSupportedCc(),
        patternSchema: this.profile.patternCodec?.schemaVersion ?? null,
        initialBpm: this._offlineBpm,
        defaultGuestPermissions: Permissions.DEFAULT_GUEST | Permissions.CAN_STREAM_AUDIO,
        audioLatencyCompMs: this.controller.getState().audioLatencyCompMs,
        sessionId: activeSession.id,
        sessionName: activeSession.name,
      });
      this._attachConnector('host', host);
      await this.controller.createInvite();
    } catch (err) {
      this.jamTab.showError(`Failed to start Host session: ${String(err)}`);
    }
  }

  /**
   * Initialize the WASM module and create a Guest session.
   */
  async startGuestSession(displayName: string): Promise<void> {
    try {
      await this.audioGraph.initializeAudio();
      const { JamConnector } = await initJamConnector();
      const guest = JamConnector.createGuest({
        displayName,
        appType: this.appName,
        appVersion: '0.1.0',
        supportedCc: this.ccBridge.getSupportedCc(),
        patternSchema: this.profile.patternCodec?.schemaVersion ?? null,
        audioLatencyCompMs: this.controller.getState().audioLatencyCompMs,
      });
      this._attachConnector('guest', guest);
    } catch (err) {
      this.jamTab.showError(`Failed to start Guest session: ${String(err)}`);
    }
  }

  updateDisplayName(displayName: string): void {
    if (!this.isConnected) return;
    this.controller.updatePeerProfile({
      displayName,
      appType: this.appName,
      supportedCc: this.ccBridge.getSupportedCc(),
      patternSchema: this.profile.patternCodec?.schemaVersion ?? null,
    });
  }

  disconnectSession(): void {
    this._stopOutboundAudioStream();
    this.audioGraph.setLocalSpeakerMuted(false);
    this._connector?.setRemoteAudioCallback(null);
    this._connector = null;
    this._offlinePlaying = false;
    this.scheduler.reset();
    this.controller.disconnect();
    this.jamTab.resetAudioMixer();
    this.updateTransportUI(false);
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
  }

  /**
   * Handle JamConnector events relevant to the instrument app.
   */
  onAppEvent(event: AppEvent): void {
    switch (event.type) {
      case 'peerJoined':
        if (
          this.controller.getState().role === 'host' &&
          this.profile.patternCodec &&
          event.peer.patternSchema === this.profile.patternCodec.schemaVersion
        ) {
          this.broadcastCurrentPattern({ peer: event.peer.peerId }, event.peer);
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
      case 'sessionMetaChanged':
        if (this.controller.getState().role === 'guest') {
          this.jamTab.adoptHostSessionMeta(event.sessionId, event.sessionName);
        }
        break;
      case 'transportChanged': {
        const nextBpm = Math.round(event.transport.bpm);
        const prevBpm = Math.round(this._offlineBpm);
        this._offlineBpm = Math.max(30, Math.min(300, nextBpm));
        this._mirrorBpmToUiAndTone(event.transport.bpm);
        if (
          event.transport.isPlaying &&
          nextBpm !== prevBpm &&
          !this._isRestoringSnapshot &&
          !this._isApplyingAutomation
        ) {
          this.jamTab.recordAutomationEvent([this.scheduler.getCurrentBeat(), 'b', nextBpm]);
        }
        this.updateTransportUI(event.transport.isPlaying);
        break;
      }
      case 'hostDisconnected':
        this.disconnectSession();
        break;
      default:
        break;
    }
  }

  private _assignMixer(mixerPeerId: number | null): void {
    const enabled = mixerPeerId !== null;
    this.controller.setAudioRouting(enabled, mixerPeerId);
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

    if (!canStream || routing.mixerPeerId === null || routing.mixerPeerId === undefined) {
      this._stopOutboundAudioStream();
      this.audioGraph.setLocalSpeakerMuted(this.controller.isLocalMixer);
      return;
    }

    const target = routing.mixerPeerId;
    if (this._activeAudioStreamTarget === target || this._pendingAudioStreamTarget === target) {
      return;
    }

    if (this._activeAudioStreamTarget !== null && this._activeAudioStreamTarget !== target) {
      this._stopOutboundAudioStream();
    }

    const stream = this.audioGraph.getAudioStream();
    if (!stream || !this._connector) return;

    this._pendingAudioStreamTarget = target;
    try {
      await this._connector.startAudioStream(stream, target);
      if (this._pendingAudioStreamTarget === target) {
        this._activeAudioStreamTarget = target;
        this.audioGraph.setLocalSpeakerMuted(true);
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

  private _onControllerState(state: ModalViewState): void {
    if (this.playBtn) {
      this.playBtn.disabled = !this.hasTransportPermission;
    }
    if (this.stopBtn) {
      this.stopBtn.disabled = !this.hasTransportPermission;
    }
    if (this.tempoSlider) {
      this.tempoSlider.disabled = !this.hasTempoPermission;
    }
    if (this.tempoVal) {
      this.tempoVal.disabled = !this.hasTempoPermission;
    }

    if (this.jamBadge) {
      if (state.role !== 'idle') {
        this.jamBadge.classList.remove('hidden');
        this.jamBadge.textContent = state.role === 'host' ? 'HOST JAM' : 'GUEST JAM';
      } else {
        this.jamBadge.classList.add('hidden');
      }
    }

    if (this._prevRole !== 'idle' && state.role === 'idle') {
      this._stopOutboundAudioStream();
    }
    this._prevRole = state.role;

    void this._syncOutboundAudioStream(state.audioRouting);
  }

  private _handlePatternReceived(schemaVersion: string, payload: number[]): void {
    const codec = this.profile.patternCodec;
    if (!codec || !this._sequencer) return;
    const accepted = [codec.schemaVersion, ...(codec.acceptedSchemaVersions ?? [])];
    if (!accepted.includes(schemaVersion)) return;

    const decoded = codec.decode(Uint8Array.from(payload), schemaVersion);
    if (!decoded) return;

    this.isApplyingRemoteUpdate = true;
    this._sequencer.isApplyingRemoteUpdate = true;
    try {
      this._sequencer.instrumentPatterns = decoded.patterns as InstrumentPatterns;
      this._sequencer.refresh();
      this.updateSwing(decoded.swingPct);
      if (!this._isRestoringSnapshot && !this._isApplyingAutomation) {
        this.jamTab.recordAutomationEvent([
          this.scheduler.getCurrentBeat(),
          'pat',
          JSON.parse(
            JSON.stringify({
              patterns: decoded.patterns,
              swingPct: decoded.swingPct,
            }),
          ) as Record<string, unknown>,
        ]);
        this.jamTab.markSessionDirty();
      }
    } finally {
      this._sequencer.isApplyingRemoteUpdate = false;
      this.isApplyingRemoteUpdate = false;
    }
  }

  private _handleMidiReceived(ev: Extract<AppEvent, { type: 'midiReceived' }>['event']): void {
    if (ev.kind === 'controlChange') {
      // Honor explicit peer-to-peer parameter control consent (#47): only mutate
      // local synth parameters when `isTargeted === true`.
      if (ev.isTargeted !== true) return;
      const update = this.ccBridge.decodeCcToParam(ev.cc, ev.value, ev.is14bit);
      if (!update) return;
      this.isApplyingRemoteUpdate = true;
      try {
        this.applyDeviceParameterChange(update.parameterId, update.value);
      } finally {
        this.isApplyingRemoteUpdate = false;
      }
    } else if (ev.kind === 'note' && this.profile.noteBridge) {
      const nowPerfUs = performance.now() * 1000;
      const audioNowSec = typeof Tone !== 'undefined' ? Tone.now() : 0;
      const scheduledAudioTimeSec = computeScheduledLocalAudioTime(
        ev.scheduledLocalTimeUs,
        nowPerfUs,
        audioNowSec,
      );
      this.profile.noteBridge.onRemoteMidiNote({
        sender: ev.sender,
        channel: ev.channel,
        note: ev.note,
        velocity: ev.velocity,
        isOn: ev.isOn,
        scheduledAudioTimeSec,
        isSequencerPlaying: this.isSequencerPlaying,
      });
    }
  }

  /**
   * Encode and broadcast the current sequencer pattern + swing via `sendPattern`.
   */
  broadcastCurrentPattern(target: TargetPeer = 'broadcast', knownPeer?: PeerInfo): void {
    if (!this._isRestoringSnapshot && !this._isApplyingAutomation) {
      if (!this.isApplyingRemoteUpdate) {
        this.jamTab.notifyLocalTouch('pat', 'pattern');
      }
      if (this._sequencer) {
        this.jamTab.recordAutomationEvent([
          this.scheduler.getCurrentBeat(),
          'pat',
          JSON.parse(
            JSON.stringify({
              patterns: this._sequencer.instrumentPatterns,
              swingPct: this._swingPct,
            }),
          ) as Record<string, unknown>,
        ]);
      }
      this.jamTab.markSessionDirty();
    }
    if (
      this.isApplyingRemoteUpdate ||
      this._isApplyingAutomation ||
      this._isRestoringSnapshot ||
      !this.isConnected ||
      !this.hasSendPatternPermission
    ) {
      return;
    }
    const codec = this.profile.patternCodec;
    if (!codec || !this._sequencer) return;
    const statePeers = this.controller.getState().peers;
    const peers =
      knownPeer && !statePeers.some((p) => p.peerId === knownPeer.peerId)
        ? [...statePeers, knownPeer]
        : statePeers;
    if (!isPatternTargetCompatible(codec.schemaVersion, target, peers)) {
      return;
    }
    const bytes = codec.encode({
      patterns: this._sequencer.instrumentPatterns,
      swingPct: this._swingPct,
    });
    this._connector?.sendPattern(target, this.appName, codec.schemaVersion, bytes);
  }

  /**
   * Captures full local instrument state for serverless Jam Hibernation (#81).
   */
  captureAppSnapshot(): SavedAppSnapshot {
    const rawPatterns = this._sequencer?.instrumentPatterns ?? {};
    const rawParams = this.audioGraph.getParameterValues();
    const volume = this.volumeSlider ? Number(this.volumeSlider.value) : Math.round(this.audioGraph.volume * 100);
    return {
      appType: this.appName,
      bpm: this.isConnected ? this._connector!.getClockReading().bpm : this._offlineBpm,
      swingPct: this._swingPct,
      volume: Number.isFinite(volume) ? Math.max(0, Math.min(100, volume)) : 100,
      state: {
        patterns: JSON.parse(JSON.stringify(rawPatterns)) as Record<string, unknown>,
        parameters: JSON.parse(JSON.stringify(rawParams)) as Record<string, unknown>,
        presetName: this._sequencer?.presetSelect?.value ?? null,
      },
    };
  }

  /**
   * Restores a hibernated snapshot without echoing parameter CC updates back to
   * the session; broadcasts the restored pattern once if connected and permitted.
   */
  restoreAppSnapshot(snapshot: SavedAppSnapshot): void {
    this.isApplyingRemoteUpdate = true;
    this._isRestoringSnapshot = true;
    if (this._sequencer) {
      this._sequencer.isApplyingRemoteUpdate = true;
    }
    try {
      if (typeof snapshot.volume === 'number' && Number.isFinite(snapshot.volume)) {
        if (this.volumeSlider) this.volumeSlider.value = String(Math.round(snapshot.volume));
        this.updateVolume(snapshot.volume);
      }
      if (typeof snapshot.bpm === 'number' && Number.isFinite(snapshot.bpm)) {
        this._offlineBpm = Math.max(30, Math.min(300, Math.round(snapshot.bpm)));
        this._mirrorBpmToUiAndTone(this._offlineBpm);
      }
      if (typeof snapshot.swingPct === 'number' && Number.isFinite(snapshot.swingPct)) {
        this.updateSwing(snapshot.swingPct);
      }

      const rawParams = snapshot.state?.parameters;
      if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
        for (const [deviceName, deviceParams] of Object.entries(
          rawParams as Record<string, unknown>,
        )) {
          if (!deviceParams || typeof deviceParams !== 'object' || Array.isArray(deviceParams)) {
            continue;
          }
          for (const [paramName, value] of Object.entries(
            deviceParams as Record<string, unknown>,
          )) {
            this.applyDeviceParameterChange(`${deviceName}.${paramName}`, value);
          }
        }
      }

      const rawPatterns = snapshot.state?.patterns;
      if (
        this._sequencer &&
        rawPatterns &&
        typeof rawPatterns === 'object' &&
        !Array.isArray(rawPatterns)
      ) {
        this._sequencer.instrumentPatterns = JSON.parse(
          JSON.stringify(rawPatterns),
        ) as InstrumentPatterns;
        this._sequencer.refresh();
      }

      const presetName = snapshot.state?.presetName;
      if (this._sequencer?.presetSelect && typeof presetName === 'string' && presetName) {
        const hasOpt = Array.from(this._sequencer.presetSelect.options).some(
          (o) => o.value === presetName,
        );
        if (hasOpt) {
          this._sequencer.presetSelect.value = presetName;
        }
      }
    } finally {
      if (this._sequencer) {
        this._sequencer.isApplyingRemoteUpdate = false;
      }
      this._isRestoringSnapshot = false;
      this.isApplyingRemoteUpdate = false;
    }

    if (this.isConnected && this.hasTempoPermission && typeof snapshot.bpm === 'number') {
      this.controller.setBpm(this._offlineBpm);
    }
    this.broadcastCurrentPattern();
  }

  /**
   * Send a live MIDI note event (e.g., pad trigger or keyboard play) over JamConnector.
   */
  sendLiveMidiNote(
    note: number,
    velocity: number,
    isOn: boolean,
    channel = 0,
    target: TargetPeer = 'broadcast',
  ): void {
    if (!this.isConnected) return;
    const state = this.controller.getState();
    const canSend =
      state.role === 'host' || (state.localPermissions & Permissions.CAN_SEND_NOTES) !== 0;
    if (!canSend) return;
    this._connector?.sendMidiNote(target, channel, note, velocity, isOn);
  }

  //// ------------------------
  //// UI SETUP METHODS
  //// ------------------------
  createParameterControls(): void {
    Object.keys(this.audioGraph.params).forEach((deviceName) => {
      this.audioGraph.getDeviceByName(deviceName);
      Object.keys(this.audioGraph.params[deviceName]).forEach((parameterName) => {
        const def = this.audioGraph.params[deviceName][parameterName];
        const parameterId = `${deviceName}.${parameterName}`;
        if (def.range) {
          this.createParameterKnob(parameterId, def);
        } else if (def.options) {
          this.createParameterSwitch(parameterId, def);
        } else if (def.boolean === true) {
          this.createParameterToggle(parameterId, def);
        }
      });
    });
  }

  createParameterKnob(_parameterId: string, _def: AudioParameterDefinition): void {}
  createParameterSwitch(_parameterId: string, _def: AudioParameterDefinition): void {}
  createParameterToggle(_parameterId: string, _def: AudioParameterDefinition): void {}

  setupParameterControls(): void {
    Object.keys(this.audioGraph.params).forEach((deviceName) => {
      const device = this.audioGraph.getDeviceByName(deviceName);
      Object.keys(this.audioGraph.params[deviceName]).forEach((parameterName) => {
        const def = this.audioGraph.params[deviceName][parameterName];
        const parameterId = `${deviceName}.${parameterName}`;
        const defaultValue = this.audioGraph.params[deviceName][parameterName].value;
        const fallback = device
          ? (this.audioGraph.constructor as typeof AudioGraphBase).getDeviceParameterValue(
              device,
              def.deviceParameter,
            )
          : undefined;
        const resolved = defaultValue !== undefined ? defaultValue : fallback;

        if (def.range) {
          this.setupParameterKnob(parameterId, def, Number(resolved ?? def.range.min ?? 0));
        } else if (def.options) {
          this.setupParameterSwitch(parameterId, def, String(resolved ?? ''));
        } else if (def.boolean === true) {
          this.setupParameterToggle(parameterId, def, Boolean(resolved));
        }
      });
    });
  }

  setupParameterKnob(
    parameterId: string,
    def: AudioParameterDefinition,
    defaultValue: number,
  ): void {
    const min = def.range?.min ?? 0;
    const max = def.range?.max ?? 1;
    const multiplier = def.range?.displayValueMultiplier ?? 1;
    const unit = def.range?.displayValueUnit ? ` ${def.range.displayValueUnit}` : '';
    const step = def.range?.step ?? null;

    this.parameterControls.knobs[parameterId] = new Knob(
      parameterId,
      (val) => {
        const displayVal = `${(val * multiplier).toFixed(2)}${unit}`;
        this.onParameterChange(parameterId, def, val, displayVal);
      },
      defaultValue,
      min,
      max,
      step,
    );
  }

  setupParameterSwitch(
    parameterId: string,
    def: AudioParameterDefinition,
    defaultValue: string,
  ): void {
    this.parameterControls.switches[parameterId] = new Switch(
      parameterId,
      (val) => this.onParameterChange(parameterId, def, val, val ?? ''),
      defaultValue,
    );
  }

  setupParameterToggle(
    parameterId: string,
    def: AudioParameterDefinition,
    defaultValue: boolean,
  ): void {
    this.parameterControls.toggles[parameterId] = new Toggle(
      parameterId,
      (val) => this.onParameterChange(parameterId, def, val, String(val)),
      defaultValue,
    );
  }

  onParameterChangeRequest(
    deviceName: string,
    parameterName: string,
    parameterValue: unknown,
  ): void {
    const parameterId = `${deviceName}.${parameterName}`;
    this.applyDeviceParameterChange(parameterId, parameterValue);
  }

  onParameterChange(
    parameterId: string,
    def: AudioParameterDefinition,
    parameterValue: unknown,
    _parameterDisplayValue: string | null = null,
  ): void {
    this.audioGraph.updateParameterValue(parameterId, parameterValue);

    if (this.audioGraph.activeMidiOutput && typeof def.midiControlMapping === 'number') {
      const midiVal = this.audioGraph.getMidiValue(parameterId, Number(parameterValue));
      this.audioGraph.activeMidiOutput.sendControlChange(def.midiControlMapping, midiVal, 1);
    }

    if (!this._isRestoringSnapshot && !this._isApplyingAutomation) {
      if (
        typeof parameterValue === 'number' ||
        typeof parameterValue === 'string' ||
        typeof parameterValue === 'boolean'
      ) {
        if (!this.isApplyingRemoteUpdate) {
          this.jamTab.notifyLocalTouch('p', parameterId);
        }
        this.jamTab.recordAutomationEvent([
          this.scheduler.getCurrentBeat(),
          'p',
          parameterId,
          parameterValue,
        ]);
      }
      this.jamTab.markSessionDirty();
    }

    if (
      !this.isApplyingRemoteUpdate &&
      !this._isApplyingAutomation &&
      !this._isRestoringSnapshot &&
      this.isConnected &&
      this.hasSendCcPermission
    ) {
      const encoded = this.ccBridge.encodeParamToCc(parameterId, parameterValue);
      if (encoded) {
        this._connector?.sendMidiCC('broadcast', 0, encoded.cc, encoded.value, encoded.is14bit);
        const grantedTargets = this.controller.getState().paramControl.activeGrantsAsRequester;
        for (const targetId of grantedTargets) {
          const dest: TargetPeer = targetId === 0 ? 'host' : { peer: targetId };
          this._connector?.sendMidiCC(dest, 0, encoded.cc, encoded.value, encoded.is14bit);
        }
      }
    }
  }

  applyDeviceParameterChange(parameterId: string, value: unknown): void {
    if (this.parameterControls.knobs[parameterId] && typeof value === 'number') {
      this.parameterControls.knobs[parameterId].value = value;
    } else if (this.parameterControls.switches[parameterId]) {
      this.parameterControls.switches[parameterId].value = String(value);
    } else if (this.parameterControls.toggles[parameterId]) {
      this.parameterControls.toggles[parameterId].value = Boolean(value);
    }
  }

  /**
   * Replays an automation event locally without recording it again or echoing
   * `#47` CC / patterns over the network (Host BPM still drives transport).
   */
  applyAutomationEvent(event: AutomationEvent): void {
    this._isApplyingAutomation = true;
    if (this._sequencer) {
      this._sequencer.isApplyingRemoteUpdate = true;
    }
    try {
      switch (event[1]) {
        case 'p':
          this.applyDeviceParameterChange(event[2], event[3]);
          break;
        case 'b': {
          const clamped = Math.max(30, Math.min(300, Math.round(event[2])));
          this._offlineBpm = clamped;
          this._mirrorBpmToUiAndTone(clamped);
          if (this.isConnected && this.hasTempoPermission) {
            this.controller.setBpm(clamped);
          }
          break;
        }
        case 'w':
          this.updateSwing(event[2]);
          break;
        case 'v':
          if (this.volumeSlider) this.volumeSlider.value = String(Math.round(event[2]));
          this.updateVolume(event[2]);
          break;
        case 'pat': {
          const payload = event[2];
          if (this._sequencer && payload.patterns && typeof payload.patterns === 'object') {
            this._sequencer.instrumentPatterns = JSON.parse(
              JSON.stringify(payload.patterns),
            ) as InstrumentPatterns;
            this._sequencer.refresh();
          }
          if (typeof payload.swingPct === 'number' && Number.isFinite(payload.swingPct)) {
            this.updateSwing(payload.swingPct);
          }
          break;
        }
        default:
          break;
      }
    } finally {
      if (this._sequencer) {
        this._sequencer.isApplyingRemoteUpdate = false;
      }
      this._isApplyingAutomation = false;
    }
  }

  onAudioInitialized(): void {
    if (this.placeholder) {
      this.placeholder.style.display = 'none';
    }
    try {
      this.visualizer = new Visualizer(this.audioGraph.output, 'visualizer-canvas', {
        strokeColor: this.profile.visualizerStrokeColor ?? '#22c55e',
        bgColor: this.profile.visualizerBackgroundColor ?? '#091209',
      });
      this.visualizer.start();
    } catch {
      // Canvas optional in headless/minimal markup.
    }
    try {
      this.vuMeter = new LevelMeter(this.audioGraph.output, 'vu-meter-canvas');
      this.vuMeter.start();
    } catch {
      // Meter optional in headless/minimal markup.
    }
  }

  //// ------------------------
  //// TRANSPORT & UI CONTROLS
  //// ------------------------
  updateVolume(volume: number | string): void {
    const numeric = typeof volume === 'number' ? volume : parseFloat(volume);
    if (!Number.isFinite(numeric)) return;
    this.audioGraph.volume = numeric / 100.0;
    if (this.volumeVal) {
      this.volumeVal.textContent = String(Math.round(numeric));
    }
    if (!this._isRestoringSnapshot && !this._isApplyingAutomation) {
      if (!this.isApplyingRemoteUpdate) {
        this.jamTab.notifyLocalTouch('v', 'volume');
      }
      this.jamTab.recordAutomationEvent([this.scheduler.getCurrentBeat(), 'v', numeric]);
      this.jamTab.markSessionDirty();
    }
  }

  updateBpm(bpm: number | string): void {
    const numeric = typeof bpm === 'number' ? bpm : parseFloat(bpm);
    if (!Number.isFinite(numeric)) return;
    const clamped = Math.max(30, Math.min(300, Math.round(numeric)));
    this._offlineBpm = clamped;
    this._mirrorBpmToUiAndTone(clamped);

    if (!this._isRestoringSnapshot && !this._isApplyingAutomation) {
      if (!this.isApplyingRemoteUpdate) {
        this.jamTab.notifyLocalTouch('b', 'bpm');
      }
      this.jamTab.recordAutomationEvent([this.scheduler.getCurrentBeat(), 'b', clamped]);
      this.jamTab.markSessionDirty();
    }

    if (
      !this.isApplyingRemoteUpdate &&
      !this._isRestoringSnapshot &&
      this.isConnected &&
      this.hasTempoPermission
    ) {
      this.controller.setBpm(clamped);
    }
  }

  private _mirrorBpmToUiAndTone(bpm: number): void {
    const rounded = Math.round(bpm);
    if (typeof Tone !== 'undefined' && Tone.Transport?.bpm) {
      Tone.Transport.bpm.value = rounded;
    }
    if (this.tempoSlider) this.tempoSlider.value = String(rounded);
    if (this.tempoVal) this.tempoVal.value = String(rounded);
    if (this.displayTempo) this.displayTempo.textContent = `${rounded} BPM`;
  }

  updateSwing(swingPercentage: number): void {
    if (!Number.isFinite(swingPercentage)) return;
    const clamped = Math.max(0, Math.min(100, Math.round(swingPercentage)));
    this._swingPct = clamped;
    if (this.swingSlider) this.swingSlider.value = String(clamped);
    if (this.swingVal) this.swingVal.textContent = `${clamped}%`;
    if (typeof Tone !== 'undefined' && Tone.Transport) {
      Tone.Transport.swing = clamped / 100;
      Tone.Transport.swingSubdivision = '16n';
    }
    if (!this._isRestoringSnapshot && !this._isApplyingAutomation) {
      if (!this.isApplyingRemoteUpdate) {
        this.jamTab.notifyLocalTouch('w', 'swing');
      }
      this.jamTab.recordAutomationEvent([this.scheduler.getCurrentBeat(), 'w', clamped]);
      this.jamTab.markSessionDirty();
    }
    if (!this.isApplyingRemoteUpdate && !this._isApplyingAutomation && !this._isRestoringSnapshot) {
      this.broadcastCurrentPattern();
    }
  }

  updateTransportUI(isPlaying: boolean): void {
    if (isPlaying) {
      if (this.stopBtn) this.stopBtn.style.display = 'flex';
      if (this.playBtn) this.playBtn.style.display = 'none';
      if (this.playLed) {
        this.playLed.className = `w-3 h-3 rounded-full bg-${this.themeColorName}-500 shadow-md shadow-${this.themeColorName}-500/80 animate-pulse`;
      }
    } else {
      this.currentStep = 0;
      if (this.stopBtn) this.stopBtn.style.display = 'none';
      if (this.playBtn) this.playBtn.style.display = 'flex';
      if (this.playLed) {
        this.playLed.className = 'w-3 h-3 rounded-full bg-slate-800 border border-slate-700';
      }
      document.querySelectorAll<HTMLElement>('[id^="step-led-"]').forEach((led) => {
        led.className = 'w-3 h-3 rounded-full bg-slate-950 border border-slate-800';
      });
      if (this.displayStep) {
        this.displayStep.textContent = 'STEP: 01/16';
        this.displayStep.classList.remove('highlight');
      }
    }
    if (isPlaying !== this._lastNotifiedPlaying) {
      this._lastNotifiedPlaying = isPlaying;
      this.jamTab.onPlaybackStateChanged(isPlaying);
    }
  }

  async play(): Promise<void> {
    await this.audioGraph.initializeAudio();
    if (!this.hasTransportPermission) return;
    if (this.isConnected) {
      this.controller.play();
    } else {
      this._offlinePlaying = true;
      this.scheduler.reset();
      this.updateTransportUI(true);
    }
  }

  stop(): void {
    if (!this.hasTransportPermission) return;
    if (this.isConnected) {
      this.controller.stop();
    } else {
      this._offlinePlaying = false;
      this.scheduler.reset();
      this.updateTransportUI(false);
    }
  }

  init(): void {
    if (typeof lucide !== 'undefined' && lucide?.createIcons) {
      lucide.createIcons();
    }

    this.playBtn?.addEventListener('click', () => void this.play());
    this.stopBtn?.addEventListener('click', () => this.stop());
    const recArmBtn = document.getElementById('rec-arm-btn') as HTMLButtonElement | null;
    if (recArmBtn) {
      this.jamTab.bindRecordArmButton(recArmBtn);
    }

    this.volumeSlider?.addEventListener('input', (e: Event) => {
      this.updateVolume((e.target as HTMLInputElement).value);
    });
    if (this.volumeSlider) {
      this.updateVolume(this.volumeSlider.value);
    }

    this.tempoSlider?.addEventListener('input', (e: Event) => {
      this.updateBpm((e.target as HTMLInputElement).value);
    });
    this.tempoVal?.addEventListener('dblclick', () => {
      if (this.tempoVal) this.tempoVal.readOnly = false;
    });
    this.tempoVal?.addEventListener('blur', () => {
      if (this.tempoVal) this.tempoVal.readOnly = true;
    });
    this.tempoVal?.addEventListener('input', (e: Event) => {
      this.updateBpm((e.target as HTMLInputElement).value);
    });

    this.swingSlider?.addEventListener('input', (e: Event) => {
      this.updateSwing(parseFloat((e.target as HTMLInputElement).value));
    });

    this._mirrorBpmToUiAndTone(this._offlineBpm);
    this.sequencer?.render();
    this.scheduler.start();
  }

  drawStep(stepIdx: number, _time: number): void {
    this.sequencer?.turnStepLedOff();
    this.sequencer?.turnStepLedOn(stepIdx);
    this.currentStep = stepIdx;

    if (this.displayStep) {
      this.displayStep.textContent = `STEP: ${String(stepIdx + 1).padStart(2, '0')}/16`;
      this.displayStep.classList.toggle('highlight', stepIdx === 0);
    }
  }

  playStep(stepIdx: number, time: number): void {
    if (!this._sequencer) return;
    Object.keys(this.audioGraph.devices.instruments).forEach((instrumentName) => {
      const pattern = this._sequencer!.instrumentPatterns[instrumentName];
      const stepData = pattern?.[stepIdx];
      if (stepData && stepData.gate) {
        const noteFreq = stepData.note
          ? `${stepData.note}${stepData.octave ?? ''}`
          : this.audioGraph.devices.instruments[instrumentName].padNote;
        this.playNote(instrumentName, noteFreq, stepData, stepData.duration ?? '16n', time);
      }
    });
  }

  playNote(
    _instrumentName: string,
    _note: string | number | undefined,
    _stepData: SequencerStep,
    _duration: string | number,
    _time: number,
  ): void {}
}
