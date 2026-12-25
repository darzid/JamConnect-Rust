import { PATTERN_STEPS, beatToTransportPosition } from './pattern.mjs';

export const VISUALIZER_BANDS = 16;
export const MAX_VISUALIZER_BURSTS = 48;

export const VISUALIZER_TARGETS = Object.freeze([
  'brightness',
  'symmetry',
  'trailDecay',
  'hueShift',
  'beatColor',
  'beatGlow',
]);

export const VISUALIZER_TARGET_LABELS = Object.freeze({
  brightness: 'Brightness',
  symmetry: 'Symmetry',
  trailDecay: 'Trail Decay',
  hueShift: 'Hue Shift',
  beatColor: 'Beat Indicator Color',
  beatGlow: 'Beat Indicator Glow',
});

const VISUALIZER_TARGET_SET = new Set(VISUALIZER_TARGETS);

function isValidPeerId(peerId) {
  return Number.isInteger(peerId) && peerId >= 0;
}

function isValidCc(cc) {
  return Number.isInteger(cc) && cc >= 0 && cc <= 127;
}

function mappingKey(peerId, cc) {
  return `${peerId}:${cc}`;
}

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
      brightness: 0.55, // legacy CC 74
      symmetry: 0.5, // legacy CC 71
      trailDecay: 0.45, // legacy CC 75
      hueShift: 0.0, // legacy CC 73 / CC 76 / fallback
      beatColor: 0.45, // independent central beat indicator hue (0..1 -> 0..360 deg)
      beatGlow: 0.25, // central beat indicator glow intensity/radius (0..1)
    };
    // Per-user MIDI CC -> visual target mappings keyed by `${peerId}:${cc}`
    this.paramMappings = new Map();
    // Suppress legacy CC fallback once explicit per-user mapping mode is active
    this.explicitMappingMode = false;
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
   * Assign or update a per-user MIDI CC -> visual target mapping.
   * Entering a valid mapping enables `explicitMappingMode` so unmapped CCs do not fall back globally.
   */
  setParameterMapping(peerId, cc, target, enabled = true) {
    if (!isValidPeerId(peerId) || !isValidCc(cc) || !VISUALIZER_TARGET_SET.has(target)) {
      return false;
    }
    this.explicitMappingMode = true;
    this.paramMappings.set(mappingKey(peerId, cc), {
      peerId,
      cc,
      target,
      enabled: Boolean(enabled),
    });
    return true;
  }

  /**
   * Enable or disable an existing mapping without discarding its chosen target.
   */
  setParameterEnabled(peerId, cc, enabled) {
    if (!isValidPeerId(peerId) || !isValidCc(cc)) {
      return false;
    }
    const entry = this.paramMappings.get(mappingKey(peerId, cc));
    if (!entry) {
      return false;
    }
    entry.enabled = Boolean(enabled);
    return true;
  }

  /**
   * Remove a per-user MIDI CC mapping if present.
   */
  removeParameterMapping(peerId, cc) {
    if (!isValidPeerId(peerId) || !isValidCc(cc)) {
      return false;
    }
    return this.paramMappings.delete(mappingKey(peerId, cc));
  }

  /**
   * Return a shallow copy of the mapping for `(peerId, cc)`, or `null` if absent.
   */
  getParameterMapping(peerId, cc) {
    if (!isValidPeerId(peerId) || !isValidCc(cc)) {
      return null;
    }
    const entry = this.paramMappings.get(mappingKey(peerId, cc));
    return entry ? { ...entry } : null;
  }

  /**
   * Return shallow copies of all configured per-user mappings.
   */
  getParameterMappings() {
    return Array.from(this.paramMappings.values(), (entry) => ({ ...entry }));
  }

  /**
   * Clear all per-user mappings and restore legacy fallback CC routing.
   */
  clearParameterMappings() {
    this.paramMappings.clear();
    this.explicitMappingMode = false;
  }

  /**
   * Explicitly toggle whether unmapped CCs are suppressed instead of using legacy fallback routing.
   */
  setExplicitMappingMode(enabled) {
    this.explicitMappingMode = Boolean(enabled);
  }

  /**
   * Remove mappings whose `(peerId, cc)` is no longer advertised by any peer in `peers`.
   * Handles peer disconnects and live `appType` switches that change `supportedCc`.
   */
  pruneMappingsForRoster(peers) {
    const allowedKeys = new Set();
    if (Array.isArray(peers)) {
      for (const peer of peers) {
        if (!peer || !isValidPeerId(peer.peerId)) {
          continue;
        }
        const rawSpecs = Array.isArray(peer.supportedCc)
          ? peer.supportedCc
          : Array.isArray(peer.supported_cc)
            ? peer.supported_cc
            : [];
        for (const spec of rawSpecs) {
          if (!spec || typeof spec !== 'object' || !isValidCc(spec.cc)) {
            continue;
          }
          allowedKeys.add(mappingKey(peer.peerId, spec.cc));
        }
      }
    }
    let removed = 0;
    for (const key of this.paramMappings.keys()) {
      if (!allowedKeys.has(key)) {
        this.paramMappings.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Modulate visual parameters from incoming MIDI CC messages.
   * When explicit per-user mappings are active, only enabled `(sender, cc)` entries apply.
   */
  onMidiCC({ sender, cc, value, is14bit = false } = {}) {
    const maxVal = is14bit ? 16383 : 127;
    const raw = Number.isFinite(value) ? value : 0;
    const norm = Math.max(0, Math.min(1, raw / maxVal));

    if (sender !== undefined && sender !== null) {
      const entry =
        isValidPeerId(sender) && isValidCc(cc)
          ? this.paramMappings.get(mappingKey(sender, cc))
          : undefined;
      if (entry) {
        if (!entry.enabled) {
          return null;
        }
        this.ccState[entry.target] = norm;
        return { sender, cc, param: entry.target, norm, mapped: true };
      }
      if (this.explicitMappingMode) {
        return null;
      }
    } else if (this.explicitMappingMode) {
      return null;
    }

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

  /**
   * Compute derived hue and glow metrics for the central beat indicator independently of `hueShift`.
   */
  _computeBeatIndicator() {
    const rawHue = Math.round((this.ccState.beatColor * 360 + this.downbeatPulse * 45) % 360);
    const beatHue = ((rawHue % 360) + 360) % 360;
    const glowStrength = this.ccState.beatGlow * (0.4 + this.beatPulse * 0.6);
    const beatGlowRadiusFactor =
      0.55 + this.beatPulse * 0.45 + this.downbeatPulse * 0.25 + glowStrength * 0.45;
    const beatGlowBlur = Math.round(glowStrength * 48);
    const haloAlpha = 0.12 + this.beatPulse * (0.2 + this.ccState.brightness * 0.35);
    const glowAlpha = Math.min(0.95, 0.08 + glowStrength * (0.45 + this.beatPulse * 0.35));
    const coreRadiusFactor = 0.14 + this.beatPulse * 0.06 + this.downbeatPulse * 0.03;
    const coreAlpha = Math.min(1, 0.38 + this.beatPulse * 0.42 + glowStrength * 0.2);

    return {
      beatHue,
      glowStrength,
      beatGlowRadiusFactor,
      beatGlowBlur,
      haloAlpha,
      glowAlpha,
      coreRadiusFactor,
      coreAlpha,
    };
  }

  getFrameState() {
    const beat = this._computeBeatIndicator();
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
      beatHue: beat.beatHue,
      beatGlowIntensity: beat.glowStrength,
      beatGlowRadius: beat.beatGlowRadiusFactor,
      mappingCount: this.paramMappings.size,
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

    // Translucent trail fade controlled by trailDecay
    const fadeAlpha = 0.16 + (1 - this.ccState.trailDecay) * 0.32;
    ctx.fillStyle = `rgba(2, 6, 23, ${fadeAlpha.toFixed(3)})`;
    ctx.fillRect(0, 0, width, height);

    // Central beat halo + outer multi-stop radial glow (independent of hueShift)
    const {
      beatHue,
      glowStrength,
      beatGlowRadiusFactor,
      beatGlowBlur,
      haloAlpha,
      glowAlpha,
      coreRadiusFactor,
      coreAlpha,
    } = this._computeBeatIndicator();
    const haloRadius = Math.max(2, ringRadius * beatGlowRadiusFactor);
    const innerHaloRadius = Math.min(4, haloRadius * 0.25);
    const grad = ctx.createRadialGradient(cx, cy, innerHaloRadius, cx, cy, haloRadius);
    grad.addColorStop(
      0,
      `hsla(${beatHue}, 92%, ${62 + Math.round(glowStrength * 14)}%, ${Math.max(haloAlpha, glowAlpha).toFixed(3)})`,
    );
    grad.addColorStop(
      0.42,
      `hsla(${beatHue}, 90%, 58%, ${(haloAlpha * 0.55 + glowAlpha * 0.45).toFixed(3)})`,
    );
    grad.addColorStop(1, 'rgba(2, 6, 23, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, haloRadius, 0, Math.PI * 2);
    ctx.fill();

    // Central glowing beat indicator core (save/restore guarded for minimal mock contexts)
    const coreRadius = Math.max(1, ringRadius * coreRadiusFactor);
    const hasSaveRestore =
      typeof ctx.save === 'function' && typeof ctx.restore === 'function';
    if (hasSaveRestore) {
      ctx.save();
    }
    ctx.shadowColor = `hsla(${beatHue}, 95%, 64%, ${glowAlpha.toFixed(3)})`;
    ctx.shadowBlur = beatGlowBlur;
    const coreGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreRadius);
    coreGrad.addColorStop(
      0,
      `hsla(${beatHue}, 96%, ${68 + Math.round(glowStrength * 18)}%, ${coreAlpha.toFixed(3)})`,
    );
    coreGrad.addColorStop(
      0.6,
      `hsla(${beatHue}, 92%, 56%, ${(coreAlpha * 0.65).toFixed(3)})`,
    );
    coreGrad.addColorStop(1, `hsla(${beatHue}, 90%, 45%, 0)`);
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, coreRadius, 0, Math.PI * 2);
    ctx.fill();
    if (hasSaveRestore) {
      ctx.restore();
    } else {
      ctx.shadowBlur = 0;
      ctx.shadowColor = 'rgba(0, 0, 0, 0)';
    }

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
