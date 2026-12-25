import {
  AudioMixerEngine,
  BrowserQrScanner,
  JamConnectController,
  MAX_AUDIO_LATENCY_COMP_MS,
  MAX_CHANNEL_DELAY_MS,
  MIN_AUDIO_LATENCY_COMP_MS,
  MIN_CHANNEL_DELAY_MS,
  VU_SEGMENT_COUNT,
  clampAudioLatencyCompMs,
  formatDelayMs,
  renderPeerRosterSafe,
  vuSegmentState,
  type ModalViewState,
  type PeerInfo,
  type TargetPeer,
} from './sdk.ts';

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
  mixer: AudioMixerEngine;

  private _root: HTMLElement | null;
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
  }) {
    this._root = options.container;
    this._appType = options.appType;
    this._defaultDisplayName = options.defaultDisplayName;
    this.controller = options.controller;
    this._callbacks = options.callbacks;
    this.mixer = new AudioMixerEngine();

    if (this._root) {
      this._buildDom(options.doc ?? document);
      this._unsubscribe = this.controller.subscribe((state) => this.render(state));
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
    this.mixer.destroy();
  }

  getDisplayName(): string {
    const val = this._displayNameInput?.value.trim();
    return val || this._defaultDisplayName;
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
      this.mixer.addRemoteStream(event.peerId, event.stream, { label });
      this._rebuildMixerStrips(true);
    } else {
      this.mixer.removeRemoteStream(event.peerId);
      this._rebuildMixerStrips(true);
    }
  }

  resetAudioMixer(): void {
    this._localMixerAttached = false;
    this._mixerContextAttached = false;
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
    nameField.appendChild(el('span', 'jc-label', 'Display Name'));
    this._displayNameInput = el('input', 'jc-input');
    this._displayNameInput.type = 'text';
    this._displayNameInput.maxLength = 40;
    this._displayNameInput.value = this._defaultDisplayName;
    this._displayNameInput.setAttribute('aria-label', 'Display Name');
    this._displayNameInput.addEventListener('input', () => {
      if (this._displayNameDebounce !== null) {
        clearTimeout(this._displayNameDebounce);
      }
      this._displayNameDebounce = setTimeout(() => {
        this._callbacks.onDisplayNameChanged(this.getDisplayName());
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

    this._renderParamControls(state);
    this._renderRoster(state);
    this._renderMixerVisibility(state);
  }

  private _renderParamControls(state: ModalViewState): void {
    if (!this._paramSection || !this._paramList) return;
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
      const row = document.createElement('div');
      row.className = 'jc-param-row';
      const txt = document.createElement('span');
      txt.textContent = `${peerLabel(requesterId)} wants to control your parameters`;
      const actions = document.createElement('div');
      actions.className = 'jc-peer-actions';
      const accept = document.createElement('button');
      accept.type = 'button';
      accept.className = 'jc-btn jc-btn-primary';
      accept.textContent = 'Accept';
      accept.addEventListener('click', () =>
        this._callbacks.onRespondParamControl(requesterId, true),
      );
      const decline = document.createElement('button');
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
      const row = document.createElement('div');
      row.className = 'jc-param-row';
      const txt = document.createElement('span');
      txt.textContent = `Awaiting approval from ${peerLabel(targetId)}...`;
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'jc-btn jc-btn-secondary';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => this._callbacks.onRevokeParamControl(targetId));
      row.append(txt, cancel);
      rows.push(row);
    }

    for (const requesterId of pc.activeGrantsAsTarget) {
      const row = document.createElement('div');
      row.className = 'jc-param-row';
      const txt = document.createElement('span');
      txt.textContent = `${peerLabel(requesterId)} can control your parameters`;
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'jc-btn jc-btn-danger';
      revoke.textContent = 'Revoke';
      revoke.addEventListener('click', () => this._callbacks.onRevokeParamControl(requesterId));
      row.append(txt, revoke);
      rows.push(row);
    }

    for (const targetId of pc.activeGrantsAsRequester) {
      const row = document.createElement('div');
      row.className = 'jc-param-row';
      const txt = document.createElement('span');
      txt.textContent = `Controlling ${peerLabel(targetId)}`;
      const release = document.createElement('button');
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

    renderPeerRosterSafe(
      document,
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
    const peerRows = this._rosterContainer.querySelectorAll<HTMLElement>('.jc-peer-row');
    state.peers.forEach((peer: PeerInfo, idx: number) => {
      if (peer.peerId === state.assignedPeerId || peer.appType !== this._appType) return;
      const row = peerRows[idx];
      const actions = row?.querySelector('.jc-peer-actions');
      if (!actions) return;

      const btn = document.createElement('button');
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
        this.mixer.setChannelMute(ch.id, !current?.muted);
        this._rebuildMixerStrips(true);
      });
      const soloBtn = document.createElement('button');
      soloBtn.type = 'button';
      soloBtn.className = ch.solo ? 'jc-mixer-mini-btn active-solo' : 'jc-mixer-mini-btn';
      soloBtn.title = 'Solo Channel';
      soloBtn.textContent = 'S';
      soloBtn.addEventListener('click', () => {
        const current = this.mixer.getChannelStates().find((x) => x.id === ch.id);
        this.mixer.setChannelSolo(ch.id, !current?.solo);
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
        this.mixer.setChannelFader(ch.id, Number(faderEl.value));
        const next = this.mixer.getChannelStates().find((x) => x.id === ch.id);
        if (next) dbEl.textContent = next.dbText;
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
      });
      delayResetBtn.addEventListener('click', () => {
        const applied = this.mixer.setChannelDelayMs(ch.id, 0);
        delaySliderEl.value = String(applied);
        delayResetBtn.textContent = formatDelayMs(applied);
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
