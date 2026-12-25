import {
  VOICE_RECIPES,
  type JamBreakzAppState,
  type JamBreakzFilterMode,
  type JamBreakzRecipeName,
  type JamBreakzTrack,
  type JamBreakzVoiceParams,
} from '../constants.ts';
import type { AudioGraph } from '../AudioGraph.ts';
import { RotaryKnob } from '../components/RotaryKnob.ts';

export interface AnalogVoiceHostApp {
  state: JamBreakzAppState;
  tracks: JamBreakzTrack[];
  analogVoiceParams: JamBreakzVoiceParams;
  drawTrackWaveform(idx: number): void;
  flashTrackCard(idx: number): void;
  showToast(message: string, ledType?: string): void;
  notifyParameterChanged(parameterId: string, value: unknown): void;
  notifyPatternChanged(): void;
}

type NumericVoiceKey = Exclude<keyof JamBreakzVoiceParams, 'filterMode'>;

/**
 * Module 02: Single Analog Drum Voice Synthesizer & Self-Sampler
 */
export class AnalogVoiceModule {
  private readonly app: AnalogVoiceHostApp;
  private readonly audio: AudioGraph;
  private readonly knobControllers: Partial<Record<NumericVoiceKey, RotaryKnob>> = {};

  constructor(app: AnalogVoiceHostApp, audio: AudioGraph) {
    this.app = app;
    this.audio = audio;
  }

  init(): void {
    this.buildKnobs();
    this.sync();
    this.bindEvents();
  }

  buildKnobs(): void {
    const vcoEl = document.getElementById('knobs-vco');
    const noiseEl = document.getElementById('knobs-noise');
    const filterEl = document.getElementById('knobs-filter');
    if (!vcoEl || !noiseEl || !filterEl) return;

    const params = this.app.analogVoiceParams;

    const setVoiceParam = (key: NumericVoiceKey, v: number): void => {
      params[key] = v;
      this.app.notifyParameterChanged(`voice.${key}`, v);
    };

    this.knobControllers.pitch = new RotaryKnob(vcoEl, {
      label: 'PITCH', min: 28, max: 900, value: params.pitch, log: true,
      format: (v) => `${Math.round(v)}Hz`,
      onChange: (v) => setVoiceParam('pitch', v),
    });
    this.knobControllers.wave = new RotaryKnob(vcoEl, {
      label: 'WAVE', min: 0, max: 1, value: params.wave,
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => setVoiceParam('wave', v),
    });
    this.knobControllers.bendAmt = new RotaryKnob(vcoEl, {
      label: 'BEND', min: 0, max: 8, value: params.bendAmt,
      format: (v) => `${v.toFixed(1)}x`,
      onChange: (v) => setVoiceParam('bendAmt', v),
    });
    this.knobControllers.bendDec = new RotaryKnob(vcoEl, {
      label: 'B-DEC', min: 0.01, max: 0.35, value: params.bendDec, log: true,
      format: (v) => `${Math.round(v * 1000)}m`,
      onChange: (v) => setVoiceParam('bendDec', v),
    });

    this.knobControllers.noiseLvl = new RotaryKnob(noiseEl, {
      label: 'LEVEL', min: 0, max: 1, value: params.noiseLvl,
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => setVoiceParam('noiseLvl', v),
    });
    this.knobControllers.noiseColor = new RotaryKnob(noiseEl, {
      label: 'COLOR', min: 0, max: 1, value: params.noiseColor,
      format: (v) => (v < 0.5 ? 'PINK' : 'BLUE'),
      onChange: (v) => setVoiceParam('noiseColor', v),
    });
    this.knobControllers.noiseDec = new RotaryKnob(noiseEl, {
      label: 'N-DEC', min: 0.015, max: 0.6, value: params.noiseDec, log: true,
      format: (v) => `${Math.round(v * 1000)}m`,
      onChange: (v) => setVoiceParam('noiseDec', v),
    });
    this.knobControllers.click = new RotaryKnob(noiseEl, {
      label: 'CLICK', min: 0, max: 1, value: params.click,
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => setVoiceParam('click', v),
    });

    this.knobControllers.cutoff = new RotaryKnob(filterEl, {
      label: 'CUTOFF', min: 120, max: 14000, value: params.cutoff, log: true,
      format: (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}`),
      onChange: (v) => setVoiceParam('cutoff', v),
    });
    this.knobControllers.res = new RotaryKnob(filterEl, {
      label: 'RES Q', min: 0.5, max: 14, value: params.res,
      format: (v) => v.toFixed(1),
      onChange: (v) => setVoiceParam('res', v),
    });
    this.knobControllers.modDepth = new RotaryKnob(filterEl, {
      label: 'FM MOD', min: 0, max: 1, value: params.modDepth,
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => setVoiceParam('modDepth', v),
    });
    this.knobControllers.ampDec = new RotaryKnob(filterEl, {
      label: 'A-DEC', min: 0.03, max: 0.9, value: params.ampDec, log: true,
      format: (v) => `${Math.round(v * 1000)}m`,
      onChange: (v) => setVoiceParam('ampDec', v),
    });
  }

  sync(): void {
    const params = this.app.analogVoiceParams;
    (Object.keys(this.knobControllers) as NumericVoiceKey[]).forEach((key) => {
      const ctrl = this.knobControllers[key];
      if (ctrl) ctrl.setValue(params[key]);
    });

    document.querySelectorAll<HTMLElement>('.fmode-btn').forEach((btn) => {
      const active = btn.dataset.fmode === params.filterMode;
      btn.className = active
        ? 'fmode-btn px-1.5 py-0.5 rounded font-mono-tech text-[9px] bg-amber-500 text-zinc-950 font-bold cursor-pointer'
        : 'fmode-btn px-1.5 py-0.5 rounded font-mono-tech text-[9px] bg-zinc-800 text-zinc-400 cursor-pointer';
    });

    this.syncCaptureLabel();
  }

  syncCaptureLabel(): void {
    const capLbl = document.getElementById('capture-label');
    if (capLbl) capLbl.textContent = `SAMPLE → T${this.app.state.selectedTrack + 1}`;
  }

  bindEvents(): void {
    document.querySelectorAll<HTMLElement>('[data-recipe]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const recipeKey = btn.dataset.recipe as JamBreakzRecipeName | undefined;
        if (!recipeKey) return;
        const rec = VOICE_RECIPES[recipeKey];
        if (!rec) return;
        Object.assign(this.app.analogVoiceParams, rec);
        this.sync();
        for (const [k, v] of Object.entries(rec)) {
          this.app.notifyParameterChanged(`voice.${k}`, v);
        }
        await this.audio.auditionAnalogVoice(this.app.analogVoiceParams);
      });
    });

    document.querySelectorAll<HTMLElement>('.fmode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.fmode as JamBreakzFilterMode | undefined;
        if (!mode) return;
        this.app.analogVoiceParams.filterMode = mode;
        this.sync();
        this.app.notifyParameterChanged('voice.filterMode', mode);
      });
    });

    document.getElementById('btn-trig-analog')?.addEventListener('click', async () => {
      await this.audio.auditionAnalogVoice(this.app.analogVoiceParams);
    });

    document.getElementById('btn-capture-sample')?.addEventListener('click', async () => {
      const idx = this.app.state.selectedTrack;
      const tr = this.app.tracks[idx];
      await this.audio.captureAnalogVoiceToTrack(idx, this.app.analogVoiceParams);
      this.app.drawTrackWaveform(idx);
      this.app.flashTrackCard(idx);
      await this.audio.auditionTrack(idx, 0.95);
      this.app.showToast(`Sampled Analog Voice → T${idx + 1} ${tr.name}`, 'on-red');
    });
  }
}
