import { SequencerBase } from '../shared/sequencer-base.ts';
import type { InstrumentPatterns, SequencerStep } from '../shared/types.ts';
import type { Jam303AudioGraph } from './jam303-audiograph.ts';
import { JAM303_NOTES, type Jam303Step } from './jam303-codec.ts';

export type { Jam303Step };

// Preset Acid Patterns
export const DEFAULT_PRESETS: Record<string, InstrumentPatterns> = {
  'Phuture Acid': {
    tb303: [
      { note: 'C', octave: 2, gate: true, accent: true, slide: false },
      { note: 'C', octave: 3, gate: true, accent: false, slide: true },
      { note: 'C', octave: 2, gate: true, accent: false, slide: false },
      { note: 'D#', octave: 2, gate: true, accent: true, slide: false },
      { note: 'C', octave: 2, gate: false, accent: false, slide: false },
      { note: 'F', octave: 2, gate: true, accent: false, slide: true },
      { note: 'G', octave: 2, gate: true, accent: true, slide: false },
      { note: 'A#', octave: 2, gate: true, accent: false, slide: false },
      { note: 'C', octave: 3, gate: true, accent: true, slide: true },
      { note: 'C', octave: 2, gate: true, accent: false, slide: false },
      { note: 'D#', octave: 3, gate: true, accent: true, slide: false },
      { note: 'C', octave: 2, gate: false, accent: false, slide: false },
      { note: 'F', octave: 2, gate: true, accent: false, slide: true },
      { note: 'G', octave: 2, gate: true, accent: true, slide: false },
      { note: 'A#', octave: 2, gate: true, accent: false, slide: false },
      { note: 'G#', octave: 2, gate: true, accent: true, slide: false },
    ],
  },
  'Higher State Drive': {
    tb303: [
      { note: 'C', octave: 1, gate: true, accent: true, slide: false },
      { note: 'C', octave: 1, gate: true, accent: false, slide: false },
      { note: 'C', octave: 2, gate: true, accent: true, slide: true },
      { note: 'C', octave: 1, gate: true, accent: false, slide: false },
      { note: 'C', octave: 1, gate: true, accent: true, slide: false },
      { note: 'D#', octave: 2, gate: true, accent: false, slide: true },
      { note: 'C', octave: 1, gate: true, accent: false, slide: false },
      { note: 'G', octave: 1, gate: true, accent: true, slide: false },
      { note: 'C', octave: 1, gate: true, accent: true, slide: false },
      { note: 'C', octave: 2, gate: true, accent: false, slide: true },
      { note: 'A#', octave: 1, gate: true, accent: true, slide: false },
      { note: 'G#', octave: 1, gate: true, accent: false, slide: false },
      { note: 'G', octave: 1, gate: true, accent: true, slide: true },
      { note: 'F', octave: 1, gate: true, accent: false, slide: false },
      { note: 'D#', octave: 1, gate: true, accent: true, slide: false },
      { note: 'D', octave: 1, gate: true, accent: false, slide: false },
    ],
  },
  'Da Funk Bounce': {
    tb303: [
      { note: 'G', octave: 2, gate: true, accent: true, slide: false },
      { note: 'G', octave: 2, gate: false, accent: false, slide: false },
      { note: 'A#', octave: 2, gate: true, accent: false, slide: true },
      { note: 'C', octave: 3, gate: true, accent: true, slide: false },
      { note: 'G', octave: 2, gate: true, accent: false, slide: false },
      { note: 'F', octave: 2, gate: true, accent: true, slide: false },
      { note: 'G', octave: 2, gate: false, accent: false, slide: false },
      { note: 'D#', octave: 2, gate: true, accent: false, slide: true },
      { note: 'F', octave: 2, gate: true, accent: true, slide: false },
      { note: 'D', octave: 2, gate: true, accent: false, slide: false },
      { note: 'C', octave: 2, gate: true, accent: true, slide: false },
      { note: 'A#', octave: 1, gate: true, accent: false, slide: false },
      { note: 'C', octave: 2, gate: true, accent: true, slide: true },
      { note: 'D#', octave: 2, gate: true, accent: false, slide: false },
      { note: 'F', octave: 2, gate: true, accent: true, slide: false },
      { note: 'G', octave: 2, gate: true, accent: false, slide: false },
    ],
  },
  'Hypnotic Squelch': {
    tb303: [
      { note: 'E', octave: 2, gate: true, accent: true, slide: true },
      { note: 'E', octave: 3, gate: true, accent: false, slide: false },
      { note: 'E', octave: 2, gate: true, accent: false, slide: true },
      { note: 'G', octave: 2, gate: true, accent: true, slide: false },
      { note: 'E', octave: 2, gate: true, accent: false, slide: false },
      { note: 'A', octave: 2, gate: true, accent: true, slide: true },
      { note: 'B', octave: 2, gate: true, accent: false, slide: false },
      { note: 'D', octave: 3, gate: true, accent: true, slide: false },
      { note: 'E', octave: 2, gate: true, accent: false, slide: true },
      { note: 'E', octave: 3, gate: true, accent: true, slide: false },
      { note: 'D', octave: 3, gate: true, accent: false, slide: true },
      { note: 'B', octave: 2, gate: true, accent: true, slide: false },
      { note: 'A', octave: 2, gate: true, accent: false, slide: false },
      { note: 'G', octave: 2, gate: true, accent: true, slide: true },
      { note: 'F#', octave: 2, gate: true, accent: false, slide: false },
      { note: 'D', octave: 2, gate: true, accent: false, slide: false },
    ],
  },
};

export class Jam303Sequencer extends SequencerBase {
  declare audioGraph: Jam303AudioGraph;

  isTransportPlaying: () => boolean = () =>
    typeof Tone !== 'undefined' && Tone.Transport?.state === 'started';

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

  constructor(audioGraph: Jam303AudioGraph, themeColorName: string) {
    super(audioGraph, themeColorName, DEFAULT_PRESETS, 'jam303');

    this.addStepSelect('note', 'emerald', [...JAM303_NOTES]);
    this.addStepSelect('octave', 'sky', ['4', '3', '2', '1', '0'], ['⏫', '🔼', '⏺', '🔽', '⏬']);
    this.addStepButton('gate', 'emerald', 'GATE', 'OFF');
    this.addStepButton('accent', 'amber', 'ACC', '---');
    this.addStepButton('slide', 'fuchsia', 'SLD', '---');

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
      pianoNote.addEventListener('pointerdown', async () => {
        const note = `${noteName}${this.currentOctave}`;
        await this.audioGraph.initializeAudio();
        this.audioGraph.start303Note(note, false, Tone.now());
        this.stepNoteClicked(note);
      });
      pianoNote.addEventListener('pointerup', () => {
        this.audioGraph.stop303Note(Tone.now());
      });
    });

    this.currentOctave = 2;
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
    this.randomizePattern();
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
    return Math.max(0, Math.min(15, this.currentEditStep - 1));
  }

  get pattern(): Jam303Step[] {
    return (this.instrumentPatterns.tb303 ?? []) as Jam303Step[];
  }
  get currentStep(): Jam303Step | undefined {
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

  override presetSelected(presetName: string): void {
    super.presetSelected(presetName);
    this.updateToggleButtons();
  }

  getCurrentStepNotePianoButton(): HTMLButtonElement | null {
    for (let i = 0; i < this.pianoNoteButtons.length; i++) {
      const pianoNote = this.pianoNoteButtons[i];
      if (this.currentStepNote === (pianoNote.textContent ?? '').trim()) {
        return pianoNote;
      }
    }
    return null;
  }

  clearStepNotePianoButtons(): void {
    for (let i = 0; i < this.pianoNoteButtons.length; i++) {
      this.pianoNoteButtons[i].classList.remove('current');
    }
  }

  override createEmptyPattern(): Jam303Step[] {
    return Array.from({ length: 16 }, () => ({
      note: 'C',
      octave: 2,
      gate: false,
      accent: false,
      slide: false,
    }));
  }

  randomizePattern(): void {
    const acidNotes = ['C', 'D#', 'F', 'F#', 'G', 'A#'];
    this.instrumentPatterns[this.selectedInstrumentName] = Array.from({ length: 16 }, () => ({
      note: acidNotes[Math.floor(Math.random() * acidNotes.length)],
      octave: Math.random() > 0.6 ? 3 : Math.random() > 0.3 ? 2 : 1,
      gate: Math.random() > 0.25,
      accent: Math.random() > 0.65,
      slide: Math.random() > 0.7,
    }));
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
    if (this.octaveUpStepToggleBtn) this.octaveUpStepToggleBtn.disabled = disabled;
    if (this.octaveDownStepToggleBtn) this.octaveDownStepToggleBtn.disabled = disabled;
  }

  updateToggleButtons(): void {
    if (this.isStepRecording || !this.currentStep) return;

    this.restStepToggleBtn?.classList.toggle('active', !this.currentStep.gate);
    this.accentStepToggleBtn?.classList.toggle('active', Boolean(this.currentStep.accent));
    this.slideStepToggleBtn?.classList.toggle('active', Boolean(this.currentStep.slide));

    const octave = Number(this.currentStep.octave);
    if (this.octaveUpStepToggleBtn) {
      this.octaveUpStepToggleBtn.classList.toggle('active', octave >= 3);
      this.octaveUpStepToggleBtn.textContent = octave === 4 ? 'Oct ⏫' : 'Oct 🔺';
    }
    if (this.octaveDownStepToggleBtn) {
      this.octaveDownStepToggleBtn.classList.toggle('active', octave <= 1);
      this.octaveDownStepToggleBtn.textContent = octave === 0 ? 'Oct ⏬' : 'Oct 🔻';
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
      this.currentStep.octave = parseInt(note.substring(note.length - 1), 10);
      this.currentStep.note = note.substring(0, note.length - 1);
      this.currentStep.gate = true;
      this.currentStep.accent = this.accentStepToggleBtn?.classList.contains('active') ?? false;
      this.currentStep.slide = this.slideStepToggleBtn?.classList.contains('active') ?? false;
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
    this.currentStep.accent = this.accentStepToggleBtn.classList.contains('active');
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
      this.octaveDownStepToggleBtn.textContent = 'Oct 🔻';
      this.octaveUpStepToggleBtn.classList.add('active');
      this.octaveUpStepToggleBtn.textContent = 'Oct 🔺';
      this.currentOctave = 3;
    } else if (this.octaveUpStepToggleBtn.textContent === 'Oct 🔺') {
      this.octaveUpStepToggleBtn.textContent = 'Oct ⏫';
      this.currentOctave = 4;
    } else {
      this.octaveUpStepToggleBtn.classList.remove('active');
      this.octaveUpStepToggleBtn.textContent = 'Oct 🔺';
      this.currentOctave = 2;
    }

    this.currentStep.octave = this.currentOctave;
    this.refreshStep(this.currentEditStepIndex, this.currentStep);
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
  }

  toggleStepOctaveDown(): void {
    if (!this.octaveUpStepToggleBtn || !this.octaveDownStepToggleBtn || !this.currentStep) return;

    if (!this.octaveDownStepToggleBtn.classList.contains('active')) {
      this.octaveUpStepToggleBtn.classList.remove('active');
      this.octaveUpStepToggleBtn.textContent = 'Oct 🔺';
      this.octaveDownStepToggleBtn.classList.add('active');
      this.octaveDownStepToggleBtn.textContent = 'Oct 🔻';
      this.currentOctave = 1;
    } else if (this.octaveDownStepToggleBtn.textContent === 'Oct 🔻') {
      this.octaveDownStepToggleBtn.textContent = 'Oct ⏬';
      this.currentOctave = 0;
    } else {
      this.octaveDownStepToggleBtn.classList.remove('active');
      this.octaveDownStepToggleBtn.textContent = 'Oct 🔻';
      this.currentOctave = 2;
    }

    this.currentStep.octave = this.currentOctave;
    this.refreshStep(this.currentEditStepIndex, this.currentStep);
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
  }
}
