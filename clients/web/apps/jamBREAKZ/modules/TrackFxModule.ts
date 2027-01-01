import { MAX_STEPS, type JamBreakzAppState, type JamBreakzTrack } from '../constants.ts';
import type { AudioGraph } from '../AudioGraph.ts';
import { RotaryKnob } from '../components/RotaryKnob.ts';

export interface TrackFxHostApp {
  state: JamBreakzAppState;
  tracks: JamBreakzTrack[];
  modules: {
    sequencer: { renderStepGrid(): void };
  };
  notifyParameterChanged(parameterId: string, value: unknown): void;
  notifyPatternChanged(): void;
  sendTrackNote(trackIndex: number, velocity?: number): void;
}

type TrackFxKnobKey = 'pitch' | 'decay' | 'drive' | 'crush' | 'delaySend' | 'reverbSend' | 'volume';

/**
 * Module 03: Selected Track Sample Engine, Insert FX & Master Bus Sends
 */
export class TrackFxModule {
  private readonly app: TrackFxHostApp;
  private readonly audio: AudioGraph;
  private readonly knobControllers: Partial<Record<TrackFxKnobKey, RotaryKnob>> = {};
  private selectedTrackBadge: HTMLElement | null = null;
  private trackLenVal: HTMLElement | null = null;
  private revLed: HTMLElement | null = null;
  private readonly masterValEls: Record<string, HTMLElement | null> = {};
  private readonly masterRangeEls: Record<string, HTMLInputElement | null> = {};

  constructor(app: TrackFxHostApp, audio: AudioGraph) {
    this.app = app;
    this.audio = audio;
  }

  init(): void {
    this._cacheDomRefs();
    this.buildKnobs();
    this.sync();
    this.syncMasterBusUI();
    this.bindEvents();
  }

  private _cacheDomRefs(): void {
    this.selectedTrackBadge = document.getElementById('selected-track-badge');
    this.trackLenVal = document.getElementById('track-len-val');
    this.revLed = document.getElementById('rev-led');
    for (const id of [
      'master-delay-fb',
      'master-reverb-mix',
      'master-punch',
      'master-comp-knee',
      'master-comp-ratio',
      'master-comp-attack',
      'master-comp-release',
    ]) {
      this.masterRangeEls[id] = document.getElementById(id) as HTMLInputElement | null;
    }
    for (const id of [
      'master-delay-val',
      'master-reverb-val',
      'master-punch-val',
      'master-comp-knee-val',
      'master-comp-ratio-val',
      'master-comp-attack-val',
      'master-comp-release-val',
    ]) {
      this.masterValEls[id] = document.getElementById(id);
    }
  }

  buildKnobs(): void {
    const container = document.getElementById('knobs-track');
    if (!container) return;
    const tr = this.app.tracks[this.app.state.selectedTrack];

    const notifyTrackParam = (idx: number, key: TrackFxKnobKey, value: number): void => {
      const short = this.app.tracks[idx]?.short;
      if (short) this.app.notifyParameterChanged(`${short}.${key}`, value);
    };

    this.knobControllers.pitch = new RotaryKnob(container, {
      label: 'PITCH', min: -12, max: 12, value: tr.pitch, step: 1,
      format: (v) => `${v >= 0 ? '+' : ''}${Math.round(v)}st`,
      onChange: (v) => {
        const idx = this.app.state.selectedTrack;
        const rounded = Math.round(v);
        if (this.app.tracks[idx].pitch === rounded) return;
        this.app.tracks[idx].pitch = rounded;
        notifyTrackParam(idx, 'pitch', rounded);
      },
    });
    this.knobControllers.decay = new RotaryKnob(container, {
      label: 'DECAY', min: 0.08, max: 1.0, value: tr.decay,
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => {
        const idx = this.app.state.selectedTrack;
        this.app.tracks[idx].decay = v;
        notifyTrackParam(idx, 'decay', v);
      },
    });
    this.knobControllers.drive = new RotaryKnob(container, {
      label: 'DRIVE', min: 0, max: 1, value: tr.drive, color: '#ef4444',
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => {
        const idx = this.app.state.selectedTrack;
        this.app.tracks[idx].drive = v;
        this.audio.updateTrackShaper(idx);
        notifyTrackParam(idx, 'drive', v);
      },
    });
    this.knobControllers.crush = new RotaryKnob(container, {
      label: 'CRUSH', min: 0, max: 1, value: tr.crush, color: '#06b6d4',
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => {
        const idx = this.app.state.selectedTrack;
        this.app.tracks[idx].crush = v;
        this.audio.updateTrackShaper(idx);
        notifyTrackParam(idx, 'crush', v);
      },
    });
    this.knobControllers.delaySend = new RotaryKnob(container, {
      label: 'DELAY', min: 0, max: 1, value: tr.delaySend, color: '#10b981',
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => {
        const idx = this.app.state.selectedTrack;
        this.app.tracks[idx].delaySend = v;
        this.audio.updateTrackDelaySend(idx, v);
        notifyTrackParam(idx, 'delaySend', v);
      },
    });
    this.knobControllers.reverbSend = new RotaryKnob(container, {
      label: 'REVERB', min: 0, max: 1, value: tr.reverbSend, color: '#a855f7',
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => {
        const idx = this.app.state.selectedTrack;
        this.app.tracks[idx].reverbSend = v;
        this.audio.updateTrackReverbSend(idx, v);
        notifyTrackParam(idx, 'reverbSend', v);
      },
    });
    this.knobControllers.volume = new RotaryKnob(container, {
      label: 'LEVEL', min: 0, max: 1, value: tr.volume,
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => {
        const idx = this.app.state.selectedTrack;
        this.app.tracks[idx].volume = v;
        this.audio.updateTrackGain(idx, v);
        notifyTrackParam(idx, 'volume', v);
      },
    });
  }

  sync(): void {
    const idx = this.app.state.selectedTrack;
    const tr = this.app.tracks[idx];

    if (this.selectedTrackBadge) this.selectedTrackBadge.textContent = `T${idx + 1}: ${tr.name}`;
    if (this.trackLenVal) this.trackLenVal.textContent = String(tr.length);

    this.updateTrackRevUI();

    (Object.keys(this.knobControllers) as TrackFxKnobKey[]).forEach((k) => {
      const ctrl = this.knobControllers[k];
      if (ctrl) ctrl.setValue(tr[k]);
    });
  }

  updateTrackRevUI(): void {
    const tr = this.app.tracks[this.app.state.selectedTrack];
    this.revLed?.classList.toggle('on-amber', tr.reverse);
  }

  syncMasterBusUI(): void {
    const fbPct = Math.round(this.app.state.masterDelayFb * 100);
    const revPct = Math.round(this.app.state.masterReverbMix * 100);
    const punchPct = Math.round(this.app.state.masterPunch * 100);

    const setRange = (id: string, val: number): void => {
      const el = this.masterRangeEls[id];
      if (el) el.value = String(val);
    };
    const setText = (id: string, text: string): void => {
      const el = this.masterValEls[id];
      if (el && el.textContent !== text) el.textContent = text;
    };

    setRange('master-delay-fb', fbPct);
    setText('master-delay-val', `${fbPct}%`);
    setRange('master-reverb-mix', revPct);
    setText('master-reverb-val', `${revPct}%`);
    setRange('master-punch', punchPct);
    setText('master-punch-val', `${punchPct}%`);
    setRange('master-comp-knee', this.app.state.masterCompKnee);
    setText('master-comp-knee-val', `${this.app.state.masterCompKnee}`);
    setRange('master-comp-ratio', this.app.state.masterCompRatio);
    setText('master-comp-ratio-val', `${this.app.state.masterCompRatio}`);
    setRange('master-comp-attack', this.app.state.masterCompAttack);
    setText('master-comp-attack-val', `${Number(this.app.state.masterCompAttack.toFixed(3))}`);
    setRange('master-comp-release', this.app.state.masterCompRelease);
    setText('master-comp-release-val', `${Number(this.app.state.masterCompRelease.toFixed(2))}`);
  }

  bindEvents(): void {
    document.getElementById('len-dec')?.addEventListener('click', () => {
      const tr = this.app.tracks[this.app.state.selectedTrack];
      tr.length = Math.max(1, tr.length - 1);
      this.sync();
      this.app.modules.sequencer.renderStepGrid();
      this.app.notifyPatternChanged();
    });

    document.getElementById('len-inc')?.addEventListener('click', () => {
      const tr = this.app.tracks[this.app.state.selectedTrack];
      tr.length = Math.min(MAX_STEPS, tr.length + 1);
      this.sync();
      this.app.modules.sequencer.renderStepGrid();
      this.app.notifyPatternChanged();
    });

    document.getElementById('btn-track-reverse')?.addEventListener('click', () => {
      const tr = this.app.tracks[this.app.state.selectedTrack];
      tr.reverse = !tr.reverse;
      this.updateTrackRevUI();
      this.app.notifyParameterChanged(`${tr.short}.reverse`, tr.reverse);
    });

    document.getElementById('btn-audition-track')?.addEventListener('click', async () => {
      const idx = this.app.state.selectedTrack;
      await this.audio.auditionTrack(idx, 0.95);
      this.app.sendTrackNote(idx, 0.95);
    });

    this.masterRangeEls['master-delay-fb']?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.app.state.masterDelayFb = val / 100;
      const lbl = this.masterValEls['master-delay-val'];
      if (lbl) lbl.textContent = `${val}%`;
      this.audio.setMasterDelayFb(this.app.state.masterDelayFb);
      this.app.notifyParameterChanged('master.delayFb', this.app.state.masterDelayFb);
    });

    this.masterRangeEls['master-reverb-mix']?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.app.state.masterReverbMix = val / 100;
      const lbl = this.masterValEls['master-reverb-val'];
      if (lbl) lbl.textContent = `${val}%`;
      this.audio.setMasterReverbMix(this.app.state.masterReverbMix);
      this.app.notifyParameterChanged('master.reverbMix', this.app.state.masterReverbMix);
    });

    this.masterRangeEls['master-punch']?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.app.state.masterPunch = val / 100;
      const lbl = this.masterValEls['master-punch-val'];
      if (lbl) lbl.textContent = `${val}%`;
      this.audio.setMasterPunch(this.app.state.masterPunch);
      this.app.notifyParameterChanged('master.punch', this.app.state.masterPunch);
    });

    this.masterRangeEls['master-comp-knee']?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.app.state.masterCompKnee = val;
      const lbl = this.masterValEls['master-comp-knee-val'];
      if (lbl) lbl.textContent = `${val}`;
      this.audio.setMasterCompKnee(val);
      this.app.notifyParameterChanged('master.compKnee', val);
    });

    this.masterRangeEls['master-comp-ratio']?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.app.state.masterCompRatio = val;
      const lbl = this.masterValEls['master-comp-ratio-val'];
      if (lbl) lbl.textContent = `${val}`;
      this.audio.setMasterCompRatio(val);
      this.app.notifyParameterChanged('master.compRatio', val);
    });

    this.masterRangeEls['master-comp-attack']?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.app.state.masterCompAttack = val;
      const lbl = this.masterValEls['master-comp-attack-val'];
      if (lbl) lbl.textContent = `${val}`;
      this.audio.setMasterCompAttack(val);
      this.app.notifyParameterChanged('master.compAttack', val);
    });

    this.masterRangeEls['master-comp-release']?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.app.state.masterCompRelease = val;
      const lbl = this.masterValEls['master-comp-release-val'];
      if (lbl) lbl.textContent = `${val}`;
      this.audio.setMasterCompRelease(val);
      this.app.notifyParameterChanged('master.compRelease', val);
    });
  }
}
