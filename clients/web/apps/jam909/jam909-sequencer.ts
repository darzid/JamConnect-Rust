import { SequencerBase } from '../shared/sequencer-base.ts';
import type { InstrumentPatterns, SequencerPreset, SequencerStep } from '../shared/types.ts';
import type { Jam909AudioGraph } from './jam909-audiograph.ts';
import { JAM909_STEPS } from './jam909-codec.ts';

export interface Jam909Step extends SequencerStep {
  gate: boolean;
  accent: boolean;
}

export interface Jam909PresetEntry {
  name: string;
  file: string;
}

export const JAM909_PRESET_FILES: readonly Jam909PresetEntry[] = [
  { name: '4 on the Floor', file: '4-on-the-floor.json' },
  { name: 'Dirty Stash', file: 'dirty-stash.json' },
  { name: 'Distorted Swing Beats', file: 'distorted-swing-beats.json' },
  { name: 'Distorted Techno Drums', file: 'distorted-techno-drums.json' },
  { name: 'Latin Beats', file: 'latin-beats.json' },
] as const;

export class Jam909Sequencer extends SequencerBase {
  constructor(
    audioGraph: Jam909AudioGraph,
    themeColorName: string,
    defaultPresets: Record<string, SequencerPreset | InstrumentPatterns> | null = null,
    storagePrefix = 'jam909',
  ) {
    super(audioGraph, themeColorName, defaultPresets, storagePrefix);

    this.addStepButton('gate', 'emerald', 'GATE', 'OFF');
    this.addStepButton('accent', 'amber', 'ACC', '---');
  }

  override createEmptyPattern(): Jam909Step[] {
    return Array.from({ length: JAM909_STEPS }, () => ({ gate: false, accent: false }));
  }

  /**
   * Register a preset fetched asynchronously from `./presets/*.json` if not already
   * overridden by a user preset in `localStorage`.
   */
  registerBuiltInPreset(presetName: string, data: SequencerPreset | InstrumentPatterns): void {
    if (this.presets[presetName]) return;
    const holder: Record<string, SequencerPreset | InstrumentPatterns> = {
      [presetName]: JSON.parse(JSON.stringify(data)) as SequencerPreset | InstrumentPatterns,
    };
    this.convertPresetIfNeeded(holder, presetName);
    this.presets[presetName] = holder[presetName] as SequencerPreset;

    if (this.presetSelect) {
      const exists = Array.from(this.presetSelect.options).some((opt) => opt.value === presetName);
      if (!exists) {
        const opt = document.createElement('option');
        opt.value = presetName;
        opt.textContent = presetName;
        this.presetSelect.appendChild(opt);
      }
    }
  }
}
