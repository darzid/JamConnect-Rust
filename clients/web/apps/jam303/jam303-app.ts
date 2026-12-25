import type { IMidiOutput } from '../shared/audiograph-base.ts';
import { ReductionMeter } from '../shared/controls/reduction-meter.ts';
import { JamConnectApp } from '../shared/jamconnect-app.ts';
import type { AudioParameterDefinition, SequencerStep } from '../shared/types.ts';
import { Jam303AudioGraph } from './jam303-audiograph.ts';
import { jam303PatternCodec, midiNoteToName } from './jam303-codec.ts';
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

function wrapNativeMidiOutput(output: MIDIOutput, getLatencyOffsetMs: () => number): IMidiOutput {
  return {
    id: output.id,
    name: output.name ?? 'MIDI Output',
    send(data: number[], time?: number): void {
      const offsetMs = getLatencyOffsetMs();
      const targetTime = (time ?? performance.now()) + offsetMs;
      output.send(data, targetTime);
    },
    sendControlChange(ccNumber: number, midiValue: number, channel: number): void {
      const ch = Math.max(0, Math.min(15, (channel - 1) | 0));
      const cc = Math.max(0, Math.min(127, Math.round(ccNumber)));
      const val = Math.max(0, Math.min(127, Math.round(midiValue)));
      this.send([0xb0 | ch, cc, val]);
    },
  };
}

export class Jam303App extends JamConnectApp {
  declare audioGraph: Jam303AudioGraph;
  readonly jam303Sequencer: Jam303Sequencer;

  compReductionMeter: ReductionMeter | null = null;
  limiterReductionMeter: ReductionMeter | null = null;

  /** Hardware MIDI latency compensation slider state (independent from JamConnect audio latency comp). */
  midiLatencyCompensationMs = 0;

  private _tempoClicks: number[] = [];
  private _tempoClickIntervals: number[] = [];
  private _tempoClickTimer: number | null = null;
  private _midiAccess: MIDIAccess | null = null;
  private _midiLatencySlider: HTMLInputElement | null = null;
  private _midiLatencyOutput: HTMLElement | null = null;
  private _initialized = false;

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
    this._setupHardwareMidiLatencySlider();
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

  private _setupHardwareMidiLatencySlider(): void {
    this._midiLatencySlider = document.getElementById(
      'latency-compensation',
    ) as HTMLInputElement | null;
    this._midiLatencyOutput = document.getElementById('latency-compensation-value');

    if (this._midiLatencySlider) {
      this.midiLatencyCompensationMs = Number(this._midiLatencySlider.value) || 0;
      if (this._midiLatencyOutput) {
        this._midiLatencyOutput.textContent = String(this.midiLatencyCompensationMs);
      }
      this._midiLatencySlider.addEventListener('input', () => {
        const val = Number(this._midiLatencySlider?.value ?? 0);
        this.midiLatencyCompensationMs = Number.isFinite(val) ? val : 0;
        if (this._midiLatencyOutput) {
          this._midiLatencyOutput.textContent = String(this.midiLatencyCompensationMs);
        }
      });
    }
  }

  override createParameterKnob(
    parameterId: string,
    _parameterControlMapping: AudioParameterDefinition,
  ): void {
    const [deviceName, parameterName] = parameterId.split('.');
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
    this.audioGraph.play303StepNote(
      note,
      Boolean(stepData.accent),
      Boolean(stepData.slide),
      duration,
      time,
    );
  }

  private async _initWebMidi(): Promise<void> {
    if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
      return;
    }

    try {
      const midiAccess = await navigator.requestMIDIAccess();
      this._midiAccess = midiAccess;

      const updateDevices = (): void => {
        if (this.midiInputSelect) {
          const prev = this.midiInputSelect.value;
          this.midiInputSelect.replaceChildren();
          const noneOpt = document.createElement('option');
          noneOpt.value = '';
          noneOpt.textContent = 'No Input';
          this.midiInputSelect.appendChild(noneOpt);

          const inputs = Array.from(midiAccess.inputs.values());
          for (const input of inputs) {
            const opt = document.createElement('option');
            opt.value = input.id;
            opt.textContent = input.name || 'MIDI Input';
            this.midiInputSelect.appendChild(opt);
          }

          if (prev && midiAccess.inputs.has(prev)) {
            this.midiInputSelect.value = prev;
          }
          if (this.midiInputDot) {
            this.midiInputDot.className =
              inputs.length > 0
                ? 'w-2 h-2 rounded-full bg-emerald-400 shadow-sm shadow-emerald-400'
                : 'w-2 h-2 rounded-full bg-slate-500';
          }
        }

        if (this.midiOutputSelect) {
          const prev = this.midiOutputSelect.value;
          this.midiOutputSelect.replaceChildren();
          const noneOpt = document.createElement('option');
          noneOpt.value = '';
          noneOpt.textContent = 'No Output';
          this.midiOutputSelect.appendChild(noneOpt);

          const outputs = Array.from(midiAccess.outputs.values());
          for (const output of outputs) {
            const opt = document.createElement('option');
            opt.value = output.id;
            opt.textContent = output.name || 'MIDI Output';
            this.midiOutputSelect.appendChild(opt);
          }

          if (prev && midiAccess.outputs.has(prev)) {
            this.midiOutputSelect.value = prev;
          }
          if (this.midiOutputDot) {
            this.midiOutputDot.className =
              outputs.length > 0
                ? 'w-2 h-2 rounded-full bg-emerald-400 shadow-sm shadow-emerald-400'
                : 'w-2 h-2 rounded-full bg-slate-500';
          }
        }
      };

      this.midiInputSelect?.addEventListener('change', () => {
        if (this.audioGraph.activeMidiInput) {
          this.audioGraph.activeMidiInput.onmidimessage = null;
        }
        const selectedId = this.midiInputSelect?.value ?? '';
        const input = selectedId ? (this._midiAccess?.inputs.get(selectedId) ?? null) : null;
        this.audioGraph.activeMidiInput = input;
        if (input) {
          input.onmidimessage = (event: MIDIMessageEvent) => this._handleHardwareMidiMessage(event);
        }
      });

      this.midiOutputSelect?.addEventListener('change', () => {
        const selectedId = this.midiOutputSelect?.value ?? '';
        const output = selectedId ? (this._midiAccess?.outputs.get(selectedId) ?? null) : null;
        this.audioGraph.activeMidiOutput = output
          ? wrapNativeMidiOutput(output, () => this.midiLatencyCompensationMs)
          : null;
      });

      midiAccess.onstatechange = updateDevices;
      updateDevices();
    } catch {
      // Hardware MIDI permission denied or unavailable; continue gracefully.
    }
  }

  private _handleHardwareMidiMessage(event: MIDIMessageEvent): void {
    const data = event.data;
    if (!data || data.length < 3) return;
    const status = data[0] & 0xf0;
    const data1 = data[1];
    const data2 = data[2];

    const audioNow = typeof Tone !== 'undefined' ? Tone.now() : 0;
    const scheduledTime = Math.max(audioNow, audioNow + this.midiLatencyCompensationMs / 1000);

    if (status === 0x90 && data2 > 0) {
      const noteName = midiNoteToName(data1);
      this.audioGraph.start303Note(noteName, data2 > 100, scheduledTime, false);
      this.sendLiveMidiNote(data1, data2, true, 0);
    } else if (status === 0x80 || (status === 0x90 && data2 === 0)) {
      this.audioGraph.stop303Note(scheduledTime);
      this.sendLiveMidiNote(data1, 0, false, 0);
    } else if (status === 0xb0) {
      const parameterId = this.audioGraph.getMidiControlParameter(data1);
      if (parameterId) {
        const rangedValue = this.audioGraph.convertNormalizedValue(parameterId, data2 / 127);
        this.applyDeviceParameterChange(parameterId, rangedValue);
      }
    }
  }

  override init(): void {
    if (this._initialized) return;
    this._initialized = true;
    this.setupParameterControls();
    super.init();
    void this._initWebMidi();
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
