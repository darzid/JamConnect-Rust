import {
  JamSessionBridge,
  type JamSessionPermissions,
} from '../shared/jam-session-bridge.ts';
import type { SavedAppSnapshot } from '../shared/sdk.ts';
import { bindBpmTextInput, syncBpmTextInput } from '../shared/tempo-controls.ts';
import type { PatternPayloadState, RemoteMidiNoteInput } from '../shared/types.ts';
import {
  BREAK_PATTERNS,
  DEFAULT_ANALOG_VOICE_PARAMS,
  KIT_PRESETS,
  MAX_STEPS,
  STORAGE_KEY_KITS,
  STORAGE_KEY_PATTERNS,
  TRACK_META,
  VOICE_RECIPE_NAMES,
  VOICE_RECIPES,
  createEmptyStep,
  createInitialAppState,
  createInitialTracks,
  type JamBreakzAppState,
  type JamBreakzFilterMode,
  type JamBreakzKitPreset,
  type JamBreakzPatternConfig,
  type JamBreakzRecipeName,
  type JamBreakzTrack,
  type JamBreakzVoiceParams,
} from './constants.ts';
import { AudioGraph, configureJamBreakzAudioContext } from './AudioGraph.ts';
import { Oscilloscope } from './components/Oscilloscope.ts';
import { SequencerModule } from './modules/SequencerModule.ts';
import { AnalogVoiceModule } from './modules/AnalogVoiceModule.ts';
import { TrackFxModule } from './modules/TrackFxModule.ts';
import { FillsModule } from './modules/FillsModule.ts';
import {
  buildJamBreakzPatternState,
  jambreakzPatternCodec,
  midiNoteToTrackIndex,
  trackIndexToMidiNote,
  trackShortToIndex,
  type DecodedJamBreakzPatternPayloadState,
} from './jambreakz-codec.ts';
import { jambreakzParameters } from './jambreakz-params.ts';

interface TrackCardRef {
  card: HTMLDivElement;
  ledEl: HTMLSpanElement;
  titleEl: HTMLSpanElement;
  muteBtn: HTMLButtonElement;
  soloBtn: HTMLButtonElement;
  canvasEl: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
}

interface TabEntryRef {
  name: string;
  button: HTMLButtonElement;
  panel: HTMLElement | null;
  led: HTMLElement | null;
}

const VALID_FILTER_MODES = new Set<JamBreakzFilterMode>(['lowpass', 'bandpass', 'highpass']);
const WAVEFORM_PEAK_BINS = 128;
const PATTERN_SYNC_THROTTLE_MS = 60;

function isFilterMode(value: unknown): value is JamBreakzFilterMode {
  return typeof value === 'string' && VALID_FILTER_MODES.has(value as JamBreakzFilterMode);
}

function isRecipeName(value: unknown): value is JamBreakzRecipeName {
  return (
    typeof value === 'string' &&
    (VOICE_RECIPE_NAMES as readonly string[]).includes(value)
  );
}

/**
 * Core Application Controller: owns shared state, top bar, 6-track strip,
 * preset/kit storage, modals/toasts, JamSessionBridge sync, and coordinates
 * AudioGraph + tab modules.
 */
export class App {
  readonly state: JamBreakzAppState;
  readonly tracks: JamBreakzTrack[];
  readonly analogVoiceParams: JamBreakzVoiceParams;
  readonly audio: AudioGraph;
  readonly scope: Oscilloscope;
  readonly bridge: JamSessionBridge;
  readonly modules: {
    sequencer: SequencerModule;
    voice: AnalogVoiceModule;
    fx: TrackFxModule;
    fills: FillsModule;
  };

  private userPatterns: Record<string, JamBreakzPatternConfig> = {};
  private userKits: Record<string, JamBreakzKitPreset> = {};
  private readonly trackCardRefs: TrackCardRef[] = [];
  private readonly trackLedTimers: number[] = [0, 0, 0, 0, 0, 0];
  private readonly waveformPeakCache = new WeakMap<AudioBuffer, Float32Array>();
  private readonly tabRefs: TabEntryRef[] = [];
  private readonly tabKeyMap: Record<string, string> = {};
  private patternSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer = 0;
  private saveModalCallback: ((name: string) => void) | null = null;
  private btnPlay: HTMLButtonElement | null = null;
  private bpmInput: HTMLInputElement | null = null;
  private bpmDec: HTMLButtonElement | null = null;
  private bpmInc: HTMLButtonElement | null = null;
  private jamBadge: HTMLElement | null = null;

  constructor() {
    // Configure Tone.Context before JamSessionBridge touches Tone.Transport / Tone.now()
    configureJamBreakzAudioContext();

    this.state = createInitialAppState();
    this.tracks = createInitialTracks();
    this.analogVoiceParams = { ...DEFAULT_ANALOG_VOICE_PARAMS };

    this.audio = new AudioGraph({
      state: this.state,
      tracks: this.tracks,
      callbacks: {
        onStep: (stepIdx) => this.modules.sequencer.updatePlayhead(stepIdx),
        onTrackHit: (trackIdx) => this.pulseTrackLed(trackIdx),
        onTrackMidiTrigger: (trackIdx, velocity, audioTimeSec) => {
          const midiNote = trackIndexToMidiNote(trackIdx);
          if (midiNote === null) return;
          const vel7 = Math.max(1, Math.min(127, Math.round(velocity * 127)));
          this.bridge?.hardwareMidi.sendNoteTrigger(midiNote, vel7, 0.05, 0, audioTimeSec);
        },
        onActivity: () => this.scope.wake(),
        onStatusChange: (text, ledClass) => this.setAudioStatus(text, ledClass),
        onAudioReady: () => {
          this.drawAllTrackWaveforms();
          this.scope.init();
          this.scope.wake();
        },
      },
    });

    this.scope = new Oscilloscope({
      canvasId: 'master-scope',
      getWaveform: () => this.audio.getWaveform(),
      isPlaying: () => this.state.isPlaying,
      isAudioReady: () => this.state.audioReady,
    });

    this.modules = {
      sequencer: new SequencerModule(this, this.audio),
      voice: new AnalogVoiceModule(this, this.audio),
      fx: new TrackFxModule(this, this.audio),
      fills: new FillsModule(this, this.audio),
    };

    this.createTabButtons();
    const tabButtons = document.querySelectorAll<HTMLButtonElement>('[data-tab]');
    tabButtons.forEach((btn, tabIndex) => {
      const tab = btn.dataset.tab;
      if (!tab) return;
      this.tabRefs.push({
        name: tab,
        button: btn,
        panel: document.getElementById(`panel-${tab}`),
        led: document.getElementById(`tab-led-${tab}`),
      });
      this.tabKeyMap[String(tabIndex + 1)] = tab;
      btn.addEventListener('click', () => {
        this.switchTab(tab);
      });
    });

    this.btnPlay = document.getElementById('btn-play') as HTMLButtonElement | null;
    this.bpmInput = document.getElementById('bpm-input') as HTMLInputElement | null;
    this.bpmDec = document.getElementById('bpm-dec') as HTMLButtonElement | null;
    this.bpmInc = document.getElementById('bpm-inc') as HTMLButtonElement | null;
    this.jamBadge = document.getElementById('jam-badge');

    this.bridge = new JamSessionBridge({
      appType: 'jam-breakz',
      defaultDisplayName: 'JamBREAKZ',
      defaultBpm: 136,
      themeColorName: 'emerald',
      jamTabContainerId: 'jam-tab-root',
      recordButtonId: 'btn-record',
      onRecordingSaved: (result) => this.showToast(`Recording ready (${result.filename})`),
      params: jambreakzParameters,
      patternCodec: jambreakzPatternCodec,
      callbacks: {
        ensureAudioReady: async () => {
          await this.audio.ensureReady();
        },
        getMasterAudioTap: () => this.audio.getMasterAudioTap(),
        getSwingPct: () => Math.round(this.state.swing * 100),
        onStep: (_stepIdx, audioTimeSec, sixteenthIdx) => {
          this.audio.onSequencerStep(sixteenthIdx, audioTimeSec, this.bridge.bpm);
        },
        onBpmChanged: (bpm) => this._handleBpmChanged(bpm),
        onPlayingChanged: (isPlaying) => this._handlePlayingChanged(isPlaying),
        onPermissionsChanged: (perms) => this._applyPermissions(perms),
        getCurrentPatternState: () =>
          buildJamBreakzPatternState(this.tracks, Math.round(this.state.swing * 100)),
        applyRemotePatternState: (patternState) => this._applyRemotePatternState(patternState),
        applyRemoteParameter: (parameterId, value) => this._applyRemoteParameter(parameterId, value),
        onRemoteMidiNote: (input) => this._handleRemoteMidiNote(input),
        onHardwareMidiNote: (input) => {
          if (!input.isOn || !this.state.audioReady) return;
          const trackIdx = midiNoteToTrackIndex(input.note);
          if (trackIdx === null) return;
          const vel = Math.max(0.05, Math.min(1.0, input.velocity / 127));
          this.audio.triggerTrackSample(trackIdx, input.scheduledAudioTimeSec, {
            velocity: vel,
            fromMidiInput: true,
          });
        },
        captureAppSnapshot: () => this.captureAppSnapshot(),
        restoreAppSnapshot: (snapshot) => this.restoreAppSnapshot(snapshot),
      },
    });

    this.bridge.controller.subscribe((ctrlState) => {
      if (!this.jamBadge) return;
      if (ctrlState.role === 'idle') {
        this.jamBadge.classList.add('hidden');
      } else {
        this.jamBadge.classList.remove('hidden');
        this.jamBadge.textContent = ctrlState.role === 'host' ? 'HOST' : 'GUEST';
      }
    });
  }

  init(): void {
    this.initTrackCards();

    this.modules.sequencer.init();
    this.modules.voice.init();
    this.modules.fx.init();
    this.modules.fills.init();

    this.loadUserStorage();
    void this.loadKitPreset('classic', false);
    this.loadBreakPattern('electro');
    this.selectTrack(0);

    this.switchTab('sequencer');
    this.scope.init();
    this.bindEvents();

    // Align bridge default BPM with loaded preset and start lookahead scheduler.
    this.bridge.setBpm(this.state.bpm);
    this.bridge.start();
  }

  notifyPatternChanged(): void {
    if (this.patternSyncTimer !== null) {
      globalThis.clearTimeout(this.patternSyncTimer);
      this.patternSyncTimer = null;
    }
    this.bridge.notifyPatternChanged();
  }

  notifyPatternChangedThrottled(): void {
    if (this.patternSyncTimer !== null) return;
    this.patternSyncTimer = globalThis.setTimeout(() => {
      this.patternSyncTimer = null;
      this.bridge.notifyPatternChanged();
    }, PATTERN_SYNC_THROTTLE_MS);
  }

  notifyParameterChanged(parameterId: string, value: unknown): void {
    this.bridge.notifyParameterChanged(parameterId, value);
  }

  sendTrackNote(trackIndex: number, velocity = 0.9): void {
    const midiNote = trackIndexToMidiNote(trackIndex);
    if (midiNote === null) return;
    const vel7 = Math.max(1, Math.min(127, Math.round(velocity * 127)));
    this.bridge.sendLiveMidiNote(midiNote, vel7, true, 0);
  }

  // ---------------------------------------------------------------------------
  // JamSessionBridge Callbacks
  // ---------------------------------------------------------------------------

  private _handleBpmChanged(bpm: number): void {
    const clamped = Math.max(70, Math.min(200, Math.round(bpm)));
    this.state.bpm = clamped;
    syncBpmTextInput(this.bpmInput, clamped);
    this.audio.setBpm(clamped);
  }

  private _handlePlayingChanged(isPlaying: boolean): void {
    this.state.isPlaying = isPlaying;
    if (!isPlaying) {
      this.audio.cancelPendingDraw();
      this.modules.sequencer.updatePlayhead(-1);
    } else {
      this.scope.wake();
    }
    this._renderPlayButton(isPlaying);
  }

  private _applyPermissions(perms: JamSessionPermissions): void {
    if (this.btnPlay) this.btnPlay.disabled = !perms.canTransport;
    if (this.bpmInput) this.bpmInput.disabled = !perms.canTempo;
    if (this.bpmDec) this.bpmDec.disabled = !perms.canTempo;
    if (this.bpmInc) this.bpmInc.disabled = !perms.canTempo;
  }

  private _applyRemotePatternState(rawState: PatternPayloadState): void {
    const decoded = rawState as Partial<DecodedJamBreakzPatternPayloadState>;
    const swingPct = Math.max(0, Math.min(100, Math.round(decoded.swingPct ?? 0)));
    this.state.swing = swingPct / 100;
    const swingSlider = document.getElementById('swing-slider') as HTMLInputElement | null;
    const swingVal = document.getElementById('swing-val');
    if (swingSlider) swingSlider.value = String(Math.min(50, swingPct));
    if (swingVal) swingVal.textContent = `${swingPct}%`;
    this.audio.setSwing(this.state.swing);

    const rebakeIndices: number[] = [];

    this.tracks.forEach((tr, idx) => {
      const meta = decoded.trackMeta?.[tr.short];
      if (meta) {
        tr.length = Math.max(1, Math.min(MAX_STEPS, Math.round(meta.length)));
        tr.muted = Boolean(meta.muted);
        tr.solo = Boolean(meta.solo);
        if (isRecipeName(meta.recipe) && meta.recipe !== tr.recipe) {
          tr.recipe = meta.recipe;
          tr.voiceParams = { ...(VOICE_RECIPES[meta.recipe] ?? VOICE_RECIPES.kick) };
          rebakeIndices.push(idx);
        }
      }

      const incomingSteps = decoded.patterns?.[tr.short];
      if (Array.isArray(incomingSteps)) {
        tr.steps = Array.from({ length: MAX_STEPS }, (_, sIdx) => {
          const src = incomingSteps[sIdx];
          if (!src) return createEmptyStep();
          return {
            active: Boolean(src.active ?? src.gate),
            velocity: typeof src.velocity === 'number' ? src.velocity : 0.9,
            ratchet: typeof src.ratchet === 'number' ? src.ratchet : 1,
            pitch: typeof src.pitch === 'number' ? src.pitch : 0,
            prob: typeof src.prob === 'number' ? src.prob : 100,
            micro: typeof src.micro === 'number' ? src.micro : 0,
            reverse: Boolean(src.reverse),
          };
        });
      }
    });

    this.renderTrackCards();
    this.modules.sequencer.sync();
    this.modules.fx.sync();

    if (rebakeIndices.length > 0 && this.state.audioReady) {
      void Promise.all(
        rebakeIndices.map(async (idx) => {
          await this.audio.bakeTrackBuffer(idx);
          this.drawTrackWaveform(idx);
        }),
      );
    }
  }

  private _applyRemoteParameter(parameterId: string, value: unknown): void {
    const dotIdx = parameterId.indexOf('.');
    if (dotIdx <= 0) return;
    const scope = parameterId.slice(0, dotIdx);
    const param = parameterId.slice(dotIdx + 1);

    if (scope === 'master') {
      this._applyRemoteMasterParam(param, value);
      return;
    }

    if (scope === 'voice') {
      this._applyRemoteVoiceParam(param, value);
      return;
    }

    const trackIdx = trackShortToIndex(scope as JamBreakzTrack['short']);
    if (trackIdx < 0) return;
    const tr = this.tracks[trackIdx];
    if (!tr) return;

    switch (param) {
      case 'pitch':
        if (typeof value === 'number') tr.pitch = Math.round(value);
        break;
      case 'decay':
        if (typeof value === 'number') tr.decay = value;
        break;
      case 'reverse':
        tr.reverse = Boolean(value);
        break;
      case 'drive':
        if (typeof value === 'number') {
          tr.drive = value;
          this.audio.updateTrackShaper(trackIdx);
        }
        break;
      case 'crush':
        if (typeof value === 'number') {
          tr.crush = value;
          this.audio.updateTrackShaper(trackIdx);
        }
        break;
      case 'delaySend':
        if (typeof value === 'number') {
          tr.delaySend = value;
          this.audio.updateTrackDelaySend(trackIdx, value);
        }
        break;
      case 'reverbSend':
        if (typeof value === 'number') {
          tr.reverbSend = value;
          this.audio.updateTrackReverbSend(trackIdx, value);
        }
        break;
      case 'volume':
        if (typeof value === 'number') {
          tr.volume = value;
          this.audio.updateTrackGain(trackIdx, value);
        }
        break;
      default:
        break;
    }

    if (trackIdx === this.state.selectedTrack) {
      this.modules.fx.sync();
    }
  }

  private _applyRemoteMasterParam(param: string, value: unknown): void {
    switch (param) {
      case 'delayFb':
        if (typeof value === 'number') {
          this.state.masterDelayFb = value;
          this.audio.setMasterDelayFb(value);
        }
        break;
      case 'reverbMix':
        if (typeof value === 'number') {
          this.state.masterReverbMix = value;
          this.audio.setMasterReverbMix(value);
        }
        break;
      case 'punch':
        if (typeof value === 'number') {
          this.state.masterPunch = value;
          this.audio.setMasterPunch(value);
        }
        break;
      case 'compKnee':
        if (typeof value === 'number') {
          this.state.masterCompKnee = value;
          this.audio.setMasterCompKnee(value);
        }
        break;
      case 'compRatio':
        if (typeof value === 'number') {
          this.state.masterCompRatio = value;
          this.audio.setMasterCompRatio(value);
        }
        break;
      case 'compAttack':
        if (typeof value === 'number') {
          this.state.masterCompAttack = value;
          this.audio.setMasterCompAttack(value);
        }
        break;
      case 'compRelease':
        if (typeof value === 'number') {
          this.state.masterCompRelease = value;
          this.audio.setMasterCompRelease(value);
        }
        break;
      case 'fillFilterOn':
        this.state.fillFilterOn = Boolean(value);
        this.audio.applyFillFilter();
        break;
      case 'fillFilterMode':
        if (isFilterMode(value)) {
          this.state.fillFilterMode = value;
          this.audio.applyFillFilter();
        }
        break;
      case 'fillFilterCutoff':
        if (typeof value === 'number') {
          this.state.fillFilterCutoff = value;
          this.audio.applyFillFilter();
        }
        break;
      case 'fillFilterQ':
        if (typeof value === 'number') {
          this.state.fillFilterQ = value;
          this.audio.applyFillFilter();
        }
        break;
      case 'allRollRate': {
        const parsed = Number(value);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 4) {
          this.state.allRollRate = parsed;
        }
        break;
      }
      case 'fillVerbMaxWet':
        if (typeof value === 'number') {
          this.state.fillVerbMaxWet = value;
        }
        break;
      default:
        break;
    }

    this.modules.fx.syncMasterBusUI();
    this.modules.fills.sync();
  }

  private _applyRemoteVoiceParam(param: string, value: unknown): void {
    if (param === 'filterMode') {
      if (isFilterMode(value)) {
        this.analogVoiceParams.filterMode = value;
        this.modules.voice.sync();
      }
      return;
    }
    if (typeof value !== 'number') return;

    switch (param) {
      case 'pitch':
      case 'wave':
      case 'bendAmt':
      case 'bendDec':
      case 'ampDec':
      case 'noiseLvl':
      case 'noiseColor':
      case 'noiseDec':
      case 'click':
      case 'cutoff':
      case 'res':
      case 'modDepth':
        this.analogVoiceParams[param] = value;
        this.modules.voice.sync();
        break;
      default:
        break;
    }
  }

  private _handleRemoteMidiNote(input: RemoteMidiNoteInput): void {
    if (!input.isOn || !this.state.audioReady) return;
    const trackIdx = midiNoteToTrackIndex(input.note);
    if (trackIdx === null) return;
    const vel = Math.max(0.05, Math.min(1.0, input.velocity / 127));
    this.audio.triggerTrackSample(trackIdx, input.scheduledAudioTimeSec, { velocity: vel });
  }

  private _renderPlayButton(isPlaying: boolean): void {
    const playLabel = document.getElementById('play-label');
    const playIcon = document.getElementById('play-icon');
    const svgNS = 'http://www.w3.org/2000/svg';

    if (playLabel) playLabel.textContent = isPlaying ? 'STOP' : 'PLAY';
    if (playIcon) {
      playIcon.replaceChildren();
      if (isPlaying) {
        const rect = document.createElementNS(svgNS, 'rect');
        rect.setAttribute('x', '5');
        rect.setAttribute('y', '5');
        rect.setAttribute('width', '14');
        rect.setAttribute('height', '14');
        rect.setAttribute('rx', '2');
        playIcon.appendChild(rect);
      } else {
        const poly = document.createElementNS(svgNS, 'polygon');
        poly.setAttribute('points', '6,4 20,12 6,20');
        playIcon.appendChild(poly);
      }
    }
    if (this.btnPlay) {
      this.btnPlay.classList.toggle('hw-btn-amber', !isPlaying);
      this.btnPlay.classList.toggle('hw-btn-red', isPlaying);
    }
  }

  // ---------------------------------------------------------------------------
  // Dynamic Module Tab Buttons (strict DOM nodes & textContent only)
  // ---------------------------------------------------------------------------

  createTabButtons(): void {
    const tabList = document.querySelector("nav[role='tablist']");
    if (!tabList) return;
    tabList.replaceChildren();

    const allModulePanels = document.querySelectorAll<HTMLElement>('section.module-panel');
    allModulePanels.forEach((panel) => {
      const panelKey = panel.id.split('-')[1] ?? panel.id;
      const panelTitle = panel.title || panelKey.toUpperCase();

      const btn = document.createElement('button');
      btn.id = `tab-${panelKey}`;
      btn.type = 'button';
      btn.dataset.tab = panelKey;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', 'false');
      btn.className = 'tab-btn rounded-xl px-3 py-2.5 font-mono-tech text-xs font-bold flex items-center justify-center gap-2 cursor-pointer';

      const led = document.createElement('span');
      led.id = `tab-led-${panelKey}`;
      led.className = 'led';

      const label = document.createElement('span');
      label.textContent = panelTitle;

      btn.appendChild(led);
      btn.appendChild(label);
      tabList.appendChild(btn);
    });
  }

  // ---------------------------------------------------------------------------
  // Toast, Save Modal & Status Helpers
  // ---------------------------------------------------------------------------

  showToast(message: string, ledType = 'on-amber'): void {
    const toast = document.getElementById('toast');
    const dot = document.getElementById('toast-dot');
    const text = document.getElementById('toast-text');
    if (!toast || !dot || !text) return;

    text.textContent = message;
    dot.className = `led ${ledType}`;
    toast.classList.remove('opacity-0', 'translate-y-2');
    toast.classList.add('opacity-100', 'translate-y-0');

    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      toast.classList.add('opacity-0', 'translate-y-2');
      toast.classList.remove('opacity-100', 'translate-y-0');
    }, 2100);
  }

  openSaveModal(title: string, defaultValue: string, onConfirm: (name: string) => void): void {
    const modal = document.getElementById('save-modal');
    const titleEl = document.getElementById('save-modal-title');
    const inputEl = document.getElementById('save-modal-input') as HTMLInputElement | null;
    if (!modal || !titleEl || !inputEl) return;

    titleEl.textContent = title;
    inputEl.value = defaultValue || '';
    this.saveModalCallback = onConfirm;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    window.setTimeout(() => {
      inputEl.focus();
      inputEl.select();
    }, 20);
  }

  closeSaveModal(): void {
    const modal = document.getElementById('save-modal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    this.saveModalCallback = null;
  }

  setAudioStatus(text: string, ledClass: string): void {
    const led = document.getElementById('audio-led');
    const label = document.getElementById('audio-status-text');
    if (led) led.className = `led ${ledClass || ''}`;
    if (label) label.textContent = text;
  }

  // ---------------------------------------------------------------------------
  // Persistent 6-Track Strip & Waveforms
  // ---------------------------------------------------------------------------

  initTrackCards(): void {
    const grid = document.getElementById('tracks-grid');
    if (!grid) return;
    grid.replaceChildren();
    this.trackCardRefs.length = 0;

    this.tracks.forEach((tr, idx) => {
      const card = document.createElement('div');
      card.id = `track-card-${idx}`;
      card.className = 'track-card rounded-lg p-2 cursor-pointer';

      const header = document.createElement('div');
      header.className = 'flex items-center justify-between gap-1 mb-1.5';

      const left = document.createElement('div');
      left.className = 'flex items-center gap-1.5 min-w-0';

      const ledEl = document.createElement('span');
      ledEl.id = `track-led-${idx}`;
      ledEl.className = 'led shrink-0';

      const titleEl = document.createElement('span');
      titleEl.className = 'track-card-title font-mono-tech text-[10px] font-bold truncate';
      titleEl.textContent = `T${idx + 1} ${tr.name}`;

      left.appendChild(ledEl);
      left.appendChild(titleEl);

      const right = document.createElement('div');
      right.className = 'flex items-center gap-1 shrink-0';

      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.dataset.mute = String(idx);
      muteBtn.className = 'track-card-mute px-1.5 py-0.5 rounded font-mono-tech text-[9px] font-bold cursor-pointer';
      muteBtn.textContent = 'M';

      const soloBtn = document.createElement('button');
      soloBtn.type = 'button';
      soloBtn.dataset.solo = String(idx);
      soloBtn.className = 'track-card-solo px-1.5 py-0.5 rounded font-mono-tech text-[9px] font-bold cursor-pointer';
      soloBtn.textContent = 'S';

      right.appendChild(muteBtn);
      right.appendChild(soloBtn);

      header.appendChild(left);
      header.appendChild(right);

      const canvasEl = document.createElement('canvas');
      canvasEl.id = `track-wave-${idx}`;
      canvasEl.className = 'w-full h-7 rounded bg-zinc-950/90 block';

      card.appendChild(header);
      card.appendChild(canvasEl);

      card.addEventListener('click', async (e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-mute]')) {
          e.stopPropagation();
          tr.muted = !tr.muted;
          this.renderTrackCards();
          this.notifyPatternChanged();
          return;
        }
        if (target?.closest('[data-solo]')) {
          e.stopPropagation();
          tr.solo = !tr.solo;
          this.renderTrackCards();
          this.notifyPatternChanged();
          return;
        }

        this.selectTrack(idx);
        await this.audio.auditionTrack(idx, 0.9);
        this.sendTrackNote(idx, 0.9);
      });

      grid.appendChild(card);
      this.trackCardRefs.push({
        card,
        ledEl,
        titleEl,
        muteBtn,
        soloBtn,
        canvasEl,
        ctx: canvasEl.getContext('2d'),
      });
    });

    this.renderTrackCards();
    this.drawAllTrackWaveforms();
  }

  renderTrackCards(): void {
    if (this.trackCardRefs.length === 0) {
      this.initTrackCards();
      return;
    }

    this.tracks.forEach((tr, idx) => {
      const ref = this.trackCardRefs[idx];
      const isSelected = idx === this.state.selectedTrack;

      ref.card.classList.toggle('track-card-selected', isSelected);
      ref.muteBtn.classList.toggle('is-muted', tr.muted);
      ref.soloBtn.classList.toggle('is-solo', tr.solo);
    });
  }

  pulseTrackLed(trackIndex: number): void {
    const ref = this.trackCardRefs[trackIndex];
    const led = ref ? ref.ledEl : document.getElementById(`track-led-${trackIndex}`);
    if (!led) return;
    if (!led.classList.contains('on-amber')) {
      led.classList.add('on-amber');
    }
    clearTimeout(this.trackLedTimers[trackIndex]);
    this.trackLedTimers[trackIndex] = window.setTimeout(() => {
      led.classList.remove('on-amber');
    }, 90);
  }

  flashTrackCard(trackIndex: number): void {
    const ref = this.trackCardRefs[trackIndex];
    const card = ref ? ref.card : document.getElementById(`track-card-${trackIndex}`);
    if (!card) return;
    card.classList.remove('capture-flash');
    void card.offsetWidth;
    card.classList.add('capture-flash');
  }

  private _getOrComputeWaveformPeaks(buffer: AudioBuffer): Float32Array {
    const cached = this.waveformPeakCache.get(buffer);
    if (cached) return cached;

    const data = buffer.getChannelData(0);
    const bins = WAVEFORM_PEAK_BINS;
    const peaks = new Float32Array(bins * 2);
    const len = data.length;

    for (let b = 0; b < bins; b++) {
      const start = Math.floor((b * len) / bins);
      const end = Math.max(start + 1, Math.floor(((b + 1) * len) / bins));
      let min = 1;
      let max = -1;
      for (let i = start; i < end && i < len; i++) {
        const v = data[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      if (min > max) {
        min = 0;
        max = 0;
      }
      peaks[b * 2] = min;
      peaks[b * 2 + 1] = max;
    }

    this.waveformPeakCache.set(buffer, peaks);
    return peaks;
  }

  private _drawTrackWaveformMeasured(
    idx: number,
    w: number,
    h: number,
    dpr: number,
    onlyIfResized = false,
  ): void {
    const ref = this.trackCardRefs[idx];
    const el = ref ? ref.canvasEl : document.getElementById(`track-wave-${idx}`);
    const canvas = el instanceof HTMLCanvasElement ? el : null;
    const tr = this.tracks[idx];
    if (!canvas || !tr) return;

    const targetW = Math.floor(w * dpr);
    const targetH = Math.floor(h * dpr);
    const sizeChanged = canvas.width !== targetW || canvas.height !== targetH;
    if (onlyIfResized && !sizeChanged) return;

    if (sizeChanged) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = ref?.ctx ?? canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    if (!tr.buffer) return;

    const peaks = this._getOrComputeWaveformPeaks(tr.buffer);
    const bins = WAVEFORM_PEAK_BINS;
    ctx.strokeStyle = tr.color;
    ctx.lineWidth = 1.25;
    ctx.beginPath();

    for (let x = 0; x < w; x++) {
      const b = Math.min(bins - 1, Math.floor((x * bins) / w));
      const min = peaks[b * 2];
      const max = peaks[b * 2 + 1];
      const y1 = ((1 - max) / 2) * h;
      const y2 = ((1 - min) / 2) * h;
      ctx.moveTo(x, y1);
      ctx.lineTo(x, Math.max(y1 + 1, y2));
    }
    ctx.stroke();
  }

  drawTrackWaveform(idx: number): void {
    const ref = this.trackCardRefs[idx];
    const el = ref ? ref.canvasEl : document.getElementById(`track-wave-${idx}`);
    const canvas = el instanceof HTMLCanvasElement ? el : null;
    if (!canvas) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(80, Math.floor(rect.width || 120));
    const h = Math.max(24, Math.floor(rect.height || 28));
    this._drawTrackWaveformMeasured(idx, w, h, dpr, false);
  }

  drawAllTrackWaveforms(onlyIfResized = false): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    // Phase 1: Batch all layout reads to prevent interleaved read/write layout thrashing
    const measurements: Array<{ w: number; h: number } | null> = this.tracks.map((_, idx) => {
      const ref = this.trackCardRefs[idx];
      const el = ref ? ref.canvasEl : document.getElementById(`track-wave-${idx}`);
      const canvas = el instanceof HTMLCanvasElement ? el : null;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      return {
        w: Math.max(80, Math.floor(rect.width || 120)),
        h: Math.max(24, Math.floor(rect.height || 28)),
      };
    });
    // Phase 2: Perform canvas resizes and draws using cached peaks
    for (let idx = 0; idx < measurements.length; idx++) {
      const m = measurements[idx];
      if (!m) continue;
      this._drawTrackWaveformMeasured(idx, m.w, m.h, dpr, onlyIfResized);
    }
  }

  selectTrack(idx: number): void {
    this.state.selectedTrack = idx;
    this.renderTrackCards();
    this.modules.sequencer.sync();
    this.modules.fx.sync();
    this.modules.voice.syncCaptureLabel();
  }

  switchTab(tabName: string): void {
    this.state.activeTab = tabName;
    for (const entry of this.tabRefs) {
      const isActive = entry.name === tabName;
      entry.panel?.classList.toggle('hidden', !isActive);
      entry.button.classList.toggle('tab-active', isActive);
      entry.button.setAttribute('aria-selected', String(isActive));
      entry.led?.classList.toggle('on-amber', isActive);
    }
    if (tabName === 'sequencer') {
      this.modules.sequencer.syncPlayheadOnTabShow();
    }
  }

  // ---------------------------------------------------------------------------
  // Breakbeat Pattern & Analog Kit Presets (+ LocalStorage)
  // ---------------------------------------------------------------------------

  loadUserStorage(): void {
    try {
      this.userPatterns = JSON.parse(localStorage.getItem(STORAGE_KEY_PATTERNS) || '{}') || {};
    } catch {
      this.userPatterns = {};
    }
    try {
      this.userKits = JSON.parse(localStorage.getItem(STORAGE_KEY_KITS) || '{}') || {};
    } catch {
      this.userKits = {};
    }
    this.refreshUserPresetSelects();
  }

  persistUserStorage(): void {
    try {
      localStorage.setItem(STORAGE_KEY_PATTERNS, JSON.stringify(this.userPatterns));
      localStorage.setItem(STORAGE_KEY_KITS, JSON.stringify(this.userKits));
    } catch (err) {
      console.error('LocalStorage save failed:', err);
    }
  }

  refreshUserPresetSelects(): void {
    const pGroup = document.getElementById('user-patterns-group');
    const pSelect = document.getElementById('preset-select') as HTMLSelectElement | null;
    if (pGroup && pSelect) {
      const current = pSelect.value;
      pGroup.replaceChildren();
      Object.entries(this.userPatterns).forEach(([key, pat]) => {
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = `★ ${pat.name ?? key} (${pat.bpm})`;
        pGroup.appendChild(opt);
      });
      if (current && pSelect.querySelector(`option[value="${CSS.escape(current)}"]`)) {
        pSelect.value = current;
      }
      this.updateDeleteBtnVisibility();
    }

    const kGroup = document.getElementById('user-kits-group');
    const kSelect = document.getElementById('kit-select') as HTMLSelectElement | null;
    if (kGroup && kSelect) {
      const current = kSelect.value;
      kGroup.replaceChildren();
      Object.entries(this.userKits).forEach(([key, kit]) => {
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = `★ ${kit.name}`;
        kGroup.appendChild(opt);
      });
      if (current && kSelect.querySelector(`option[value="${CSS.escape(current)}"]`)) {
        kSelect.value = current;
      }
      this.updateDeleteBtnVisibility();
    }
  }

  updateDeleteBtnVisibility(): void {
    const pSelect = document.getElementById('preset-select') as HTMLSelectElement | null;
    const pDel = document.getElementById('btn-del-pattern');
    if (pSelect && pDel) {
      pDel.classList.toggle('hidden', !pSelect.value.startsWith('user_'));
    }
    const kSelect = document.getElementById('kit-select') as HTMLSelectElement | null;
    const kDel = document.getElementById('btn-del-kit');
    if (kSelect && kDel) {
      kDel.classList.toggle('hidden', !kSelect.value.startsWith('user_'));
    }
  }

  serializeCurrentPattern(name: string): JamBreakzPatternConfig {
    return {
      name,
      bpm: this.state.bpm,
      swing: this.state.swing,
      lengths: this.tracks.map((tr) => tr.length),
      tracks: this.tracks.map((tr) => {
        const hits: Array<{
          s: number;
          v: number;
          r: number;
          p: number;
          pr: number;
          m: number;
          rev: boolean;
        }> = [];
        tr.steps.forEach((st, idx) => {
          if (!st.active) return;
          hits.push({
            s: idx,
            v: Number(st.velocity.toFixed(2)),
            r: st.ratchet,
            p: st.pitch,
            pr: st.prob,
            m: st.micro,
            rev: st.reverse,
          });
        });
        return hits;
      }),
    };
  }

  serializeCurrentKit(name: string): JamBreakzKitPreset {
    return {
      name,
      master: {
        delayFb: this.state.masterDelayFb,
        reverbMix: this.state.masterReverbMix,
        punch: this.state.masterPunch,
        compKnee: this.state.masterCompKnee,
        compRatio: this.state.masterCompRatio,
        compAttack: this.state.masterCompAttack,
        compRelease: this.state.masterCompRelease,
      },
      voiceParams: this.tracks.map((tr) => ({
        ...(tr.voiceParams || VOICE_RECIPES[tr.recipe] || VOICE_RECIPES.kick),
      })),
      fx: this.tracks.map((tr) => ({
        pitch: tr.pitch,
        decay: tr.decay,
        reverse: tr.reverse,
        drive: tr.drive,
        crush: tr.crush,
        delaySend: tr.delaySend,
        reverbSend: tr.reverbSend,
        volume: tr.volume,
      })),
    };
  }

  applyPatternData(config: JamBreakzPatternConfig): void {
    this.state.bpm = config.bpm;
    this.state.swing = config.swing;

    const swingSlider = document.getElementById('swing-slider') as HTMLInputElement | null;
    const swingVal = document.getElementById('swing-val');
    if (this.bpmInput) this.bpmInput.value = String(config.bpm);
    if (swingSlider) swingSlider.value = String(Math.round(config.swing * 100));
    if (swingVal) swingVal.textContent = `${Math.round(config.swing * 100)}%`;

    this.audio.setBpm(this.state.bpm);
    this.audio.setSwing(this.state.swing);

    this.tracks.forEach((tr, tIdx) => {
      tr.length = config.lengths ? (config.lengths[tIdx] ?? 16) : 16;
      tr.steps = Array.from({ length: MAX_STEPS }, createEmptyStep);
      const hitList = config.tracks[tIdx] || [];
      hitList.forEach((h) => {
        const idx = typeof h === 'number' ? h : h.s;
        if (idx >= 0 && idx < MAX_STEPS) {
          tr.steps[idx].active = true;
          if (typeof h === 'object') {
            if (h.v !== undefined) tr.steps[idx].velocity = h.v;
            if (h.r !== undefined) tr.steps[idx].ratchet = h.r;
            if (h.p !== undefined) tr.steps[idx].pitch = h.p;
            if (h.pr !== undefined) tr.steps[idx].prob = h.pr;
            if (h.m !== undefined) tr.steps[idx].micro = h.m;
            if (h.rev !== undefined) tr.steps[idx].reverse = h.rev;
          }
        }
      });
    });

    this.modules.sequencer.sync();
    this.modules.fx.sync();
  }

  loadBreakPattern(name: string, notifyRemote = false): void {
    const cfg = name.startsWith('user_')
      ? (this.userPatterns[name] ?? BREAK_PATTERNS.electro)
      : (BREAK_PATTERNS[name] ?? BREAK_PATTERNS.electro);
    this.applyPatternData(cfg);
    this.updateDeleteBtnVisibility();
    if (notifyRemote) {
      if (this.bridge.hasTempoPermission) {
        this.bridge.setBpm(cfg.bpm);
      }
      this.notifyPatternChanged();
    }
  }

  async loadKitPreset(kitKey: string, bakeAudio = true): Promise<void> {
    const isUser = kitKey.startsWith('user_') && Boolean(this.userKits[kitKey]);
    const kit = isUser ? this.userKits[kitKey] : (KIT_PRESETS[kitKey] ?? KIT_PRESETS.classic);

    this.state.activeKit = kitKey;
    this.state.masterDelayFb = kit.master.delayFb;
    this.state.masterReverbMix = kit.master.reverbMix;
    this.state.masterPunch = kit.master.punch;
    this.state.masterCompKnee = kit.master.compKnee ?? 4;
    this.state.masterCompRatio = kit.master.compRatio ?? 4;
    this.state.masterCompAttack = kit.master.compAttack ?? 0.004;
    this.state.masterCompRelease = kit.master.compRelease ?? 0.14;

    this.tracks.forEach((tr, idx) => {
      if (isUser && kit.voiceParams?.[idx]) {
        tr.voiceParams = { ...kit.voiceParams[idx] };
      } else {
        const nextRecipe = kit.recipes?.[idx] ?? TRACK_META[idx].recipe;
        tr.recipe = nextRecipe;
        tr.voiceParams = { ...(VOICE_RECIPES[tr.recipe] ?? VOICE_RECIPES.kick) };
      }

      const fx = kit.fx[idx];
      if (fx) {
        tr.pitch = fx.pitch;
        tr.decay = fx.decay;
        tr.reverse = Boolean(fx.reverse);
        tr.drive = fx.drive;
        tr.crush = fx.crush;
        tr.delaySend = fx.delaySend;
        tr.reverbSend = fx.reverbSend;
        tr.volume = fx.volume;
      }
    });

    this.audio.applyKitAudioParams(kit);

    const selTr = this.tracks[this.state.selectedTrack];
    const selVoice = selTr.voiceParams || VOICE_RECIPES[selTr.recipe];
    if (selVoice) {
      Object.assign(this.analogVoiceParams, selVoice);
      this.modules.voice.sync();
    }
    this.modules.fx.sync();
    this.modules.fx.syncMasterBusUI();
    this.updateDeleteBtnVisibility();

    if (bakeAudio) {
      const wasReady = this.state.audioReady;
      await this.audio.ensureReady();
      if (wasReady) {
        await this.audio.bakeAllTrackBuffers();
        this.drawAllTrackWaveforms();
      }
      this.notifyPatternChanged();
    }
  }

  captureAppSnapshot(): SavedAppSnapshot {
    const pattern = this.serializeCurrentPattern('Room');
    const kit = this.serializeCurrentKit('Room');
    return {
      appType: 'jam-breakz',
      bpm: this.state.bpm,
      swingPct: Math.round(this.state.swing * 100),
      state: {
        pattern: JSON.parse(JSON.stringify(pattern)) as Record<string, unknown>,
        kit: JSON.parse(JSON.stringify(kit)) as Record<string, unknown>,
        recipes: this.tracks.map((tr) => tr.recipe),
        muted: this.tracks.map((tr) => tr.muted),
        solo: this.tracks.map((tr) => tr.solo),
        activeKit: this.state.activeKit,
        selectedTrack: this.state.selectedTrack,
      },
    };
  }

  async restoreAppSnapshot(snapshot: SavedAppSnapshot): Promise<void> {
    const s = snapshot.state;
    const rawPattern = s?.pattern;
    if (rawPattern && typeof rawPattern === 'object' && !Array.isArray(rawPattern)) {
      this.applyPatternData(rawPattern as JamBreakzPatternConfig);
    }

    const rawKit = s?.kit;
    if (rawKit && typeof rawKit === 'object' && !Array.isArray(rawKit)) {
      const kit = rawKit as JamBreakzKitPreset;
      if (kit.master) {
        this.state.masterDelayFb = kit.master.delayFb ?? this.state.masterDelayFb;
        this.state.masterReverbMix = kit.master.reverbMix ?? this.state.masterReverbMix;
        this.state.masterPunch = kit.master.punch ?? this.state.masterPunch;
        this.state.masterCompKnee = kit.master.compKnee ?? this.state.masterCompKnee;
        this.state.masterCompRatio = kit.master.compRatio ?? this.state.masterCompRatio;
        this.state.masterCompAttack = kit.master.compAttack ?? this.state.masterCompAttack;
        this.state.masterCompRelease = kit.master.compRelease ?? this.state.masterCompRelease;
      }
      this.tracks.forEach((tr, idx) => {
        if (Array.isArray(s?.recipes) && isRecipeName(s.recipes[idx])) {
          tr.recipe = s.recipes[idx];
        }
        if (Array.isArray(s?.muted)) tr.muted = Boolean(s.muted[idx]);
        if (Array.isArray(s?.solo)) tr.solo = Boolean(s.solo[idx]);
        if (kit.voiceParams?.[idx]) {
          tr.voiceParams = { ...kit.voiceParams[idx] };
        }
        const fx = kit.fx?.[idx];
        if (fx) {
          tr.pitch = fx.pitch;
          tr.decay = fx.decay;
          tr.reverse = Boolean(fx.reverse);
          tr.drive = fx.drive;
          tr.crush = fx.crush;
          tr.delaySend = fx.delaySend;
          tr.reverbSend = fx.reverbSend;
          tr.volume = fx.volume;
        }
      });
      this.audio.applyKitAudioParams(kit);
    }

    if (typeof s?.activeKit === 'string') {
      this.state.activeKit = s.activeKit;
    }
    if (typeof s?.selectedTrack === 'number' && Number.isFinite(s.selectedTrack)) {
      this.state.selectedTrack = Math.max(0, Math.min(this.tracks.length - 1, Math.trunc(s.selectedTrack)));
    }

    if (typeof snapshot.bpm === 'number' && Number.isFinite(snapshot.bpm)) {
      this._handleBpmChanged(snapshot.bpm);
    }

    const selTr = this.tracks[this.state.selectedTrack];
    const selVoice = selTr.voiceParams || VOICE_RECIPES[selTr.recipe];
    if (selVoice) {
      Object.assign(this.analogVoiceParams, selVoice);
      this.modules.voice.sync();
    }
    this.renderTrackCards();
    this.modules.sequencer.sync();
    this.modules.fx.sync();
    this.modules.fx.syncMasterBusUI();

    if (this.state.audioReady) {
      await this.audio.bakeAllTrackBuffers();
      this.drawAllTrackWaveforms();
    }
  }

  // ---------------------------------------------------------------------------
  // Top-Level & Global Event Bindings
  // ---------------------------------------------------------------------------

  bindEvents(): void {
    // Save Modal
    const saveModalInput = document.getElementById('save-modal-input') as HTMLInputElement | null;
    const submitSaveModal = (): void => {
      const name = (saveModalInput?.value ?? '').trim();
      if (!name) {
        this.showToast('Please enter a preset name', 'on-red');
        return;
      }
      const cb = this.saveModalCallback;
      this.closeSaveModal();
      if (cb) cb(name);
    };

    document.getElementById('save-modal-confirm')?.addEventListener('click', submitSaveModal);
    document.getElementById('save-modal-cancel')?.addEventListener('click', () => this.closeSaveModal());
    document.getElementById('save-modal-close')?.addEventListener('click', () => this.closeSaveModal());
    saveModalInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitSaveModal();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closeSaveModal();
      }
    });

    // Transport Play / Stop (routed through JamSessionBridge)
    this.btnPlay?.addEventListener('click', async () => {
      if (!this.bridge.permissions.canTransport) return;
      if (!this.bridge.isPlaying) {
        await this.bridge.play();
      } else {
        this.bridge.stop();
      }
    });

    // Keyboard shortcuts: Space (Play/Stop), 1..N (Module Tabs)
    window.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        this.btnPlay?.click();
      } else if (this.tabKeyMap[e.key]) {
        this.switchTab(this.tabKeyMap[e.key]);
      }
    });

    // BPM Controls (routed through JamSessionBridge)
    const updateBpm = (val: number): void => {
      if (!this.bridge.permissions.canTempo) return;
      const clamped = Math.max(70, Math.min(200, Math.round(val)));
      this.bridge.setBpm(clamped);
    };
    if (this.bpmInput) {
      bindBpmTextInput({
        input: this.bpmInput,
        getCurrentBpm: () => this.state.bpm,
        minBpm: 70,
        maxBpm: 200,
        canEdit: () => this.bridge.permissions.canTempo,
        onCommitBpm: (bpm) => updateBpm(bpm),
      });
    }
    this.bpmDec?.addEventListener('click', () => updateBpm(this.state.bpm - 1));
    this.bpmInc?.addEventListener('click', () => updateBpm(this.state.bpm + 1));

    // Swing Control
    const swingSlider = document.getElementById('swing-slider') as HTMLInputElement | null;
    const swingVal = document.getElementById('swing-val');
    swingSlider?.addEventListener('input', () => {
      const pct = Number(swingSlider.value);
      this.state.swing = pct / 100;
      if (swingVal) swingVal.textContent = `${pct}%`;
      this.audio.setSwing(this.state.swing);
      this.notifyPatternChangedThrottled();
    });
    swingSlider?.addEventListener('change', () => this.notifyPatternChanged());

    // Breakbeat Pattern Selector + Save/Delete
    const presetSelect = document.getElementById('preset-select') as HTMLSelectElement | null;
    presetSelect?.addEventListener('change', (e) => {
      const sel = e.target as HTMLSelectElement;
      this.loadBreakPattern(sel.value, true);
      const selectedOpt = sel.options[sel.selectedIndex];
      this.showToast(`Loaded breakbeat: ${selectedOpt?.text ?? sel.value}`, 'on-amber');
    });

    document.getElementById('btn-save-pattern')?.addEventListener('click', () => {
      if (!presetSelect) return;
      const existingKey = presetSelect.value;
      const defaultName =
        existingKey.startsWith('user_') && this.userPatterns[existingKey]
          ? (this.userPatterns[existingKey].name ?? 'Break')
          : `Break ${Object.keys(this.userPatterns).length + 1}`;
      this.openSaveModal('SAVE SEQUENCE PRESET', defaultName, (name) => {
        const key = `user_pat_${Date.now()}`;
        this.userPatterns[key] = this.serializeCurrentPattern(name);
        this.persistUserStorage();
        this.refreshUserPresetSelects();
        presetSelect.value = key;
        this.updateDeleteBtnVisibility();
        this.showToast(`Saved sequence: ${name}`, 'on-amber');
      });
    });

    document.getElementById('btn-del-pattern')?.addEventListener('click', () => {
      if (!presetSelect) return;
      const key = presetSelect.value;
      if (!key.startsWith('user_') || !this.userPatterns[key]) return;
      const deletedName = this.userPatterns[key].name ?? key;
      delete this.userPatterns[key];
      this.persistUserStorage();
      presetSelect.value = 'electro';
      this.refreshUserPresetSelects();
      this.loadBreakPattern('electro', true);
      this.showToast(`Deleted sequence: ${deletedName}`, 'on-red');
    });

    // Analog Kit Preset Selector + Save/Delete
    const kitSelect = document.getElementById('kit-select') as HTMLSelectElement | null;
    kitSelect?.addEventListener('change', async (e) => {
      const sel = e.target as HTMLSelectElement;
      const label = sel.options[sel.selectedIndex]?.text ?? sel.value;
      await this.loadKitPreset(sel.value, true);
      await this.audio.auditionTrack(this.state.selectedTrack, 0.9);
      this.showToast(`Baked ${label}`, 'on-cyan');
    });

    document.getElementById('btn-save-kit')?.addEventListener('click', () => {
      if (!kitSelect) return;
      const existingKey = kitSelect.value;
      const defaultName =
        existingKey.startsWith('user_') && this.userKits[existingKey]
          ? this.userKits[existingKey].name
          : `Custom Kit ${Object.keys(this.userKits).length + 1}`;
      this.openSaveModal('SAVE DRUM KIT', defaultName, (name) => {
        const key = `user_kit_${Date.now()}`;
        this.userKits[key] = this.serializeCurrentKit(name);
        this.persistUserStorage();
        this.refreshUserPresetSelects();
        kitSelect.value = key;
        this.updateDeleteBtnVisibility();
        this.showToast(`Saved drum kit: ${name}`, 'on-cyan');
      });
    });

    document.getElementById('btn-del-kit')?.addEventListener('click', async () => {
      if (!kitSelect) return;
      const key = kitSelect.value;
      if (!key.startsWith('user_') || !this.userKits[key]) return;
      const deletedName = this.userKits[key].name;
      delete this.userKits[key];
      this.persistUserStorage();
      kitSelect.value = 'classic';
      this.refreshUserPresetSelects();
      await this.loadKitPreset('classic', this.state.audioReady);
      this.showToast(`Deleted drum kit: ${deletedName}`, 'on-red');
    });

    // Global momentary hold releases (Hold Fill + All-Channel Hold Roll)
    const releaseMomentaryControls = (): void => {
      this.modules.sequencer.setFillActive(false);
      this.modules.fills.releaseHoldRoll();
    };
    window.addEventListener('pointerup', releaseMomentaryControls);
    window.addEventListener('pointercancel', releaseMomentaryControls);

    // Debounced mini-waveform & scope redraw on resize (only redrawing changed canvases)
    let resizeRaf = 0;
    window.addEventListener('resize', () => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        this.drawAllTrackWaveforms(true);
        this.scope.syncDimensions();
      });
    });
  }
}
