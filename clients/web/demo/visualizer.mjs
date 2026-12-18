import { PATTERN_STEPS, beatToTransportPosition } from './pattern.mjs';

export const VISUALIZER_BANDS = 16;
export const MAX_VISUALIZER_BURSTS = 48;

/**
 * Pure audiovisual state & Canvas 2D renderer for `app_type: "visualizer"`.
 * Driven by quantized JamConnect clock readings (`beat`, `phase`, `bpm`, `quantum`, `isPlaying`)
 * and incoming `MidiNote` / `MidiCC` events.
 */
export class MusicVisualizerEngine {
  constructor() {
    this.isPlaying = false;
    this.beat = 0;
    this.phase = 0;
    this.bpm = 120;
    this.quantum = 4;
    this.activeStep = -1;
    this.lastTotalStep = -1;
    this.beatPulse = 0;
    this.downbeatPulse = 0;
    this.lastUpdateMs = 0;

    // 16 pitch-mapped energy bands (0..1)
    this.bands = new Float32Array(VISUALIZER_BANDS);
    // Active expanding note burst rings
    this.bursts = [];
    // CC-driven visual styling state (0..1)
    this.ccState = {
      brightness: 0.55, // CC 74
      symmetry: 0.5, // CC 71
      trailDecay: 0.45, // CC 75
      hueShift: 0.0, // CC 73 / CC 76 / fallback
    };
  }

  /**
   * Advance visualizer clock animation state from a `ClockReading` snapshot.
   */
  updateClock(reading, nowMs = 0) {
    const dtSec =
      this.lastUpdateMs > 0 && nowMs >= this.lastUpdateMs
        ? Math.min(0.25, (nowMs - this.lastUpdateMs) / 1000)
        : 1 / 60;
    this.lastUpdateMs = nowMs;

    this.isPlaying = Boolean(reading?.isPlaying);
    this.beat = Number.isFinite(reading?.beat) && reading.beat >= 0 ? reading.beat : 0;
    this.quantum = Math.max(1, Math.round(reading?.quantum || 4));
    this.bpm = Number.isFinite(reading?.bpm) && reading.bpm > 0 ? reading.bpm : 120;
    this.phase = Number.isFinite(reading?.phase)
      ? ((reading.phase % this.quantum) + this.quantum) % this.quantum
      : this.beat % this.quantum;

    if (this.isPlaying) {
      const beatFrac = this.beat - Math.floor(this.beat);
      this.beatPulse = (1 - beatFrac) ** 2.6;
      const barFrac = this.phase / this.quantum;
      this.downbeatPulse = barFrac < 0.25 ? (1 - barFrac / 0.25) ** 2.2 : 0;

      const pos = beatToTransportPosition(this.beat, this.quantum);
      this.activeStep = pos.stepIndex;
      if (pos.totalStep !== this.lastTotalStep) {
        this.lastTotalStep = pos.totalStep;
        // Inject a subtle rhythmic pulse into the active 16th-step band
        const band = pos.stepIndex % VISUALIZER_BANDS;
        const accent = pos.stepIndex % 4 === 0 ? 0.55 : 0.25;
        this.bands[band] = Math.min(1, Math.max(this.bands[band], accent));
      }
    } else {
      this.beatPulse = Math.max(0, this.beatPulse - dtSec * 3.0);
      this.downbeatPulse = Math.max(0, this.downbeatPulse - dtSec * 3.0);
      this.activeStep = -1;
      this.lastTotalStep = -1;
    }

    // Decay energy bands smoothly (slower decay when trailDecay CC is higher)
    const decayRate = 1.4 + (1 - this.ccState.trailDecay) * 3.2;
    const bandFactor = Math.exp(-decayRate * dtSec);
    for (let i = 0; i < this.bands.length; i += 1) {
      this.bands[i] = this.bands[i] * bandFactor;
      if (this.bands[i] < 0.005) {
        this.bands[i] = 0;
      }
    }

    // Advance and prune active note bursts
    const burstSpeed = 0.65 + (1 - this.ccState.trailDecay) * 0.9;
    for (let i = this.bursts.length - 1; i >= 0; i -= 1) {
      const burst = this.bursts[i];
      burst.ageSec += dtSec;
      burst.life = Math.max(0, 1 - burst.ageSec * burstSpeed);
      if (burst.life <= 0.01) {
        this.bursts.splice(i, 1);
      }
    }

    return this.getFrameState();
  }

  /**
   * React to an incoming MIDI Note event by spawning a pitch-mapped burst & boosting its band.
   */
  onMidiNote({ sender = 0, note = 60, velocity = 100, isOn = true }) {
    if (!isOn) {
      return null;
    }
    const clampedNote = Math.max(0, Math.min(127, Math.round(note)));
    const energy = Math.max(0.1, Math.min(1, velocity / 127));
    const band = clampedNote % VISUALIZER_BANDS;
    this.bands[band] = Math.min(1, Math.max(this.bands[band], 0.35 + energy * 0.65));

    const baseHue = ((clampedNote % 12) * 30 + sender * 47 + this.ccState.hueShift * 360) % 360;
    const burst = {
      sender,
      note: clampedNote,
      energy,
      hue: Math.round(baseHue),
      angle: ((clampedNote % 16) / 16) * Math.PI * 2,
      ageSec: 0,
      life: 1,
    };

    this.bursts.push(burst);
    if (this.bursts.length > MAX_VISUALIZER_BURSTS) {
      this.bursts.shift();
    }
    return burst;
  }

  /**
   * Modulate visual parameters from incoming MIDI CC messages.
   */
  onMidiCC({ cc, value, is14bit = false }) {
    const maxVal = is14bit ? 16383 : 127;
    const norm = Math.max(0, Math.min(1, value / maxVal));
    if (cc === 74) {
      this.ccState.brightness = norm;
      return { param: 'brightness', norm };
    }
    if (cc === 71) {
      this.ccState.symmetry = norm;
      return { param: 'symmetry', norm };
    }
    if (cc === 75) {
      this.ccState.trailDecay = norm;
      return { param: 'trailDecay', norm };
    }
    this.ccState.hueShift = norm;
    return { param: 'hueShift', norm };
  }

  /**
   * Boost visualizer frequency bands from an active `AnalyserNode.getByteFrequencyData()` buffer.
   */
  onAudioSpectrum(frequencyBins) {
    if (!frequencyBins || frequencyBins.length === 0) {
      return;
    }
    const usableBins = Math.max(1, Math.min(frequencyBins.length, VISUALIZER_BANDS * 4));
    const step = Math.max(1, Math.floor(usableBins / VISUALIZER_BANDS));
    for (let i = 0; i < VISUALIZER_BANDS; i += 1) {
      let peak = 0;
      const start = i * step;
      const end = Math.min(frequencyBins.length, start + step);
      for (let j = start; j < end; j += 1) {
        if (frequencyBins[j] > peak) {
          peak = frequencyBins[j];
        }
      }
      const norm = Math.max(0, Math.min(1, peak / 255));
      if (norm > this.bands[i]) {
        this.bands[i] = norm;
      }
    }
  }

  getFrameState() {
    return {
      isPlaying: this.isPlaying,
      beat: this.beat,
      barPhase: this.phase / this.quantum,
      beatPulse: this.beatPulse,
      downbeatPulse: this.downbeatPulse,
      bpm: this.bpm,
      quantum: this.quantum,
      activeStep: this.activeStep,
      burstCount: this.bursts.length,
      bands: Array.from(this.bands),
      ccState: { ...this.ccState },
    };
  }

  /**
   * Render the current frame onto an HTML `<canvas>` 2D context.
   */
  renderToCanvas(ctx, width, height) {
    if (!ctx || width <= 0 || height <= 0) {
      return;
    }

    const cx = width * 0.5;
    const cy = height * 0.5;
    const minDim = Math.min(width, height);
    const ringRadius = minDim * 0.31;
    const hueOffset = this.ccState.hueShift * 360;

    // Translucent trail fade controlled by CC 75
    const fadeAlpha = 0.16 + (1 - this.ccState.trailDecay) * 0.32;
    ctx.fillStyle = `rgba(2, 6, 23, ${fadeAlpha.toFixed(3)})`;
    ctx.fillRect(0, 0, width, height);

    // Central beat halo
    const haloRadius = ringRadius * (0.55 + this.beatPulse * 0.45 + this.downbeatPulse * 0.25);
    const haloHue = Math.round((165 + hueOffset + this.downbeatPulse * 45) % 360);
    const haloAlpha = 0.12 + this.beatPulse * (0.2 + this.ccState.brightness * 0.35);
    const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, haloRadius);
    grad.addColorStop(0, `hsla(${haloHue}, 90%, 62%, ${haloAlpha.toFixed(3)})`);
    grad.addColorStop(1, 'rgba(2, 6, 23, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, haloRadius, 0, Math.PI * 2);
    ctx.fill();

    // 16-step quantized phase ring + reactive radial spectrum bars
    const symmetryHarmonics = 1 + Math.round(this.ccState.symmetry * 3);
    for (let i = 0; i < PATTERN_STEPS; i += 1) {
      const angle = (i / PATTERN_STEPS) * Math.PI * 2 - Math.PI / 2;
      const energy = this.bands[i];
      const isActive = i === this.activeStep;
      const barLen =
        minDim * (0.04 + energy * (0.14 + this.ccState.brightness * 0.08) + (isActive ? 0.05 : 0));

      const x0 = cx + Math.cos(angle) * ringRadius;
      const y0 = cy + Math.sin(angle) * ringRadius;
      const x1 = cx + Math.cos(angle) * (ringRadius + barLen);
      const y1 = cy + Math.sin(angle) * (ringRadius + barLen);

      const segHue = Math.round((160 + (i * 18 * symmetryHarmonics) + hueOffset) % 360);
      const lightness = isActive ? 72 : 48 + Math.round(energy * 22);
      ctx.strokeStyle = `hsl(${segHue}, 88%, ${lightness}%)`;
      ctx.lineWidth = isActive ? 5 : 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }

    // Playhead phase arc around the inner ring
    const barAngle = (this.phase / this.quantum) * Math.PI * 2;
    ctx.strokeStyle = `hsla(${Math.round((42 + hueOffset) % 360)}, 95%, 60%, 0.85)`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, ringRadius * 0.88, -Math.PI / 2, -Math.PI / 2 + barAngle);
    ctx.stroke();

    // Expanding note bursts
    for (const burst of this.bursts) {
      const progress = 1 - burst.life;
      const radius = minDim * (0.06 + progress * (0.34 + burst.energy * 0.14));
      ctx.strokeStyle = `hsla(${burst.hue}, 92%, ${55 + Math.round(this.ccState.brightness * 20)}%, ${(burst.life * 0.85).toFixed(3)})`;
      ctx.lineWidth = 1.5 + burst.energy * 3 * burst.life;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Bottom horizontal spectrum strip
    const padX = 20;
    const usableW = Math.max(1, width - padX * 2);
    const barGap = 4;
    const barW = Math.max(2, (usableW - barGap * (VISUALIZER_BANDS - 1)) / VISUALIZER_BANDS);
    for (let i = 0; i < VISUALIZER_BANDS; i += 1) {
      const energy = this.bands[i];
      const h = Math.max(3, energy * height * 0.22);
      const x = padX + i * (barW + barGap);
      const y = height - h - 10;
      const hue = Math.round((190 + i * 11 + hueOffset) % 360);
      ctx.fillStyle = `hsla(${hue}, 85%, 58%, ${(0.35 + energy * 0.65).toFixed(3)})`;
      ctx.fillRect(x, y, barW, h);
    }
  }
}
