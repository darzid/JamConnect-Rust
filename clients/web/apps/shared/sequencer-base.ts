import type { AudioGraphBase } from './audiograph-base.ts';
import type {
  AudioGraphParameterValues,
  InstrumentPatterns,
  SequencerPreset,
  SequencerStep,
} from './types.ts';

export interface StepSelectControlConfig {
  themeColorName: string;
  options: Record<string, string>;
  className: string;
  activeText?: undefined;
  inactiveText?: undefined;
  activeClass?: undefined;
  inactiveClass?: undefined;
}

export interface StepButtonControlConfig {
  themeColorName: string;
  activeText: string;
  inactiveText: string;
  activeClass: string;
  inactiveClass: string;
  options?: undefined;
  className?: undefined;
}

export type StepControlConfig = StepSelectControlConfig | StepButtonControlConfig;

/**
 * Shared 16-step sequencer base with zero legacy JamConnectClient coupling.
 * All preset/instrument DOM option labels are rendered safely via `textContent`.
 */
export class SequencerBase {
  audioGraph: AudioGraphBase;
  themeColorName: string;
  storagePrefix: string;
  sequencerGrid: HTMLElement | null;
  grid: HTMLElement | null;
  instrumentPatterns: InstrumentPatterns;
  stepButtons: Record<string, HTMLButtonElement>;
  selectedInstrumentName: string;
  stepControls: Record<string, StepControlConfig>;
  ledElements: Array<HTMLElement | null>;
  prevStepIdx: number;

  onBpmChangeRequest: ((bpm: number) => void) | null = null;
  onSwingChangeRequest: ((swing: number) => void) | null = null;
  onParameterChangeRequest:
    | ((deviceName: string, parameterName: string, parameterValue: unknown) => void)
    | null = null;
  onPatternChanged:
    | ((instrumentName: string, pattern: SequencerStep[], reason: string | null) => void)
    | null = null;

  /** Guard checked by UI listeners so applying remote updates never re-broadcasts. */
  isApplyingRemoteUpdate = false;

  presets: Record<string, SequencerPreset>;

  presetSelect: HTMLSelectElement | null;
  clearPatternBtn: HTMLButtonElement | null;
  clearPresetBtn: HTMLButtonElement | null;
  savePresetDialog: HTMLElement | null;
  presetNameInput: HTMLInputElement | null;
  savePresetBtn: HTMLButtonElement | null;
  savePresetOkBtn: HTMLButtonElement | null;
  savePresetCancelBtn: HTMLButtonElement | null;
  exportPresetBtn: HTMLButtonElement | null;
  loadPresetDialog: HTMLElement | null;
  importPresetBtn: HTMLButtonElement | null;
  presetFileInput: HTMLInputElement | null;

  constructor(
    audioGraph: AudioGraphBase,
    themeColorName: string,
    defaultPresets: Record<string, SequencerPreset | InstrumentPatterns> | null = null,
    storagePrefix = 'jamconnect-app',
  ) {
    this.audioGraph = audioGraph;
    this.themeColorName = themeColorName;
    this.storagePrefix = storagePrefix;
    this.sequencerGrid = document.getElementById('sequencer-grid');
    this.grid = document.getElementById('grid');
    this.instrumentPatterns = {};
    this.stepButtons = {};
    this.selectedInstrumentName = Object.keys(this.audioGraph.devices.instruments)[0] ?? '';
    this.stepControls = {};
    this.ledElements = [];
    this.prevStepIdx = -1;

    this.clearPreset(false);
    this.presets = {};

    if (defaultPresets) {
      const mutablePresets = this.presets as Record<string, SequencerPreset | InstrumentPatterns>;
      Object.keys(defaultPresets).forEach((presetName) => {
        mutablePresets[presetName] = JSON.parse(
          JSON.stringify(defaultPresets[presetName]),
        ) as SequencerPreset | InstrumentPatterns;
        this.convertPresetIfNeeded(mutablePresets, presetName);
      });
    }
    const userPresets = this.loadUserPresets();
    Object.keys(userPresets).forEach((presetName) => {
      this.presets[presetName] = userPresets[presetName];
    });

    this.presetSelect = document.getElementById('preset-select') as HTMLSelectElement | null;
    this.clearPatternBtn = document.getElementById('clear-pattern-btn') as HTMLButtonElement | null;
    this.clearPresetBtn = document.getElementById('clear-preset-btn') as HTMLButtonElement | null;
    this.savePresetDialog = document.getElementById('save-preset-dialog');
    this.presetNameInput = document.getElementById('preset-name-input') as HTMLInputElement | null;
    this.savePresetBtn = document.getElementById('save-preset-btn') as HTMLButtonElement | null;
    this.savePresetOkBtn = document.getElementById('save-preset-ok-btn') as HTMLButtonElement | null;
    this.savePresetCancelBtn = document.getElementById(
      'save-preset-cancel-btn',
    ) as HTMLButtonElement | null;
    this.exportPresetBtn = document.getElementById('export-preset-btn') as HTMLButtonElement | null;
    this.loadPresetDialog = document.getElementById('load-preset-dialog');
    this.importPresetBtn = document.getElementById('import-preset-btn') as HTMLButtonElement | null;
    this.presetFileInput = document.getElementById('preset-file-input') as HTMLInputElement | null;

    if (this.presetSelect) {
      Object.keys(this.presets).forEach((presetName) => {
        this._appendOptionSafe(this.presetSelect!, presetName, presetName, false);
      });
      this.presetSelect.addEventListener('change', (e: Event) => {
        const presetName = (e.target as HTMLSelectElement).value;
        this.presetSelected(presetName);
      });
    }

    this.clearPatternBtn?.addEventListener('click', () => {
      this.instrumentPatterns[this.selectedInstrumentName] = this.createEmptyPattern();
      this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'clear');
      if (this.isSingleInstrument && this.presetSelect) {
        this.presetSelect.value = '';
      }
    });

    this.clearPresetBtn?.addEventListener('click', () => {
      this.clearPreset();
      if (this.presetSelect) this.presetSelect.value = '';
    });

    this.savePresetBtn?.addEventListener('click', () => {
      if (this.presetNameInput && this.presetSelect) {
        this.presetNameInput.value = this.presetSelect.value;
      }
      if (this.savePresetOkBtn && this.presetNameInput) {
        this.savePresetOkBtn.disabled = this.presetNameInput.value === '';
      }
      if (this.savePresetDialog) {
        this.savePresetDialog.style.display = 'flex';
      }
    });

    this.presetNameInput?.addEventListener('input', () => {
      if (this.savePresetOkBtn && this.presetNameInput) {
        this.savePresetOkBtn.disabled = this.presetNameInput.value === '';
      }
    });

    this.savePresetOkBtn?.addEventListener('click', () => {
      if (this.presetNameInput) {
        this.savePattern(this.presetNameInput.value);
      }
      if (this.savePresetDialog) {
        this.savePresetDialog.style.display = 'none';
      }
    });

    this.savePresetCancelBtn?.addEventListener('click', () => {
      if (this.savePresetDialog) {
        this.savePresetDialog.style.display = 'none';
      }
    });

    this.exportPresetBtn?.addEventListener('click', () => {
      this.exportPreset();
    });

    this.presetFileInput?.addEventListener('change', async (e: Event) => this.importPreset(e));
    this.importPresetBtn?.addEventListener('click', () => {
      this.presetFileInput?.click();
    });
  }

  private _appendOptionSafe(
    select: HTMLSelectElement,
    value: string,
    label: string,
    selected: boolean,
  ): void {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    if (selected) {
      opt.selected = true;
    }
    select.appendChild(opt);
  }

  get instrumentCount(): number {
    return Object.keys(this.audioGraph.devices.instruments).length;
  }
  get isSingleInstrument(): boolean {
    return this.instrumentCount === 1;
  }
  get selectedInstrumentPattern(): SequencerStep[] {
    return this.instrumentPatterns[this.selectedInstrumentName] ?? [];
  }

  get bpm(): number {
    return Math.round(Tone.Transport.bpm.value);
  }
  set bpm(value: number) {
    this.onBpmChangeRequest?.(value);
  }

  get swing(): number {
    return Math.round(Tone.Transport.swing * 100);
  }
  set swing(value: number) {
    this.onSwingChangeRequest?.(value);
  }

  get parameters(): AudioGraphParameterValues {
    return this.audioGraph.getParameterValues();
  }

  isSequenceEmpty(): boolean {
    for (const instrumentName of Object.keys(this.audioGraph.devices.instruments)) {
      const instrumentPattern = this.instrumentPatterns[instrumentName];
      if (!instrumentPattern) continue;
      for (let step = 0; step < 16; step++) {
        if (instrumentPattern[step]?.gate) {
          return false;
        }
      }
    }
    return true;
  }

  clearPreset(notify = true): void {
    Object.keys(this.audioGraph.devices.instruments).forEach((instrumentName) => {
      this.instrumentPatterns[instrumentName] = this.createEmptyPattern();
      if (notify) {
        this.patternChanged(instrumentName, this.instrumentPatterns[instrumentName], 'clear');
      }
    });
  }

  presetSelected(presetName: string): void {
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
          console.error('Error processing preset parameter ' + deviceName + '.' + parameterName);
        }
      });
    });

    this.instrumentPatterns = preset.patterns;
    Object.keys(this.audioGraph.devices.instruments).forEach((instrumentName) => {
      if (!this.instrumentPatterns[instrumentName]) {
        this.instrumentPatterns[instrumentName] = this.createEmptyPattern();
      }
      this.patternChanged(instrumentName, this.instrumentPatterns[instrumentName], presetName);
    });
  }

  addStepSelect(
    name: string,
    themeColorName: string,
    optionValues: string[],
    optionTexts: string[] | null = null,
  ): void {
    const options: Record<string, string> = {};
    for (let i = 0; i < optionValues.length; i++) {
      options[optionValues[i]] = optionTexts ? optionTexts[i] : optionValues[i];
    }

    this.stepControls[name] = {
      themeColorName,
      options,
      className: `w-full bg-slate-950 text-[10px] font-mono border border-slate-700 rounded px-2 py-1 my-2 outline-none cursor-pointer text-${themeColorName}-400 focus:border-${themeColorName}-500`,
    };
  }

  addStepButton(
    name: string,
    themeColorName: string,
    activeText: string,
    inactiveText: string,
  ): void {
    const buttonClass =
      'w-full h-6 rounded text-[10px] font-bold transition flex items-center justify-center';
    const buttonInactiveClass = ' bg-slate-800 text-slate-500 border border-slate-700';
    const buttonActiveClass = ' text-slate-950 shadow-md';

    this.stepControls[name] = {
      themeColorName,
      activeText,
      inactiveText,
      activeClass:
        buttonClass +
        buttonActiveClass +
        ` bg-${themeColorName}-600 shadow-${themeColorName}-900/50`,
      inactiveClass: buttonClass + buttonInactiveClass,
    };
  }

  getStepButtonText(name: string, isActive: boolean): string {
    const ctrl = this.stepControls[name];
    return isActive ? (ctrl.activeText ?? '') : (ctrl.inactiveText ?? '');
  }

  getStepButtonClass(name: string, isActive: boolean): string {
    const ctrl = this.stepControls[name];
    return isActive ? (ctrl.activeClass ?? '') : (ctrl.inactiveClass ?? '');
  }

  render(): void {
    if (this.instrumentCount > 1) {
      const instrumentSelect = document.getElementById(
        'instrument-select',
      ) as HTMLSelectElement | null;
      if (instrumentSelect) {
        instrumentSelect.replaceChildren();
        Object.keys(this.audioGraph.devices.instruments).forEach((instrumentName) => {
          this._appendOptionSafe(instrumentSelect, instrumentName, instrumentName, false);
        });
        instrumentSelect.addEventListener('change', (e: Event) => {
          this.selectedInstrumentName = (e.target as HTMLSelectElement).value;
          this.refresh();
          this.sequencerGrid?.scroll(0, 0);
        });
      }
    }

    this.createGrid();

    if (this.presetSelect?.value) {
      this.presetSelected(this.presetSelect.value);
    }

    this.ledElements = Array.from({ length: 16 }, (_, i) =>
      document.getElementById(`step-led-${i}`),
    );
  }

  turnStepLedOff(): void {
    if (this.prevStepIdx !== -1 && this.ledElements[this.prevStepIdx]) {
      this.ledElements[this.prevStepIdx]!.classList.remove(
        `bg-${this.themeColorName}-400`,
        'scale-125',
      );
      this.ledElements[this.prevStepIdx]!.classList.add('bg-slate-950');
    }
  }

  turnStepLedOn(stepIndex: number): void {
    if (this.ledElements[stepIndex]) {
      this.ledElements[stepIndex]!.classList.remove('bg-slate-950');
      this.ledElements[stepIndex]!.classList.add(`bg-${this.themeColorName}-400`, 'scale-125');
      this.prevStepIdx = stepIndex;
    }
  }

  createGrid(): void {
    if (!this.grid) return;
    this.grid.replaceChildren();

    for (let stepIndex = 0; stepIndex < 16; stepIndex++) {
      const stepEl = document.createElement('div');
      stepEl.id = `step-${stepIndex}`;
      stepEl.className = 'items-center';
      stepEl.style.display = 'flex';
      stepEl.style.flexDirection = 'column';

      const num = document.createElement('span');
      num.className = 'text-[9px] font-mono text-slate-500 mb-0.5';
      num.textContent = String(stepIndex + 1);
      stepEl.appendChild(num);

      const led = document.createElement('div');
      led.id = `step-led-${stepIndex}`;
      led.className =
        'w-4 h-3 rounded-full bg-slate-950 border border-slate-800 transition-all duration-75';
      stepEl.appendChild(led);

      Object.keys(this.stepControls).forEach((controlName) => {
        const isButton = Boolean(this.stepControls[controlName].activeText);
        const container = document.createElement('div');
        container.id = `step-${controlName}-${stepIndex}`;
        container.className = isButton ? 'mb-0.5 mt-1 w-8 h-5 note-button' : '';
        stepEl.appendChild(container);
      });

      this.grid.appendChild(stepEl);
    }

    for (let stepIndex = 0; stepIndex < 16; stepIndex++) {
      this.createStepControls(stepIndex);
    }
  }

  createStepControls(stepIndex: number): void {
    const step = this.selectedInstrumentPattern[stepIndex];
    if (!step) return;
    Object.keys(this.stepControls).forEach((controlName) => {
      const stepControl = this.stepControls[controlName];
      const controlContainer = document.getElementById(`step-${controlName}-${stepIndex}`);
      if (!controlContainer) return;

      if (stepControl.options) {
        const stepSelect = document.createElement('select');
        stepSelect.id = `select-${controlName}-${stepIndex}`;
        stepSelect.className = stepControl.className;

        Object.keys(stepControl.options).forEach((key) => {
          this._appendOptionSafe(
            stepSelect,
            key,
            stepControl.options[key],
            key === String(step[controlName]),
          );
        });

        stepSelect.addEventListener('change', (e: Event) => {
          this.selectedInstrumentPattern[stepIndex][controlName] = (
            e.target as HTMLSelectElement
          ).value;
          this.patternChanged(
            this.selectedInstrumentName,
            this.selectedInstrumentPattern,
            'step',
          );
        });
        controlContainer.appendChild(stepSelect);
      } else {
        const stepButton = document.createElement('button');
        stepButton.type = 'button';
        stepButton.id = `btn-${controlName}-${stepIndex}`;
        this.refreshStepButton(step, controlName, stepButton);
        controlContainer.appendChild(stepButton);

        stepButton.addEventListener('click', () =>
          this.stepButtonClicked(stepIndex, controlName, stepButton),
        );
      }
    });
  }

  stepButtonClicked(stepIndex: number, controlName: string, stepButton: HTMLButtonElement): void {
    const step = this.selectedInstrumentPattern[stepIndex];
    if (!step) return;
    step[controlName] = !step[controlName];
    this.refreshStepButton(step, controlName, stepButton);
    this.patternChanged(this.selectedInstrumentName, this.selectedInstrumentPattern, 'step');
  }

  refresh(): void {
    for (let stepIndex = 0; stepIndex < 16; stepIndex++) {
      const step = this.selectedInstrumentPattern[stepIndex];
      if (step) {
        this.refreshStep(stepIndex, step);
      }
    }
  }

  refreshStep(stepIndex: number, step: SequencerStep): void {
    Object.keys(this.stepControls).forEach((controlName) => {
      const stepControl = this.stepControls[controlName];
      if (stepControl.options) {
        const stepSelect = document.getElementById(
          `select-${controlName}-${stepIndex}`,
        ) as HTMLSelectElement | null;
        if (stepSelect) {
          stepSelect.value = String(step[controlName] ?? '');
        }
      } else {
        const stepButton = document.getElementById(
          `btn-${controlName}-${stepIndex}`,
        ) as HTMLButtonElement | null;
        if (stepButton) {
          this.refreshStepButton(step, controlName, stepButton);
        }
      }
    });
  }

  refreshStepButton(
    step: SequencerStep,
    buttonName: string,
    stepButton: HTMLButtonElement,
  ): void {
    const isActive = Boolean(step[buttonName]);
    stepButton.className = this.getStepButtonClass(buttonName, isActive);
    stepButton.textContent = this.getStepButtonText(buttonName, isActive);
  }

  patternChanged(
    instrumentName: string,
    pattern: SequencerStep[],
    presetOrAction: string | null,
  ): void {
    if (this.selectedInstrumentName === instrumentName) {
      this.refresh();
    }
    if (!this.isApplyingRemoteUpdate) {
      this.onPatternChanged?.(instrumentName, pattern, presetOrAction);
    }
  }

  createEmptyPattern(): SequencerStep[] {
    return [];
  }

  savePattern(presetName: string): void {
    if (!presetName) return;
    const userPresets = this.loadUserPresets();
    const isExisting = userPresets[presetName] != null;

    const preset: SequencerPreset = {
      name: presetName,
      bpm: this.bpm,
      swing: this.swing,
      patterns: this.instrumentPatterns,
      parameters: this.audioGraph.getParameterValues(),
    };

    userPresets[presetName] = preset;
    this.saveUserPresets(userPresets);
    this.presets[presetName] = preset;
    if (this.presetSelect) {
      if (!isExisting) {
        this._appendOptionSafe(this.presetSelect, presetName, presetName, true);
      }
      this.presetSelect.value = presetName;
    }
  }

  loadUserPresets(): Record<string, SequencerPreset> {
    if (typeof localStorage === 'undefined') return {};
    const presetJson = localStorage.getItem(`${this.storagePrefix}UserPresets`);
    if (!presetJson) return {};
    let userPresets: Record<string, SequencerPreset | InstrumentPatterns> | null = null;
    try {
      userPresets = JSON.parse(presetJson) as Record<
        string,
        SequencerPreset | InstrumentPatterns
      > | null;
    } catch {
      return {};
    }
    if (!userPresets) return {};
    let presetsConverted = false;
    Object.keys(userPresets).forEach((presetName) => {
      if (this.convertPresetIfNeeded(userPresets!, presetName)) {
        presetsConverted = true;
      }
    });
    if (presetsConverted) {
      this.saveUserPresets(userPresets as Record<string, SequencerPreset>);
    }
    return userPresets as Record<string, SequencerPreset>;
  }

  convertPresetIfNeeded(
    userPresets: Record<string, SequencerPreset | InstrumentPatterns>,
    presetName: string,
  ): boolean {
    const entry = userPresets[presetName];
    if (!entry || !('name' in entry) || !entry.name) {
      const presetPatterns = entry as InstrumentPatterns;
      userPresets[presetName] = {
        name: presetName,
        bpm: typeof Tone !== 'undefined' ? this.bpm : 120,
        swing: typeof Tone !== 'undefined' ? this.swing : 0,
        patterns: presetPatterns,
        parameters: this.audioGraph.getParameterValues(),
      };
      return true;
    }
    return false;
  }

  saveUserPresets(userPresets: Record<string, SequencerPreset>): void {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(`${this.storagePrefix}UserPresets`, JSON.stringify(userPresets));
  }

  exportPreset(): void {
    const presetName = this.presetSelect?.value
      ? `${this.storagePrefix}-${this.presetSelect.value}`
      : `${this.storagePrefix}-Preset`;
    const preset: SequencerPreset = {
      name: presetName,
      bpm: this.bpm,
      swing: this.swing,
      patterns: this.instrumentPatterns,
      parameters: this.audioGraph.getParameterValues(),
    };
    const presetJson = JSON.stringify(preset);
    const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(presetJson);
    const a = document.createElement('a');
    a.href = dataStr;
    a.download = `${presetName}.json`;
    a.click();
  }

  async importPreset(_e: Event): Promise<void> {
    if (!this.presetFileInput?.files) return;
    const file = this.presetFileInput.files[0];
    this.presetFileInput.value = '';
    if (!file) return;
    try {
      const reader = new FileReader();
      reader.addEventListener('load', (loadEvent: ProgressEvent<FileReader>) => {
        const contents = loadEvent.target?.result;
        if (typeof contents !== 'string') return;
        const preset = JSON.parse(contents) as SequencerPreset | InstrumentPatterns;
        const presetName = file.name.replace(/\.json?$/i, '');

        const userPresets = this.loadUserPresets() as Record<
          string,
          SequencerPreset | InstrumentPatterns
        >;
        const isExisting = userPresets[presetName] != null;
        userPresets[presetName] = preset;
        this.convertPresetIfNeeded(userPresets, presetName);
        this.saveUserPresets(userPresets as Record<string, SequencerPreset>);
        this.presets[presetName] = userPresets[presetName] as SequencerPreset;
        if (this.presetSelect) {
          if (!isExisting) {
            this._appendOptionSafe(this.presetSelect, presetName, presetName, true);
          }
          this.presetSelect.value = presetName;
        }
        this.presetSelected(presetName);
      });
      reader.readAsText(file);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      alert(`Could not load ${file.name}: ${message}`);
    } finally {
      if (this.loadPresetDialog) {
        this.loadPresetDialog.style.display = 'none';
      }
    }
  }
}
