import { Knob } from '../shared/controls/knob.ts';
import { LevelMeter } from '../shared/controls/level-meter.ts';
import {
  MultibandCompressorControl,
  type MultibandDiagramParameterId,
} from '../shared/controls/multiband-compressor-control.ts';
import { ReductionMeter } from '../shared/controls/reduction-meter.ts';
import { JamConnectApp } from '../shared/jamconnect-app.ts';
import type {
  AudioParameterDefinition,
  InstrumentPatterns,
  SequencerPreset,
  SequencerStep,
} from '../shared/types.ts';
import {
  Jam909AudioGraph,
  configureJam909AudioContext,
  getImmediateAudioTime,
  isDrumSynthParameter,
} from './jam909-audiograph.ts';
import type { Jam909Parameters } from './jam909-audiograph-params.ts';
import {
  DRUM_TO_MIDI_NOTE,
  isDrumInstrumentName,
  jam909PatternCodec,
  midiNoteToDrum,
  padNoteToMidiNote,
  type DrumInstrumentName,
} from './jam909-codec.ts';
import { JAM909_PRESET_FILES, Jam909Sequencer } from './jam909-sequencer.ts';

const PAD_TRIGGER_VELOCITY = 100;
const ACCENT_MIDI_VELOCITY_THRESHOLD = 115;

export class Jam909App extends JamConnectApp {
  jam909AudioGraph: Jam909AudioGraph;
  jam909Sequencer: Jam909Sequencer;
  renderDebounceTimers: Record<string, ReturnType<typeof setTimeout>>;

  mixerToggle: HTMLInputElement | null;
  nonMixerKnobs: NodeListOf<HTMLElement>;
  nonMixerElements: NodeListOf<HTMLElement>;
  deviceKnobs: NodeListOf<HTMLElement>;
  deviceKnobTitleButtons: NodeListOf<HTMLElement>;

  multibandControl: MultibandCompressorControl | null = null;
  compReductionMeter: ReductionMeter | null = null;
  limiterReductionMeter: ReductionMeter | null = null;

  private _paramDisplayEls: Map<string, HTMLElement> = new Map();
  private _padButtonsByInst: Map<string, HTMLButtonElement[]> = new Map();

  constructor() {
    configureJam909AudioContext();
    const audioGraph = new Jam909AudioGraph();
    super(audioGraph, {
      appType: 'jam909',
      defaultDisplayName: 'Jam909',
      themeColorName: 'amber',
      visualizerStrokeColor: '#FBBF24',
      visualizerBackgroundColor: '#151B24',
      defaultBpm: 120,
      patternCodec: jam909PatternCodec,
      presetStoragePrefix: 'jam909',
      noteBridge: {
        onRemoteMidiNote: ({ note, velocity, isOn, scheduledAudioTimeSec }) => {
          if (!isOn) return;
          const drum = midiNoteToDrum(note);
          if (!drum) return;
          const audioNow = typeof Tone !== 'undefined' ? Tone.now() : 0;
          const playAt = Math.max(audioNow, scheduledAudioTimeSec);
          this.playDrum(drum, playAt, velocity >= ACCENT_MIDI_VELOCITY_THRESHOLD);
        },
        toMidiMessage: (_instrumentName, note, velocity, isOn) => {
          const midiNote = padNoteToMidiNote(note);
          if (midiNote === null) return null;
          return { channel: 0, note: midiNote, velocity, isOn };
        },
      },
    });
    this.jam909AudioGraph = audioGraph;
    this.renderDebounceTimers = {};

    this.jam909Sequencer = new Jam909Sequencer(this.jam909AudioGraph, this.themeColorName);
    this.sequencer = this.jam909Sequencer;

    this.mixerToggle = document.getElementById('mixer-toggle') as HTMLInputElement | null;
    this.nonMixerKnobs = document.querySelectorAll<HTMLElement>('.non-mixer-knob');
    this.nonMixerElements = document.querySelectorAll<HTMLElement>('.non-mixer-element');
    this.deviceKnobs = document.querySelectorAll<HTMLElement>('.device-knobs');
    this.deviceKnobTitleButtons = document.querySelectorAll<HTMLElement>('.device-knobs-title');
    this.deviceKnobTitleButtons.forEach((button) => {
      button.title = button.innerText;
    });
    this.mixerToggle?.addEventListener('click', () => this.expandCollapseAllDevices());

    document.querySelectorAll<HTMLElement>('span[data-parameter]').forEach((el) => {
      const paramId = el.dataset.parameter;
      if (paramId) this._paramDisplayEls.set(paramId, el);
    });
    document.querySelectorAll<HTMLButtonElement>('button[data-pad-inst]').forEach((btn) => {
      const inst = btn.dataset.padInst;
      if (!inst) return;
      const list = this._padButtonsByInst.get(inst) ?? [];
      list.push(btn);
      this._padButtonsByInst.set(inst, list);
    });

    try {
      const mbParams = this.jam909AudioGraph.jam909Params.multibandCompressor;
      this.multibandControl = new MultibandCompressorControl({
        compressor: this.audioGraph.masterMultibandCompressor,
        parameterDefs: {
          'multibandCompressor.lowFrequency': mbParams.lowFrequency,
          'multibandCompressor.highFrequency': mbParams.highFrequency,
          'multibandCompressor.lowThreshold': mbParams.lowThreshold,
          'multibandCompressor.midThreshold': mbParams.midThreshold,
          'multibandCompressor.highThreshold': mbParams.highThreshold,
        },
        onParameterChange: (
          parameterId: MultibandDiagramParameterId,
          value: number,
          displayValue: string,
        ) => {
          const [, paramName] = parameterId.split('.');
          const def =
            this.jam909AudioGraph.jam909Params.multibandCompressor[
              paramName as keyof Jam909Parameters['multibandCompressor']
            ];
          if (def) {
            this.onParameterChange(parameterId, def, value, displayValue);
          }
        },
      });
    } catch {
      this.multibandControl = null;
    }

    try {
      this.compReductionMeter = new ReductionMeter(
        this.audioGraph.devices.effects.compressor,
        'comp-reductionmeter-canvas',
        { direction: 'Horizontal' },
      );
    } catch {
      this.compReductionMeter = null;
    }
    try {
      this.limiterReductionMeter = new ReductionMeter(
        this.audioGraph.devices.effects.limiter,
        'limiter-reductionmeter-canvas',
        { direction: 'Horizontal' },
      );
    } catch {
      this.limiterReductionMeter = null;
    }

    this.tabControl.onTabChange = (tabTitle) => {
      this._syncSoundTabMeters(tabTitle);
    };

    this.setupParameterControls();
  }

  get mixerMode(): boolean {
    return this.mixerToggle?.checked ?? false;
  }

  override createParameterKnob(
    parameterId: string,
    _parameterControlMapping: AudioParameterDefinition,
  ): void {
    const [deviceName, parameterName] = parameterId.split('.');
    if (deviceName === 'multibandCompressor') return;
    const deviceKnobs = document.getElementById(`${deviceName}-knobs`);
    if (!deviceKnobs) return;
    if (deviceName === 'compressor' || deviceName === 'limiter') {
      deviceKnobs.appendChild(this.createMasterBusKnobElement(deviceName, parameterName));
      return;
    }
    deviceKnobs.appendChild(this.createKnobElement(deviceName, parameterName));
  }

  createMasterBusKnobElement(deviceName: string, parameterName: string): HTMLElement {
    const parameterId = `${deviceName}.${parameterName}`;

    const wrap = document.createElement('div');
    wrap.className = 'flex flex-col items-center gap-gutter-xs';

    const label = document.createElement('span');
    label.className = 'font-label text-label-sm uppercase tracking-wider text-light-on-surface';
    label.textContent = parameterName.toUpperCase();

    const bezel = document.createElement('div');
    bezel.className = 'w-16 h-16 rounded-full metal-knob-bezel p-1 flex items-center justify-center';

    const dial = document.createElement('div');
    dial.id = parameterId;
    dial.dataset.value = '0.4';
    dial.className = 'knob-dial w-full h-full rounded-full bg-oled-surface border border-oled-outline relative';

    const indicator = document.createElement('span');
    indicator.className = 'absolute top-1.5 left-1/2 -translate-x-1/2 w-1 h-3.5 rounded-full bg-oled-blue';

    dial.appendChild(indicator);
    bezel.appendChild(dial);

    const readout = document.createElement('span');
    readout.className = 'font-mono text-mono-sm tabular-nums text-light-on-surface';
    readout.dataset.parameter = parameterId;
    readout.textContent = '--';

    wrap.append(label, bezel, readout);
    return wrap;
  }

  createKnobElement(deviceName: string, parameterName: string): HTMLElement {
    const mixerKnobs: Record<string, string> = {
      reverb: 'decay',
      distortion: 'distortion',
      '*': 'level',
    };

    const isMixerKnob = mixerKnobs[deviceName]
      ? mixerKnobs[deviceName] === parameterName
      : mixerKnobs['*'] === parameterName;

    const wrapper = document.createElement('div');
    wrapper.className = `device-knob ${isMixerKnob ? 'mixer-knob' : 'non-mixer-knob'} flex flex-col items-center gap-0.5`;

    const label = document.createElement('span');
    label.className = 'non-mixer-element font-label text-[10px] uppercase tracking-wider text-light-on-surface';
    label.textContent = parameterName.toUpperCase();
    wrapper.appendChild(label);

    const bezel = document.createElement('div');
    bezel.className = 'w-12 h-12 rounded-full metal-knob-bezel p-1 flex items-center justify-center';

    const dial = document.createElement('div');
    dial.id = `${deviceName}.${parameterName}`;
    dial.dataset.value = '1';
    dial.className = `knob-dial${parameterName === 'level' ? ' can-disable' : ''} w-full h-full rounded-full bg-oled-surface border border-oled-outline relative`;

    const indicator = document.createElement('span');
    indicator.className = 'absolute top-1 left-1/2 -translate-x-1/2 w-1 h-2.5 rounded-full bg-oled-blue';
    dial.appendChild(indicator);
    bezel.appendChild(dial);
    wrapper.appendChild(bezel);

    const readout = document.createElement('span');
    readout.className = 'non-mixer-element font-mono text-[10px] tabular-nums text-light-on-surface mb-1';
    readout.dataset.parameter = `${deviceName}.${parameterName}`;
    readout.textContent = '100';
    wrapper.appendChild(readout);

    return wrapper;
  }

  override setupParameterKnob(
    parameterId: string,
    def: AudioParameterDefinition,
    defaultValue: number,
  ): void {
    if (MultibandCompressorControl.handlesParameter(parameterId)) {
      this.multibandControl?.setParameterValue(parameterId, defaultValue, true);
      return;
    }

    if (parameterId.startsWith('multibandCompressor.')) {
      const min = def.range?.min ?? 0;
      const max = def.range?.max ?? 1;
      const step = def.range?.step ?? null;
      const multiplier = def.range?.displayValueMultiplier ?? 1;

      const formatMbValue = (val: number): string => {
        if (parameterId.endsWith('Attack')) {
          return `${(val * multiplier).toFixed(1)} ms`;
        }
        if (parameterId.endsWith('Release')) {
          return `${Math.round(val * multiplier)} ms`;
        }
        return val.toFixed(2);
      };

      const knob = new Knob(
        parameterId,
        (val) => {
          const el = document.getElementById(parameterId);
          if (el) {
            const ariaVal =
              parameterId.endsWith('Attack')
                ? Number((val * multiplier).toFixed(1))
                : parameterId.endsWith('Release')
                  ? Math.round(val * multiplier)
                  : Number(val.toFixed(2));
            el.setAttribute('aria-valuenow', String(ariaVal));
          }
          this.onParameterChange(parameterId, def, val, formatMbValue(val));
        },
        defaultValue,
        min,
        max,
        step,
      );

      knob.knob.addEventListener('keydown', (e: KeyboardEvent) => {
        const delta = (step ?? (max - min) / 100) * (e.shiftKey ? 5 : 1);
        if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
          e.preventDefault();
          knob.value = knob.value + delta;
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
          e.preventDefault();
          knob.value = knob.value - delta;
        }
      });

      this.parameterControls.knobs[parameterId] = knob;
      return;
    }

    super.setupParameterKnob(parameterId, def, defaultValue);
  }

  override applyDeviceParameterChange(parameterId: string, value: unknown): void {
    if (this.multibandControl?.handlesParameter(parameterId) && typeof value === 'number') {
      this.multibandControl.setParameterValue(parameterId, value, true);
      return;
    }
    super.applyDeviceParameterChange(parameterId, value);
  }

  override createParameterSwitch(
    parameterId: string,
    parameterControlMapping: AudioParameterDefinition,
  ): void {
    const [deviceName, parameterName] = parameterId.split('.');
    const deviceSwitches = document.getElementById(`${deviceName}-knobs`);
    if (!deviceSwitches) return;

    const options = Array.isArray(parameterControlMapping.options)
      ? parameterControlMapping.options.map((o) => String(o))
      : [];
    const optionNames = Array.isArray(parameterControlMapping.optionNames)
      ? parameterControlMapping.optionNames.map((o) => String(o))
      : options;

    deviceSwitches.appendChild(
      this.createSwitchElement(deviceName, parameterName, options, optionNames),
    );
  }

  createSwitchElement(
    deviceName: string,
    parameterName: string,
    options: string[],
    optionNames: string[],
  ): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'device-switch non-mixer-knob w-full flex flex-col items-center gap-gutter-xs';

    const label = document.createElement('span');
    label.className = 'font-label text-label-sm uppercase tracking-wider text-light-on-surface';
    label.textContent = parameterName.toUpperCase();
    wrapper.appendChild(label);

    const group = document.createElement('div');
    group.id = `${deviceName}.${parameterName}`;
    group.className =
      'w-full inline-flex flex-wrap items-center justify-center rounded-sm bg-metal-silver-dark border border-metal-silver-border p-gutter-xs gap-gutter-xs';

    options.forEach((option, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.parameter = `${deviceName}.${parameterName}`;
      btn.dataset.value = option;
      btn.className = `${index === 0 ? 'active-led ' : ''}studio-switch-btn tactile-key px-2 py-1 rounded-xs border border-metal-silver-border font-mono text-mono-sm uppercase text-light-on-surface`;
      btn.textContent = optionNames[index] ?? option;
      group.appendChild(btn);
    });

    wrapper.appendChild(group);
    return wrapper;
  }

  override onAudioInitialized(): void {
    super.onAudioInitialized();
    if (!this.vuMeter) {
      try {
        this.vuMeter = new LevelMeter(this.audioGraph.output, 'levelmeter-canvas');
        this.vuMeter.start();
      } catch {
        // Level meter optional in minimal/headless markup.
      }
    }
    this._syncSoundTabMeters(this.tabControl.activeTab);
    void this._prerenderAllDrums();
  }

  private _syncSoundTabMeters(activeTab: string | null): void {
    const showSoundMeters = this.audioGraph.isAudioStarted && activeTab === 'SOUND';
    if (showSoundMeters) {
      this.multibandControl?.start();
      this.compReductionMeter?.invalidateSize();
      this.compReductionMeter?.start();
      this.limiterReductionMeter?.invalidateSize();
      this.limiterReductionMeter?.start();
    } else {
      this.multibandControl?.stop();
      this.compReductionMeter?.stop();
      this.limiterReductionMeter?.stop();
    }
  }

  expandCollapseAllDevices(): void {
    const isMixer = this.mixerMode;
    this.deviceKnobs.forEach((container) => container.classList.toggle('expanded', !isMixer));
    this.deviceKnobTitleButtons.forEach((button) => {
      button.innerText = isMixer ? '🔻' + button.title : button.title;
    });
    this.nonMixerKnobs.forEach((nonMixerKnob) => nonMixerKnob.classList.toggle('hidden', isMixer));
    this.nonMixerElements.forEach((nonMixerElement) =>
      nonMixerElement.classList.toggle('hidden', isMixer),
    );
  }

  expandCollapseDevice(padBtn: HTMLElement): void {
    const parent = padBtn.parentElement;
    if (!parent) return;
    padBtn.innerText = padBtn.innerText.startsWith('🔻')
      ? '🔺️' + padBtn.title
      : '🔻' + padBtn.title;
    const isExpanded = padBtn.innerText.startsWith('🔺️');
    parent.classList.toggle('expanded', isExpanded);

    const instrumentNonMixerKnobs = parent.querySelectorAll<HTMLElement>('.non-mixer-knob');
    instrumentNonMixerKnobs.forEach((knob) => knob.classList.toggle('hidden'));

    const instrumentNonMixerElements = parent.querySelectorAll<HTMLElement>('.non-mixer-element');
    instrumentNonMixerElements.forEach((element) => element.classList.toggle('hidden'));
  }

  override playNote(
    instrumentName: string,
    _note: string | number | undefined,
    stepData: SequencerStep,
    _duration: string | number,
    time: number,
  ): void {
    const isAccent = Boolean(stepData.accent);
    this.playDrum(instrumentName, time, isAccent);
    if (isDrumInstrumentName(instrumentName)) {
      this.hardwareMidi.sendNoteTrigger(
        DRUM_TO_MIDI_NOTE[instrumentName],
        isAccent ? 127 : 96,
        0.05,
        0,
        time,
      );
    }
  }

  playDrum(instrumentName: string, time: number, accent: boolean): void {
    this.jam909AudioGraph.triggerDrumHit(instrumentName, time, accent);
  }

  override onParameterChange(
    parameterId: string,
    parameterControlMapping: AudioParameterDefinition,
    parameterValue: unknown,
    parameterDisplayValue: string | null = null,
  ): void {
    if (parameterDisplayValue !== null) {
      let displayEl = this._paramDisplayEls.get(parameterId) ?? null;
      if (!displayEl) {
        displayEl = document.querySelector<HTMLElement>(`span[data-parameter="${parameterId}"]`);
        if (displayEl) this._paramDisplayEls.set(parameterId, displayEl);
      }
      if (displayEl && displayEl.textContent !== parameterDisplayValue) {
        displayEl.textContent = parameterDisplayValue;
      }
    }

    super.onParameterChange(
      parameterId,
      parameterControlMapping,
      parameterValue,
      parameterDisplayValue,
    );

    if (this.audioGraph.isAudioStarted && isDrumSynthParameter(parameterId)) {
      const [instrumentName] = parameterId.split('.');
      if (isDrumInstrumentName(instrumentName)) {
        // 1. Lazily mount live synth for immediate audition while tweaking this voice.
        this.jam909AudioGraph.enterLiveMode(instrumentName);

        // 2. Clear pending debounce timer.
        if (this.renderDebounceTimers[instrumentName]) {
          clearTimeout(this.renderDebounceTimers[instrumentName]);
        }

        // 3. Debounce serialized offline sample re-render after user pauses tweaking.
        this.renderDebounceTimers[instrumentName] = setTimeout(() => {
          void this._rerenderDrumSample(instrumentName);
        }, 400);
      }
    }
  }

  private _setInstrumentRenderingState(instrumentName: DrumInstrumentName, rendering: boolean): void {
    const buttons = this._padButtonsByInst.get(instrumentName);
    if (!buttons) return;
    buttons.forEach((button) => button.classList.toggle('rendering', rendering));
  }

  private _prerenderAllDrums(): Promise<void> {
    return this.jam909AudioGraph.prerenderAllDrums({
      onStart: (inst) => this._setInstrumentRenderingState(inst, true),
      onComplete: (inst) => this._setInstrumentRenderingState(inst, false),
      onError: (inst, err) => {
        this._setInstrumentRenderingState(inst, false);
        console.error(`Failed to pre-render drum sample ${inst}`, err);
      },
    });
  }

  private _rerenderDrumSample(instrumentName: DrumInstrumentName): Promise<void> {
    return this.jam909AudioGraph.enqueueDrumRender(instrumentName, {
      onStart: (inst) => this._setInstrumentRenderingState(inst, true),
      onComplete: (inst) => this._setInstrumentRenderingState(inst, false),
      onError: (inst, err) => {
        this._setInstrumentRenderingState(inst, false);
        console.error(`Failed to render drum sample ${inst}`, err);
      },
    });
  }

  private async _loadBuiltInPresets(): Promise<void> {
    if (this.jam909Sequencer.presetSelect && this.jam909Sequencer.presetSelect.options.length === 0) {
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '-- Select Preset --';
      this.jam909Sequencer.presetSelect.appendChild(placeholder);
    }

    await Promise.all(
      JAM909_PRESET_FILES.map(async ({ name, file }) => {
        try {
          const response = await fetch(`./presets/${file}`);
          if (!response.ok) return;
          const data = (await response.json()) as SequencerPreset | InstrumentPatterns;
          this.jam909Sequencer.registerBuiltInPreset(name, data);
        } catch {
          // Optional built-in presets; ignore if unavailable offline.
        }
      }),
    );
  }

  private _triggerPadNow(inst: DrumInstrumentName): void {
    const now = getImmediateAudioTime(this.audioGraph.getAudioContext());
    this.playDrum(inst, now, false);
    this.sendLiveMidiNote(DRUM_TO_MIDI_NOTE[inst], PAD_TRIGGER_VELOCITY, true);
    this.hardwareMidi.sendNoteTrigger(
      DRUM_TO_MIDI_NOTE[inst],
      PAD_TRIGGER_VELOCITY,
      0.05,
      0,
      now,
    );
  }

  override init(): void {
    super.init();

    // Bind PADS tab buttons and SOUND tab header pad buttons.
    document.querySelectorAll<HTMLButtonElement>('button.jam-pad').forEach((padBtn) => {
      padBtn.addEventListener('pointerdown', (e: PointerEvent) => {
        if (this.tabControl.activeTab === 'SOUND' && this.mixerMode) {
          this.expandCollapseDevice(padBtn);
          return;
        }

        const inst = padBtn.dataset.padInst;
        if (!inst || !isDrumInstrumentName(inst)) return;

        e.preventDefault();
        if (this.audioGraph.isAudioStarted) {
          this._triggerPadNow(inst);
          return;
        }
        void this.audioGraph.initializeAudio().then(() => {
          this._triggerPadNow(inst);
        });
      });
    });

    void this._loadBuiltInPresets();
  }
}

const app = new Jam909App();
app.init();
