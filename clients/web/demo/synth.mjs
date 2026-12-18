import { midiNoteToFreq } from './pattern.mjs';

export const FM_HARMONIC_RATIOS = [0.5, 1, 1.5, 2, 3, 4, 5, 7];

/**
 * Map a normalized 0..1 control value to a musical FM modulator:carrier harmonic ratio.
 */
export function fmRatioFromNorm(norm) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(norm) ? norm : 0));
  const idx = Math.min(
    FM_HARMONIC_RATIOS.length - 1,
    Math.floor(clamped * FM_HARMONIC_RATIOS.length),
  );
  return FM_HARMONIC_RATIOS[idx];
}

/**
 * Zero-dependency Web Audio synthesizer for the JamConnect browser demo.
 * Supports three switchable voices (`jam303` acid bassline, `jam909` analog drums,
 * and `jam-fm` 2-operator FM synth) with live MIDI CC modulation:
 * - CC 74: Cutoff / Tone / FM Index
 * - CC 71: Resonance / Punch / FM Harmonic Ratio
 * - CC 75: Decay
 * - CC 73: Attack (FM)
 * - CC 76: Modulator Detune (14-bit or 7-bit, FM)
 */
export class DemoSynthEngine {
  constructor() {
    this.ctx = null;
    this.synthBus = null;
    this.master = null;
    this.localGain = null;
    this.streamDestination = null;
    this.muted = false;
    this.streamingActive = false;
    this.routedThroughMixer = false;
    this.cutoffNorm = 0.45;
    this.resonanceNorm = 0.55;
    this.decayNorm = 0.35;
    this.attackNorm = 0.08;
    this.detuneNorm = 0.5;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AudioCtx) {
        return null;
      }
      this.ctx = new AudioCtx();
      this.synthBus = this.ctx.createGain();
      this.synthBus.gain.value = 0.35;
      this.master = this.synthBus;

      this.localGain = this.ctx.createGain();
      this.localGain.gain.value = this.localGainTarget();
      this.synthBus.connect(this.localGain);
      this.localGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  localGainTarget() {
    return !this.muted && !this.routedThroughMixer ? 1 : 0;
  }

  applyLocalGain() {
    if (!this.localGain || !this.ctx) {
      return;
    }
    const target = this.localGainTarget();
    if (typeof this.localGain.gain.setTargetAtTime === 'function') {
      this.localGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.01);
    } else {
      this.localGain.gain.value = target;
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.applyLocalGain();
  }

  setStreamingActive(active) {
    this.streamingActive = Boolean(active);
  }

  setRoutedThroughMixer(routed) {
    this.routedThroughMixer = Boolean(routed);
    this.applyLocalGain();
  }

  getLocalMonitorBus() {
    const ctx = this.ensureContext();
    return ctx ? (this.synthBus || this.master) : null;
  }

  getOutputMediaStream() {
    const ctx = this.ensureContext();
    const bus = this.synthBus || this.master;
    if (!ctx || !bus) {
      return null;
    }
    if (!this.streamDestination && typeof ctx.createMediaStreamDestination === 'function') {
      this.streamDestination = ctx.createMediaStreamDestination();
      bus.connect(this.streamDestination);
    }
    return this.streamDestination?.stream ?? null;
  }

  applyMidiCC(cc, value, is14bit = false) {
    const maxVal = is14bit ? 16383 : 127;
    const norm = Math.max(0, Math.min(1, value / maxVal));
    if (cc === 74) {
      this.cutoffNorm = norm;
      return { param: 'cutoff', norm };
    }
    if (cc === 71) {
      this.resonanceNorm = norm;
      return { param: 'resonance', norm };
    }
    if (cc === 75) {
      this.decayNorm = norm;
      return { param: 'decay', norm };
    }
    if (cc === 73) {
      this.attackNorm = norm;
      return { param: 'attack', norm };
    }
    if (cc === 76) {
      this.detuneNorm = norm;
      return { param: 'detune', norm };
    }
    return null;
  }

  getCcValue(cc, is14bit = false) {
    const scale = is14bit ? 16383 : 127;
    if (cc === 74) return Math.round(this.cutoffNorm * scale);
    if (cc === 71) return Math.round(this.resonanceNorm * scale);
    if (cc === 75) return Math.round(this.decayNorm * scale);
    if (cc === 73) return Math.round(this.attackNorm * scale);
    if (cc === 76) return Math.round(this.detuneNorm * scale);
    return 0;
  }

  getFmPatch() {
    return {
      fmIndex: Math.round(this.cutoffNorm * 127),
      fmRatio: Math.round(this.resonanceNorm * 127),
      attack: Math.round(this.attackNorm * 127),
      decay: Math.round(this.decayNorm * 127),
    };
  }

  applyFmPatch(patch) {
    if (!patch) {
      return;
    }
    if (Number.isFinite(patch.fmIndex)) {
      this.cutoffNorm = Math.max(0, Math.min(1, patch.fmIndex / 127));
    }
    if (Number.isFinite(patch.fmRatio)) {
      this.resonanceNorm = Math.max(0, Math.min(1, patch.fmRatio / 127));
    }
    if (Number.isFinite(patch.attack)) {
      this.attackNorm = Math.max(0, Math.min(1, patch.attack / 127));
    }
    if (Number.isFinite(patch.decay)) {
      this.decayNorm = Math.max(0, Math.min(1, patch.decay / 127));
    }
  }

  triggerNote(appType, note, velocity = 100, whenOffsetSec = 0) {
    if (appType === 'controller' || appType === 'visualizer') {
      return;
    }
    const ctx = this.ensureContext();
    const bus = this.synthBus || this.master;
    if (!ctx || !bus || (this.muted && !this.streamingActive && !this.routedThroughMixer)) {
      return;
    }
    const startTime = ctx.currentTime + Math.max(0, whenOffsetSec);
    const vel = Math.max(0.05, Math.min(1, velocity / 127));

    if (appType === 'jam909') {
      this.triggerDrum(ctx, note, vel, startTime);
    } else if (appType === 'jam-fm') {
      this.triggerFmSynth(ctx, note, vel, startTime);
    } else {
      this.triggerAcid303(ctx, note, vel, startTime);
    }
  }

  triggerAcid303(ctx, note, vel, startTime) {
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const amp = ctx.createGain();

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(midiNoteToFreq(note), startTime);

    const baseCutoff = 120 * 40 ** this.cutoffNorm;
    const peakCutoff = Math.min(9000, baseCutoff * (1.8 + vel * 2.2));
    const decaySec = 0.07 + this.decayNorm * 0.38;

    filter.type = 'lowpass';
    filter.Q.setValueAtTime(0.8 + this.resonanceNorm * 16, startTime);
    filter.frequency.setValueAtTime(peakCutoff, startTime);
    filter.frequency.exponentialRampToValueAtTime(Math.max(80, baseCutoff), startTime + decaySec);

    amp.gain.setValueAtTime(0.0001, startTime);
    amp.gain.linearRampToValueAtTime(0.45 * vel, startTime + 0.006);
    amp.gain.exponentialRampToValueAtTime(0.0001, startTime + decaySec + 0.05);

    osc.connect(filter);
    filter.connect(amp);
    amp.connect(this.master);

    osc.start(startTime);
    osc.stop(startTime + decaySec + 0.08);
  }

  triggerFmSynth(ctx, note, vel, startTime) {
    const carrierFreq = midiNoteToFreq(note);
    const ratio = fmRatioFromNorm(this.resonanceNorm);
    const detuneCents = (this.detuneNorm - 0.5) * 100;
    const attackSec = 0.004 + this.attackNorm * 0.22;
    const decaySec = 0.1 + this.decayNorm * 0.75;
    const stopTime = startTime + attackSec + decaySec + 0.06;

    // 2-operator FM: Modulator -> modGain -> Carrier.frequency -> amp -> master
    const carrier = ctx.createOscillator();
    const modulator = ctx.createOscillator();
    const modGain = ctx.createGain();
    const amp = ctx.createGain();

    carrier.type = 'sine';
    carrier.frequency.setValueAtTime(carrierFreq, startTime);

    modulator.type = 'sine';
    modulator.frequency.setValueAtTime(carrierFreq * ratio, startTime);
    if (modulator.detune && typeof modulator.detune.setValueAtTime === 'function') {
      modulator.detune.setValueAtTime(detuneCents, startTime);
    }

    const peakModHz = Math.max(1, carrierFreq * (0.25 + this.cutoffNorm * 4.5) * vel);
    modGain.gain.setValueAtTime(peakModHz, startTime);
    modGain.gain.exponentialRampToValueAtTime(
      Math.max(0.5, peakModHz * 0.08),
      startTime + attackSec + decaySec * 0.85,
    );

    amp.gain.setValueAtTime(0.0001, startTime);
    amp.gain.linearRampToValueAtTime(0.42 * vel, startTime + attackSec);
    amp.gain.exponentialRampToValueAtTime(0.0001, startTime + attackSec + decaySec);

    modulator.connect(modGain);
    modGain.connect(carrier.frequency);
    carrier.connect(amp);
    amp.connect(this.master);

    carrier.start(startTime);
    modulator.start(startTime);
    carrier.stop(stopTime);
    modulator.stop(stopTime);
  }

  triggerDrum(ctx, note, vel, startTime) {
    if (note === 36) {
      // 909 Kick: pitch-swept sine + transient click
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(160, startTime);
      osc.frequency.exponentialRampToValueAtTime(42, startTime + 0.085);
      amp.gain.setValueAtTime(0.85 * vel, startTime);
      amp.gain.exponentialRampToValueAtTime(0.001, startTime + 0.24 + this.decayNorm * 0.25);
      osc.connect(amp);
      amp.connect(this.master);
      osc.start(startTime);
      osc.stop(startTime + 0.52);
      return;
    }

    // Filtered noise burst for snare (38), clap (39), or closed hat (42+)
    const duration = note === 42 ? 0.05 + this.decayNorm * 0.06 : 0.14 + this.decayNorm * 0.18;
    const sampleCount = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = note === 42 ? 'highpass' : 'bandpass';
    filter.frequency.setValueAtTime(
      note === 42 ? 6500 : note === 39 ? 1500 : 2100 * (0.6 + this.cutoffNorm),
      startTime,
    );
    filter.Q.setValueAtTime(1.2 + this.resonanceNorm * 4, startTime);

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.45 * vel, startTime);
    amp.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    noise.connect(filter);
    filter.connect(amp);
    amp.connect(this.master);
    noise.start(startTime);

    if (note === 38) {
      // Snare tonal body
      const body = ctx.createOscillator();
      const bodyAmp = ctx.createGain();
      body.type = 'triangle';
      body.frequency.setValueAtTime(195, startTime);
      body.frequency.exponentialRampToValueAtTime(115, startTime + 0.08);
      bodyAmp.gain.setValueAtTime(0.35 * vel, startTime);
      bodyAmp.gain.exponentialRampToValueAtTime(0.001, startTime + 0.12);
      body.connect(bodyAmp);
      bodyAmp.connect(this.master);
      body.start(startTime);
      body.stop(startTime + 0.14);
    }
  }
}
