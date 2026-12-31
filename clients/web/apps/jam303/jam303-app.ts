import { Knob } from '../shared/controls/knob.ts';
import {
  MultibandCompressorControl,
  type MultibandDiagramParameterId,
} from '../shared/controls/multiband-compressor-control.ts';
import { ReductionMeter } from '../shared/controls/reduction-meter.ts';
import { resolveNoteDurationSeconds } from '../shared/hardware-midi.ts';
import { JamConnectApp } from '../shared/jamconnect-app.ts';
import type { AudioParameterDefinition, SequencerStep } from '../shared/types.ts';
import { Jam303AudioGraph } from './jam303-audiograph.ts';
import type { Jam303Parameters } from './jam303-audiograph-params.ts';
import { jam303PatternCodec, midiNoteToName, noteNameToMidi } from './jam303-codec.ts';
import { Jam303Sequencer } from './jam303-sequencer.ts';

function filterOutliers(valuesInput: number[]): { filtered: number[]; outliers: number[] } {
  const values = valuesInput.slice().sort((a, b) => a - b);
  const q1 = values[Math.floor(values.length / 4)];
  const q3 = values[Math.min(values.length - 1, Math.ceil(values.length * 0.75))];
  const iqr = q3 - q1;
  const maxValue = q3 + iqr * 1.5;
  const minValue = q1 - iqr * 1.5;
  const outliers = values.filter((x) => x < minValue || x > maxValue);
  const filtered = values.filter((x) => x <= maxValue && x >= minValue);
  return { filtered: filtered.length > 0 ? filtered : values, outliers };
}

export class Jam303App extends JamConnectApp {
  declare audioGraph: Jam303AudioGraph;
  readonly jam303Sequencer: Jam303Sequencer;

  multibandControl: MultibandCompressorControl | null = null;
  compReductionMeter: ReductionMeter | null = null;
  limiterReductionMeter: ReductionMeter | null = null;

  private _tempoClicks: number[] = [];
  private _tempoClickIntervals: number[] = [];
  private _tempoClickTimer: number | null = null;
  private _activeHardwareMidiNote: number | null = null;
  private _initialized = false;

  get midiLatencyCompensationMs(): number {
    return this.hardwareMidi.latencyCompensationMs;
  }

  set midiLatencyCompensationMs(ms: number) {
    this.hardwareMidi.latencyCompensationMs = ms;
  }

  constructor() {
    const audioGraph = new Jam303AudioGraph();
    const appRef: { current: Jam303App | null } = { current: null };

    super(audioGraph, {
      appType: 'jam303',
      defaultDisplayName: 'Jam303',
      themeColorName: 'emerald',
      visualizerStrokeColor: '#62DF7D',
      visualizerBackgroundColor: '#151B24',
      defaultBpm: 124,
      patternCodec: jam303PatternCodec,
      presetStoragePrefix: 'jam303',
      noteBridge: {
        onRemoteMidiNote: (input) => {
          const app = appRef.current;
          if (input.isSequencerPlaying && app?.sequencer && !app.sequencer.isSequenceEmpty()) {
            return;
          }
          const noteName = midiNoteToName(input.note);
          if (input.isOn) {
            audioGraph.start303Note(
              noteName,
              input.velocity > 100,
              input.scheduledAudioTimeSec,
              false,
            );
          } else {
            audioGraph.stop303Note(input.scheduledAudioTimeSec);
          }
        },
      },
    });
    appRef.current = this;

    const seq = new Jam303Sequencer(this.audioGraph, this.themeColorName);
    seq.isTransportPlaying = () => this.isSequencerPlaying;
    this.jam303Sequencer = seq;
    this.sequencer = seq;

    try {
      const mbParams = this.audioGraph.params.multibandCompressor;
      this.multibandControl = new MultibandCompressorControl({
        compressor: this.audioGraph.masterMultibandCompressor,
        parameterDefs: {
          'multibandCompressor.lowFrequency': mbParams.lowFrequency,
          'multibandCompressor.highFrequency': mbParams.highFrequency,
          'multibandCompressor.lowThreshold': mbParams.lowThreshold,
          'multibandCompressor.midThreshold': mbParams.midThreshold,
          'multibandCompressor.highThreshold': mbParams.highThreshold,
        },
        onParameterChange: (parameterId: MultibandDiagramParameterId, value: number, displayValue: string) => {
          const [, paramName] = parameterId.split('.');
          const def =
            this.audioGraph.params.multibandCompressor[
              paramName as keyof Jam303Parameters['multibandCompressor']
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

    this._setupTapTempo();
  }

  private _setupTapTempo(): void {
    const tempoLabel = document.getElementById('tempo-label');
    if (!tempoLabel) return;

    const resetThresholdMs = 1000;
    let previousOutliers: number[] = [];

    tempoLabel.addEventListener('click', () => {
      tempoLabel.style.animation = 'none';
      void tempoLabel.offsetHeight;
      tempoLabel.style.animation = '';
      tempoLabel.classList.add('beat');

      if (this._tempoClickTimer !== null) {
        window.clearTimeout(this._tempoClickTimer);
        this._tempoClickTimer = null;
      }

      const timestamp = performance.now();
      let averageBpm: number | null = null;

      if (this._tempoClicks.length > 1) {
        const lastClick = this._tempoClicks[this._tempoClicks.length - 1];
        const interval = timestamp - lastClick;
        this._tempoClickIntervals.push(interval);

        let intervals = this._tempoClickIntervals;
        if (this._tempoClickIntervals.length > 4) {
          const result = filterOutliers(this._tempoClickIntervals);
          intervals = result.filtered;
          for (const outlier of result.outliers) {
            if (previousOutliers.includes(outlier)) {
              const idx = this._tempoClickIntervals.indexOf(outlier);
              if (idx >= 0) {
                this._tempoClickIntervals.splice(idx, 1);
              }
            }
          }
          previousOutliers = result.outliers;
        }

        const avgInterval = intervals.reduce((sum, val) => sum + val, 0) / intervals.length;
        if (avgInterval > 0) {
          averageBpm = Math.round(60000 / avgInterval);
          if (this.tempoVal) {
            this.tempoVal.value = String(averageBpm);
          }
        }
      }

      this._tempoClicks.push(timestamp);

      this._tempoClickTimer = window.setTimeout(() => {
        this._tempoClicks = [];
        this._tempoClickIntervals = [];
        previousOutliers = [];
        this._tempoClickTimer = null;
        if (averageBpm !== null) {
          this.updateBpm(averageBpm);
        }
      }, resetThresholdMs);
    });
  }

  override createParameterKnob(
    parameterId: string,
    _parameterControlMapping: AudioParameterDefinition,
  ): void {
    const [deviceName, parameterName] = parameterId.split('.');
    if (deviceName === 'multibandCompressor') return;
    const deviceKnobs = document.getElementById(`${deviceName}-knobs`);
    if (!deviceKnobs) return;

    const indicatorColor = parameterName === 'accent' ? 'bg-oled-amber' : 'bg-oled-blue';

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
    indicator.className = `absolute top-1.5 left-1/2 -translate-x-1/2 w-1 h-3.5 rounded-full ${indicatorColor}`;

    dial.appendChild(indicator);
    bezel.appendChild(dial);

    const readout = document.createElement('span');
    readout.className = 'font-mono text-mono-sm tabular-nums text-light-on-surface';
    readout.dataset.parameter = parameterId;
    readout.textContent = '--';

    wrap.append(label, bezel, readout);
    deviceKnobs.appendChild(wrap);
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
    const deviceSwitches = document.getElementById(`${deviceName}-switches`);
    if (!deviceSwitches) return;

    const options = Array.isArray(parameterControlMapping.options)
      ? parameterControlMapping.options
      : [];
    const optionNames = Array.isArray(parameterControlMapping.optionNames)
      ? parameterControlMapping.optionNames
      : options;

    const row = document.createElement('div');
    row.className = 'device-switch flex flex-wrap items-center justify-between gap-gutter-sm';

    const label = document.createElement('span');
    label.className = 'font-label text-label-sm uppercase tracking-wider text-light-on-surface';
    label.textContent = parameterName.toUpperCase();

    const group = document.createElement('div');
    group.id = parameterId;
    group.className =
      'inline-flex flex-wrap rounded-sm bg-metal-silver-dark border border-metal-silver-border p-gutter-xs gap-gutter-xs';

    options.forEach((option, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.parameter = parameterId;
      btn.dataset.value = option;
      btn.className = `${index === 0 ? 'active-led ' : ''}studio-switch-btn tactile-key px-2 py-1 rounded-xs border border-metal-silver-border font-mono text-mono-sm uppercase text-light-on-surface`;
      btn.textContent = optionNames[index] ?? option;
      group.appendChild(btn);
    });

    row.append(label, group);
    deviceSwitches.appendChild(row);
  }

  override onParameterChange(
    parameterId: string,
    def: AudioParameterDefinition,
    parameterValue: unknown,
    parameterDisplayValue: string | null = null,
  ): void {
    super.onParameterChange(parameterId, def, parameterValue, parameterDisplayValue);
    const readout = document.querySelector<HTMLElement>(`span[data-parameter="${parameterId}"]`);
    if (readout && parameterDisplayValue !== null) {
      readout.textContent = parameterDisplayValue;
    }
  }

  override onAudioInitialized(): void {
    super.onAudioInitialized();
    this.multibandControl?.start();
    this.compReductionMeter?.start();
    this.limiterReductionMeter?.start();
    if (this.isSequencerPlaying) {
      this.audioGraph.start();
    }
  }

  override updateTransportUI(isPlaying: boolean): void {
    super.updateTransportUI(isPlaying);
    if (this.audioGraph.isAudioStarted) {
      if (isPlaying) {
        this.audioGraph.start();
      } else {
        this.audioGraph.stop();
      }
    }
  }

  override playNote(
    _instrumentName: string,
    note: string | number | undefined,
    stepData: SequencerStep,
    duration: string | number,
    time: number,
  ): void {
    if (note === undefined) return;
    const isAccent = Boolean(stepData.accent);
    const isSlide = Boolean(stepData.slide);
    this.audioGraph.play303StepNote(note, isAccent, isSlide, duration, time);

    const midiNote = noteNameToMidi(note);
    if (midiNote !== null) {
      const baseSec = resolveNoteDurationSeconds(duration, this.currentBpm);
      // Extend gate slightly on slide steps so hardware 303 synths trigger legato glide.
      const midiDurationSec = isSlide ? baseSec * 1.25 : baseSec * 0.85;
      this.hardwareMidi.sendNoteTrigger(midiNote, isAccent ? 127 : 100, midiDurationSec, 0, time);
    }
  }

  override async onHardwareMidiNoteOn(
    channel: number,
    note: number,
    velocity: number,
  ): Promise<void> {
    await this.audioGraph.initializeAudio();
    const audioNow = typeof Tone !== 'undefined' ? Tone.now() : 0;
    const scheduledTime = Math.max(
      audioNow,
      audioNow + this.hardwareMidi.latencyCompensationMs / 1000,
    );
    const slide = this._activeHardwareMidiNote !== null && this._activeHardwareMidiNote !== note;
    this._activeHardwareMidiNote = note;
    this.audioGraph.start303Note(midiNoteToName(note), velocity > 100, scheduledTime, slide);
    this.sendLiveMidiNote(note, velocity, true, channel);
  }

  override onHardwareMidiNoteOff(channel: number, note: number): void {
    if (this._activeHardwareMidiNote === null || this._activeHardwareMidiNote === note) {
      this._activeHardwareMidiNote = null;
      const audioNow = typeof Tone !== 'undefined' ? Tone.now() : 0;
      const scheduledTime = Math.max(
        audioNow,
        audioNow + this.hardwareMidi.latencyCompensationMs / 1000,
      );
      this.audioGraph.stop303Note(scheduledTime);
    }
    this.sendLiveMidiNote(note, 0, false, channel);
  }

  override init(): void {
    if (this._initialized) return;
    this._initialized = true;
    this.setupParameterControls();
    super.init();
  }
}

let bootStarted = false;
function bootJam303(): void {
  if (bootStarted) return;
  bootStarted = true;
  const app = new Jam303App();
  app.init();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootJam303, { once: true });
  } else {
    bootJam303();
  }
}
