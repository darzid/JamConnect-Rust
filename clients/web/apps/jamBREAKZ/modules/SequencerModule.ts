import { MAX_STEPS, createEmptyStep, type JamBreakzAppState, type JamBreakzTrack } from '../constants.ts';
import type { AudioGraph } from '../AudioGraph.ts';

export interface SequencerHostApp {
  state: JamBreakzAppState;
  tracks: JamBreakzTrack[];
  showToast(message: string, ledType?: string): void;
  notifyPatternChanged(): void;
  notifyPatternChangedThrottled?(): void;
}

interface StepPadRef {
  pad: HTMLButtonElement;
  ledEl: HTMLSpanElement;
  tagEl: HTMLDivElement;
  barEl: HTMLDivElement;
  isBeat: boolean;
}

/**
 * Module 01: 16-Step Breakbeat Sequencer, P-Lock Inspector & OLED Progress Bar
 */
export class SequencerModule {
  private readonly app: SequencerHostApp;
  private readonly audio: AudioGraph;
  private readonly stepPadRefs: StepPadRef[] = [];
  private readonly oledStepRefs: HTMLSpanElement[] = [];
  private oledCounterEl: HTMLElement | null = null;
  private renderedPlayheadPad = -1;

  // Cached P-Lock & Sequencer DOM references
  private plockTitleEl: HTMLElement | null = null;
  private plockActiveBadge: HTMLElement | null = null;
  private plVelInput: HTMLInputElement | null = null;
  private plVelVal: HTMLElement | null = null;
  private plRatchetVal: HTMLElement | null = null;
  private ratchetBtns: HTMLElement[] = [];
  private plPitchInput: HTMLInputElement | null = null;
  private plPitchVal: HTMLElement | null = null;
  private plProbInput: HTMLInputElement | null = null;
  private plProbVal: HTMLElement | null = null;
  private plMicroInput: HTMLInputElement | null = null;
  private plMicroVal: HTMLElement | null = null;
  private plRevBtn: HTMLElement | null = null;
  private fillLed: HTMLElement | null = null;
  private btnFill: HTMLElement | null = null;

  constructor(app: SequencerHostApp, audio: AudioGraph) {
    this.app = app;
    this.audio = audio;
  }

  init(): void {
    this._cacheDomRefs();
    this.initOledStepBar();
    this.initStepGrid();
    this.bindEvents();
  }

  private _cacheDomRefs(): void {
    this.plockTitleEl = document.getElementById('plock-title');
    this.plockActiveBadge = document.getElementById('plock-active-badge');
    this.plVelInput = document.getElementById('pl-vel') as HTMLInputElement | null;
    this.plVelVal = document.getElementById('pl-vel-val');
    this.plRatchetVal = document.getElementById('pl-ratchet-val');
    this.ratchetBtns = Array.from(document.querySelectorAll<HTMLElement>('.r-btn'));
    this.plPitchInput = document.getElementById('pl-pitch') as HTMLInputElement | null;
    this.plPitchVal = document.getElementById('pl-pitch-val');
    this.plProbInput = document.getElementById('pl-prob') as HTMLInputElement | null;
    this.plProbVal = document.getElementById('pl-prob-val');
    this.plMicroInput = document.getElementById('pl-micro') as HTMLInputElement | null;
    this.plMicroVal = document.getElementById('pl-micro-val');
    this.plRevBtn = document.getElementById('pl-rev');
    this.fillLed = document.getElementById('fill-led');
    this.btnFill = document.getElementById('btn-fill');
  }

  private _notifyPatternSliderChange(): void {
    if (typeof this.app.notifyPatternChangedThrottled === 'function') {
      this.app.notifyPatternChangedThrottled();
    } else {
      this.app.notifyPatternChanged();
    }
  }

  sync(): void {
    this.renderStepGrid();
    this.syncPlockInspector();
  }

  syncPlayheadOnTabShow(): void {
    const stepIdx = this.app.state.currentStep;
    if (this.renderedPlayheadPad === stepIdx) return;
    if (this.renderedPlayheadPad >= 0 && this.stepPadRefs[this.renderedPlayheadPad]) {
      this.stepPadRefs[this.renderedPlayheadPad].pad.classList.remove('playing');
    }
    if (stepIdx >= 0 && this.stepPadRefs[stepIdx]) {
      this.stepPadRefs[stepIdx].pad.classList.add('playing');
    }
    this.renderedPlayheadPad = stepIdx;
  }

  initOledStepBar(): void {
    const bar = document.getElementById('oled-step-bar');
    this.oledCounterEl = document.getElementById('oled-step-counter');
    if (!bar) return;

    bar.replaceChildren();
    this.oledStepRefs.length = 0;

    for (let i = 0; i < MAX_STEPS; i++) {
      const seg = document.createElement('span');
      seg.className = 'oled-seg';
      bar.appendChild(seg);
      this.oledStepRefs.push(seg);
    }
  }

  updateOledStep(i: number): void {
    const seg = this.oledStepRefs[i];
    if (!seg) return;

    const tr = this.app.tracks[this.app.state.selectedTrack];
    const st = tr.steps[i];
    const outOfRange = i >= tr.length;
    const isPlaying = this.app.state.currentStep === i;
    const hasPlock = st.ratchet > 1 || st.pitch !== 0 || st.prob < 100 || st.micro !== 0 || st.reverse;

    seg.classList.toggle('oled-seg-playing', isPlaying);
    seg.classList.toggle('oled-seg-active', !isPlaying && st.active && !hasPlock);
    seg.classList.toggle('oled-seg-plock', !isPlaying && st.active && hasPlock);
    seg.classList.toggle('oled-seg-dim', outOfRange);
  }

  updateOledCounter(stepIdx: number): void {
    if (!this.oledCounterEl) return;
    const tr = this.app.tracks[this.app.state.selectedTrack];
    const lenStr = String(tr.length).padStart(2, '0');
    const curStr = stepIdx >= 0 ? String(stepIdx + 1).padStart(2, '0') : '00';
    const nextText = `${curStr} / ${lenStr}`;
    if (this.oledCounterEl.textContent !== nextText) {
      this.oledCounterEl.textContent = nextText;
    }
  }

  initStepGrid(): void {
    const grid = document.getElementById('step-grid');
    if (!grid) return;
    grid.replaceChildren();
    this.stepPadRefs.length = 0;
    this.renderedPlayheadPad = -1;

    for (let i = 0; i < MAX_STEPS; i++) {
      const isBeat = i % 4 === 0;
      const pad = document.createElement('button');
      pad.type = 'button';
      pad.className = isBeat
        ? 'step-pad beat-marker rounded-lg p-1.5 sm:p-2 flex flex-col justify-between items-center h-16 sm:h-20 cursor-pointer'
        : 'step-pad rounded-lg p-1.5 sm:p-2 flex flex-col justify-between items-center h-16 sm:h-20 cursor-pointer';

      const topRow = document.createElement('div');
      topRow.className = 'w-full flex items-center justify-between';

      const numEl = document.createElement('span');
      numEl.className = `font-mono-tech text-[9px] ${isBeat ? 'text-zinc-300 font-bold' : 'text-zinc-500'}`;
      numEl.textContent = String(i + 1).padStart(2, '0');

      const ledEl = document.createElement('span');
      ledEl.className = 'led';

      topRow.appendChild(numEl);
      topRow.appendChild(ledEl);

      const tagEl = document.createElement('div');
      tagEl.className = 'step-pad-tag font-mono-tech text-[9px] font-bold';

      const barWrap = document.createElement('div');
      barWrap.className = 'w-full h-1 rounded-full bg-zinc-900 overflow-hidden';

      const barEl = document.createElement('div');
      barEl.className = 'step-pad-bar h-full';
      barWrap.appendChild(barEl);

      pad.appendChild(topRow);
      pad.appendChild(tagEl);
      pad.appendChild(barWrap);

      pad.addEventListener('click', () => {
        const prevSel = this.app.state.selectedStep;
        this.app.state.selectedStep = i;
        const tr = this.app.tracks[this.app.state.selectedTrack];
        if (this.app.state.seqMode === 'trig') {
          tr.steps[i].active = !tr.steps[i].active;
          this.app.notifyPatternChanged();
        }
        if (prevSel !== i) this.updateStepPadUI(prevSel);
        this.updateStepPadUI(i);
        this.syncPlockInspector();
      });

      pad.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const prevSel = this.app.state.selectedStep;
        this.app.state.selectedStep = i;
        if (prevSel !== i) this.updateStepPadUI(prevSel);
        this.updateStepPadUI(i);
        this.syncPlockInspector();
      });

      grid.appendChild(pad);
      this.stepPadRefs.push({ pad, ledEl, tagEl, barEl, isBeat });
    }
  }

  updateStepPadUI(i: number): void {
    const ref = this.stepPadRefs[i];
    if (!ref) return;

    const tr = this.app.tracks[this.app.state.selectedTrack];
    const st = tr.steps[i];
    const outOfRange = i >= tr.length;
    const isSelected = i === this.app.state.selectedStep;
    const isPlaying = this.app.state.currentStep === i;
    const hasPlock = st.ratchet > 1 || st.pitch !== 0 || st.prob < 100 || st.micro !== 0 || st.reverse;

    ref.pad.classList.toggle('active', st.active);
    ref.pad.classList.toggle('out-of-range', outOfRange);
    ref.pad.classList.toggle('selected-plock', isSelected);
    ref.pad.classList.toggle('playing', isPlaying);
    if (isPlaying) {
      this.renderedPlayheadPad = i;
    } else if (this.renderedPlayheadPad === i) {
      this.renderedPlayheadPad = -1;
    }

    ref.ledEl.classList.toggle('on-cyan', st.active && hasPlock);
    ref.ledEl.classList.toggle('on-amber', st.active && !hasPlock);

    ref.tagEl.classList.toggle('step-pad-tag-ratchet', st.ratchet > 1);
    const nextTag = st.ratchet > 1 ? `${st.ratchet}x` : st.reverse ? 'REV' : '';
    if (ref.tagEl.textContent !== nextTag) {
      ref.tagEl.textContent = nextTag;
    }

    ref.barEl.classList.toggle('step-pad-bar-active', st.active);
    const nextWidth = `${Math.round(st.velocity * 100)}%`;
    if (ref.barEl.style.width !== nextWidth) {
      ref.barEl.style.width = nextWidth;
    }

    this.updateOledStep(i);
  }

  renderStepGrid(): void {
    if (this.stepPadRefs.length === 0) this.initStepGrid();
    for (let i = 0; i < MAX_STEPS; i++) {
      this.updateStepPadUI(i);
    }
    this.updateOledCounter(this.app.state.currentStep);
  }

  updatePlayhead(stepIdx: number): void {
    const prev = this.app.state.currentStep;
    if (prev === stepIdx) return;

    this.app.state.currentStep = stepIdx;

    const seqVisible = this.app.state.activeTab === 'sequencer';
    if (seqVisible) {
      if (this.renderedPlayheadPad >= 0 && this.stepPadRefs[this.renderedPlayheadPad]) {
        this.stepPadRefs[this.renderedPlayheadPad].pad.classList.remove('playing');
      }
      if (stepIdx >= 0 && this.stepPadRefs[stepIdx]) {
        this.stepPadRefs[stepIdx].pad.classList.add('playing');
      }
      this.renderedPlayheadPad = stepIdx;
    }

    if (prev >= 0) this.updateOledStep(prev);
    if (stepIdx >= 0) this.updateOledStep(stepIdx);

    this.updateOledCounter(stepIdx);
  }

  syncPlockInspector(): void {
    const tr = this.app.tracks[this.app.state.selectedTrack];
    const st = tr.steps[this.app.state.selectedStep];

    if (this.plockTitleEl) {
      this.plockTitleEl.textContent = `T${this.app.state.selectedTrack + 1} ${tr.name} // STEP ${String(this.app.state.selectedStep + 1).padStart(2, '0')} P-LOCK`;
    }

    if (this.plockActiveBadge) {
      this.plockActiveBadge.textContent = st.active ? 'ACTIVE' : 'OFF';
      this.plockActiveBadge.classList.toggle('plock-badge-active', st.active);
    }

    const velPct = Math.round(st.velocity * 100);
    if (this.plVelInput) this.plVelInput.value = String(velPct);
    if (this.plVelVal) this.plVelVal.textContent = `${velPct}%`;

    if (this.plRatchetVal) this.plRatchetVal.textContent = `${st.ratchet}x`;
    for (const btn of this.ratchetBtns) {
      btn.classList.toggle('hw-btn-amber', Number(btn.dataset.r) === st.ratchet);
    }

    if (this.plPitchInput) this.plPitchInput.value = String(st.pitch);
    if (this.plPitchVal) this.plPitchVal.textContent = `${st.pitch >= 0 ? '+' : ''}${st.pitch} st`;

    if (this.plProbInput) this.plProbInput.value = String(st.prob);
    if (this.plProbVal) this.plProbVal.textContent = `${st.prob}%`;

    if (this.plMicroInput) this.plMicroInput.value = String(st.micro);
    if (this.plMicroVal) this.plMicroVal.textContent = `${st.micro >= 0 ? '+' : ''}${st.micro} ms`;

    if (this.plRevBtn) {
      this.plRevBtn.textContent = st.reverse ? 'REVERSED' : 'NORMAL';
      this.plRevBtn.classList.toggle('hw-btn-amber', st.reverse);
    }
  }

  setFillActive(on: boolean): void {
    if (this.app.state.fillActive === on) return;
    this.app.state.fillActive = on;
    this.fillLed?.classList.toggle('on-cyan', on);
    this.btnFill?.classList.toggle('pressed', on);
  }

  generateBreakVariation(): void {
    const idx = this.app.state.selectedTrack;
    const tr = this.app.tracks[idx];
    tr.steps.forEach((st, s) => {
      if (idx === 0) {
        st.active = s === 0 || (s % 2 === 0 && Math.random() < 0.28) || (s === 10 && Math.random() < 0.8);
        st.ratchet = st.active && Math.random() < 0.12 ? 2 : 1;
      } else if (idx === 1) {
        st.active = s === 4 || s === 12 || (s > 12 && Math.random() < 0.45);
        st.ratchet = st.active && s > 12 && Math.random() < 0.5 ? 2 : 1;
      } else {
        st.active = Math.random() < (idx === 3 ? 0.6 : 0.32);
        st.velocity = 0.45 + Math.random() * 0.55;
        st.ratchet = st.active && Math.random() < 0.2 ? (Math.random() < 0.5 ? 2 : 3) : 1;
        st.pitch = idx === 5 ? Math.floor(Math.random() * 11 - 5) : 0;
      }
    });
    this.sync();
    this.app.notifyPatternChanged();
    this.app.showToast(`Generated break variation for T${idx + 1} ${tr.name}`, 'on-amber');
  }

  clearSelectedTrack(): void {
    const idx = this.app.state.selectedTrack;
    const tr = this.app.tracks[idx];
    tr.steps = Array.from({ length: MAX_STEPS }, createEmptyStep);
    this.sync();
    this.app.notifyPatternChanged();
    this.app.showToast(`Cleared T${idx + 1} ${tr.name}`, 'on-red');
  }

  bindEvents(): void {
    const modeTrig = document.getElementById('mode-trig');
    const modePlock = document.getElementById('mode-plock');

    modeTrig?.addEventListener('click', () => {
      this.app.state.seqMode = 'trig';
      modeTrig.className = 'px-2.5 py-1 rounded-md font-mono-tech text-[10px] font-bold bg-oled-gold text-oled-on-gold transition cursor-pointer';
      if (modePlock) {
        modePlock.className = 'px-2.5 py-1 rounded-md font-mono-tech text-[10px] font-bold text-oled-on-surface/70 hover:text-white transition cursor-pointer';
      }
    });

    modePlock?.addEventListener('click', () => {
      this.app.state.seqMode = 'plock';
      modePlock.className = 'px-2.5 py-1 rounded-md font-mono-tech text-[10px] font-bold bg-oled-blue text-oled-surface transition cursor-pointer';
      if (modeTrig) {
        modeTrig.className = 'px-2.5 py-1 rounded-md font-mono-tech text-[10px] font-bold text-oled-on-surface/70 hover:text-white transition cursor-pointer';
      }
    });

    this.btnFill?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.setFillActive(true);
    });

    document.getElementById('btn-break-gen')?.addEventListener('click', () => this.generateBreakVariation());
    document.getElementById('btn-clear-track')?.addEventListener('click', () => this.clearSelectedTrack());

    const getSelStep = () =>
      this.app.tracks[this.app.state.selectedTrack].steps[this.app.state.selectedStep];

    this.plVelInput?.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement;
      const st = getSelStep();
      st.velocity = Number(target.value) / 100;
      if (this.plVelVal) this.plVelVal.textContent = `${target.value}%`;
      this.updateStepPadUI(this.app.state.selectedStep);
      this._notifyPatternSliderChange();
    });
    this.plVelInput?.addEventListener('change', () => this.app.notifyPatternChanged());

    for (const btn of this.ratchetBtns) {
      btn.addEventListener('click', () => {
        const st = getSelStep();
        st.ratchet = Number(btn.dataset.r);
        st.active = true;
        this.syncPlockInspector();
        this.updateStepPadUI(this.app.state.selectedStep);
        this.app.notifyPatternChanged();
      });
    }

    this.plPitchInput?.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement;
      const st = getSelStep();
      st.pitch = Number(target.value);
      if (this.plPitchVal) this.plPitchVal.textContent = `${st.pitch >= 0 ? '+' : ''}${st.pitch} st`;
      this.updateStepPadUI(this.app.state.selectedStep);
      this._notifyPatternSliderChange();
    });
    this.plPitchInput?.addEventListener('change', () => this.app.notifyPatternChanged());

    this.plProbInput?.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement;
      const st = getSelStep();
      st.prob = Number(target.value);
      if (this.plProbVal) this.plProbVal.textContent = `${st.prob}%`;
      this.updateStepPadUI(this.app.state.selectedStep);
      this._notifyPatternSliderChange();
    });
    this.plProbInput?.addEventListener('change', () => this.app.notifyPatternChanged());

    this.plMicroInput?.addEventListener('input', (e) => {
      const target = e.target as HTMLInputElement;
      const st = getSelStep();
      st.micro = Number(target.value);
      if (this.plMicroVal) this.plMicroVal.textContent = `${st.micro >= 0 ? '+' : ''}${st.micro} ms`;
      this.updateStepPadUI(this.app.state.selectedStep);
      this._notifyPatternSliderChange();
    });
    this.plMicroInput?.addEventListener('change', () => this.app.notifyPatternChanged());

    this.plRevBtn?.addEventListener('click', () => {
      const st = getSelStep();
      st.reverse = !st.reverse;
      this.syncPlockInspector();
      this.updateStepPadUI(this.app.state.selectedStep);
      this.app.notifyPatternChanged();
    });

    document.getElementById('btn-reset-plock')?.addEventListener('click', () => {
      const st = getSelStep();
      st.velocity = 0.9;
      st.ratchet = 1;
      st.pitch = 0;
      st.prob = 100;
      st.micro = 0;
      st.reverse = false;
      this.syncPlockInspector();
      this.updateStepPadUI(this.app.state.selectedStep);
      this.app.notifyPatternChanged();
    });

    void this.audio;
  }
}
