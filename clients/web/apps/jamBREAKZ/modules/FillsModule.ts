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

export const FILL_SWEEP_FRAME_INTERVAL_MS = 1000 / 30;

/**
 * Module 04: Performance Fills (Master Filter, Auto Filter, All-Channel Rolls & 8-Beat Reverb Build)
 */
export class FillsModule {
  private readonly app: FillsHostApp;
  private readonly audio: AudioGraph;

  private fillVerbRafId = 0;
  private fillVerbLastTs = 0;
  private fillVerbLastUpdateTs = 0;
  private fillVerbStarting = false;
  private fillVerbGen = 0;
  private fillFilterAutoRafId = 0;
  private fillFilterAutoLastTs = 0;
  private fillFilterAutoLastUpdateTs = 0;
  private fillFilterAutoStarting = false;
  private fillFilterAutoGen = 0;

  // Cached DOM references (populated once in init)
  private btnFillFilter: HTMLElement | null = null;
  private btnFillFilterTextNode: ChildNode | null = null;
  private fillFilterLed: HTMLElement | null = null;
  private ffModeBtns: HTMLElement[] = [];
  private fillFilterCutoffSlider: HTMLInputElement | null = null;
  private fillFilterCutoffVal: HTMLElement | null = null;
  private fillFilterQSlider: HTMLInputElement | null = null;
  private fillFilterQVal: HTMLElement | null = null;
  private fillFilterAutoIndicator: HTMLElement | null = null;
  private fillFilterStepVal: HTMLElement | null = null;
  private btnFillFilterAuto4: HTMLElement | null = null;
  private btnFillFilterAuto8: HTMLElement | null = null;
  private fillFilterAutoLed: HTMLElement | null = null;
  private fillFilterStepLeds: HTMLElement[] = [];

  private btnAllRollHold: HTMLElement | null = null;
  private allRollHoldLed: HTMLElement | null = null;
  private btnAllRollLatch: HTMLElement | null = null;
  private allRollLatchLed: HTMLElement | null = null;
  private allRollStatus: HTMLElement | null = null;
  private rollRateBtns: HTMLElement[] = [];

  private fillVerbRoomVal: HTMLElement | null = null;
  private fillVerbBeatVal: HTMLElement | null = null;
  private fillVerbLed: HTMLElement | null = null;
  private btnFillVerbStart: HTMLElement | null = null;
  private fillVerbWetSlider: HTMLInputElement | null = null;
  private fillVerbWetVal: HTMLElement | null = null;
  private fillBeatLeds: HTMLElement[] = [];

  // Dirty-check caches for animation loops
  private lastFilterCutoffStr = '';
  private lastFilterSliderStr = '';
  private lastFilterStepsDone = -1;
  private lastFilterTotalSteps = -1;
  private lastVerbRoomStr = '';
  private lastVerbBeatsDone = -1;

  constructor(app: FillsHostApp, audio: AudioGraph) {
    this.app = app;
    this.audio = audio;

    this._stepFillFilterAuto = this._stepFillFilterAuto.bind(this);
    this._stepFillReverbBuild = this._stepFillReverbBuild.bind(this);
  }

  init(): void {
    this._cacheDomRefs();
    this.sync();
    this.bindEvents();
  }

  private _cacheDomRefs(): void {
    this.btnFillFilter = document.getElementById('btn-fill-filter');
    this.btnFillFilterTextNode =
      this.btnFillFilter && this.btnFillFilter.childNodes.length > 0
        ? this.btnFillFilter.childNodes[this.btnFillFilter.childNodes.length - 1]
        : null;
    this.fillFilterLed = document.getElementById('fill-filter-led');
    this.ffModeBtns = Array.from(document.querySelectorAll<HTMLElement>('.ffmode-btn'));
    this.fillFilterCutoffSlider = document.getElementById('fill-filter-cutoff') as HTMLInputElement | null;
    this.fillFilterCutoffVal = document.getElementById('fill-filter-cutoff-val');
    this.fillFilterQSlider = document.getElementById('fill-filter-q') as HTMLInputElement | null;
    this.fillFilterQVal = document.getElementById('fill-filter-q-val');
    this.fillFilterAutoIndicator = document.getElementById('fill-filter-auto-indicator');
    this.fillFilterStepVal = document.getElementById('fill-filter-step-val');
    this.btnFillFilterAuto4 = document.getElementById('btn-fill-filter-auto4');
    this.btnFillFilterAuto8 = document.getElementById('btn-fill-filter-auto8');
    this.fillFilterAutoLed = document.getElementById('fill-filter-auto-led');
    this.fillFilterStepLeds = Array.from(document.querySelectorAll<HTMLElement>('.fill-filter-step-led'));

    this.btnAllRollHold = document.getElementById('btn-all-roll-hold');
    this.allRollHoldLed = document.getElementById('all-roll-hold-led');
    this.btnAllRollLatch = document.getElementById('btn-all-roll-latch');
    this.allRollLatchLed = document.getElementById('all-roll-latch-led');
    this.allRollStatus = document.getElementById('all-roll-status');
    this.rollRateBtns = Array.from(document.querySelectorAll<HTMLElement>('.roll-rate-btn'));

    this.fillVerbRoomVal = document.getElementById('fill-verb-room-val');
    this.fillVerbBeatVal = document.getElementById('fill-verb-beat-val');
    this.fillVerbLed = document.getElementById('fill-verb-led');
    this.btnFillVerbStart = document.getElementById('btn-fill-verb-start');
    this.fillVerbWetSlider = document.getElementById('fill-verb-wet') as HTMLInputElement | null;
    this.fillVerbWetVal = document.getElementById('fill-verb-wet-val');
    this.fillBeatLeds = Array.from(document.querySelectorAll<HTMLElement>('.fill-beat-led'));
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
    if (this.btnFillFilter && this.fillFilterLed) {
      this.btnFillFilter.classList.toggle('hw-btn-amber', state.fillFilterOn);
      const nextLabel = state.fillFilterOn ? ' ACTIVE' : ' BYPASS';
      if (this.btnFillFilterTextNode && this.btnFillFilterTextNode.textContent !== nextLabel) {
        this.btnFillFilterTextNode.textContent = nextLabel;
      }
      this.fillFilterLed.classList.toggle('on-amber', state.fillFilterOn);
    }
    for (const b of this.ffModeBtns) {
      const active = b.dataset.ffmode === state.fillFilterMode;
      b.classList.toggle('ffmode-active', active);
    }
    if (this.fillFilterCutoffSlider && !state.fillFilterAutoOn) {
      const sliderStr = String(logFreqToSlider(state.fillFilterCutoff));
      if (this.lastFilterSliderStr !== sliderStr) {
        this.lastFilterSliderStr = sliderStr;
        this.fillFilterCutoffSlider.value = sliderStr;
      }
    }
    const cutoffStr = formatHz(state.fillFilterCutoff);
    if (this.fillFilterCutoffVal && this.lastFilterCutoffStr !== cutoffStr) {
      this.lastFilterCutoffStr = cutoffStr;
      this.fillFilterCutoffVal.textContent = cutoffStr;
    }
    if (this.fillFilterQSlider) {
      const qStr = String(state.fillFilterQ);
      if (this.fillFilterQSlider.value !== qStr) this.fillFilterQSlider.value = qStr;
    }
    if (this.fillFilterQVal) {
      const qLabel = state.fillFilterQ.toFixed(1);
      if (this.fillFilterQVal.textContent !== qLabel) this.fillFilterQVal.textContent = qLabel;
    }
  }

  private _updateFillFilterCutoffReadout(sliderVal: number, cutoffHz: number): void {
    const sliderStr = String(Math.round(sliderVal));
    if (this.fillFilterCutoffSlider && this.lastFilterSliderStr !== sliderStr) {
      this.lastFilterSliderStr = sliderStr;
      this.fillFilterCutoffSlider.value = sliderStr;
    }
    const cutoffStr = formatHz(cutoffHz);
    if (this.fillFilterCutoffVal && this.lastFilterCutoffStr !== cutoffStr) {
      this.lastFilterCutoffStr = cutoffStr;
      this.fillFilterCutoffVal.textContent = cutoffStr;
    }
  }

  private _updateFillFilterAutoStepLeds(stepsDone: number, totalSteps: number): void {
    if (stepsDone === this.lastFilterStepsDone && totalSteps === this.lastFilterTotalSteps) {
      return;
    }
    this.lastFilterStepsDone = stepsDone;
    this.lastFilterTotalSteps = totalSteps;
    if (this.fillFilterStepVal) {
      this.fillFilterStepVal.textContent = `${stepsDone} / ${totalSteps} STEPS`;
    }
    for (let idx = 0; idx < this.fillFilterStepLeds.length; idx++) {
      this.fillFilterStepLeds[idx].classList.toggle('on-amber', idx < stepsDone);
    }
  }

  updateFillFilterAutoUI(progress: number): void {
    const state = this.app.state;
    const totalSteps = Math.max(1, state.fillFilterAutoSteps);
    const currentProgress = Math.max(0, Math.min(1, progress));
    const stepsDone = state.fillFilterAutoOn
      ? Math.min(totalSteps, Math.floor(currentProgress * totalSteps) + 1)
      : 0;

    this.fillFilterAutoIndicator?.classList.toggle('hidden', !state.fillFilterAutoOn);
    if (this.btnFillFilterAuto4) {
      this.btnFillFilterAuto4.classList.toggle(
        'hw-btn-amber',
        state.fillFilterAutoOn && state.fillFilterAutoSteps === 4,
      );
    }
    if (this.btnFillFilterAuto8) {
      this.btnFillFilterAuto8.classList.toggle(
        'hw-btn-amber',
        state.fillFilterAutoOn && state.fillFilterAutoSteps === 8,
      );
    }
    this.fillFilterAutoLed?.classList.toggle('on-red', state.fillFilterAutoOn);

    this._updateFillFilterAutoStepLeds(stepsDone, totalSteps);
  }

  stopFillFilterAuto(restoreStart = true): void {
    const state = this.app.state;
    this.fillFilterAutoGen += 1;
    state.fillFilterAutoOn = false;
    state.fillFilterAutoProgress = 0;
    if (this.fillFilterAutoRafId) {
      cancelAnimationFrame(this.fillFilterAutoRafId);
      this.fillFilterAutoRafId = 0;
    }
    if (restoreStart) {
      state.fillFilterCutoff = sliderToLogFreq(state.fillFilterAutoStartSlider);
      state.fillFilterOn = false;
      this._updateFillFilterCutoffReadout(state.fillFilterAutoStartSlider, state.fillFilterCutoff);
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

    if (state.fillFilterAutoProgress >= 1) {
      this.stopFillFilterAuto(true);
      this.app.showToast(`Auto Filter ${totalSteps}-step sweep complete!`, 'on-mint');
      return;
    }

    if (ts - this.fillFilterAutoLastUpdateTs >= FILL_SWEEP_FRAME_INTERVAL_MS) {
      this.fillFilterAutoLastUpdateTs = ts;
      const startVal = state.fillFilterAutoStartSlider;
      const curSliderVal = startVal + (1000 - startVal) * state.fillFilterAutoProgress;
      state.fillFilterCutoff = sliderToLogFreq(curSliderVal);
      this.audio.setFillFilterCutoff(state.fillFilterCutoff);

      const stepsDone = Math.min(totalSteps, Math.floor(state.fillFilterAutoProgress * totalSteps) + 1);
      this._updateFillFilterCutoffReadout(curSliderVal, state.fillFilterCutoff);
      this._updateFillFilterAutoStepLeds(stepsDone, totalSteps);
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
    if (this.fillFilterAutoStarting) return;

    this.fillFilterAutoStarting = true;
    const gen = ++this.fillFilterAutoGen;
    try {
      await this.audio.ensureReady();
    } finally {
      this.fillFilterAutoStarting = false;
    }
    if (gen !== this.fillFilterAutoGen || state.fillFilterAutoOn) return;

    if (this.fillFilterAutoRafId) {
      cancelAnimationFrame(this.fillFilterAutoRafId);
      this.fillFilterAutoRafId = 0;
    }
    state.fillFilterAutoStartSlider = this.fillFilterCutoffSlider
      ? Number(this.fillFilterCutoffSlider.value)
      : 670;
    state.fillFilterAutoSteps = steps;
    state.fillFilterOn = true;
    state.fillFilterAutoOn = true;
    state.fillFilterAutoProgress = 0;
    const now = performance.now();
    this.fillFilterAutoLastTs = now;
    this.fillFilterAutoLastUpdateTs = 0;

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

    this.btnAllRollHold?.classList.toggle('pressed', state.allRollHold);
    this.allRollHoldLed?.classList.toggle('on-cyan', state.allRollHold);
    this.btnAllRollLatch?.classList.toggle('hw-btn-amber', state.allRollLatch);
    this.allRollLatchLed?.classList.toggle('on-amber', state.allRollLatch);
    if (this.allRollStatus) {
      const nextText = active ? 'ROLLING' : 'IDLE';
      if (this.allRollStatus.textContent !== nextText) {
        this.allRollStatus.textContent = nextText;
      }
      this.allRollStatus.classList.toggle('all-roll-active', active);
    }
    for (const b of this.rollRateBtns) {
      b.classList.toggle('hw-btn-amber', Number(b.dataset.roll) === state.allRollRate);
    }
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

  private _updateFillReverbProgressDOM(progress: number, beatsDone: number): void {
    const roomStr = `${(0.45 + progress * 6.05).toFixed(1)}s ROOM`;
    if (this.fillVerbRoomVal && this.lastVerbRoomStr !== roomStr) {
      this.lastVerbRoomStr = roomStr;
      this.fillVerbRoomVal.textContent = roomStr;
    }
    if (beatsDone !== this.lastVerbBeatsDone) {
      this.lastVerbBeatsDone = beatsDone;
      if (this.fillVerbBeatVal) {
        this.fillVerbBeatVal.textContent = `${beatsDone} / 8 BEATS`;
      }
      for (let idx = 0; idx < this.fillBeatLeds.length; idx++) {
        this.fillBeatLeds[idx].classList.toggle('on-cyan', idx < beatsDone);
      }
    }
  }

  updateFillReverbUI(progress: number): void {
    const state = this.app.state;
    const currentProgress = Math.max(0, Math.min(1, progress));
    const beatsDone = state.fillVerbRunning ? Math.min(8, Math.floor(currentProgress * 8) + 1) : 0;

    this.fillVerbLed?.classList.toggle('on-red', state.fillVerbRunning);
    if (this.btnFillVerbStart) {
      this.btnFillVerbStart.classList.toggle('hw-btn-red', state.fillVerbRunning);
      this.btnFillVerbStart.classList.toggle('hw-btn-amber', !state.fillVerbRunning);
    }
    const wetPct = Math.round(state.fillVerbMaxWet * 100);
    if (this.fillVerbWetSlider) {
      const wetStr = String(wetPct);
      if (this.fillVerbWetSlider.value !== wetStr) this.fillVerbWetSlider.value = wetStr;
    }
    if (this.fillVerbWetVal) {
      const wetLbl = `${wetPct}%`;
      if (this.fillVerbWetVal.textContent !== wetLbl) this.fillVerbWetVal.textContent = wetLbl;
    }

    this._updateFillReverbProgressDOM(currentProgress, beatsDone);
  }

  resetFillReverb(silent = false): void {
    const state = this.app.state;
    this.fillVerbGen += 1;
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

    if (state.fillVerbProgress >= 1) {
      this.resetFillReverb(true);
      this.app.showToast('8-Beat Reverb Build complete!', 'on-mint');
      return;
    }

    if (ts - this.fillVerbLastUpdateTs >= FILL_SWEEP_FRAME_INTERVAL_MS) {
      this.fillVerbLastUpdateTs = ts;
      const currentProgress = Math.max(0, Math.min(1, state.fillVerbProgress));
      const beatsDone = Math.min(8, Math.floor(currentProgress * 8) + 1);

      this.audio.applyFillReverbProgress(currentProgress, beatsDone);
      this._updateFillReverbProgressDOM(currentProgress, beatsDone);
    }

    this.fillVerbRafId = requestAnimationFrame(this._stepFillReverbBuild);
  }

  async startFillReverbBuild(): Promise<void> {
    if (this.fillVerbStarting) return;
    const state = this.app.state;
    this.fillVerbStarting = true;
    const gen = ++this.fillVerbGen;
    try {
      await this.audio.ensureFillReverbReady();
    } finally {
      this.fillVerbStarting = false;
    }
    if (gen !== this.fillVerbGen) return;

    if (this.fillVerbRafId) {
      cancelAnimationFrame(this.fillVerbRafId);
      this.fillVerbRafId = 0;
    }
    state.fillVerbRunning = true;
    state.fillVerbProgress = 0;
    const now = performance.now();
    this.fillVerbLastTs = now;
    this.fillVerbLastUpdateTs = 0;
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
    this.btnFillFilter?.addEventListener('click', async () => {
      state.fillFilterOn = !state.fillFilterOn;
      if (!state.fillFilterOn && state.fillFilterAutoOn) {
        this.stopFillFilterAuto(true);
      }
      this.syncFillFilterUI();
      await this.audio.ensureReady();
      this.audio.applyFillFilter();
      this.app.notifyParameterChanged('master.fillFilterOn', state.fillFilterOn);
    });

    for (const btn of this.ffModeBtns) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.ffmode as JamBreakzFilterMode | undefined;
        if (!mode) return;
        state.fillFilterMode = mode;
        this.syncFillFilterUI();
        this.audio.applyFillFilter();
        this.app.notifyParameterChanged('master.fillFilterMode', mode);
      });
    }

    this.fillFilterCutoffSlider?.addEventListener('input', (e) => {
      if (state.fillFilterAutoOn) {
        this.stopFillFilterAuto(false);
      }
      const rawVal = Number((e.target as HTMLInputElement).value);
      state.fillFilterCutoff = sliderToLogFreq(rawVal);
      this._updateFillFilterCutoffReadout(rawVal, state.fillFilterCutoff);
      this.audio.setFillFilterCutoff(state.fillFilterCutoff);
      this.app.notifyParameterChanged('master.fillFilterCutoff', state.fillFilterCutoff);
    });

    this.fillFilterQSlider?.addEventListener('input', (e) => {
      state.fillFilterQ = Number((e.target as HTMLInputElement).value);
      if (this.fillFilterQVal) {
        this.fillFilterQVal.textContent = state.fillFilterQ.toFixed(1);
      }
      this.audio.setFillFilterQ(state.fillFilterQ);
      this.app.notifyParameterChanged('master.fillFilterQ', state.fillFilterQ);
    });

    this.btnFillFilterAuto4?.addEventListener('click', () => {
      void this.toggleFillFilterAuto(4);
    });

    this.btnFillFilterAuto8?.addEventListener('click', () => {
      void this.toggleFillFilterAuto(8);
    });

    // 2. All-Channel Rolls
    for (const btn of this.rollRateBtns) {
      btn.addEventListener('click', () => {
        state.allRollRate = Number(btn.dataset.roll);
        this.syncAllRollUI();
        this.app.notifyParameterChanged('master.allRollRate', String(state.allRollRate));
      });
    }

    this.btnAllRollHold?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      state.allRollHold = true;
      this.syncAllRollUI();
    });

    this.btnAllRollLatch?.addEventListener('click', () => {
      state.allRollLatch = !state.allRollLatch;
      this.syncAllRollUI();
    });

    // 3. 8-Beat Master Reverb Build
    this.fillVerbWetSlider?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      state.fillVerbMaxWet = val / 100;

      const currentProgress = Math.max(0, Math.min(1, state.fillVerbProgress));
      const beatsDone = state.fillVerbRunning ? Math.min(8, Math.floor(currentProgress * 8) + 1) : 0;

      if (this.fillVerbWetVal) this.fillVerbWetVal.textContent = `${val}%`;
      if (state.fillVerbRunning) {
        this.audio.applyFillReverbProgress(state.fillVerbProgress, beatsDone);
      }
      this.app.notifyParameterChanged('master.fillVerbMaxWet', state.fillVerbMaxWet);
    });

    this.btnFillVerbStart?.addEventListener('click', () => {
      void this.startFillReverbBuild();
    });

    document.getElementById('btn-fill-verb-reset')?.addEventListener('click', () => {
      this.resetFillReverb(false);
    });
  }
}
