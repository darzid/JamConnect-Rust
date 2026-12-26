import {
  formatHz,
  logFreqToSlider,
  sliderToLogFreq,
  type JamBreakzAppState,
  type JamBreakzFilterMode,
} from '../constants.ts';
import type { AudioGraph } from '../AudioGraph.ts';

export interface FillsHostApp {
  state: JamBreakzAppState;
  showToast(message: string, ledType?: string): void;
  notifyParameterChanged(parameterId: string, value: unknown): void;
}

/**
 * Module 04: Performance Fills (Master Filter, Auto Filter, All-Channel Rolls & 8-Beat Reverb Build)
 */
export class FillsModule {
  private readonly app: FillsHostApp;
  private readonly audio: AudioGraph;

  private fillVerbRafId = 0;
  private fillVerbLastTs = 0;
  private fillFilterAutoRafId = 0;
  private fillFilterAutoLastTs = 0;

  constructor(app: FillsHostApp, audio: AudioGraph) {
    this.app = app;
    this.audio = audio;

    this._stepFillFilterAuto = this._stepFillFilterAuto.bind(this);
    this._stepFillReverbBuild = this._stepFillReverbBuild.bind(this);
  }

  init(): void {
    this.sync();
    this.bindEvents();
  }

  sync(): void {
    this.syncFillFilterUI();
    this.updateFillFilterAutoUI(this.app.state.fillFilterAutoProgress);
    this.syncAllRollUI();
    this.updateFillReverbUI(this.app.state.fillVerbProgress);
  }

  // ---------------------------------------------------------------------------
  // 1. Master Mix Filter & Auto Filter
  // ---------------------------------------------------------------------------

  syncFillFilterUI(): void {
    const state = this.app.state;
    const btn = document.getElementById('btn-fill-filter');
    const led = document.getElementById('fill-filter-led');
    if (btn && led) {
      btn.classList.toggle('hw-btn-amber', state.fillFilterOn);
      const lastNode = btn.childNodes[btn.childNodes.length - 1];
      if (lastNode) {
        lastNode.textContent = state.fillFilterOn ? ' ACTIVE' : ' BYPASS';
      }
      led.className = state.fillFilterOn ? 'led on-amber' : 'led';
    }
    document.querySelectorAll<HTMLElement>('.ffmode-btn').forEach((b) => {
      const active = b.dataset.ffmode === state.fillFilterMode;
      b.className = active
        ? 'ffmode-btn px-2 py-0.5 rounded font-mono-tech text-[10px] bg-amber-500 text-zinc-950 font-bold cursor-pointer'
        : 'ffmode-btn px-2 py-0.5 rounded font-mono-tech text-[10px] bg-zinc-800 text-zinc-400 cursor-pointer';
    });
    const cutSlider = document.getElementById('fill-filter-cutoff') as HTMLInputElement | null;
    if (cutSlider && !state.fillFilterAutoOn) {
      cutSlider.value = String(logFreqToSlider(state.fillFilterCutoff));
    }
    const cutVal = document.getElementById('fill-filter-cutoff-val');
    if (cutVal) cutVal.textContent = formatHz(state.fillFilterCutoff);
    const qSlider = document.getElementById('fill-filter-q') as HTMLInputElement | null;
    if (qSlider) qSlider.value = String(state.fillFilterQ);
    const qVal = document.getElementById('fill-filter-q-val');
    if (qVal) qVal.textContent = state.fillFilterQ.toFixed(1);
  }

  updateFillFilterAutoUI(progress: number): void {
    const state = this.app.state;
    const totalSteps = Math.max(1, state.fillFilterAutoSteps);
    const currentProgress = Math.max(0, Math.min(1, progress));
    const stepsDone = state.fillFilterAutoOn
      ? Math.min(totalSteps, Math.floor(currentProgress * totalSteps) + 1)
      : 0;

    const indicator = document.getElementById('fill-filter-auto-indicator');
    const stepVal = document.getElementById('fill-filter-step-val');
    const auto4Btn = document.getElementById('btn-fill-filter-auto4');
    const auto8Btn = document.getElementById('btn-fill-filter-auto8');
    const autoLed = document.getElementById('fill-filter-auto-led');

    if (indicator) indicator.classList.toggle('hidden', !state.fillFilterAutoOn);
    if (stepVal) stepVal.textContent = `${stepsDone} / ${totalSteps} STEPS`;
    if (auto4Btn) {
      const active4 = state.fillFilterAutoOn && state.fillFilterAutoSteps === 4;
      auto4Btn.classList.toggle('hw-btn-amber', active4);
    }
    if (auto8Btn) {
      const active8 = state.fillFilterAutoOn && state.fillFilterAutoSteps === 8;
      auto8Btn.classList.toggle('hw-btn-amber', active8);
    }
    if (autoLed) autoLed.className = state.fillFilterAutoOn ? 'led on-red' : 'led';

    document.querySelectorAll<HTMLElement>('.fill-filter-step-led').forEach((el, idx) => {
      el.className = idx < stepsDone ? 'led fill-filter-step-led on-amber' : 'led fill-filter-step-led';
    });
  }

  stopFillFilterAuto(restoreStart = true): void {
    const state = this.app.state;
    state.fillFilterAutoOn = false;
    state.fillFilterAutoProgress = 0;
    if (this.fillFilterAutoRafId) {
      cancelAnimationFrame(this.fillFilterAutoRafId);
      this.fillFilterAutoRafId = 0;
    }
    if (restoreStart) {
      const slider = document.getElementById('fill-filter-cutoff') as HTMLInputElement | null;
      if (slider) slider.value = String(Math.round(state.fillFilterAutoStartSlider));
      state.fillFilterCutoff = sliderToLogFreq(state.fillFilterAutoStartSlider);
      state.fillFilterOn = false;
      this.syncFillFilterUI();
      this.audio.applyFillFilter();
    }
    this.updateFillFilterAutoUI(0);
  }

  private _stepFillFilterAuto(ts: number): void {
    const state = this.app.state;
    if (!state.fillFilterAutoOn) return;
    const dtSec = Math.max(0, (ts - this.fillFilterAutoLastTs) / 1000);
    this.fillFilterAutoLastTs = ts;

    const totalSteps = Math.max(1, state.fillFilterAutoSteps);
    const sweepSec = totalSteps * (60 / Math.max(70, state.bpm));
    state.fillFilterAutoProgress = Math.min(1, state.fillFilterAutoProgress + dtSec / sweepSec);

    const startVal = state.fillFilterAutoStartSlider;
    const curSliderVal = startVal + (1000 - startVal) * state.fillFilterAutoProgress;
    const slider = document.getElementById('fill-filter-cutoff') as HTMLInputElement | null;
    if (slider) slider.value = String(Math.round(curSliderVal));

    state.fillFilterCutoff = sliderToLogFreq(curSliderVal);
    this.syncFillFilterUI();
    this.audio.applyFillFilter();
    this.updateFillFilterAutoUI(state.fillFilterAutoProgress);

    if (state.fillFilterAutoProgress >= 1) {
      this.stopFillFilterAuto(true);
      this.app.showToast(`Auto Filter ${totalSteps}-step sweep complete!`, 'on-mint');
      return;
    }

    this.fillFilterAutoRafId = requestAnimationFrame(this._stepFillFilterAuto);
  }

  async toggleFillFilterAuto(steps: number): Promise<void> {
    const state = this.app.state;
    if (state.fillFilterAutoOn) {
      this.stopFillFilterAuto(true);
      this.app.showToast('Auto Filter disabled', 'on-amber');
      return;
    }

    await this.audio.ensureReady();
    const slider = document.getElementById('fill-filter-cutoff') as HTMLInputElement | null;
    state.fillFilterAutoStartSlider = slider ? Number(slider.value) : 670;
    state.fillFilterAutoSteps = steps;
    state.fillFilterOn = true;
    state.fillFilterAutoOn = true;
    state.fillFilterAutoProgress = 0;
    this.fillFilterAutoLastTs = performance.now();

    this.syncFillFilterUI();
    this.audio.applyFillFilter();
    this.updateFillFilterAutoUI(0);
    this.fillFilterAutoRafId = requestAnimationFrame(this._stepFillFilterAuto);
    this.app.showToast(`Auto Filter ${steps}-step sweep engaged`, 'on-amber');
  }

  // ---------------------------------------------------------------------------
  // 2. All-Channel Rolls
  // ---------------------------------------------------------------------------

  syncAllRollUI(): void {
    const state = this.app.state;
    const active = state.allRollHold || state.allRollLatch;
    const holdBtn = document.getElementById('btn-all-roll-hold');
    const holdLed = document.getElementById('all-roll-hold-led');
    const latchBtn = document.getElementById('btn-all-roll-latch');
    const latchLed = document.getElementById('all-roll-latch-led');
    const status = document.getElementById('all-roll-status');

    if (holdBtn) holdBtn.classList.toggle('pressed', state.allRollHold);
    if (holdLed) holdLed.className = state.allRollHold ? 'led on-cyan' : 'led';
    if (latchBtn) latchBtn.classList.toggle('hw-btn-amber', state.allRollLatch);
    if (latchLed) latchLed.className = state.allRollLatch ? 'led on-amber' : 'led';
    if (status) {
      status.textContent = active ? 'ROLLING' : 'IDLE';
      status.className = active
        ? 'font-mono-tech text-[9px] px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
        : 'font-mono-tech text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400';
    }
    document.querySelectorAll<HTMLElement>('.roll-rate-btn').forEach((b) => {
      b.classList.toggle('hw-btn-amber', Number(b.dataset.roll) === state.allRollRate);
    });
  }

  releaseHoldRoll(): void {
    if (this.app.state.allRollHold) {
      this.app.state.allRollHold = false;
      this.syncAllRollUI();
    }
  }

  // ---------------------------------------------------------------------------
  // 3. 8-Beat Expanding Master Reverb
  // ---------------------------------------------------------------------------

  updateFillReverbUI(progress: number): void {
    const state = this.app.state;
    const currentProgress = Math.max(0, Math.min(1, progress));
    const beatsDone = state.fillVerbRunning ? Math.min(8, Math.floor(currentProgress * 8) + 1) : 0;
    const roomSec = (0.45 + currentProgress * 6.05).toFixed(1);

    const roomEl = document.getElementById('fill-verb-room-val');
    const beatEl = document.getElementById('fill-verb-beat-val');
    const ledEl = document.getElementById('fill-verb-led');
    const startBtn = document.getElementById('btn-fill-verb-start');
    const wetSlider = document.getElementById('fill-verb-wet') as HTMLInputElement | null;
    const wetVal = document.getElementById('fill-verb-wet-val');

    if (roomEl) roomEl.textContent = `${roomSec}s ROOM`;
    if (beatEl) beatEl.textContent = `${beatsDone} / 8 BEATS`;
    if (ledEl) ledEl.className = state.fillVerbRunning ? 'led on-red' : 'led';
    if (startBtn) {
      startBtn.classList.toggle('hw-btn-red', state.fillVerbRunning);
      startBtn.classList.toggle('hw-btn-amber', !state.fillVerbRunning);
    }
    if (wetSlider) wetSlider.value = String(Math.round(state.fillVerbMaxWet * 100));
    if (wetVal) wetVal.textContent = `${Math.round(state.fillVerbMaxWet * 100)}%`;

    document.querySelectorAll<HTMLElement>('.fill-beat-led').forEach((el, idx) => {
      el.className = idx < beatsDone ? 'led fill-beat-led on-cyan' : 'led fill-beat-led';
    });
  }

  resetFillReverb(silent = false): void {
    const state = this.app.state;
    state.fillVerbRunning = false;
    state.fillVerbProgress = 0;
    if (this.fillVerbRafId) {
      cancelAnimationFrame(this.fillVerbRafId);
      this.fillVerbRafId = 0;
    }
    this.audio.resetFillReverbAudio();
    this.updateFillReverbUI(0);
    if (!silent) this.app.showToast('8-Beat Reverb Build reset', 'on-cyan');
  }

  private _stepFillReverbBuild(ts: number): void {
    const state = this.app.state;
    if (!state.fillVerbRunning) return;
    const dtSec = Math.max(0, (ts - this.fillVerbLastTs) / 1000);
    this.fillVerbLastTs = ts;

    const eightBeatsSec = 8 * (60 / Math.max(70, state.bpm));
    state.fillVerbProgress = Math.min(1, state.fillVerbProgress + dtSec / eightBeatsSec);

    const currentProgress = Math.max(0, Math.min(1, state.fillVerbProgress));
    const beatsDone = state.fillVerbRunning ? Math.min(8, Math.floor(currentProgress * 8) + 1) : 0;

    this.audio.applyFillReverbProgress(state.fillVerbProgress, beatsDone);
    this.updateFillReverbUI(state.fillVerbProgress);

    if (state.fillVerbProgress >= 1) {
      this.resetFillReverb(true);
      this.app.showToast('8-Beat Reverb Build complete!', 'on-mint');
      return;
    }

    this.fillVerbRafId = requestAnimationFrame(this._stepFillReverbBuild);
  }

  async startFillReverbBuild(): Promise<void> {
    const state = this.app.state;
    await this.audio.ensureReady();
    if (this.fillVerbRafId) cancelAnimationFrame(this.fillVerbRafId);
    state.fillVerbRunning = true;
    state.fillVerbProgress = 0;
    this.fillVerbLastTs = performance.now();
    this.audio.applyFillReverbProgress(0, 0);
    this.updateFillReverbUI(0);
    this.fillVerbRafId = requestAnimationFrame(this._stepFillReverbBuild);
    this.app.showToast('8-Beat Master Reverb Build engaged', 'on-cyan');
  }

  // ---------------------------------------------------------------------------
  // Event Bindings
  // ---------------------------------------------------------------------------

  bindEvents(): void {
    const state = this.app.state;

    // 1. Master Mix Filter & Auto Filter
    document.getElementById('btn-fill-filter')?.addEventListener('click', async () => {
      state.fillFilterOn = !state.fillFilterOn;
      if (!state.fillFilterOn && state.fillFilterAutoOn) {
        this.stopFillFilterAuto(true);
      }
      this.syncFillFilterUI();
      await this.audio.ensureReady();
      this.audio.applyFillFilter();
      this.app.notifyParameterChanged('master.fillFilterOn', state.fillFilterOn);
    });

    document.querySelectorAll<HTMLElement>('.ffmode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.ffmode as JamBreakzFilterMode | undefined;
        if (!mode) return;
        state.fillFilterMode = mode;
        this.syncFillFilterUI();
        this.audio.applyFillFilter();
        this.app.notifyParameterChanged('master.fillFilterMode', mode);
      });
    });

    document.getElementById('fill-filter-cutoff')?.addEventListener('input', (e) => {
      if (state.fillFilterAutoOn) {
        this.stopFillFilterAuto(false);
      }
      state.fillFilterCutoff = sliderToLogFreq(Number((e.target as HTMLInputElement).value));
      this.syncFillFilterUI();
      this.audio.applyFillFilter();
      this.app.notifyParameterChanged('master.fillFilterCutoff', state.fillFilterCutoff);
    });

    document.getElementById('fill-filter-q')?.addEventListener('input', (e) => {
      state.fillFilterQ = Number((e.target as HTMLInputElement).value);
      this.syncFillFilterUI();
      this.audio.applyFillFilter();
      this.app.notifyParameterChanged('master.fillFilterQ', state.fillFilterQ);
    });

    document.getElementById('btn-fill-filter-auto4')?.addEventListener('click', () => {
      void this.toggleFillFilterAuto(4);
    });

    document.getElementById('btn-fill-filter-auto8')?.addEventListener('click', () => {
      void this.toggleFillFilterAuto(8);
    });

    // 2. All-Channel Rolls
    document.querySelectorAll<HTMLElement>('.roll-rate-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.allRollRate = Number(btn.dataset.roll);
        this.syncAllRollUI();
        this.app.notifyParameterChanged('master.allRollRate', String(state.allRollRate));
      });
    });

    document.getElementById('btn-all-roll-hold')?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      state.allRollHold = true;
      this.syncAllRollUI();
    });

    document.getElementById('btn-all-roll-latch')?.addEventListener('click', () => {
      state.allRollLatch = !state.allRollLatch;
      this.syncAllRollUI();
    });

    // 3. 8-Beat Master Reverb Build
    document.getElementById('fill-verb-wet')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      state.fillVerbMaxWet = val / 100;

      const currentProgress = Math.max(0, Math.min(1, state.fillVerbProgress));
      const beatsDone = state.fillVerbRunning ? Math.min(8, Math.floor(currentProgress * 8) + 1) : 0;

      const wetVal = document.getElementById('fill-verb-wet-val');
      if (wetVal) wetVal.textContent = `${val}%`;
      if (state.fillVerbRunning) {
        this.audio.applyFillReverbProgress(state.fillVerbProgress, beatsDone);
      }
      this.app.notifyParameterChanged('master.fillVerbMaxWet', state.fillVerbMaxWet);
    });

    document.getElementById('btn-fill-verb-start')?.addEventListener('click', () => {
      void this.startFillReverbBuild();
    });

    document.getElementById('btn-fill-verb-reset')?.addEventListener('click', () => {
      this.resetFillReverb(false);
    });
  }
}
