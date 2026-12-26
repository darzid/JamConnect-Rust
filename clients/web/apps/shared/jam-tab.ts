import {
  AudioMixerEngine,
  AutomationPlayer,
  AutomationRecorder,
  BrowserQrScanner,
  JamConnectController,
  MAX_AUDIO_LATENCY_COMP_MS,
  MAX_CHANNEL_DELAY_MS,
  MAX_IMPORT_BUNDLE_BYTES,
  MAX_IMPORT_BUNDLE_WITH_RUNS_BYTES,
  MIN_AUDIO_LATENCY_COMP_MS,
  MIN_CHANNEL_DELAY_MS,
  RoomStore,
  RunStore,
  VU_SEGMENT_COUNT,
  buildSessionsExportFilename,
  clampAudioLatencyCompMs,
  createEmptyMixerState,
  createRoomId,
  findSavedMixerChannel,
  findSavedPeer,
  formatDefaultSessionName,
  formatDelayMs,
  formatSessionListTitle,
  getOrCreateLocalUsername,
  mergeSavedMixerState,
  mergeSavedPeers,
  renderPeerRosterSafe,
  sanitizeRoomText,
  setLocalUsername,
  summarizeJamSessionRun,
  vuSegmentState,
  type AutomationEvent,
  type JamSessionRun,
  type ModalViewState,
  type PeerInfo,
  type SavedAppSnapshot,
  type SavedJamRoom,
  type SavedJamSession,
  type SavedMixerState,
  type TargetPeer,
} from './sdk.ts';

export const AUTO_SAVE_DEBOUNCE_MS = 1500;

export interface JamTabCallbacks {
  onStartHost(displayName: string): Promise<void>;
  onStartGuest(displayName: string): Promise<void>;
  onDisplayNameChanged(displayName: string): void;
  onDisconnect(): void;
  onLatencyCompChanged(compMs: number): void;
  onAssignMixer(peerId: number | null): void;
  onRequestParamControl(target: TargetPeer): void;
  onRespondParamControl(requesterPeerId: number, accepted: boolean): void;
  onRevokeParamControl(peerId: number): void;
  getAudioMixerSource(): { ctx: AudioContext; sourceNode: AudioNode; label: string } | null;
  getCurrentBpm?(): number;
  isPlaying?(): boolean;
  getCurrentBeat?(): number;
  onSessionMetaChanged?(sessionId: string, sessionName: string): void;
  applyAutomationEvent?(event: AutomationEvent): void;
  captureAppSnapshot?(): SavedAppSnapshot;
  restoreAppSnapshot?(snapshot: SavedAppSnapshot): Promise<void> | void;
}

interface MixerStripRefs {
  dbEl: HTMLElement;
  muteBtn: HTMLButtonElement;
  soloBtn: HTMLButtonElement;
  faderEl: HTMLInputElement;
  vuBox: HTMLElement;
  vuSegs: HTMLElement[];
  delayResetBtn: HTMLButtonElement;
  delaySliderEl: HTMLInputElement;
}

/**
 * Pure helper formatting the Audio Latency Compensation slider readout.
 */
export function formatLatencyCompMs(compMs: number): string {
  const clamped = clampAudioLatencyCompMs(compMs);
  return clamped > 0 ? `+${clamped} ms` : `${clamped} ms`;
}

/**
 * Unified reworked JAM tab UI controller mounted into `#jam-tab-root`.
 *
 * Uses DOM APIs and `textContent` exclusively (never `innerHTML`) for all
 * dynamic and remote peer strings.
 */
export class JamTabController {
  readonly controller: JamConnectController;
  readonly roomStore: RoomStore;
  readonly runStore: RunStore;
  readonly recorder: AutomationRecorder;
  readonly player: AutomationPlayer;
  mixer: AudioMixerEngine;

  private _root: HTMLElement | null;
  private _doc: Document | null = null;
  private _appType: string;
  private _defaultDisplayName: string;
  private _callbacks: JamTabCallbacks;
  private _unsubscribe: (() => void) | null = null;
  private _scanner: BrowserQrScanner | null = null;
  private _mixerMeterRaf: number | null = null;
  private _localMixerAttached = false;
  private _mixerContextAttached = false;
  private _stripRefs = new Map<string, MixerStripRefs>();
  private _lastMixerSignature = '';
  private _lastQrPayload = '';
  private _lastControllerError: string | null = null;
  private _displayNameDebounce: ReturnType<typeof setTimeout> | null = null;
  private _autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private _dirtyWhilePlaying = false;
  private _hasUnsavedChanges = false;
  private _reopeningSessionId: string | null = null;
  private _lastAutoSavedAt: string | null = null;
  private _lastPeerSignature = '';
  private _autoSaveDebounceMs: number;
  private _recordArmed = false;
  private _loadedRunId: string | null = null;
  private _lastObservedBeat = 0;
  private _isApplyingMixerAutomation = false;
  private _recArmBtn: HTMLButtonElement | null = null;
  private _boundRecArmClick: (() => void) | null = null;
  private _boundPageHide: (() => void) | null = null;
  private _boundVisibilityChange: (() => void) | null = null;
  private _selectedRoomIds = new Set<string>();
  private _editingRoomId: string | null = null;
  private _hydratedPeerIds = new Set<number>();
  private _appliedMixerMasterRoomId: string | null = null;
  private _pendingReopenAssignLocalMixer = false;
  private _lastRoomsSignature = '';

  // DOM refs
  private _statusDot: HTMLElement | null = null;
  private _roleBadge: HTMLElement | null = null;
  private _syncBadge: HTMLElement | null = null;
  private _displayNameInput: HTMLInputElement | null = null;
  private _hostBtn: HTMLButtonElement | null = null;
  private _guestBtn: HTMLButtonElement | null = null;
  private _disconnectBtn: HTMLButtonElement | null = null;
  private _errorBox: HTMLElement | null = null;
  private _latencySlider: HTMLInputElement | null = null;
  private _latencyVal: HTMLElement | null = null;
  private _syncSection: HTMLElement | null = null;
  private _syncRttEl: HTMLElement | null = null;
  private _syncJitterEl: HTMLElement | null = null;
  private _syncOffsetEl: HTMLElement | null = null;
  private _roomsSection: HTMLElement | null = null;
  private _activeRoomBadge: HTMLElement | null = null;
  private _autoSavedBadge: HTMLElement | null = null;
  private _roomNameInput: HTMLInputElement | null = null;
  private _roomRoleSelect: HTMLSelectElement | null = null;
  private _updateRoomBtn: HTMLButtonElement | null = null;
  private _roomsSelectAll: HTMLInputElement | null = null;
  private _includeRunsCheckbox: HTMLInputElement | null = null;
  private _exportSelectedBtn: HTMLButtonElement | null = null;
  private _exportAllBtn: HTMLButtonElement | null = null;
  private _roomsFileInput: HTMLInputElement | null = null;
  private _roomNoticeBox: HTMLElement | null = null;
  private _roomsListEl: HTMLElement | null = null;
  private _signalingSection: HTMLElement | null = null;
  private _createInviteBtn: HTMLButtonElement | null = null;
  private _qrPanel: HTMLElement | null = null;
  private _qrBox: HTMLElement | null = null;
  private _payloadOut: HTMLTextAreaElement | null = null;
  private _copyPayloadBtn: HTMLButtonElement | null = null;
  private _payloadInLabel: HTMLElement | null = null;
  private _payloadIn: HTMLTextAreaElement | null = null;
  private _submitPayloadBtn: HTMLButtonElement | null = null;
  private _scanBtn: HTMLButtonElement | null = null;
  private _stopScanBtn: HTMLButtonElement | null = null;
  private _qrVideo: HTMLVideoElement | null = null;
  private _paramSection: HTMLElement | null = null;
  private _paramList: HTMLElement | null = null;
  private _rosterSection: HTMLElement | null = null;
  private _rosterContainer: HTMLElement | null = null;
  private _peerCountBadge: HTMLElement | null = null;
  private _mixerSection: HTMLElement | null = null;
  private _mixerStripsContainer: HTMLElement | null = null;
  private _mixerMasterDb: HTMLElement | null = null;
  private _mixerMasterMuteBtn: HTMLButtonElement | null = null;
  private _mixerMasterFader: HTMLInputElement | null = null;
  private _mixerMasterVuSegs: HTMLElement[] = [];

  constructor(options: {
    container: HTMLElement | null;
    appType: string;
    defaultDisplayName: string;
    controller: JamConnectController;
    callbacks: JamTabCallbacks;
    doc?: Document;
    roomStore?: RoomStore;
    runStore?: RunStore;
    autoSaveDebounceMs?: number;
  }) {
    this._root = options.container;
    this._appType = options.appType;
    this._defaultDisplayName = options.defaultDisplayName;
    this.controller = options.controller;
    this.roomStore = options.roomStore ?? new RoomStore();
    this.runStore = options.runStore ?? new RunStore();
    this.recorder = new AutomationRecorder();
    this.player = new AutomationPlayer();
    this._callbacks = options.callbacks;
    this._autoSaveDebounceMs = options.autoSaveDebounceMs ?? AUTO_SAVE_DEBOUNCE_MS;
    this.mixer = new AudioMixerEngine();

    if (this._root) {
      this._doc = options.doc ?? document;
      this._buildDom(this._doc);
      this._renderRoomsList(true);
      this._unsubscribe = this.controller.subscribe((state) => this.render(state));
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this._boundPageHide = () => {
        if (this._hasUnsavedChanges || this._dirtyWhilePlaying || this._autoSaveTimer !== null) {
          this.flushAutoSave(true);
        }
      };
      window.addEventListener('pagehide', this._boundPageHide);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this._boundVisibilityChange = () => {
        if (
          document.visibilityState === 'hidden' &&
          (this._hasUnsavedChanges || this._dirtyWhilePlaying || this._autoSaveTimer !== null)
        ) {
          this.flushAutoSave(true);
        }
      };
      document.addEventListener('visibilitychange', this._boundVisibilityChange);
    }
  }

  dispose(): void {
    this._unsubscribe?.();
    this._unsubscribe = null;
    this._stopScanner();
    this._stopMixerLoop();
    if (this._displayNameDebounce !== null) {
      clearTimeout(this._displayNameDebounce);
      this._displayNameDebounce = null;
    }
    if (this._autoSaveTimer !== null) {
      clearTimeout(this._autoSaveTimer);
      this._autoSaveTimer = null;
    }
    if (this._boundPageHide && typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('pagehide', this._boundPageHide);
      this._boundPageHide = null;
    }
    if (
      this._boundVisibilityChange &&
      typeof document !== 'undefined' &&
      document.removeEventListener
    ) {
      document.removeEventListener('visibilitychange', this._boundVisibilityChange);
      this._boundVisibilityChange = null;
    }
    if (this._recArmBtn && this._boundRecArmClick) {
      this._recArmBtn.removeEventListener('click', this._boundRecArmClick);
      this._recArmBtn = null;
      this._boundRecArmClick = null;
    }
    this.recorder.discardRun();
    this.player.stopPlayback();
    this.mixer.destroy();
  }

  get isRecordArmed(): boolean {
    return this._recordArmed;
  }

  getLoadedRunId(): string | null {
    return this._loadedRunId;
  }

  /**
   * Binds the transport bar `#rec-arm-btn` toggle button.
   * Works both before pressing Play and retroactively while playing.
   */
  bindRecordArmButton(btn: HTMLButtonElement | null): void {
    if (this._recArmBtn && this._boundRecArmClick) {
      this._recArmBtn.removeEventListener('click', this._boundRecArmClick);
    }
    this._recArmBtn = btn;
    if (!btn) {
      this._boundRecArmClick = null;
      return;
    }
    this._boundRecArmClick = () => {
      this.setRecordArmed(!this._recordArmed);
    };
    btn.addEventListener('click', this._boundRecArmClick);
    this._syncRecordArmButton();
  }

  setRecordArmed(armed: boolean): void {
    this._recordArmed = Boolean(armed);
    this._syncRecordArmButton();
    if (this._recordArmed && this.recorder.isRecording) {
      this._showRoomNotice('Record Armed — capturing from 0:0:0, will save on Stop.');
    }
  }

  private _syncRecordArmButton(): void {
    if (!this._recArmBtn) return;
    this._recArmBtn.setAttribute('aria-pressed', this._recordArmed ? 'true' : 'false');
    this._recArmBtn.classList.toggle('jc-rec-armed', this._recordArmed);
  }

  recordAutomationEvent(event: AutomationEvent): void {
    if (!this.recorder.isRecording) return;
    if (Number.isFinite(event[0])) {
      this._lastObservedBeat = Math.max(this._lastObservedBeat, Math.max(0, event[0]));
    }
    this.recorder.recordEvent(event);
  }

  notifyLocalTouch(kind: AutomationEvent[1], key: string): void {
    this.player.markTouched(kind, key);
  }

  /**
   * Called from `ClockLookaheadScheduler.onBeatTick` while playing to advance
   * synchronized automation replay with zero storage I/O.
   */
  processReplayTick(currentBeat: number): void {
    if (Number.isFinite(currentBeat)) {
      this._lastObservedBeat = Math.max(this._lastObservedBeat, Math.max(0, currentBeat));
    }
    if (!this.player.isPlaying) return;
    const due = this.player.drainDueEvents(currentBeat);
    for (const ev of due) {
      if (ev[1] === 'm') {
        this._applyMixerAutomationEvent(ev);
      } else {
        this._callbacks.applyAutomationEvent?.(ev);
      }
    }
  }

  private _applyMixerAutomationEvent(
    ev: Extract<AutomationEvent, [number, 'm', string, string, number | boolean]>,
  ): void {
    const [, , channelKey, field, value] = ev;
    if (!this.controller.isLocalMixer) return;
    this._isApplyingMixerAutomation = true;
    try {
      if (channelKey === 'master') {
        if (field === 'fader' && typeof value === 'number') {
          this.mixer.setMasterFader(value);
          if (this._mixerMasterFader) this._mixerMasterFader.value = String(value);
          if (this._mixerMasterDb) this._mixerMasterDb.textContent = this.mixer.getMasterState().dbText;
        } else if (field === 'mute' && typeof value === 'boolean') {
          this.mixer.setMasterMute(value);
          this._mixerMasterMuteBtn?.classList.toggle('active-mute', value);
          if (this._mixerMasterDb) this._mixerMasterDb.textContent = this.mixer.getMasterState().dbText;
        }
        return;
      }

      const targetChannelId =
        channelKey === 'local'
          ? 'local'
          : this._resolveLiveMixerChannelIdByKey(channelKey);
      if (!targetChannelId) return;

      const refs = this._stripRefs.get(targetChannelId);
      if (field === 'fader' && typeof value === 'number') {
        this.mixer.setChannelFader(targetChannelId, value);
        if (refs) {
          refs.faderEl.value = String(value);
          const next = this.mixer.getChannelStates().find((x) => x.id === targetChannelId);
          if (next) refs.dbEl.textContent = next.dbText;
        }
      } else if (field === 'delay' && typeof value === 'number') {
        const applied = this.mixer.setChannelDelayMs(targetChannelId, value);
        if (refs) {
          refs.delaySliderEl.value = String(applied);
          refs.delayResetBtn.textContent = formatDelayMs(applied);
        }
      } else if (field === 'mute' && typeof value === 'boolean') {
        this.mixer.setChannelMute(targetChannelId, value);
        refs?.muteBtn.classList.toggle('active-mute', value);
      } else if (field === 'solo' && typeof value === 'boolean') {
        this.mixer.setChannelSolo(targetChannelId, value);
        refs?.soloBtn.classList.toggle('active-solo', value);
      }
    } finally {
      this._isApplyingMixerAutomation = false;
    }
  }

  private _resolveLiveMixerChannelIdByKey(peerKey: string): string | null {
    const peers = this.controller.getState().peers;
    const channels = this.mixer.getChannelStates();
    for (const ch of channels) {
      if (ch.isLocal) continue;
      const peer = ch.peerId !== null ? peers.find((p) => p.peerId === ch.peerId) : undefined;
      const key = `${sanitizeRoomText(peer?.displayName ?? ch.label, 64, 'jammer').toLowerCase()}::${sanitizeRoomText(peer?.appType ?? ch.appType, 64, 'unknown').toLowerCase()}`;
      if (key === peerKey) return ch.id;
    }
    return null;
  }

  private _mixerChannelAutomationKey(chId: string): string {
    if (chId === 'local') return 'local';
    const ch = this.mixer.getChannelStates().find((x) => x.id === chId);
    if (!ch) return chId;
    const peer =
      ch.peerId !== null
        ? this.controller.getState().peers.find((p) => p.peerId === ch.peerId)
        : undefined;
    const name = sanitizeRoomText(peer?.displayName ?? ch.label, 64, 'jammer').toLowerCase();
    const app = sanitizeRoomText(peer?.appType ?? ch.appType, 64, 'unknown').toLowerCase();
    return `${name}::${app}`;
  }

  private _recordMixerEvent(
    channelKey: string,
    field: 'fader' | 'mute' | 'solo' | 'delay',
    value: number | boolean,
  ): void {
    if (this._isApplyingMixerAutomation) return;
    this.notifyLocalTouch('m', `${channelKey}:${field}`);
    const beat = this._callbacks.getCurrentBeat?.() ?? this._lastObservedBeat;
    if (this.recorder.isRecording) {
      this.recorder.recordEvent([beat, 'm', channelKey, field, value]);
    }
    this.markSessionDirty();
  }

  getDisplayName(): string {
    const val = this._displayNameInput?.value.trim();
    if (val) return val;
    const storage = this.roomStore.getStorage();
    return storage ? getOrCreateLocalUsername(storage) : this._defaultDisplayName;
  }

  showError(message: string | null): void {
    if (!this._errorBox) return;
    if (!message) {
      this._errorBox.hidden = true;
      this._errorBox.textContent = '';
    } else {
      this._errorBox.hidden = false;
      this._errorBox.textContent = message;
    }
  }

  private _ensureMixerContext(): void {
    if (this._mixerContextAttached) return;
    const src = this._callbacks.getAudioMixerSource();
    if (src?.ctx) {
      this.mixer.destroy();
      this.mixer = new AudioMixerEngine({ audioContext: src.ctx });
      this._mixerContextAttached = true;
      this._localMixerAttached = false;
    }
  }

  handleRemoteAudioEvent(
    event: { type: 'added'; peerId: number; stream: MediaStream } | { type: 'removed'; peerId: number },
  ): void {
    if (event.type === 'added') {
      this._ensureMixerContext();
      this._syncLocalMixerStrip();
      const peer = this.controller.getState().peers.find((p) => p.peerId === event.peerId);
      const label = peer ? peer.displayName : `Peer #${event.peerId}`;
      const channelEntry = this.mixer.addRemoteStream(event.peerId, event.stream, {
        label,
        appType: peer?.appType,
      });
      const activeRoom = this._getActiveRoom();
      if (activeRoom && channelEntry) {
        const savedChannel = findSavedMixerChannel(
          activeRoom,
          peer ?? { displayName: label, appType: 'unknown' },
        );
        if (savedChannel) {
          this.mixer.setChannelFader(channelEntry.id, savedChannel.faderNorm);
          this.mixer.setChannelDelayMs(channelEntry.id, savedChannel.delayMs);
          this.mixer.setChannelMute(channelEntry.id, savedChannel.muted);
          this.mixer.setChannelSolo(channelEntry.id, savedChannel.solo);
        }
      }
      this._rebuildMixerStrips(true);
    } else {
      this.mixer.removeRemoteStream(event.peerId);
      this._rebuildMixerStrips(true);
    }
  }

  resetAudioMixer(): void {
    this._localMixerAttached = false;
    this._mixerContextAttached = false;
    this._appliedMixerMasterRoomId = null;
    this._lastMixerSignature = '';
    this._stopMixerLoop();
    this.mixer.destroy();
    this.mixer = new AudioMixerEngine();
    if (this._mixerStripsContainer) {
      this._mixerStripsContainer.replaceChildren();
    }
    this._stripRefs.clear();
  }

  private _buildDom(doc: Document): void {
    if (!this._root) return;
    const el = <K extends keyof HTMLElementTagNameMap>(
      tag: K,
      className?: string,
      text?: string,
    ): HTMLElementTagNameMap[K] => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };

    const wrap = el('div', 'jc-jam-tab');
    wrap.dataset.jamTabRoot = this._appType;

    // Header
    const header = el('div', 'jc-jam-header');
    const titleWrap = el('div', 'jc-jam-title');
    this._statusDot = el('span', 'jc-status-dot');
    titleWrap.append(
      this._statusDot,
      el('span', undefined, `JAMCONNECT · ${this._appType.toUpperCase()}`),
    );
    const badges = el('div', 'jc-jam-badges');
    this._roleBadge = el('span', 'jc-badge', 'Offline');
    this._syncBadge = el('span', 'jc-badge', 'Standalone');
    badges.append(this._roleBadge, this._syncBadge);
    header.append(titleWrap, badges);
    wrap.appendChild(header);

    // Role & Display Name
    const topRow = el('div', 'jc-row');
    const nameField = el('label', 'jc-field');
    nameField.appendChild(el('span', 'jc-label', 'Username'));
    this._displayNameInput = el('input', 'jc-input');
    this._displayNameInput.type = 'text';
    this._displayNameInput.maxLength = 40;
    const storage = this.roomStore.getStorage();
    this._displayNameInput.value = storage
      ? getOrCreateLocalUsername(storage)
      : this._defaultDisplayName;
    this._displayNameInput.setAttribute('aria-label', 'Username');
    this._displayNameInput.addEventListener('input', () => {
      if (this._displayNameDebounce !== null) {
        clearTimeout(this._displayNameDebounce);
      }
      this._displayNameDebounce = setTimeout(() => {
        const nextName = setLocalUsername(
          this._displayNameInput?.value ?? '',
          this.roomStore.getStorage(),
        );
        this._callbacks.onDisplayNameChanged(nextName);
        this.markSessionDirty();
      }, 250);
    });
    nameField.appendChild(this._displayNameInput);

    const btnRow = el('div', 'jc-row');
    this._hostBtn = el('button', 'jc-btn jc-btn-primary', 'Host Session');
    this._hostBtn.type = 'button';
    this._hostBtn.dataset.jcAction = 'host';
    this._hostBtn.addEventListener('click', () => {
      this.showError(null);
      void this._callbacks.onStartHost(this.getDisplayName());
    });

    this._guestBtn = el('button', 'jc-btn jc-btn-secondary', 'Join Session');
    this._guestBtn.type = 'button';
    this._guestBtn.dataset.jcAction = 'guest';
    this._guestBtn.addEventListener('click', () => {
      this.showError(null);
      void this._callbacks.onStartGuest(this.getDisplayName());
    });

    this._disconnectBtn = el('button', 'jc-btn jc-btn-danger', 'Disconnect');
    this._disconnectBtn.type = 'button';
    this._disconnectBtn.dataset.jcAction = 'disconnect';
    this._disconnectBtn.hidden = true;
    this._disconnectBtn.addEventListener('click', () => {
      this._stopScanner();
      this.flushAutoSave(true);
      this.resetAudioMixer();
      this.showError(null);
      this._callbacks.onDisconnect();
    });

    btnRow.append(this._hostBtn, this._guestBtn, this._disconnectBtn);
    topRow.append(nameField, btnRow);
    wrap.appendChild(topRow);

    // Error Banner
    this._errorBox = el('div', 'jc-error');
    this._errorBox.hidden = true;
    wrap.appendChild(this._errorBox);

    // Audio Latency Compensation (-200..+200 ms)
    const latencySection = el('div', 'jc-section');
    latencySection.appendChild(el('span', 'jc-label', 'Audio Latency Compensation (-200..+200 ms)'));
    const latencyRow = el('div', 'jc-latency-row');
    this._latencySlider = el('input');
    this._latencySlider.type = 'range';
    this._latencySlider.min = String(MIN_AUDIO_LATENCY_COMP_MS);
    this._latencySlider.max = String(MAX_AUDIO_LATENCY_COMP_MS);
    this._latencySlider.step = '1';
    this._latencySlider.value = '0';
    this._latencySlider.dataset.jcLatencySlider = 'true';
    this._latencySlider.setAttribute('aria-label', 'Audio Latency Compensation (ms)');
    this._latencyVal = el('span', 'jc-latency-val', '0 ms');
    this._latencySlider.addEventListener('input', () => {
      const val = clampAudioLatencyCompMs(Number(this._latencySlider!.value));
      this._latencyVal!.textContent = formatLatencyCompMs(val);
      this._callbacks.onLatencyCompChanged(val);
      this.markSessionDirty();
    });
    latencyRow.append(this._latencySlider, this._latencyVal);
    latencySection.appendChild(latencyRow);
    wrap.appendChild(latencySection);

    // Sync Quality Telemetry
    this._syncSection = el('div', 'jc-section');
    this._syncSection.hidden = true;
    this._syncSection.appendChild(el('span', 'jc-label', 'Clock Sync Quality'));
    const teleGrid = el('div', 'jc-sync-telemetry');
    const rttWrap = el('div');
    rttWrap.append('RTT: ');
    this._syncRttEl = el('strong', undefined, '-- ms');
    rttWrap.appendChild(this._syncRttEl);
    const jitterWrap = el('div');
    jitterWrap.append('Jitter: ');
    this._syncJitterEl = el('strong', undefined, '-- ms');
    jitterWrap.appendChild(this._syncJitterEl);
    const offsetWrap = el('div');
    offsetWrap.append('Offset: ');
    this._syncOffsetEl = el('strong', undefined, '-- ms');
    offsetWrap.appendChild(this._syncOffsetEl);
    teleGrid.append(rttWrap, jitterWrap, offsetWrap);
    this._syncSection.appendChild(teleGrid);
    wrap.appendChild(this._syncSection);

    // Jam Sessions Section (Auto-Save + Hibernation, #81 / #84)
    this._roomsSection = el('div', 'jc-section');
    this._roomsSection.dataset.jcRoomsPanel = 'true';
    const roomsHeader = el('div', 'jc-row');
    roomsHeader.style.justifyContent = 'space-between';
    roomsHeader.appendChild(el('span', 'jc-label', 'Jam Sessions'));
    const sessionBadges = el('div', 'jc-jam-badges');
    this._autoSavedBadge = el('span', 'jc-badge', 'Auto-save');
    this._autoSavedBadge.dataset.jcAutosaveBadge = 'true';
    this._autoSavedBadge.hidden = true;
    this._activeRoomBadge = el('span', 'jc-badge', 'None');
    this._activeRoomBadge.dataset.jcActiveRoomBadge = 'true';
    this._activeRoomBadge.hidden = true;
    sessionBadges.append(this._autoSavedBadge, this._activeRoomBadge);
    roomsHeader.appendChild(sessionBadges);

    const saveRow = el('div', 'jc-row');
    this._roomNameInput = el('input', 'jc-input');
    this._roomNameInput.type = 'text';
    this._roomNameInput.maxLength = 64;
    this._roomNameInput.placeholder = formatDefaultSessionName();
    this._roomNameInput.dataset.jcRoomName = 'true';
    this._roomNameInput.setAttribute('aria-label', 'Jam Session Name');
    this._roomNameInput.style.flex = '1 1 150px';

    this._roomRoleSelect = el('select', 'jc-select jc-room-role-select');
    this._roomRoleSelect.dataset.jcRoomRole = 'true';
    this._roomRoleSelect.setAttribute('aria-label', 'Jam Session Role');
    const hostOpt = el('option', undefined, 'As Host');
    hostOpt.value = 'host';
    const guestOpt = el('option', undefined, 'As Guest');
    guestOpt.value = 'guest';
    this._roomRoleSelect.append(hostOpt, guestOpt);

    const saveBtn = el('button', 'jc-btn jc-btn-primary', 'Save Copy');
    saveBtn.type = 'button';
    saveBtn.dataset.jcAction = 'save-room';
    saveBtn.addEventListener('click', () => {
      this.showError(null);
      try {
        const saved = this.hibernateCurrentRoom();
        this._showRoomNotice(
          `Saved Jam Session "${saved.name}" (${saved.role.toUpperCase()}).`,
        );
      } catch (err) {
        this.showError(String(err));
      }
    });

    this._updateRoomBtn = el('button', 'jc-btn jc-btn-amber', 'Save Now');
    this._updateRoomBtn.type = 'button';
    this._updateRoomBtn.dataset.jcAction = 'update-room';
    this._updateRoomBtn.hidden = true;
    this._updateRoomBtn.addEventListener('click', () => {
      const activeId = this.roomStore.getActiveRoomId();
      if (!activeId) return;
      this.showError(null);
      try {
        const saved = this.hibernateCurrentRoom(undefined, activeId);
        this._showRoomNotice(
          `Saved Jam Session "${saved.name}" (${saved.role.toUpperCase()}).`,
        );
      } catch (err) {
        this.showError(String(err));
      }
    });
    saveRow.append(this._roomNameInput, this._roomRoleSelect, saveBtn, this._updateRoomBtn);

    const roomsToolbar = el('div', 'jc-rooms-toolbar');
    const selectAllLabel = el('label', 'jc-rooms-select-all');
    this._roomsSelectAll = el('input');
    this._roomsSelectAll.type = 'checkbox';
    this._roomsSelectAll.dataset.jcRoomsSelectAll = 'true';
    this._roomsSelectAll.addEventListener('change', () => {
      const checked = Boolean(this._roomsSelectAll?.checked);
      this._selectedRoomIds.clear();
      if (checked) {
        for (const room of this.roomStore.listRooms()) {
          this._selectedRoomIds.add(room.id);
        }
      }
      this._renderRoomsList(true);
    });
    selectAllLabel.append(this._roomsSelectAll, doc.createTextNode('Select All'));

    const includeRunsLabel = el('label', 'jc-include-runs-label');
    this._includeRunsCheckbox = el('input');
    this._includeRunsCheckbox.type = 'checkbox';
    this._includeRunsCheckbox.dataset.jcIncludeRuns = 'true';
    includeRunsLabel.append(this._includeRunsCheckbox, doc.createTextNode('Include Runs'));

    this._exportSelectedBtn = el('button', 'jc-btn jc-btn-secondary', 'Export Selected');
    this._exportSelectedBtn.type = 'button';
    this._exportSelectedBtn.dataset.jcAction = 'export-selected-rooms';
    this._exportSelectedBtn.addEventListener('click', () => {
      this.showError(null);
      if (this._includeRunsCheckbox?.checked) {
        void this.exportSelectedRoomsWithRuns().then((count) => {
          if (count > 0) {
            this._showRoomNotice(
              `Exported ${count} selected Jam ${count === 1 ? 'Session' : 'Sessions'} with runs.`,
            );
          }
        });
      } else {
        const count = this.exportSelectedRooms();
        if (count > 0) {
          this._showRoomNotice(
            `Exported ${count} selected Jam ${count === 1 ? 'Session' : 'Sessions'}.`,
          );
        }
      }
    });

    this._exportAllBtn = el('button', 'jc-btn jc-btn-secondary', 'Export All');
    this._exportAllBtn.type = 'button';
    this._exportAllBtn.dataset.jcAction = 'export-all-rooms';
    this._exportAllBtn.addEventListener('click', () => {
      this.showError(null);
      if (this._includeRunsCheckbox?.checked) {
        void this.exportAllRoomsWithRuns().then((count) => {
          if (count > 0) {
            this._showRoomNotice(
              `Exported ${count} Jam ${count === 1 ? 'Session' : 'Sessions'} with runs.`,
            );
          }
        });
      } else {
        const count = this.exportAllRooms();
        if (count > 0) {
          this._showRoomNotice(`Exported ${count} Jam ${count === 1 ? 'Session' : 'Sessions'}.`);
        }
      }
    });

    const importBtn = el('button', 'jc-btn jc-btn-secondary', 'Import JSON');
    importBtn.type = 'button';
    importBtn.dataset.jcAction = 'import-rooms';
    importBtn.addEventListener('click', () => {
      this._roomsFileInput?.click();
    });

    this._roomsFileInput = el('input');
    this._roomsFileInput.type = 'file';
    this._roomsFileInput.accept = '.json,application/json';
    this._roomsFileInput.hidden = true;
    this._roomsFileInput.dataset.jcRoomsFileInput = 'true';
    this._roomsFileInput.addEventListener('change', () => {
      const file = this._roomsFileInput?.files?.[0];
      if (this._roomsFileInput) this._roomsFileInput.value = '';
      if (!file) return;
      void file
        .text()
        .then((text) => {
          void this.importRoomsFromTextAsync(text);
        })
        .catch((err) => {
          this.showError(`Failed to read Jam Session file: ${String(err)}`);
        });
    });

    roomsToolbar.append(
      selectAllLabel,
      includeRunsLabel,
      this._exportSelectedBtn,
      this._exportAllBtn,
      importBtn,
      this._roomsFileInput,
    );

    this._roomNoticeBox = el('div', 'jc-room-notice');
    this._roomNoticeBox.dataset.jcRoomNotice = 'true';
    this._roomNoticeBox.hidden = true;

    this._roomsListEl = el('div', 'jc-rooms-list');
    this._roomsListEl.dataset.jcRoomList = 'true';

    this._roomsSection.append(
      roomsHeader,
      saveRow,
      roomsToolbar,
      this._roomNoticeBox,
      this._roomsListEl,
    );
    wrap.appendChild(this._roomsSection);

    // Signaling Section
    this._signalingSection = el('div', 'jc-section');
    this._signalingSection.hidden = true;
    this._signalingSection.appendChild(el('span', 'jc-label', 'Session Signaling (QR / Text Blob)'));

    const sigActions = el('div', 'jc-row');
    this._createInviteBtn = el('button', 'jc-btn jc-btn-primary', 'Create Invite (JC1)');
    this._createInviteBtn.type = 'button';
    this._createInviteBtn.dataset.jcAction = 'create-invite';
    this._createInviteBtn.addEventListener('click', () => {
      this.showError(null);
      void this.controller.createInvite().catch((err) => this.showError(String(err)));
    });
    this._scanBtn = el('button', 'jc-btn jc-btn-secondary', 'Scan QR');
    this._scanBtn.type = 'button';
    this._scanBtn.addEventListener('click', () => void this._startScanner());
    this._stopScanBtn = el('button', 'jc-btn jc-btn-secondary', 'Stop Scan');
    this._stopScanBtn.type = 'button';
    this._stopScanBtn.hidden = true;
    this._stopScanBtn.addEventListener('click', () => this._stopScanner());
    sigActions.append(this._createInviteBtn, this._scanBtn, this._stopScanBtn);
    this._signalingSection.appendChild(sigActions);

    this._qrVideo = el('video', 'jc-qr-video');
    this._qrVideo.hidden = true;
    this._qrVideo.playsInline = true;
    this._qrVideo.muted = true;
    this._signalingSection.appendChild(this._qrVideo);

    this._qrPanel = el('div', 'jc-section');
    this._qrPanel.hidden = true;
    this._qrBox = el('div', 'jc-qr-box');
    this._payloadOut = el('textarea', 'jc-textarea');
    this._payloadOut.readOnly = true;
    this._payloadOut.dataset.jcPayloadOut = 'true';
    this._payloadOut.setAttribute('aria-label', 'Outgoing pairing payload');
    this._copyPayloadBtn = el('button', 'jc-btn jc-btn-secondary', 'Copy Payload');
    this._copyPayloadBtn.type = 'button';
    this._copyPayloadBtn.addEventListener('click', () => {
      if (!this._payloadOut?.value) return;
      void navigator.clipboard?.writeText(this._payloadOut.value).catch(() => {
        this._payloadOut?.select();
      });
    });
    this._qrPanel.append(this._qrBox, this._payloadOut, this._copyPayloadBtn);
    this._signalingSection.appendChild(this._qrPanel);

    this._payloadInLabel = el('span', 'jc-label', 'Paste Peer Payload');
    this._payloadIn = el('textarea', 'jc-textarea');
    this._payloadIn.placeholder = 'Paste JC1:... or JA1:... payload';
    this._payloadIn.dataset.jcPayloadIn = 'true';
    this._submitPayloadBtn = el('button', 'jc-btn jc-btn-primary', 'Connect');
    this._submitPayloadBtn.type = 'button';
    this._submitPayloadBtn.dataset.jcAction = 'submit-payload';
    this._submitPayloadBtn.addEventListener('click', () => this._submitIncomingPayload());
    this._signalingSection.append(this._payloadInLabel, this._payloadIn, this._submitPayloadBtn);
    wrap.appendChild(this._signalingSection);

    // Parameter Control Consent Panel
    this._paramSection = el('div', 'jc-section');
    this._paramSection.hidden = true;
    this._paramSection.appendChild(el('span', 'jc-label', 'Remote Parameter Control Consent'));
    this._paramList = el('div');
    this._paramSection.appendChild(this._paramList);
    wrap.appendChild(this._paramSection);

    // Peer Roster Section
    this._rosterSection = el('div', 'jc-section');
    this._rosterSection.hidden = true;
    const rosterHeader = el('div', 'jc-row');
    rosterHeader.style.justifyContent = 'space-between';
    rosterHeader.appendChild(el('span', 'jc-label', 'Connected Peers'));
    this._peerCountBadge = el('span', 'jc-badge', '0 peers');
    rosterHeader.appendChild(this._peerCountBadge);
    this._rosterContainer = el('div');
    this._rosterSection.append(rosterHeader, this._rosterContainer);
    wrap.appendChild(this._rosterSection);

    // Embedded Audio Mixer Console (shown when local peer is assigned the Mixer role)
    this._mixerSection = el('div', 'jc-section');
    this._mixerSection.hidden = true;
    this._mixerSection.dataset.jcMixerPanel = 'true';
    const mixerHeader = el('div', 'jc-row');
    mixerHeader.style.justifyContent = 'space-between';
    mixerHeader.appendChild(el('span', 'jc-label', 'Audio Mixer Console (MIXER Role)'));
    const masterRow = el('div', 'jc-mixer-strips');
    this._mixerStripsContainer = el('div', 'jc-mixer-strips');
    this._mixerStripsContainer.style.flex = '1';

    const masterStrip = el('div', 'jc-mixer-strip master');
    masterStrip.appendChild(el('div', 'jc-mixer-label', 'MASTER'));
    this._mixerMasterDb = el('div', 'jc-mixer-db', '0.0 dB');
    const masterBtns = el('div', 'jc-mixer-btns');
    this._mixerMasterMuteBtn = el('button', 'jc-mixer-mini-btn', 'M');
    this._mixerMasterMuteBtn.type = 'button';
    this._mixerMasterMuteBtn.title = 'Mute Master';
    this._mixerMasterMuteBtn.addEventListener('click', () => {
      const next = !this.mixer.getMasterState().muted;
      this.mixer.setMasterMute(next);
      this._mixerMasterMuteBtn?.classList.toggle('active-mute', next);
      if (this._mixerMasterDb) {
        this._mixerMasterDb.textContent = this.mixer.getMasterState().dbText;
      }
      this._recordMixerEvent('master', 'mute', next);
    });
    masterBtns.appendChild(this._mixerMasterMuteBtn);
    const masterBody = el('div', 'jc-mixer-body');
    this._mixerMasterFader = el('input', 'jc-mixer-fader');
    this._mixerMasterFader.type = 'range';
    this._mixerMasterFader.min = '0';
    this._mixerMasterFader.max = '1';
    this._mixerMasterFader.step = '0.01';
    this._mixerMasterFader.value = '0.8';
    this._mixerMasterFader.setAttribute('aria-label', 'Master Volume');
    this._mixerMasterFader.addEventListener('input', () => {
      const f = Number(this._mixerMasterFader!.value);
      this.mixer.setMasterFader(f);
      if (this._mixerMasterDb) {
        this._mixerMasterDb.textContent = this.mixer.getMasterState().dbText;
      }
      this._recordMixerEvent('master', 'fader', f);
    });
    const masterVu = el('div', 'jc-mixer-vu');
    this._mixerMasterVuSegs = [];
    for (let i = 0; i < VU_SEGMENT_COUNT; i++) {
      const seg = el('div', 'jc-vu-seg');
      masterVu.appendChild(seg);
      this._mixerMasterVuSegs.push(seg);
    }
    masterBody.append(this._mixerMasterFader, masterVu);
    masterStrip.append(this._mixerMasterDb, masterBtns, masterBody);
    masterRow.append(this._mixerStripsContainer, masterStrip);

    this._mixerSection.append(mixerHeader, masterRow);
    wrap.appendChild(this._mixerSection);

    this._root.replaceChildren(wrap);
  }

  private _submitIncomingPayload(): void {
    const payload = this._payloadIn?.value.trim() ?? '';
    if (!payload) return;
    this.showError(null);
    const state = this.controller.getState();
    const task =
      state.role === 'host'
        ? this.controller.completeHandshake(payload)
        : this.controller.acceptInvite(payload);
    void task
      .then(() => {
        if (this._payloadIn) this._payloadIn.value = '';
      })
      .catch((err) => this.showError(String(err)));
  }

  private async _startScanner(): Promise<void> {
    if (!this._qrVideo) return;
    this.showError(null);
    this._qrVideo.hidden = false;
    if (this._scanBtn) this._scanBtn.hidden = true;
    if (this._stopScanBtn) this._stopScanBtn.hidden = false;

    this._scanner = new BrowserQrScanner();
    try {
      await this._scanner.start(
        this._qrVideo,
        (text) => {
          if (this._payloadIn) this._payloadIn.value = text;
          this._stopScanner();
          this._submitIncomingPayload();
        },
        (msg) => this.showError(msg),
      );
    } catch (err) {
      this._stopScanner();
      this.showError(`QR camera scan failed: ${String(err)}`);
    }
  }

  private _stopScanner(): void {
    if (this._scanner) {
      this._scanner.stop(this._qrVideo);
      this._scanner = null;
    }
    if (this._qrVideo) this._qrVideo.hidden = true;
    if (this._scanBtn) this._scanBtn.hidden = false;
    if (this._stopScanBtn) this._stopScanBtn.hidden = true;
  }

  render(state: ModalViewState): void {
    if (!this._root) return;
    const connected = state.role !== 'idle';

    if (this._statusDot) {
      this._statusDot.className = connected
        ? state.syncQuality?.locked
          ? 'jc-status-dot connected'
          : 'jc-status-dot waiting'
        : 'jc-status-dot';
    }
    if (this._roleBadge) {
      this._roleBadge.textContent =
        state.role === 'host' ? 'HOST' : state.role === 'guest' ? 'GUEST' : 'Offline';
      this._roleBadge.className = connected ? 'jc-badge jc-badge-ok' : 'jc-badge';
    }
    if (this._syncBadge) {
      if (!connected) {
        this._syncBadge.textContent = 'Standalone';
        this._syncBadge.className = 'jc-badge';
      } else if (state.syncQuality) {
        const rttMs = (state.syncQuality.rttUs / 1000).toFixed(1);
        this._syncBadge.textContent = state.syncQuality.locked
          ? `Locked · ${rttMs} ms`
          : `Syncing · ${rttMs} ms`;
        this._syncBadge.className = state.syncQuality.locked ? 'jc-badge jc-badge-ok' : 'jc-badge';
      } else {
        this._syncBadge.textContent = state.role === 'host' ? 'Waiting for peers' : 'Connecting';
        this._syncBadge.className = 'jc-badge';
      }
    }

    if (this._hostBtn) this._hostBtn.hidden = connected;
    if (this._guestBtn) this._guestBtn.hidden = connected;
    if (this._disconnectBtn) this._disconnectBtn.hidden = !connected;

    if (this._latencySlider && this._latencyVal) {
      const clamped = clampAudioLatencyCompMs(state.audioLatencyCompMs);
      this._latencySlider.value = String(clamped);
      this._latencyVal.textContent = formatLatencyCompMs(clamped);
    }

    if (this._syncSection) {
      this._syncSection.hidden = !connected || !state.syncQuality;
      if (state.syncQuality) {
        if (this._syncRttEl) {
          this._syncRttEl.textContent = `${(state.syncQuality.rttUs / 1000).toFixed(1)} ms`;
        }
        if (this._syncJitterEl) {
          this._syncJitterEl.textContent = `${(state.syncQuality.jitterUs / 1000).toFixed(1)} ms`;
        }
        if (this._syncOffsetEl) {
          this._syncOffsetEl.textContent = `${(state.syncQuality.offsetUs / 1000).toFixed(1)} ms`;
        }
      }
    }

    if (this._signalingSection) {
      this._signalingSection.hidden = !connected;
      if (this._createInviteBtn) {
        this._createInviteBtn.hidden = state.role !== 'host';
      }
      if (this._payloadInLabel) {
        this._payloadInLabel.textContent =
          state.role === 'host'
            ? 'Paste Guest Answer (JA1:...)'
            : 'Paste Host Invite (JC1:...)';
      }
      if (this._submitPayloadBtn) {
        this._submitPayloadBtn.textContent =
          state.role === 'host' ? 'Complete Handshake' : 'Accept Invite';
      }
    }

    const activePayload = state.pendingInvite ?? state.pendingAnswer;
    if (this._qrPanel && this._qrBox && this._payloadOut) {
      this._qrPanel.hidden = !activePayload;
      if (activePayload) {
        if (activePayload.payload !== this._lastQrPayload) {
          this._lastQrPayload = activePayload.payload;
          this._payloadOut.value = activePayload.payload;
          if (activePayload.qrSvg.trimStart().startsWith('<svg')) {
            const parsed = new DOMParser().parseFromString(activePayload.qrSvg, 'image/svg+xml');
            const svgNode = parsed.documentElement;
            if (svgNode && svgNode.tagName.toLowerCase() === 'svg') {
              this._qrBox.replaceChildren(document.importNode(svgNode, true));
            }
          } else {
            this._qrBox.replaceChildren();
          }
        }
      } else {
        this._lastQrPayload = '';
        this._qrBox.replaceChildren();
        this._payloadOut.value = '';
      }
    }

    if (state.errorText !== this._lastControllerError) {
      this._lastControllerError = state.errorText;
      this.showError(state.errorText);
    }

    if (this._roomRoleSelect) {
      if (state.role === 'host' || state.role === 'guest') {
        this._roomRoleSelect.value = state.role;
        this._roomRoleSelect.disabled = true;
      } else {
        this._roomRoleSelect.disabled = false;
      }
    }

    this._renderParamControls(state);
    this._renderRoster(state);
    this._hydrateReturningPeers(state);
    this._renderMixerVisibility(state);

    const peerSig =
      state.role === 'idle'
        ? ''
        : `${state.role}|${state.audioRouting.enabled ? state.audioRouting.mixerPeerId : 'off'}|` +
          state.peers.map((p) => `${p.peerId}:${p.displayName}:${p.appType}:${p.permissions}`).join(',');
    if (peerSig && peerSig !== this._lastPeerSignature) {
      this._lastPeerSignature = peerSig;
      this.markSessionDirty();
    } else if (!peerSig) {
      this._lastPeerSignature = '';
    }

    this._renderRoomsList(false);
  }

  // -------------------------------------------------------------------------
  // Jam Sessions (Auto-Save + Hibernation, #81 / #84)
  // -------------------------------------------------------------------------

  private _getActiveRoom(): SavedJamRoom | null {
    const id = this.roomStore.getActiveRoomId();
    return id ? this.roomStore.getRoom(id) : null;
  }

  private _showRoomNotice(message: string | null): void {
    if (!this._roomNoticeBox) return;
    if (!message) {
      this._roomNoticeBox.hidden = true;
      this._roomNoticeBox.textContent = '';
    } else {
      this._roomNoticeBox.hidden = false;
      this._roomNoticeBox.textContent = message;
    }
  }

  private _updateAutosaveBadge(): void {
    if (!this._autoSavedBadge) return;
    const active = this._getActiveRoom();
    if (!active) {
      this._autoSavedBadge.hidden = true;
      return;
    }
    this._autoSavedBadge.hidden = false;
    if (this._dirtyWhilePlaying) {
      this._autoSavedBadge.textContent = 'Save on Stop';
      this._autoSavedBadge.className = 'jc-badge jc-badge-mixer';
    } else if (this._lastAutoSavedAt) {
      this._autoSavedBadge.textContent = `Auto-saved ${this._lastAutoSavedAt}`;
      this._autoSavedBadge.className = 'jc-badge jc-badge-ok';
    } else {
      this._autoSavedBadge.textContent = 'Auto-save';
      this._autoSavedBadge.className = 'jc-badge';
    }
  }

  setRoomNameInput(name: string): void {
    if (this._roomNameInput) {
      this._roomNameInput.value = name;
    }
  }

  /**
   * Ensures a Host Jam Session exists in `localStorage` when hosting starts.
   * Reuses the session currently being reopened (via `reopenSession`); otherwise
   * creates a fresh timestamped session (`"Jam Session YYYY-MM-DD HH:mm"`).
   */
  ensureHostSession(): SavedJamSession {
    const reopenId = this._reopeningSessionId;
    this._reopeningSessionId = null;
    if (reopenId) {
      const existing = this.roomStore.getRoom(reopenId);
      if (existing) {
        this.roomStore.setActiveRoomId(existing.id);
        this.setRoomNameInput(existing.name);
        this._renderRoomsList(true);
        return existing;
      }
    }
    const defaultName = formatDefaultSessionName();
    const typedName = this._roomNameInput?.value.trim() ?? '';
    const matchesExisting =
      typedName.length > 0 &&
      this.roomStore.listRooms().some((r) => r.name.toLowerCase() === typedName.toLowerCase());
    const name = typedName && !matchesExisting ? typedName : defaultName;
    return this.hibernateCurrentRoom(name, null, 'host');
  }

  /**
   * Adopts the Host's `(sessionId, sessionName)` on a Guest so all peers share
   * the same Jam Session identity locally without any central server.
   */
  adoptHostSessionMeta(sessionId: string, sessionName: string): SavedJamSession | null {
    const cleanId = sanitizeRoomText(sessionId, 80, '');
    if (!cleanId) return null;
    const cleanName = sanitizeRoomText(sessionName, 64, formatDefaultSessionName());

    const existing = this.roomStore.getRoom(cleanId);
    const saved = existing
      ? this.roomStore.saveRoom({
          ...existing,
          name: cleanName,
          updatedAt: new Date().toISOString(),
        })
      : this.hibernateCurrentRoom(cleanName, cleanId, 'guest', cleanId);

    this.roomStore.setActiveRoomId(saved.id);
    this.setRoomNameInput(saved.name);
    this._callbacks.onSessionMetaChanged?.(saved.id, saved.name);
    this._renderRoomsList(true);
    return saved;
  }

  /**
   * Marks the active Jam Session dirty for auto-saving.
   * Strictly defers `localStorage` writes while playing (flushes on Stop or `pagehide`).
   */
  markSessionDirty(): void {
    const activeId = this.roomStore.getActiveRoomId();
    if (!activeId) return;

    this._hasUnsavedChanges = true;
    if (this._callbacks.isPlaying?.()) {
      this._dirtyWhilePlaying = true;
      if (this._autoSaveTimer !== null) {
        clearTimeout(this._autoSaveTimer);
        this._autoSaveTimer = null;
      }
      this._updateAutosaveBadge();
      return;
    }

    if (this._autoSaveTimer !== null) {
      clearTimeout(this._autoSaveTimer);
    }
    this._autoSaveTimer = setTimeout(() => {
      this._autoSaveTimer = null;
      this.flushAutoSave();
    }, this._autoSaveDebounceMs);
  }

  /**
   * Notifies the Jam Session auto-save & automation recording engines of Play/Stop transitions.
   * Zero `localStorage` or IndexedDB writes occur while playing; dirty state and armed runs flush on Stop.
   */
  onPlaybackStateChanged(isPlaying: boolean): void {
    if (isPlaying) {
      if (this._autoSaveTimer !== null) {
        clearTimeout(this._autoSaveTimer);
        this._autoSaveTimer = null;
      }
      this._lastObservedBeat = 0;
      const snapshot = this._callbacks.captureAppSnapshot?.() ?? {
        appType: this._appType,
        bpm: this._callbacks.getCurrentBpm?.() ?? 120,
        swingPct: 0,
        state: {},
      };
      const initialMixer = this.controller.isLocalMixer ? this._captureCurrentMixerState() : undefined;
      const activeId = this.roomStore.getActiveRoomId() ?? 'pending';
      this.recorder.beginRun(
        {
          sessionId: activeId,
          userName: this.getDisplayName(),
          userId: this.roomStore.getLocalClientId(),
          appType: this._appType,
        },
        snapshot,
        initialMixer,
      );
      if (this.player.isLoaded) {
        this.player.startPlayback();
      }
      this._updateAutosaveBadge();
      return;
    }

    const durationBeats = Math.max(
      0,
      this._callbacks.getCurrentBeat?.() ?? 0,
      this._lastObservedBeat,
    );
    this.player.stopPlayback();

    if (this._recordArmed && this.recorder.isRecording) {
      let activeSession = this._getActiveRoom();
      if (!activeSession) {
        activeSession = this.hibernateCurrentRoom(formatDefaultSessionName(), null, 'host');
      }
      const finished = this.recorder.finishRun(durationBeats);
      if (finished) {
        finished.sessionId = activeSession.id;
        const summary = summarizeJamSessionRun(finished);
        const latestSession = this.roomStore.getRoom(activeSession.id) ?? activeSession;
        const nextRuns = [
          summary,
          ...(latestSession.runs ?? []).filter((r) => r.runId !== summary.runId),
        ].slice(0, 200);
        this.roomStore.saveRoom({
          ...latestSession,
          updatedAt: new Date().toISOString(),
          runs: nextRuns,
        });
        this.flushAutoSave(true);
        void this.runStore.saveRun(finished).catch((err) => {
          this.showError(`Failed to save recorded run: ${String(err)}`);
        });
        const truncNote = finished.truncated ? ' (capped)' : '';
        this._showRoomNotice(
          `Recorded run: ${finished.events.length} events · ${finished.durationBeats.toFixed(1)} beats${truncNote}.`,
        );
        this._renderRoomsList(true);
      }
    } else {
      this.recorder.discardRun();
      if (this._dirtyWhilePlaying || this._hasUnsavedChanges || this._autoSaveTimer !== null) {
        this.flushAutoSave(true);
      }
    }

    this._lastObservedBeat = 0;
    this._updateAutosaveBadge();
  }

  private _captureCurrentMixerState(): SavedMixerState {
    const existing = this._getActiveRoom()?.mixer;
    return mergeSavedMixerState(
      existing,
      this.mixer.getMasterState(),
      this.mixer.getChannelStates(),
      this.controller.getState().peers,
    );
  }

  async loadRunForReplay(runId: string): Promise<JamSessionRun | null> {
    this.showError(null);
    const run = await this.runStore.getRun(runId);
    if (!run) {
      this.showError('Recorded run not found in IndexedDB.');
      return null;
    }
    if (this._callbacks.restoreAppSnapshot) {
      await this._callbacks.restoreAppSnapshot(run.initialSnapshot);
    }
    if (run.initialMixer && this.controller.isLocalMixer) {
      const dummyRoom = this._getActiveRoom();
      if (dummyRoom) {
        this._applySavedMixerMasterAndLocal({ ...dummyRoom, mixer: run.initialMixer });
        this._rebuildMixerStrips(true);
      }
    }
    this.player.loadRun(run);
    this._loadedRunId = run.runId;
    this._showRoomNotice(
      `Loaded run (${run.events.length} events · ${run.durationBeats.toFixed(1)} beats). Press Play to replay.`,
    );
    this._renderRoomsList(true);
    return run;
  }

  clearLoadedRun(): void {
    this.player.loadRun(null);
    this._loadedRunId = null;
    this._showRoomNotice('Cleared loaded run. Normal playback resumed.');
    this._renderRoomsList(true);
  }

  async deleteRunFromSession(sessionId: string, runId: string): Promise<void> {
    await this.runStore.deleteRun(runId);
    const session = this.roomStore.getRoom(sessionId);
    if (session && session.runs) {
      const nextRuns = session.runs.filter((r) => r.runId !== runId);
      const updated: SavedJamRoom = { ...session, updatedAt: new Date().toISOString() };
      if (nextRuns.length > 0) updated.runs = nextRuns;
      else delete updated.runs;
      this.roomStore.saveRoom(updated);
    }
    if (this._loadedRunId === runId) {
      this.player.loadRun(null);
      this._loadedRunId = null;
    }
    this._showRoomNotice('Deleted recorded run.');
    this._renderRoomsList(true);
  }

  /**
   * Persists pending changes for the active Jam Session immediately (unless playing
   * and `force` is false).
   */
  flushAutoSave(force = false): SavedJamSession | null {
    if (this._autoSaveTimer !== null) {
      clearTimeout(this._autoSaveTimer);
      this._autoSaveTimer = null;
    }
    if (!force && this._callbacks.isPlaying?.()) {
      this._dirtyWhilePlaying = true;
      this._updateAutosaveBadge();
      return null;
    }
    const activeId = this.roomStore.getActiveRoomId();
    if (!activeId) {
      this._dirtyWhilePlaying = false;
      this._hasUnsavedChanges = false;
      return null;
    }
    const existing = this.roomStore.getRoom(activeId);
    if (!existing) {
      this._dirtyWhilePlaying = false;
      this._hasUnsavedChanges = false;
      return null;
    }
    const saved = this.hibernateCurrentRoom(existing.name, activeId);
    this._dirtyWhilePlaying = false;
    this._hasUnsavedChanges = false;
    const now = new Date();
    this._lastAutoSavedAt = `${String(now.getHours()).padStart(2, '0')}:${String(
      now.getMinutes(),
    ).padStart(2, '0')}`;
    this._updateAutosaveBadge();
    return saved;
  }

  hibernateCurrentRoom(
    nameOverride?: string,
    updateExistingId: string | null = null,
    roleOverride?: 'host' | 'guest',
    explicitId?: string,
  ): SavedJamRoom {
    const state = this.controller.getState();
    const existing = updateExistingId ? this.roomStore.getRoom(updateExistingId) : null;
    const nowIso = new Date().toISOString();
    const rawName = nameOverride ?? this._roomNameInput?.value ?? existing?.name ?? '';
    const name = sanitizeRoomText(rawName, 64, formatDefaultSessionName());

    const snapshot = this._callbacks.captureAppSnapshot?.() ?? {
      appType: this._appType,
      bpm: this._callbacks.getCurrentBpm?.() ?? 120,
      swingPct: 0,
      state: {},
    };

    const role: 'host' | 'guest' =
      state.role === 'host'
        ? 'host'
        : state.role === 'guest'
          ? 'guest'
          : (roleOverride ?? (this._roomRoleSelect?.value === 'guest' ? 'guest' : 'host'));

    const peers = mergeSavedPeers(
      existing?.peers ?? [],
      state.peers,
      state.assignedPeerId,
      state.audioRouting.enabled ? (state.audioRouting.mixerPeerId ?? null) : null,
      nowIso,
    );

    const mixer = this.controller.isLocalMixer
      ? mergeSavedMixerState(
          existing?.mixer,
          this.mixer.getMasterState(),
          this.mixer.getChannelStates(),
          state.peers,
        )
      : (existing?.mixer ?? createEmptyMixerState());

    const appSnapshots: Record<string, SavedAppSnapshot> = {
      ...(existing?.appSnapshots ?? {}),
      [this._appType]: snapshot,
    };

    const room: SavedJamRoom = {
      id: existing?.id ?? explicitId ?? createRoomId(),
      name,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      role,
      localDisplayName: this.getDisplayName(),
      localClientId: this.roomStore.getLocalClientId(),
      appType: this._appType,
      bpm: snapshot.bpm,
      audioLatencyCompMs: clampAudioLatencyCompMs(state.audioLatencyCompMs),
      mixerAssignedToLocal:
        state.role !== 'idle'
          ? this.controller.isLocalMixer
          : (existing?.mixerAssignedToLocal ?? false),
      peers,
      mixer,
      appSnapshots,
      ...(existing?.runs ? { runs: existing.runs } : {}),
    };

    const saved = this.roomStore.saveRoom(room);
    this.roomStore.setActiveRoomId(saved.id);
    if (this._roomNameInput) this._roomNameInput.value = saved.name;
    this._renderRoomsList(true);
    return saved;
  }

  saveCurrentSession(
    nameOverride?: string,
    updateExistingId: string | null = null,
    roleOverride?: 'host' | 'guest',
  ): SavedJamSession {
    return this.hibernateCurrentRoom(nameOverride, updateExistingId, roleOverride);
  }

  async loadRoomState(
    roomId: string,
    options?: { preserveLocalDisplayName?: boolean },
  ): Promise<SavedJamRoom | null> {
    const room = this.roomStore.getRoom(roomId);
    if (!room) {
      this.showError('Jam Session not found.');
      return null;
    }

    this.roomStore.setActiveRoomId(room.id);
    this._hydratedPeerIds.clear();
    this._appliedMixerMasterRoomId = null;

    const isSameDevice = room.localClientId === this.roomStore.getLocalClientId();
    if (
      !options?.preserveLocalDisplayName &&
      isSameDevice &&
      this._displayNameInput &&
      room.localDisplayName
    ) {
      this._displayNameInput.value = room.localDisplayName;
      this._callbacks.onDisplayNameChanged(room.localDisplayName);
    }
    if (this._roomNameInput) {
      this._roomNameInput.value = room.name;
    }
    if (this._roomRoleSelect && this.controller.getState().role === 'idle') {
      this._roomRoleSelect.value = room.role;
    }

    this._callbacks.onLatencyCompChanged(clampAudioLatencyCompMs(room.audioLatencyCompMs));

    const snapshot = room.appSnapshots[this._appType];
    if (snapshot && this._callbacks.restoreAppSnapshot) {
      await this._callbacks.restoreAppSnapshot(snapshot);
    }

    if (this.controller.isLocalMixer) {
      this._applySavedMixerMasterAndLocal(room);
      this._rebuildMixerStrips(true);
    }

    this._hasUnsavedChanges = false;
    this._dirtyWhilePlaying = false;
    this._renderRoomsList(true);
    this._updateAutosaveBadge();
    this._showRoomNotice(
      `Loaded Jam Session "${room.name}"${snapshot ? '' : ' (settings & peers only)'}.`,
    );
    return room;
  }

  loadSessionState(
    sessionId: string,
    options?: { preserveLocalDisplayName?: boolean },
  ): Promise<SavedJamSession | null> {
    return this.loadRoomState(sessionId, options);
  }

  async reopenRoom(roomId: string, roleOverride?: 'host' | 'guest'): Promise<SavedJamRoom | null> {
    this.showError(null);
    const existing = this.roomStore.getRoom(roomId);
    if (!existing) {
      this.showError('Jam Session not found.');
      return null;
    }
    const effectiveRole = roleOverride ?? existing.role;
    const room = await this.loadRoomState(roomId, {
      preserveLocalDisplayName: Boolean(roleOverride && roleOverride !== existing.role),
    });
    if (!room) return null;

    const state = this.controller.getState();
    if (state.role === 'idle') {
      if (effectiveRole === 'host') {
        this._reopeningSessionId = room.id;
        this._pendingReopenAssignLocalMixer = roleOverride === undefined && room.mixerAssignedToLocal;
        await this._callbacks.onStartHost(this.getDisplayName());
      } else {
        this._reopeningSessionId = null;
        this._pendingReopenAssignLocalMixer = false;
        await this._callbacks.onStartGuest(this.getDisplayName());
      }
      this._showRoomNotice(
        effectiveRole === 'host'
          ? `Reopened "${room.name}" as Host. Share the fresh JC1 invite — returning peers restore automatically.`
          : `Rejoined "${room.name}" as Guest. Scan or paste the Host's fresh JC1 invite.`,
      );
    }
    return room;
  }

  reopenSession(sessionId: string, roleOverride?: 'host' | 'guest'): Promise<SavedJamSession | null> {
    return this.reopenRoom(sessionId, roleOverride);
  }

  exportSelectedRooms(): number {
    const ids = Array.from(this._selectedRoomIds);
    if (ids.length === 0) {
      this.showError('Select at least one Jam Session to export.');
      return 0;
    }
    return this._downloadExportBundle(ids);
  }

  async exportSelectedRoomsWithRuns(): Promise<number> {
    const ids = Array.from(this._selectedRoomIds);
    if (ids.length === 0) {
      this.showError('Select at least one Jam Session to export.');
      return 0;
    }
    const runs = await this.runStore.exportRunsForSessions(ids);
    return this._downloadExportBundle(ids, runs);
  }

  exportAllRooms(): number {
    const all = this.roomStore.listRooms();
    if (all.length === 0) {
      this.showError('No saved Jam Sessions to export.');
      return 0;
    }
    return this._downloadExportBundle(undefined);
  }

  async exportAllRoomsWithRuns(): Promise<number> {
    const all = this.roomStore.listRooms();
    if (all.length === 0) {
      this.showError('No saved Jam Sessions to export.');
      return 0;
    }
    const runs = await this.runStore.exportRunsForSessions(all.map((s) => s.id));
    return this._downloadExportBundle(undefined, runs);
  }

  private _downloadExportBundle(roomIds?: ReadonlyArray<string>, runs?: unknown[]): number {
    const bundle = this.roomStore.exportSessions(roomIds, runs);
    if (bundle.sessions.length === 0) {
      this.showError('No matching Jam Sessions to export.');
      return 0;
    }
    const json = JSON.stringify(bundle, null, 2);
    const filename = buildSessionsExportFilename(bundle.sessions);
    if (
      this._doc &&
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = this._doc.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors.
        }
      }, 1000);
    }
    return bundle.sessions.length;
  }

  importRoomsFromText(jsonText: string): number {
    this.showError(null);
    try {
      const result = this.roomStore.importBundleJson(jsonText, MAX_IMPORT_BUNDLE_BYTES);
      const parts = [
        `Imported ${result.imported.length} Jam ${result.imported.length === 1 ? 'Session' : 'Sessions'}`,
        `(${result.created} new, ${result.updated} updated${result.skipped > 0 ? `, ${result.skipped} skipped` : ''}).`,
      ];
      this._showRoomNotice(parts.join(' '));
      this._renderRoomsList(true);
      return result.imported.length;
    } catch (err) {
      this.showError(String(err));
      return 0;
    }
  }

  async importRoomsFromTextAsync(jsonText: string): Promise<number> {
    this.showError(null);
    try {
      const result = this.roomStore.importBundleJson(jsonText, MAX_IMPORT_BUNDLE_WITH_RUNS_BYTES);
      let importedRuns = 0;
      if (result.rawRuns && result.rawRuns.length > 0) {
        const runRes = await this.runStore.importRuns(result.rawRuns);
        importedRuns = runRes.imported.length;
        for (const run of runRes.imported) {
          const session = this.roomStore.getRoom(run.sessionId);
          if (!session) continue;
          const summary = summarizeJamSessionRun(run);
          const nextRuns = [
            summary,
            ...(session.runs ?? []).filter((r) => r.runId !== summary.runId),
          ].slice(0, 200);
          this.roomStore.saveRoom({ ...session, runs: nextRuns });
        }
      }
      const runNote = importedRuns > 0 ? `, ${importedRuns} runs` : '';
      const parts = [
        `Imported ${result.imported.length} Jam ${result.imported.length === 1 ? 'Session' : 'Sessions'}`,
        `(${result.created} new, ${result.updated} updated${runNote}${result.skipped > 0 ? `, ${result.skipped} skipped` : ''}).`,
      ];
      this._showRoomNotice(parts.join(' '));
      this._renderRoomsList(true);
      return result.imported.length;
    } catch (err) {
      this.showError(String(err));
      return 0;
    }
  }

  private _hydrateReturningPeers(state: ModalViewState): void {
    if (state.role === 'idle') {
      this._hydratedPeerIds.clear();
      this._pendingReopenAssignLocalMixer = false;
      return;
    }

    if (
      state.role === 'host' &&
      state.connected &&
      this._pendingReopenAssignLocalMixer &&
      state.assignedPeerId !== null
    ) {
      this._pendingReopenAssignLocalMixer = false;
      if (state.audioRouting.mixerPeerId !== state.assignedPeerId) {
        this._callbacks.onAssignMixer(state.assignedPeerId);
      }
    }

    const activePeerIds = new Set(state.peers.map((p) => p.peerId));
    for (const id of Array.from(this._hydratedPeerIds)) {
      if (!activePeerIds.has(id)) {
        this._hydratedPeerIds.delete(id);
      }
    }

    if (state.role !== 'host') return;
    const activeRoom = this._getActiveRoom();
    if (!activeRoom) return;

    for (const peer of state.peers) {
      if (peer.peerId === state.assignedPeerId) continue;
      if (this._hydratedPeerIds.has(peer.peerId)) continue;
      this._hydratedPeerIds.add(peer.peerId);

      const saved = findSavedPeer(activeRoom, peer);
      if (!saved) continue;

      if (peer.permissions !== saved.permissions) {
        this.controller.setPeerPermissions(peer.peerId, saved.permissions);
      }
      if (saved.isMixer && state.audioRouting.mixerPeerId !== peer.peerId) {
        this._callbacks.onAssignMixer(peer.peerId);
      }
    }
  }

  private _applySavedMixerMasterAndLocal(room: SavedJamRoom): void {
    this.mixer.setMasterFader(room.mixer.masterFaderNorm);
    this.mixer.setMasterMute(room.mixer.masterMuted);
    if (this._mixerMasterFader) {
      this._mixerMasterFader.value = String(room.mixer.masterFaderNorm);
    }
    this._mixerMasterMuteBtn?.classList.toggle('active-mute', room.mixer.masterMuted);
    if (this._mixerMasterDb) {
      this._mixerMasterDb.textContent = this.mixer.getMasterState().dbText;
    }
    if (room.mixer.localChannel) {
      this.mixer.setChannelFader('local', room.mixer.localChannel.faderNorm);
      this.mixer.setChannelDelayMs('local', room.mixer.localChannel.delayMs);
      this.mixer.setChannelMute('local', room.mixer.localChannel.muted);
      this.mixer.setChannelSolo('local', room.mixer.localChannel.solo);
    }
    this._appliedMixerMasterRoomId = room.id;
  }

  private _renderRoomsList(force: boolean): void {
    if (!this._roomsListEl || !this._doc) return;
    const rooms = this.roomStore.listRooms();
    const activeId = this.roomStore.getActiveRoomId();

    const validIds = new Set(rooms.map((r) => r.id));
    for (const id of Array.from(this._selectedRoomIds)) {
      if (!validIds.has(id)) this._selectedRoomIds.delete(id);
    }

    const signature =
      `${activeId ?? ''}|${this._editingRoomId ?? ''}|${this._loadedRunId ?? ''}|` +
      `${Array.from(this._selectedRoomIds).sort().join(',')}|` +
      rooms
        .map(
          (r) =>
            `${r.id}:${r.name}:${r.localDisplayName}:${r.role}:${r.localClientId}:${r.updatedAt}:${r.bpm}:${r.peers.map((p) => p.displayName).join('/')}:${r.runs?.length ?? 0}`,
        )
        .join(';');
    if (!force && signature === this._lastRoomsSignature) return;
    this._lastRoomsSignature = signature;

    const localClientId = this.roomStore.getLocalClientId();

    const activeRoom = activeId ? rooms.find((r) => r.id === activeId) : undefined;
    if (this._activeRoomBadge) {
      this._activeRoomBadge.hidden = !activeRoom;
      this._activeRoomBadge.textContent = activeRoom ? `Active: ${activeRoom.name}` : 'None';
    }
    if (this._updateRoomBtn) {
      this._updateRoomBtn.hidden = !activeRoom;
    }
    this._updateAutosaveBadge();
    if (this._exportSelectedBtn) {
      this._exportSelectedBtn.disabled = this._selectedRoomIds.size === 0;
    }
    if (this._exportAllBtn) {
      this._exportAllBtn.disabled = rooms.length === 0;
    }
    if (this._roomsSelectAll) {
      this._roomsSelectAll.disabled = rooms.length === 0;
      this._roomsSelectAll.checked =
        rooms.length > 0 && rooms.every((r) => this._selectedRoomIds.has(r.id));
    }

    const doc = this._doc;
    if (rooms.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'jc-rooms-empty';
      empty.textContent =
        'No Jam Sessions yet. Start hosting to auto-create a session, or click Save Copy.';
      this._roomsListEl.replaceChildren(empty);
      return;
    }

    const rows: HTMLElement[] = [];
    for (const room of rooms) {
      const isActive = room.id === activeId;
      const row = doc.createElement('div');
      row.className = isActive ? 'jc-room-row active' : 'jc-room-row';
      row.dataset.jcRoomRow = room.id;

      if (this._editingRoomId === room.id) {
        const renameRow = doc.createElement('div');
        renameRow.className = 'jc-room-rename-row';
        const input = doc.createElement('input');
        input.type = 'text';
        input.className = 'jc-input';
        input.maxLength = 64;
        input.value = room.name;
        input.dataset.jcRoomRenameInput = room.id;
        const saveBtn = doc.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'jc-btn jc-btn-primary';
        saveBtn.textContent = 'Save';
        saveBtn.addEventListener('click', () => {
          const updated = this.roomStore.renameRoom(room.id, input.value);
          this._editingRoomId = null;
          if (updated) {
            if (isActive) {
              this.setRoomNameInput(updated.name);
              if (this.controller.getState().role === 'host') {
                this.controller.setSessionMeta(updated.id, updated.name);
              }
            }
            this._showRoomNotice(`Renamed Jam Session to "${updated.name}".`);
          }
          this._renderRoomsList(true);
        });
        const cancelBtn = doc.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'jc-btn jc-btn-secondary';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
          this._editingRoomId = null;
          this._renderRoomsList(true);
        });
        renameRow.append(input, saveBtn, cancelBtn);
        row.appendChild(renameRow);
        rows.push(row);
        continue;
      }

      const main = doc.createElement('div');
      main.className = 'jc-room-main';

      const cb = doc.createElement('input');
      cb.type = 'checkbox';
      cb.checked = this._selectedRoomIds.has(room.id);
      cb.dataset.jcRoomSelect = room.id;
      cb.setAttribute('aria-label', `Select ${room.name}`);
      cb.addEventListener('change', () => {
        if (cb.checked) this._selectedRoomIds.add(room.id);
        else this._selectedRoomIds.delete(room.id);
        this._renderRoomsList(true);
      });

      const info = doc.createElement('div');
      info.className = 'jc-room-info';

      const titleRow = doc.createElement('div');
      titleRow.className = 'jc-room-title-row';
      const nameEl = doc.createElement('span');
      nameEl.className = 'jc-room-name';
      nameEl.textContent = formatSessionListTitle(room);
      const roleBadge = doc.createElement('span');
      roleBadge.className = room.role === 'host' ? 'jc-badge jc-badge-ok' : 'jc-badge';
      roleBadge.textContent = room.role.toUpperCase();
      titleRow.append(nameEl, roleBadge);
      if (room.localClientId !== localClientId) {
        const importedTag = doc.createElement('span');
        importedTag.className = 'jc-badge';
        importedTag.textContent = 'Imported';
        titleRow.appendChild(importedTag);
      }
      if (isActive) {
        const activeTag = doc.createElement('span');
        activeTag.className = 'jc-badge jc-badge-mixer';
        activeTag.textContent = 'Active';
        titleRow.appendChild(activeTag);
      }

      const apps = Object.keys(room.appSnapshots);
      const appsText = apps.length > 0 ? apps.join(', ') : room.appType;
      const runCount = room.runs?.length ?? 0;
      const runPart = runCount > 0 ? ` · ${runCount} ${runCount === 1 ? 'run' : 'runs'}` : '';
      const metaEl = doc.createElement('div');
      metaEl.className = 'jc-room-meta';
      metaEl.textContent = `${room.bpm} BPM · ${appsText}${runPart} · ${room.updatedAt.slice(0, 10)}`;

      info.append(titleRow, metaEl);
      main.append(cb, info);

      const actions = doc.createElement('div');
      actions.className = 'jc-room-actions';

      const reopenBtn = doc.createElement('button');
      reopenBtn.type = 'button';
      reopenBtn.className = 'jc-btn jc-btn-primary';
      reopenBtn.textContent = room.role === 'host' ? 'Reopen as Host' : 'Rejoin as Guest';
      reopenBtn.dataset.jcRoomReopen = room.id;
      reopenBtn.addEventListener('click', () => void this.reopenRoom(room.id));

      const altRole: 'host' | 'guest' = room.role === 'host' ? 'guest' : 'host';
      const reopenAltBtn = doc.createElement('button');
      reopenAltBtn.type = 'button';
      reopenAltBtn.className = 'jc-btn jc-btn-secondary';
      reopenAltBtn.textContent = room.role === 'host' ? 'Join as Guest' : 'Host Instead';
      reopenAltBtn.dataset.jcRoomReopenAlt = room.id;
      reopenAltBtn.addEventListener('click', () => void this.reopenRoom(room.id, altRole));

      const loadBtn = doc.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'jc-btn jc-btn-secondary';
      loadBtn.textContent = 'Load';
      loadBtn.dataset.jcRoomLoad = room.id;
      loadBtn.addEventListener('click', () => {
        this.showError(null);
        void this.loadRoomState(room.id);
      });

      const renameBtn = doc.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'jc-btn jc-btn-secondary';
      renameBtn.textContent = 'Rename';
      renameBtn.dataset.jcRoomRename = room.id;
      renameBtn.addEventListener('click', () => {
        this._editingRoomId = room.id;
        this._renderRoomsList(true);
      });

      const deleteBtn = doc.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'jc-btn jc-btn-danger';
      deleteBtn.textContent = 'Delete';
      deleteBtn.dataset.jcRoomDelete = room.id;
      deleteBtn.addEventListener('click', () => {
        this.roomStore.deleteRoom(room.id);
        void this.runStore.deleteRunsForSession(room.id);
        this._selectedRoomIds.delete(room.id);
        if (this._editingRoomId === room.id) this._editingRoomId = null;
        if (room.runs?.some((r) => r.runId === this._loadedRunId)) {
          this.player.loadRun(null);
          this._loadedRunId = null;
        }
        this._showRoomNotice(`Deleted Jam Session "${room.name}".`);
        this._renderRoomsList(true);
      });

      actions.append(reopenBtn, reopenAltBtn, loadBtn, renameBtn, deleteBtn);
      row.append(main, actions);

      if (room.runs && room.runs.length > 0) {
        const runsList = doc.createElement('div');
        runsList.className = 'jc-runs-list';
        runsList.dataset.jcRunsList = room.id;
        for (const summary of room.runs) {
          const isLoaded = this._loadedRunId === summary.runId;
          const runRow = doc.createElement('div');
          runRow.className = isLoaded ? 'jc-run-row loaded' : 'jc-run-row';
          runRow.dataset.jcRunRow = summary.runId;

          const timeLabel = summary.startedAt.length >= 16 ? summary.startedAt.slice(11, 16) : '';
          const meta = doc.createElement('span');
          meta.className = 'jc-run-meta';
          meta.textContent = `Take${timeLabel ? ` ${timeLabel}` : ''} · ${summary.userName} · ${summary.durationBeats.toFixed(1)} beats · ${summary.eventCount} ev`;

          const rActions = doc.createElement('div');
          rActions.className = 'jc-run-actions';

          const loadRunBtn = doc.createElement('button');
          loadRunBtn.type = 'button';
          loadRunBtn.className = isLoaded ? 'jc-btn jc-btn-primary' : 'jc-btn jc-btn-secondary';
          loadRunBtn.textContent = isLoaded ? 'Loaded' : 'Load Run';
          loadRunBtn.dataset.jcRunLoad = summary.runId;
          loadRunBtn.addEventListener('click', () => {
            if (isLoaded) {
              this.clearLoadedRun();
            } else {
              void this.loadRunForReplay(summary.runId);
            }
          });
          rActions.appendChild(loadRunBtn);

          if (isLoaded) {
            const clearBtn = doc.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'jc-btn jc-btn-secondary';
            clearBtn.textContent = 'Clear Run';
            clearBtn.dataset.jcRunClear = summary.runId;
            clearBtn.addEventListener('click', () => this.clearLoadedRun());
            rActions.appendChild(clearBtn);
          }

          const delRunBtn = doc.createElement('button');
          delRunBtn.type = 'button';
          delRunBtn.className = 'jc-btn jc-btn-danger';
          delRunBtn.textContent = 'Delete Run';
          delRunBtn.dataset.jcRunDelete = summary.runId;
          delRunBtn.addEventListener('click', () => {
            void this.deleteRunFromSession(room.id, summary.runId);
          });
          rActions.appendChild(delRunBtn);

          runRow.append(meta, rActions);
          runsList.appendChild(runRow);
        }
        row.appendChild(runsList);
      }

      rows.push(row);
    }

    this._roomsListEl.replaceChildren(...rows);
  }

  private _renderParamControls(state: ModalViewState): void {
    if (!this._paramSection || !this._paramList) return;
    const doc = this._doc ?? document;
    const pc = state.paramControl;
    const total =
      pc.incomingRequests.length +
      pc.outgoingPending.length +
      pc.activeGrantsAsTarget.length +
      pc.activeGrantsAsRequester.length;
    if (state.role === 'idle' || total === 0) {
      this._paramSection.hidden = true;
      this._paramList.replaceChildren();
      return;
    }

    this._paramSection.hidden = false;
    const rows: HTMLElement[] = [];
    const peerLabel = (id: number): string => {
      const p = state.peers.find((x) => x.peerId === id);
      return p ? `${p.displayName} [${p.appType}]` : `Peer #${id}`;
    };

    for (const requesterId of pc.incomingRequests) {
      const row = doc.createElement('div');
      row.className = 'jc-param-row';
      const txt = doc.createElement('span');
      txt.textContent = `${peerLabel(requesterId)} wants to control your parameters`;
      const actions = doc.createElement('div');
      actions.className = 'jc-peer-actions';
      const accept = doc.createElement('button');
      accept.type = 'button';
      accept.className = 'jc-btn jc-btn-primary';
      accept.textContent = 'Accept';
      accept.addEventListener('click', () =>
        this._callbacks.onRespondParamControl(requesterId, true),
      );
      const decline = doc.createElement('button');
      decline.type = 'button';
      decline.className = 'jc-btn jc-btn-danger';
      decline.textContent = 'Decline';
      decline.addEventListener('click', () =>
        this._callbacks.onRespondParamControl(requesterId, false),
      );
      actions.append(accept, decline);
      row.append(txt, actions);
      rows.push(row);
    }

    for (const targetId of pc.outgoingPending) {
      const row = doc.createElement('div');
      row.className = 'jc-param-row';
      const txt = doc.createElement('span');
      txt.textContent = `Awaiting approval from ${peerLabel(targetId)}...`;
      const cancel = doc.createElement('button');
      cancel.type = 'button';
      cancel.className = 'jc-btn jc-btn-secondary';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => this._callbacks.onRevokeParamControl(targetId));
      row.append(txt, cancel);
      rows.push(row);
    }

    for (const requesterId of pc.activeGrantsAsTarget) {
      const row = doc.createElement('div');
      row.className = 'jc-param-row';
      const txt = doc.createElement('span');
      txt.textContent = `${peerLabel(requesterId)} can control your parameters`;
      const revoke = doc.createElement('button');
      revoke.type = 'button';
      revoke.className = 'jc-btn jc-btn-danger';
      revoke.textContent = 'Revoke';
      revoke.addEventListener('click', () => this._callbacks.onRevokeParamControl(requesterId));
      row.append(txt, revoke);
      rows.push(row);
    }

    for (const targetId of pc.activeGrantsAsRequester) {
      const row = doc.createElement('div');
      row.className = 'jc-param-row';
      const txt = doc.createElement('span');
      txt.textContent = `Controlling ${peerLabel(targetId)}`;
      const release = doc.createElement('button');
      release.type = 'button';
      release.className = 'jc-btn jc-btn-secondary';
      release.textContent = 'Release';
      release.addEventListener('click', () => this._callbacks.onRevokeParamControl(targetId));
      row.append(txt, release);
      rows.push(row);
    }

    this._paramList.replaceChildren(...rows);
  }

  private _renderRoster(state: ModalViewState): void {
    if (!this._rosterSection || !this._rosterContainer || !this._peerCountBadge) return;
    if (state.role === 'idle') {
      this._rosterSection.hidden = true;
      this._rosterContainer.replaceChildren();
      return;
    }

    this._rosterSection.hidden = false;
    this._peerCountBadge.textContent = `${state.peers.length} ${state.peers.length === 1 ? 'peer' : 'peers'}`;

    const doc = this._doc ?? document;
    renderPeerRosterSafe(
      doc,
      this._rosterContainer,
      state.peers,
      state.role === 'host',
      (peerId, flag, checked) => this.controller.togglePeerPermission(peerId, flag, checked),
      (peerId) => this.controller.kickPeer(peerId),
      {
        audioRouting: state.audioRouting,
        localPeerId: state.assignedPeerId,
        onAssignMixer: (mixerPeerId) => this._callbacks.onAssignMixer(mixerPeerId),
      },
    );

    // Append Request/Revoke Control buttons for same-app remote peers
    const peerRows = this._rosterContainer.querySelectorAll?.<HTMLElement>('.jc-peer-row') ?? [];
    state.peers.forEach((peer: PeerInfo, idx: number) => {
      if (peer.peerId === state.assignedPeerId || peer.appType !== this._appType) return;
      const row = peerRows[idx];
      const actions = row?.querySelector?.('.jc-peer-actions');
      if (!actions) return;

      const btn = doc.createElement('button');
      btn.type = 'button';
      const isGranted = state.paramControl.activeGrantsAsRequester.includes(peer.peerId);
      const isPending = state.paramControl.outgoingPending.includes(peer.peerId);
      if (isGranted) {
        btn.className = 'jc-btn jc-btn-danger';
        btn.textContent = 'Revoke Control';
        btn.addEventListener('click', () => this._callbacks.onRevokeParamControl(peer.peerId));
      } else if (isPending) {
        btn.className = 'jc-btn jc-btn-secondary';
        btn.textContent = 'Cancel Request';
        btn.addEventListener('click', () => this._callbacks.onRevokeParamControl(peer.peerId));
      } else {
        btn.className = 'jc-btn jc-btn-secondary';
        btn.textContent = 'Request Control';
        const target: TargetPeer = peer.peerId === 0 ? 'host' : { peer: peer.peerId };
        btn.addEventListener('click', () => this._callbacks.onRequestParamControl(target));
      }
      actions.appendChild(btn);
    });
  }

  private _syncLocalMixerStrip(): void {
    this._ensureMixerContext();
    const src = this._callbacks.getAudioMixerSource();
    if (!src) return;
    if (!this._localMixerAttached) {
      this.mixer.setLocalSource(src.sourceNode, { label: src.label });
      this._localMixerAttached = true;
    }
    const activeRoom = this._getActiveRoom();
    if (activeRoom && this._appliedMixerMasterRoomId !== activeRoom.id) {
      this._applySavedMixerMasterAndLocal(activeRoom);
    }
  }

  private _renderMixerVisibility(state: ModalViewState): void {
    if (!this._mixerSection) return;
    const active = state.role !== 'idle' && this.controller.isLocalMixer;
    this._mixerSection.hidden = !active;
    if (!active) {
      this._stopMixerLoop();
      return;
    }
    this._syncLocalMixerStrip();
    this._rebuildMixerStrips(false);
    this._startMixerLoop();
  }

  private _rebuildMixerStrips(force: boolean): void {
    if (!this._mixerStripsContainer) return;
    const channels = this.mixer.getChannelStates();
    const signature = channels.map((c) => `${c.id}:${c.label}:${c.muted}:${c.solo}`).join('|');
    if (!force && signature === this._lastMixerSignature) {
      return;
    }
    this._lastMixerSignature = signature;
    this._stripRefs.clear();

    const els: HTMLElement[] = [];
    for (const ch of channels) {
      const strip = document.createElement('div');
      strip.className = 'jc-mixer-strip';
      strip.dataset.channelId = ch.id;

      const label = document.createElement('div');
      label.className = 'jc-mixer-label';
      label.textContent = ch.label;

      const dbEl = document.createElement('div');
      dbEl.className = 'jc-mixer-db';
      dbEl.textContent = ch.dbText;

      const btns = document.createElement('div');
      btns.className = 'jc-mixer-btns';
      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = ch.muted ? 'jc-mixer-mini-btn active-mute' : 'jc-mixer-mini-btn';
      muteBtn.title = 'Mute Channel';
      muteBtn.textContent = 'M';
      muteBtn.addEventListener('click', () => {
        const current = this.mixer.getChannelStates().find((x) => x.id === ch.id);
        const nextMuted = !current?.muted;
        this.mixer.setChannelMute(ch.id, nextMuted);
        this._recordMixerEvent(this._mixerChannelAutomationKey(ch.id), 'mute', nextMuted);
        this._rebuildMixerStrips(true);
      });
      const soloBtn = document.createElement('button');
      soloBtn.type = 'button';
      soloBtn.className = ch.solo ? 'jc-mixer-mini-btn active-solo' : 'jc-mixer-mini-btn';
      soloBtn.title = 'Solo Channel';
      soloBtn.textContent = 'S';
      soloBtn.addEventListener('click', () => {
        const current = this.mixer.getChannelStates().find((x) => x.id === ch.id);
        const nextSolo = !current?.solo;
        this.mixer.setChannelSolo(ch.id, nextSolo);
        this._recordMixerEvent(this._mixerChannelAutomationKey(ch.id), 'solo', nextSolo);
        this._rebuildMixerStrips(true);
      });
      btns.append(muteBtn, soloBtn);

      const body = document.createElement('div');
      body.className = 'jc-mixer-body';
      const faderEl = document.createElement('input');
      faderEl.type = 'range';
      faderEl.className = 'jc-mixer-fader';
      faderEl.min = '0';
      faderEl.max = '1';
      faderEl.step = '0.01';
      faderEl.value = String(ch.faderNorm);
      faderEl.setAttribute('aria-label', `${ch.label} Volume`);
      faderEl.addEventListener('input', () => {
        const val = Number(faderEl.value);
        this.mixer.setChannelFader(ch.id, val);
        const next = this.mixer.getChannelStates().find((x) => x.id === ch.id);
        if (next) dbEl.textContent = next.dbText;
        this._recordMixerEvent(this._mixerChannelAutomationKey(ch.id), 'fader', val);
      });

      const vuBox = document.createElement('div');
      vuBox.className = 'jc-mixer-vu';
      vuBox.dataset.rmsNorm = '0';
      const vuSegs: HTMLElement[] = [];
      for (let i = 0; i < VU_SEGMENT_COUNT; i++) {
        const seg = document.createElement('div');
        seg.className = 'jc-vu-seg';
        vuBox.appendChild(seg);
        vuSegs.push(seg);
      }
      body.append(faderEl, vuBox);

      // Per-channel track delay (#62: 0..500 ms)
      const delayBox = document.createElement('div');
      delayBox.className = 'jc-mixer-delay-box';
      const delayHeader = document.createElement('div');
      delayHeader.className = 'jc-mixer-delay-header';
      const delayTitle = document.createElement('span');
      delayTitle.textContent = 'Delay';
      const delayResetBtn = document.createElement('button');
      delayResetBtn.type = 'button';
      delayResetBtn.className = 'jc-mixer-delay-reset';
      delayResetBtn.dataset.channelId = ch.id;
      delayResetBtn.title = 'Click to reset track delay to 0 ms';
      delayResetBtn.textContent = formatDelayMs(ch.delayMs);
      delayHeader.append(delayTitle, delayResetBtn);

      const delaySliderEl = document.createElement('input');
      delaySliderEl.type = 'range';
      delaySliderEl.className = 'jc-mixer-delay-slider';
      delaySliderEl.dataset.channelId = ch.id;
      delaySliderEl.min = String(MIN_CHANNEL_DELAY_MS);
      delaySliderEl.max = String(MAX_CHANNEL_DELAY_MS);
      delaySliderEl.step = '1';
      delaySliderEl.value = String(ch.delayMs);
      delaySliderEl.setAttribute('aria-label', `${ch.label} Track Delay (ms)`);

      delaySliderEl.addEventListener('input', () => {
        const applied = this.mixer.setChannelDelayMs(ch.id, Number(delaySliderEl.value));
        delayResetBtn.textContent = formatDelayMs(applied);
        this._recordMixerEvent(this._mixerChannelAutomationKey(ch.id), 'delay', applied);
      });
      delayResetBtn.addEventListener('click', () => {
        const applied = this.mixer.setChannelDelayMs(ch.id, 0);
        delaySliderEl.value = String(applied);
        delayResetBtn.textContent = formatDelayMs(applied);
        this._recordMixerEvent(this._mixerChannelAutomationKey(ch.id), 'delay', applied);
      });
      delayBox.append(delayHeader, delaySliderEl);

      strip.append(label, dbEl, btns, body, delayBox);
      els.push(strip);
      this._stripRefs.set(ch.id, {
        dbEl,
        muteBtn,
        soloBtn,
        faderEl,
        vuBox,
        vuSegs,
        delayResetBtn,
        delaySliderEl,
      });
    }

    this._mixerStripsContainer.replaceChildren(...els);
  }

  private _startMixerLoop(): void {
    if (this._mixerMeterRaf !== null || typeof requestAnimationFrame !== 'function') return;
    const step = () => {
      this._updateMixerMeters();
      this._mixerMeterRaf = requestAnimationFrame(step);
    };
    this._mixerMeterRaf = requestAnimationFrame(step);
  }

  private _stopMixerLoop(): void {
    if (this._mixerMeterRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._mixerMeterRaf);
      this._mixerMeterRaf = null;
    }
  }

  private _updateMixerMeters(): void {
    const snapshot = this.mixer.sampleMeters();
    const masterSegs = vuSegmentState(
      snapshot.master.rmsNorm,
      snapshot.master.peakHoldNorm,
      this._mixerMasterVuSegs.length,
    );
    for (let i = 0; i < masterSegs.length; i++) {
      const st = masterSegs[i];
      this._mixerMasterVuSegs[i].className = `jc-vu-seg ${st.zone}${st.lit ? ' on' : ''}${st.peakHold ? ' peak' : ''}`;
    }

    for (const ch of snapshot.channels) {
      const ref = this._stripRefs.get(ch.id);
      if (!ref) continue;
      ref.vuBox.dataset.rmsNorm = ch.rmsNorm.toFixed(3);
      const segs = vuSegmentState(ch.rmsNorm, ch.peakHoldNorm, ref.vuSegs.length);
      for (let i = 0; i < segs.length; i++) {
        const st = segs[i];
        ref.vuSegs[i].className = `jc-vu-seg ${st.zone}${st.lit ? ' on' : ''}${st.peakHold ? ' peak' : ''}`;
      }
    }
  }
}
