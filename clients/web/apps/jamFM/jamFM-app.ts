import { LevelMeter } from '../shared/controls/level-meter.ts';
import { resolveNoteDurationSeconds } from '../shared/hardware-midi.ts';
import { JamConnectApp } from '../shared/jamconnect-app.ts';
import type { AudioParameterDefinition, SequencerStep } from '../shared/types.ts';
import { JamFMAudioGraph } from './jamFM-audiograph.ts';
import {
  jamFmPatternCodec,
  midiNoteToName,
  noteNameToMidi,
  type JamFMStep,
} from './jamfm-codec.ts';
import { JamFMSequencer } from './jamFM-sequencer.ts';

export class JamFMApp extends JamConnectApp {
  readonly fmAudioGraph: JamFMAudioGraph;
  readonly fmSequencer: JamFMSequencer;
  private _activeHardwareMidiNote: number | null = null;

  constructor() {
    const audioGraph = new JamFMAudioGraph();
    super(audioGraph, {
      appType: 'jam-fm',
      defaultDisplayName: 'JamFM',
      themeColorName: 'amber',
      visualizerStrokeColor: '#FBBF24',
      visualizerBackgroundColor: '#151B24',
      defaultBpm: 124,
      patternCodec: jamFmPatternCodec,
      presetStoragePrefix: 'jam-fm',
      noteBridge: {
        onRemoteMidiNote: ({ note, velocity, isOn, scheduledAudioTimeSec, isSequencerPlaying }) => {
          if (isOn) {
            if (isSequencerPlaying && this.sequencer && !this.sequencer.isSequenceEmpty()) {
              return;
            }
            const normVelocity = Math.max(0, Math.min(1, velocity / 127));
            this.fmAudioGraph.startNote(midiNoteToName(note), normVelocity, scheduledAudioTimeSec);
          } else {
            this.fmAudioGraph.stopNote(scheduledAudioTimeSec);
          }
        },
      },
    });

    this.fmAudioGraph = audioGraph;
    this.fmSequencer = new JamFMSequencer(this.fmAudioGraph, this.themeColorName);
    this.fmSequencer.isTransportPlaying = () => this.isSequencerPlaying;
    this.fmSequencer.onLiveNote = (note, velocity, isOn) => {
      const midiNote = noteNameToMidi(note);
      if (midiNote !== null) {
        const vel7 = Math.max(1, Math.min(127, Math.round(velocity * 127)));
        this.sendLiveMidiNote(midiNote, isOn ? vel7 : 0, isOn, 0);
        if (isOn) {
          this.hardwareMidi.sendNoteOn(midiNote, vel7, 0);
        } else {
          this.hardwareMidi.sendNoteOff(midiNote, 0);
        }
      }
    };
    this.sequencer = this.fmSequencer;
  }

  override createParameterKnob(parameterId: string, _def: AudioParameterDefinition): void {
    const [deviceName, parameterName] = parameterId.split('.');
    const deviceKnobs = document.getElementById(`${deviceName}-knobs`);
    const paramsContainer = deviceKnobs?.querySelector('.params-container');
    if (paramsContainer) {
      paramsContainer.insertAdjacentHTML('beforeend', this.createKnobHtml(deviceName, parameterName));
    }
  }

  createKnobHtml(deviceName: string, parameterName: string): string {
    return `
      <div class="device-knob flex flex-col items-center gap-gutter-xs">
        <span class="font-label text-label-sm uppercase tracking-wider text-light-on-surface">${parameterName.toUpperCase()}</span>
        <div class="w-14 h-14 rounded-full metal-knob-bezel p-1 flex items-center justify-center">
          <div id="${deviceName}.${parameterName}" data-value="1" class="knob-dial w-full h-full rounded-full bg-oled-surface border border-oled-outline relative">
            <span class="absolute top-1 left-1/2 -translate-x-1/2 w-1 h-3 rounded-full bg-oled-gold"></span>
          </div>
        </div>
        <span class="non-mixer-element font-mono text-mono-sm tabular-nums text-light-on-surface" data-parameter="${deviceName}.${parameterName}">--</span>
      </div>`;
  }

  override createParameterSwitch(parameterId: string, def: AudioParameterDefinition): void {
    const [deviceName, parameterName] = parameterId.split('.');
    const deviceKnobs = document.getElementById(`${deviceName}-knobs`);
    const paramsContainer = deviceKnobs?.querySelector('.params-container');
    const options = Array.isArray(def.options) ? def.options.map(String) : [];
    const optionNames = Array.isArray(def.optionNames)
      ? def.optionNames.map(String)
      : options.map(String);

    if (paramsContainer) {
      paramsContainer.insertAdjacentHTML(
        'beforeend',
        this.createSwitchHtml(deviceName, parameterName, options, optionNames),
      );
    }
  }

  createSwitchHtml(
    deviceName: string,
    parameterName: string,
    options: string[],
    optionNames: string[],
  ): string {
    const isGrid = options.length > 3;
    const buttonsHtml = options
      .map((option, index) => {
        const activeClass = index === 0 ? 'active-led ' : '';
        const label = optionNames[index] ?? option;
        return `<button type="button" data-parameter="${deviceName}.${parameterName}" data-value="${option}" class="${activeClass}studio-switch-btn tactile-key px-2 py-1 rounded-xs border border-metal-silver-border font-mono text-mono-sm uppercase text-light-on-surface">${label}</button>`;
      })
      .join('');

    const containerClass = isGrid
      ? 'grid grid-cols-3 gap-gutter-xs'
      : 'inline-flex rounded-sm bg-metal-silver-dark border border-metal-silver-border p-gutter-xs gap-gutter-xs';

    return `
      <div class="device-switch flex flex-col items-center gap-gutter-xs">
        <span class="font-label text-label-sm uppercase tracking-wider text-light-on-surface">${parameterName.toUpperCase()}</span>
        <div id="${deviceName}.${parameterName}" class="${containerClass}">${buttonsHtml}</div>
      </div>`;
  }

  override onParameterChange(
    parameterId: string,
    def: AudioParameterDefinition,
    parameterValue: unknown,
    parameterDisplayValue: string | null = null,
  ): void {
    if (parameterDisplayValue !== null) {
      const valueEl = document.querySelector<HTMLElement>(
        `span[data-parameter="${parameterId}"]`,
      );
      if (valueEl) {
        valueEl.textContent = parameterDisplayValue;
      }
    }
    super.onParameterChange(parameterId, def, parameterValue, parameterDisplayValue);
  }

  override onAudioInitialized(): void {
    super.onAudioInitialized();
    if (!this.vuMeter) {
      try {
        this.vuMeter = new LevelMeter(this.audioGraph.output, 'levelmeter-canvas');
        this.vuMeter.start();
      } catch {
        // Level meter canvas optional in minimal/headless markup.
      }
    }
  }

  override playStep(stepIdx: number, time: number): void {
    const pattern = this.fmSequencer.instrumentPatterns.fm;
    const stepData = pattern?.[stepIdx];
    if (stepData && stepData.gate) {
      const noteName = stepData.note ? `${stepData.note}${stepData.octave ?? 2}` : undefined;
      this.playNote('fm', noteName, stepData, stepData.duration ?? '16n', time);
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
    const fmStep = stepData as JamFMStep;
    const velocity = typeof fmStep.velocity === 'number' ? fmStep.velocity : fmStep.accent ? 1 : 0.8;
    const stepDuration = fmStep.duration ?? duration;
    const isSlide = Boolean(fmStep.slide);
    this.fmAudioGraph.playNote(note, velocity, isSlide, stepDuration, time);

    const midiNote = typeof note === 'number' ? note : noteNameToMidi(note);
    if (midiNote !== null) {
      const vel7 = Math.max(1, Math.min(127, Math.round(velocity * 127)));
      const baseSec = resolveNoteDurationSeconds(stepDuration, this.currentBpm);
      const midiDurationSec = isSlide ? baseSec * 1.2 : baseSec * 0.9;
      this.hardwareMidi.sendNoteTrigger(midiNote, vel7, midiDurationSec, 0, time);
    }
  }

  override async onHardwareMidiNoteOn(
    channel: number,
    note: number,
    velocity: number,
  ): Promise<void> {
    await this.fmAudioGraph.initializeAudio();
    const audioNow = typeof Tone !== 'undefined' ? Tone.now() : 0;
    const scheduledTime = Math.max(
      audioNow,
      audioNow + this.hardwareMidi.latencyCompensationMs / 1000,
    );
    this._activeHardwareMidiNote = note;
    this.fmAudioGraph.startNote(midiNoteToName(note), velocity / 127, scheduledTime);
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
      this.fmAudioGraph.stopNote(scheduledTime);
    }
    this.sendLiveMidiNote(note, 0, false, channel);
  }

  override init(): void {
    this.setupParameterControls();
    super.init();
  }
}

const app = new JamFMApp();
app.init();
