import { midiNoteToFreq } from './pattern.mjs';

/**
 * Zero-dependency Web Audio synthesizer for the JamConnect browser demo.
 * Supports two switchable voices (`jam303` acid bassline and `jam909` analog drums)
 * with live MIDI CC modulation (CC 74 Cutoff, CC 71 Resonance, CC 75 Decay).
 */
export class DemoSynthEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.muted = false;
    this.cutoffNorm = 0.45;
    this.resonanceNorm = 0.55;
    this.decayNorm = 0.35;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AudioCtx) {
        return null;
      }
      this.ctx = new AudioCtx();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.35;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : 0.35, this.ctx.currentTime, 0.01);
    }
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
    return null;
  }

  triggerNote(appType, note, velocity = 100, whenOffsetSec = 0) {
    const ctx = this.ensureContext();
    if (!ctx || !this.master || this.muted) {
      return;
    }
    const startTime = ctx.currentTime + Math.max(0, whenOffsetSec);
    const vel = Math.max(0.05, Math.min(1, velocity / 127));

    if (appType === 'jam909') {
      this.triggerDrum(ctx, note, vel, startTime);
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
