import { SequencerBase } from '../shared/sequencer-base.ts';
import type { InstrumentPatterns, SequencerPreset, SequencerStep } from '../shared/types.ts';
import type { JamFMAudioGraph } from './jamFM-audiograph.ts';
import { JAMFM_DURATIONS, JAMFM_NOTES, type JamFMStep } from './jamfm-codec.ts';

export type { JamFMStep };

const DEFAULT_PRESETS: Record<string, InstrumentPatterns> = {
  Empty: {
    fm: Array.from({ length: 16 }, () => ({
      note: 'C',
      octave: 2,
      gate: true,
      accent: true,
      slide: false,
      velocity: 0.8,
      duration: '16n',
    })),
  },
};

export class JamFMSequencer extends SequencerBase {
  fmAudioGraph: JamFMAudioGraph;

  /** Hook wired by `JamFMApp` so step-record LED tracking respects ClockLookaheadScheduler state. */
  isTransportPlaying: () => boolean = () => false;

  /** Optional hook wired by `JamFMApp` to broadcast live piano key presses over WebRTC MIDI. */
  onLiveNote: ((note: string, velocity: number, isOn: boolean) => void) | null = null;

  randomizePatternBtn: HTMLButtonElement | null;
  piano: HTMLElement | null;
  pianoNoteButtons: NodeListOf<HTMLButtonElement>;
  currentOctave: number;
  pianoStep: HTMLElement | null;
  recStepBtn: HTMLButtonElement | null;
  prevStepBtn: HTMLButtonElement | null;
  nextStepBtn: HTMLButtonElement | null;
  restStepToggleBtn: HTMLButtonElement | null;
  accentStepToggleBtn: HTMLButtonElement | null;
  slideStepToggleBtn: HTMLButtonElement | null;
  octaveUpStepToggleBtn: HTMLButtonElement | null;
  octaveDownStepToggleBtn: HTMLButtonElement | null;

  constructor(
    audioGraph: JamFMAudioGraph,
    themeColorName: string,
    defaultPresets: Record<string, SequencerPreset | InstrumentPatterns> = DEFAULT_PRESETS,
    storagePrefix = 'jam-fm',
  ) {
    super(audioGraph, themeColorName, defaultPresets, storagePrefix);
    this.fmAudioGraph = audioGraph;

    // SequencerBase resolves the first instrument key from `devices.instruments` (`"synth"`),
    // while JamFM patterns are stored under `"fm"` matching the legacy schema & presets.
    this.selectedInstrumentName = 'fm';
    this.instrumentPatterns = { fm: this.createEmptyPattern() };

    this.addStepSelect('note', 'emerald', [...JAMFM_NOTES]);
    this.addStepSelect('octave', 'sky', ['5', '4', '3', '2', '1'], ['⏫️', '🔼', '⏺', '🔽', '⏬️']);
    this.addStepButton('gate', 'emerald', 'GATE', 'OFF');
    this.addStepSelect('duration', 'sky', [...JAMFM_DURATIONS]);

    this.randomizePatternBtn = document.getElementById(
      'randomize-pattern-btn',
    ) as HTMLButtonElement | null;
    this.randomizePatternBtn?.addEventListener('click', () => this.randomizePattern());

    this.piano = document.getElementById('piano');
    this.pianoNoteButtons = this.piano
      ? this.piano.querySelectorAll<HTMLButtonElement>('button.piano-note')
      : document.querySelectorAll<HTMLButtonElement>('button.non-existent-piano-note');

    this.pianoNoteButtons.forEach((pianoNote) => {
      const noteName = (pianoNote.textContent ?? '').trim();
      let isHeld = false;
      const release = () => {
        if (!isHeld) return;
        isHeld = false;
        const note = `${noteName}${this.currentOctave}`;
        this.fmAudioGraph.stopNote(Tone.now());
        this.onLiveNote?.(note, 0, false);
      };
      pianoNote.addEventListener('pointerdown', async () => {
        const note = `${noteName}${this.currentOctave}`;
        isHeld = true;
        await this.fmAudioGraph.initializeAudio();
        this.fmAudioGraph.startNote(note, 1.0, Tone.now());
        this.onLiveNote?.(note, 1.0, true);
        this.stepNoteClicked(note);
      });
      pianoNote.addEventListener('pointerup', release);
      pianoNote.addEventListener('pointercancel', release);
      pianoNote.addEventListener('pointerleave', release);
    });

    this.currentOctave = 3;
    this.pianoStep = document.getElementById('piano-step');
    this.recStepBtn = document.getElementById('rec-step-btn') as HTMLButtonElement | null;
    this.prevStepBtn = document.getElementById('prev-step-btn') as HTMLButtonElement | null;
    this.nextStepBtn = document.getElementById('next-step-btn') as HTMLButtonElement | null;
    this.restStepToggleBtn = document.getElementById('rest-step-btn') as HTMLButtonElement | null;
    this.accentStepToggleBtn = document.getElementById(
      'accent-step-btn',
    ) as HTMLButtonElement | null;
    this.slideStepToggleBtn = document.getElementById('slide-step-btn') as HTMLButtonElement | null;
    this.octaveUpStepToggleBtn = document.getElementById(
      'oct-up-step-btn',
    ) as HTMLButtonElement | null;
    this.octaveDownStepToggleBtn = document.getElementById(
      'oct-down-step-btn',
    ) as HTMLButtonElement | null;

    if (this.pianoStep) {
      this.pianoStep.textContent = '0';
    }
    this.recStepBtn?.addEventListener('click', () => this.toggleStepRecord());
    this.prevStepBtn?.addEventListener('click', () => this.previousStep());
    this.nextStepBtn?.addEventListener('click', () => this.nextStep());
    this.restStepToggleBtn?.addEventListener('click', () => this.restStep());
    this.accentStepToggleBtn?.addEventListener('click', () => this.toggleStepAccent());
    this.slideStepToggleBtn?.addEventListener('click', () => this.toggleStepSlide());
    this.octaveUpStepToggleBtn?.addEventListener('click', () => this.toggleStepOctaveUp());
    this.octaveDownStepToggleBtn?.addEventListener('click', () => this.toggleStepOctaveDown());

    this.updateButtonState();
    this.nextStep();
  }

  get currentEditStep(): number {
    return parseInt(this.pianoStep?.textContent ?? '0', 10);
  }
  set currentEditStep(value: number) {
    if (this.pianoStep) {
      this.pianoStep.textContent = String(value);
    }
  }

  get currentEditStepIndex(): number {
    return this.currentEditStep - 1;
  }

  get pattern(): JamFMStep[] {
    if (!this.instrumentPatterns.fm) {
      this.instrumentPatterns.fm = this.createEmptyPattern();
    }
    return this.instrumentPatterns.fm as JamFMStep[];
  }
  get currentStep(): JamFMStep | undefined {
    return this.pattern[this.currentEditStepIndex];
  }
  get currentStepNote(): string {
    return this.currentStep?.note ?? '';
  }
  get currentStepNotePianoButton(): HTMLButtonElement | null {
    return this.getCurrentStepNotePianoButton();
  }

  get isStepRecording(): boolean {
    return this.recStepBtn?.classList.contains('active') ?? false;
  }

  override isSequenceEmpty(): boolean {
    const pattern = this.instrumentPatterns.fm;
    if (!pattern) return true;
    for (let step = 0; step < 16; step += 1) {
      if (pattern[step]?.gate) return false;
    }
    return true;
  }

  override clearPreset(notify = true): void {
    this.instrumentPatterns = { fm: this.createEmptyPattern() };
    if (notify) {
      this.patternChanged('fm', this.instrumentPatterns.fm, 'clear');
    }
  }

  override presetSelected(presetName: string): void {
    if (!this.presets[presetName]) return;
    const preset = JSON.parse(JSON.stringify(this.presets[presetName])) as SequencerPreset;

    this.swing = parseInt(String(preset.swing), 10);
    this.bpm = parseInt(String(preset.bpm), 10);

    Object.keys(preset.parameters).forEach((deviceName) => {
      Object.keys(preset.parameters[deviceName]).forEach((parameterName) => {
        try {
          this.onParameterChangeRequest?.(
            deviceName,
            parameterName,
            preset.parameters[deviceName][parameterName],
          );
        } catch {
          console.error(`Error processing preset parameter ${deviceName}.${parameterName}`);
        }
      });
    });

    const fmPattern = preset.patterns?.fm;
    this.instrumentPatterns = {
      fm: Array.isArray(fmPattern) && fmPattern.length === 16 ? fmPattern : this.createEmptyPattern(),
    };
    this.selectedInstrumentName = 'fm';
    this.patternChanged('fm', this.instrumentPatterns.fm, presetName);
    this.updateToggleButtons();
  }

  getCurrentStepNotePianoButton(): HTMLButtonElement | null {
    for (let buttonIndex = 0; buttonIndex < this.pianoNoteButtons.length; buttonIndex += 1) {
      const pianoNote = this.pianoNoteButtons[buttonIndex];
      if (this.currentStepNote === (pianoNote.textContent ?? '').trim()) {
        return pianoNote;
      }
    }
    return null;
  }

  clearStepNotePianoButtons(): void {
    for (let buttonIndex = 0; buttonIndex < this.pianoNoteButtons.length; buttonIndex += 1) {
      this.pianoNoteButtons[buttonIndex].classList.remove('current');
    }
  }

  override createEmptyPattern(): JamFMStep[] {
    return Array.from({ length: 16 }, () => ({
      note: 'C',
      octave: 2,
      gate: false,
      accent: false,
      slide: false,
      velocity: 0.8,
      duration: '16n',
    }));
  }

  randomizePattern(): void {
    const acidNotes = ['C', 'D#', 'F', 'F#', 'G', 'A#'];
    this.instrumentPatterns[this.selectedInstrumentName] = Array.from({ length: 16 }, () => {
      const isAccent = Math.random() > 0.65;
      return {
        note: acidNotes[Math.floor(Math.random() * acidNotes.length)],
        octave: Math.random() > 0.6 ? 3 : Math.random() > 0.3 ? 2 : 1,
        gate: Math.random() > 0.25,
        accent: isAccent,
        slide: false,
        velocity: isAccent ? 1.0 : 0.8,
        duration: '16n',
      };
    });
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'random');
    if (this.presetSelect) {
      this.presetSelect.value = '';
    }
  }

  override refreshStep(stepIndex: number, stepData: SequencerStep): void {
    super.refreshStep(stepIndex, stepData);
    this.updateToggleButtons();
  }

  override refreshStepButton(
    step: SequencerStep,
    buttonName: string,
    stepButton: HTMLButtonElement,
  ): void {
    super.refreshStepButton(step, buttonName, stepButton);
    this.updateToggleButtons();
  }

  toggleStepRecord(): void {
    this.recStepBtn?.classList.toggle('active');
    this.updateButtonState();
    if (this.isStepRecording && !this.isTransportPlaying()) {
      this.turnStepLedOff();
      this.turnStepLedOn(this.currentEditStepIndex);
    }
  }

  updateButtonState(): void {
    const disabled = !this.isStepRecording;
    if (this.restStepToggleBtn) this.restStepToggleBtn.disabled = disabled;
    if (this.accentStepToggleBtn) this.accentStepToggleBtn.disabled = disabled;
    if (this.slideStepToggleBtn) this.slideStepToggleBtn.disabled = disabled;
  }

  updateToggleButtons(): void {
    if (this.isStepRecording || !this.currentStep) return;

    this.restStepToggleBtn?.classList.toggle('active', !this.currentStep.gate);
    this.accentStepToggleBtn?.classList.toggle('active', Boolean(this.currentStep.accent));
    this.slideStepToggleBtn?.classList.toggle('active', Boolean(this.currentStep.slide));

    const octave = Number(this.currentStep.octave);
    if (this.octaveUpStepToggleBtn) {
      this.octaveUpStepToggleBtn.classList.toggle('active', octave >= 3);
      this.octaveUpStepToggleBtn.textContent = octave >= 4 ? 'Oct️⏫️' : 'Oct🔺️';
    }
    if (this.octaveDownStepToggleBtn) {
      this.octaveDownStepToggleBtn.classList.toggle('active', octave <= 1);
      this.octaveDownStepToggleBtn.textContent = octave <= 0 ? 'Oct️⏬️' : 'Oct️🔻';
    }
  }

  previousStep(): void {
    this.clearStepNotePianoButtons();
    if (!this.isTransportPlaying()) {
      this.turnStepLedOff();
    }

    if (this.currentEditStep > 1) {
      this.currentEditStep -= 1;
    } else {
      this.currentEditStep = 16;
    }

    this.setCurrentStepNotePianoButton();
    this.updateToggleButtons();
    if (!this.isTransportPlaying()) {
      this.turnStepLedOn(this.currentEditStepIndex);
    }
  }

  nextStep(): void {
    this.clearStepNotePianoButtons();
    if (!this.isTransportPlaying()) {
      this.turnStepLedOff();
    }

    if (this.currentEditStep < 16) {
      this.currentEditStep += 1;
    } else {
      this.currentEditStep = 1;
    }
    this.setCurrentStepNotePianoButton();
    this.updateToggleButtons();

    if (!this.isTransportPlaying()) {
      this.turnStepLedOn(this.currentEditStepIndex);
    }
  }

  clearCurrentStepNotePianoButton(): void {
    if (this.currentEditStep > 0 && this.currentStepNotePianoButton) {
      this.currentStepNotePianoButton.classList.remove('current');
    }
  }

  setCurrentStepNotePianoButton(): void {
    this.currentStepNotePianoButton?.classList.add('current');
  }

  stepNoteClicked(note: string): void {
    if (this.isStepRecording && this.currentStep) {
      const octave = parseInt(note.substring(note.length - 1), 10);
      this.currentStep.octave = Number.isFinite(octave) ? octave : this.currentOctave;
      this.currentStep.note = note.substring(0, note.length - 1);
      this.currentStep.gate = true;
      const isAccent = this.accentStepToggleBtn?.classList.contains('active') ?? false;
      this.currentStep.accent = isAccent;
      this.currentStep.velocity = isAccent ? 1.0 : 0.8;
      this.currentStep.duration = '16n';
      this.refreshStep(this.currentEditStepIndex, this.currentStep);
      this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
      this.nextStep();
    }
  }

  restStep(): void {
    if (this.isStepRecording && this.currentStep) {
      this.currentStep.gate = false;
      this.refreshStep(this.currentEditStepIndex, this.currentStep);
      this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
      this.nextStep();
    }
  }

  toggleStepAccent(): void {
    if (!this.accentStepToggleBtn || !this.currentStep) return;
    this.accentStepToggleBtn.classList.toggle('active');
    const isAccent = this.accentStepToggleBtn.classList.contains('active');
    this.currentStep.accent = isAccent;
    this.currentStep.velocity = isAccent ? 1.0 : 0.8;
    this.refreshStep(this.currentEditStepIndex, this.currentStep);
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
  }

  toggleStepSlide(): void {
    if (!this.slideStepToggleBtn || !this.currentStep) return;
    this.slideStepToggleBtn.classList.toggle('active');
    this.currentStep.slide = this.slideStepToggleBtn.classList.contains('active');
    this.refreshStep(this.currentEditStepIndex, this.currentStep);
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
  }

  toggleStepOctaveUp(): void {
    if (!this.octaveUpStepToggleBtn || !this.octaveDownStepToggleBtn || !this.currentStep) return;

    if (!this.octaveUpStepToggleBtn.classList.contains('active')) {
      this.octaveDownStepToggleBtn.classList.remove('active');
      this.octaveDownStepToggleBtn.textContent = 'Oct️🔻';
      this.octaveUpStepToggleBtn.classList.add('active');
      this.octaveUpStepToggleBtn.textContent = 'Oct🔺️';
      this.currentOctave = 4;
    } else if (this.octaveUpStepToggleBtn.textContent === 'Oct🔺️') {
      this.octaveUpStepToggleBtn.textContent = 'Oct️⏫️';
      this.currentOctave = 5;
    } else {
      this.octaveUpStepToggleBtn.classList.remove('active');
      this.octaveUpStepToggleBtn.textContent = 'Oct🔺️';
      this.currentOctave = 3;
    }

    this.currentStep.octave = this.currentOctave;
    this.refreshStep(this.currentEditStepIndex, this.currentStep);
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
  }

  toggleStepOctaveDown(): void {
    if (!this.octaveUpStepToggleBtn || !this.octaveDownStepToggleBtn || !this.currentStep) return;

    if (!this.octaveDownStepToggleBtn.classList.contains('active')) {
      this.octaveUpStepToggleBtn.classList.remove('active');
      this.octaveUpStepToggleBtn.textContent = 'Oct🔺️';
      this.octaveDownStepToggleBtn.classList.add('active');
      this.octaveDownStepToggleBtn.textContent = 'Oct️🔻';
      this.currentOctave = 2;
    } else if (this.octaveDownStepToggleBtn.textContent === 'Oct️🔻') {
      this.octaveDownStepToggleBtn.textContent = 'Oct⏬️';
      this.currentOctave = 1;
    } else {
      this.octaveDownStepToggleBtn.classList.remove('active');
      this.octaveDownStepToggleBtn.textContent = 'Oct️🔻';
      this.currentOctave = 3;
    }

    this.currentStep.octave = this.currentOctave;
    this.refreshStep(this.currentEditStepIndex, this.currentStep);
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
  }
}
