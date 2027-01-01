import { createMasterAudioTap, type MasterAudioTap } from '../shared/jam-session-bridge.ts';
import {
  SHAPER_SAMPLES,
  VOICE_RECIPES,
  type JamBreakzActiveSource,
  type JamBreakzAppState,
  type JamBreakzKitPreset,
  type JamBreakzTrack,
  type JamBreakzVoiceParams,
} from './constants.ts';
import type {
  JamBreakzCompressorNode,
  JamBreakzContextWithMeta,
  JamBreakzDrawLike,
  JamBreakzFilterNode,
  JamBreakzGainNode,
  JamBreakzLimiterNode,
  JamBreakzParamLike,
  JamBreakzPingPongDelayNode,
  JamBreakzReverbNode,
  JamBreakzTransportWithDraw,
  JamBreakzWaveShaperNode,
} from './jambreakz-tone.d.ts';

export const MAX_ACTIVE_VOICES_PER_TRACK = 4;
export const ROLL_ACTIVE_VOICES_PER_TRACK = 2;
export const TRACK_HIT_DRAW_COALESCE_SEC = 0.04;

const SHAPER_CACHE_MAX_ENTRIES = 64;
const configuredToneInstances = new WeakSet<object>();

/**
 * Configure Tone.js with `latencyHint: 'playback'` and `lookAhead: 0.12`
 * before any Tone.Transport or Tone.now() access lazily allocates a default
 * `interactive` AudioContext. Passes `disposeOld = true` so an existing
 * default context is closed instead of leaked.
 */
export function configureJamBreakzAudioContext(): boolean {
  if (
    typeof Tone === 'undefined' ||
    typeof Tone.setContext !== 'function' ||
    typeof Tone.Context !== 'function'
  ) {
    return false;
  }
  const toneRef = Tone as unknown as object;
  if (configuredToneInstances.has(toneRef)) {
    return false;
  }
  configuredToneInstances.add(toneRef);
  try {
    const setContextFn = Tone.setContext as unknown as (
      context: unknown,
      disposeOld?: boolean,
    ) => void;
    setContextFn(
      new Tone.Context({
        latencyHint: 'playback',
        lookAhead: 0.12,
      }),
      true,
    );
    return true;
  } catch {
    return false;
  }
}

interface NoisePoolCache {
  sampleRate: number;
  poolLen: number;
  pinkPool: Float32Array;
  bluePool: Float32Array;
}

export interface AudioGraphCallbacks {
  onStep?: (stepIdx: number) => void;
  onTrackHit?: (trackIdx: number) => void;
  onTrackMidiTrigger?: (trackIdx: number, velocity: number, audioTimeSec: number) => void;
  onActivity?: () => void;
  onStatusChange?: (text: string, ledClass: string) => void;
  onAudioReady?: () => void;
}

export interface AudioGraphOptions {
  state: JamBreakzAppState;
  tracks: JamBreakzTrack[];
  callbacks?: AudioGraphCallbacks;
}

export interface TriggerSampleOptions {
  velocity?: number;
  pitch?: number;
  reverse?: boolean;
  fromMidiInput?: boolean;
  maxVoices?: number;
  suppressActivity?: boolean;
}

type FillVerbStage = 'small' | 'med' | 'large';

function rampParam(param: JamBreakzParamLike | undefined, target: number, timeSec: number | string): void {
  if (!param) return;
  if (typeof param.rampTo === 'function') {
    param.rampTo(target, timeSec);
  } else {
    param.value = target;
  }
}

function shaperQuantSteps(crushAmt: number): number {
  return crushAmt > 0.02 ? Math.max(3, Math.round(28 - crushAmt * 25)) : 0;
}

function shaperCacheKey(driveAmt: number, crushAmt: number): string {
  return `${driveAmt}:${shaperQuantSteps(crushAmt)}`;
}

/**
 * AudioGraph // All Web Audio & Tone.js 15.1.22 DSP, Synthesis & Self-Sampling.
 * Step timing is driven externally by `JamSessionBridge` (`ClockLookaheadScheduler`)
 * and master output is routed through `createMasterAudioTap` for Mixer/WebRTC audio.
 */
export class AudioGraph {
  private readonly state: JamBreakzAppState;
  private readonly tracks: JamBreakzTrack[];
  private readonly callbacks: AudioGraphCallbacks;

  private initPromise: Promise<boolean> | null = null;
  private fillVerbInitPromise: Promise<void> | null = null;
  private cachedNoisePools: NoisePoolCache | null = null;
  private pendingShaperRaf = new Map<string, number>();
  private shaperCurveCache = new Map<string, Float32Array>();
  private appliedShaperKeys = new Map<string, string>();

  // Serialized offline bake queue prevents concurrent OfflineAudioContext CPU spikes
  private bakeQueue: Promise<void> = Promise.resolve();
  private trackBakeVersions: number[];

  // Per-track polyphony tracking & visual hit coalescing
  private readonly trackActiveSources: Array<Set<JamBreakzActiveSource>>;
  private readonly lastTrackHitDrawSec: number[];

  // Master & Send Bus Nodes
  private masterBus: JamBreakzGainNode | null = null;
  private masterFilter: JamBreakzFilterNode | null = null;
  private masterFilterDry: JamBreakzGainNode | null = null;
  private masterFilterWet: JamBreakzGainNode | null = null;
  private masterFilterOut: JamBreakzGainNode | null = null;
  private masterFilterConnected = false;
  private masterFilterDisconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Lazy 8-Beat Expanding Room Reverb + Beats 7-8 Parallel Delay
  private fillVerbSmall: JamBreakzReverbNode | null = null;
  private fillVerbMed: JamBreakzReverbNode | null = null;
  private fillVerbLarge: JamBreakzReverbNode | null = null;
  private fillVerbSmallGain: JamBreakzGainNode | null = null;
  private fillVerbMedGain: JamBreakzGainNode | null = null;
  private fillVerbLargeGain: JamBreakzGainNode | null = null;
  private fillVerbDry: JamBreakzGainNode | null = null;
  private fillVerbWet: JamBreakzGainNode | null = null;
  private fillVerbOut: JamBreakzGainNode | null = null;
  private fillVerbDelay: JamBreakzPingPongDelayNode | null = null;
  private fillVerbDelayReturn: JamBreakzGainNode | null = null;
  private fillVerbStageInputConnected: Record<FillVerbStage, boolean> = {
    small: false,
    med: false,
    large: false,
  };
  private fillVerbOutputsConnected = false;
  private fillVerbDelayConnected = false;
  private fillVerbDelayPhase: 'idle' | 'beat7' | 'beat8' = 'idle';
  private fillVerbDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private fillVerbDelayDisconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private masterDrive: JamBreakzWaveShaperNode | null = null;
  private masterCompressor: JamBreakzCompressorNode | null = null;
  private masterLimiter: JamBreakzLimiterNode | null = null;
  private masterTap: MasterAudioTap | null = null;
  private masterWaveform: ToneAnalyserLike | null = null;

  private dubDelaySendBus: JamBreakzGainNode | null = null;
  private dubDelay: JamBreakzPingPongDelayNode | null = null;
  private dubDelayReturn: JamBreakzGainNode | null = null;
  private roomReverbSendBus: JamBreakzGainNode | null = null;
  private roomReverb: JamBreakzReverbNode | null = null;
  private roomReverbDamp: JamBreakzFilterNode | null = null;
  private roomReverbReturn: JamBreakzGainNode | null = null;
  private roomReverbConnected = false;
  private roomReverbDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private targetRoomReverbMix: number;

  constructor(options: AudioGraphOptions) {
    this.state = options.state;
    this.tracks = options.tracks;
    this.callbacks = options.callbacks ?? {};
    this.targetRoomReverbMix = this.state.masterReverbMix;
    this.trackBakeVersions = this.tracks.map(() => 0);
    this.trackActiveSources = this.tracks.map(() => new Set<JamBreakzActiveSource>());
    this.lastTrackHitDrawSec = this.tracks.map(() => -1);
  }

  getMasterAudioTap(): MasterAudioTap | null {
    return this.masterTap;
  }

  private getToneContext(): JamBreakzContextWithMeta {
    return Tone.getContext() as unknown as JamBreakzContextWithMeta;
  }

  private getToneTransport(): JamBreakzTransportWithDraw {
    return Tone.getTransport() as unknown as JamBreakzTransportWithDraw;
  }

  private getToneDraw(): JamBreakzDrawLike {
    return Tone.getDraw() as unknown as JamBreakzDrawLike;
  }

  // ---------------------------------------------------------------------------
  // Low-level Web Audio Helpers
  // ---------------------------------------------------------------------------

  connectToDestination(srcNode: AudioNode, destination: unknown): void {
    if (typeof AudioNode !== 'undefined' && destination instanceof AudioNode) {
      srcNode.connect(destination);
    } else {
      Tone.connect(srcNode, destination);
    }
  }

  getNoisePools(sampleRate: number): NoisePoolCache {
    if (this.cachedNoisePools && this.cachedNoisePools.sampleRate === sampleRate) {
      return this.cachedNoisePools;
    }
    const poolLen = Math.ceil(sampleRate * 1.25);
    const pinkPool = new Float32Array(poolLen);
    const bluePool = new Float32Array(poolLen);

    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let prevWhite = 0;
    for (let i = 0; i < poolLen; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + white * 0.099046;
      b1 = 0.963 * b1 + white * 0.2965164;
      b2 = 0.57 * b2 + white * 1.0526913;
      pinkPool[i] = (b0 + b1 + b2 + white * 0.1848) * 0.22;
      bluePool[i] = (white - prevWhite) * 0.65;
      prevWhite = white;
    }

    this.cachedNoisePools = { sampleRate, poolLen, pinkPool, bluePool };
    return this.cachedNoisePools;
  }

  createNoiseBuffer(
    audioCtx: BaseAudioContext,
    durationSec: number,
    colorAmount: number,
  ): AudioBuffer {
    const sampleRate = audioCtx.sampleRate;
    const length = Math.max(1, Math.floor(sampleRate * durationSec));
    const buffer = audioCtx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    const { poolLen, pinkPool, bluePool } = this.getNoisePools(sampleRate);
    const pinkWeight = 1 - colorAmount;
    const offset = Math.floor(Math.random() * poolLen);

    for (let i = 0; i < length; i++) {
      const idx = (offset + i) % poolLen;
      data[i] = pinkPool[idx] * pinkWeight + bluePool[idx] * colorAmount;
    }
    return buffer;
  }

  makeShaperCurve(driveAmt: number, crushAmt: number): Float32Array {
    const key = shaperCacheKey(driveAmt, crushAmt);
    const cached = this.shaperCurveCache.get(key);
    if (cached) {
      return cached;
    }

    const samples = SHAPER_SAMPLES;
    const curve = new Float32Array(samples);
    const gain = 1 + driveAmt * 14;
    const quantSteps = shaperQuantSteps(crushAmt);
    const denom = samples - 1;

    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / denom - 1;
      let y = Math.tanh(x * gain);
      if (quantSteps > 0) {
        y = Math.round(y * quantSteps) / quantSteps;
      }
      curve[i] = y;
    }

    if (this.shaperCurveCache.size >= SHAPER_CACHE_MAX_ENTRIES) {
      const oldestKey = this.shaperCurveCache.keys().next().value;
      if (oldestKey !== undefined) this.shaperCurveCache.delete(oldestKey);
    }
    this.shaperCurveCache.set(key, curve);
    return curve;
  }

  private applyShaperCurveIfChanged(
    key: string,
    shaperNode: JamBreakzWaveShaperNode | null,
    driveAmt: number,
    crushAmt: number,
  ): void {
    if (!shaperNode) return;
    const curveKey = shaperCacheKey(driveAmt, crushAmt);
    if (this.appliedShaperKeys.get(key) === curveKey) return;
    this.appliedShaperKeys.set(key, curveKey);
    shaperNode.curve = this.makeShaperCurve(driveAmt, crushAmt);
  }

  scheduleShaperCurveUpdate(
    key: string,
    shaperNode: JamBreakzWaveShaperNode | null,
    getDrive: () => number,
    getCrush: () => number,
  ): void {
    if (!shaperNode || this.pendingShaperRaf.has(key)) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.applyShaperCurveIfChanged(key, shaperNode, getDrive(), getCrush());
      return;
    }
    const rafId = requestAnimationFrame(() => {
      this.pendingShaperRaf.delete(key);
      this.applyShaperCurveIfChanged(key, shaperNode, getDrive(), getCrush());
    });
    this.pendingShaperRaf.set(key, rafId);
  }

  // ---------------------------------------------------------------------------
  // Analog Drum Voice Synthesis & Offline Self-Sampling
  // ---------------------------------------------------------------------------

  scheduleAnalogVoiceHit(
    audioCtx: BaseAudioContext,
    destination: unknown,
    params: JamBreakzVoiceParams,
    startTime = 0,
    isLive = false,
  ): void {
    const t0 = Math.max(0, startTime);
    const vcoDur = Math.max(0.03, params.ampDec);
    const noiseDur = Math.max(0.02, params.noiseDec);
    const totalDur = Math.max(vcoDur, noiseDur, 0.08) + 0.06;

    if (isLive && this.callbacks.onActivity) {
      this.callbacks.onActivity();
    }

    const filter = audioCtx.createBiquadFilter();
    filter.type = params.filterMode || 'lowpass';
    filter.frequency.setValueAtTime(Math.max(60, Math.min(18000, params.cutoff)), t0);
    filter.Q.setValueAtTime(Math.max(0.4, Math.min(18, params.res)), t0);

    const voiceGain = audioCtx.createGain();
    voiceGain.gain.setValueAtTime(0.9, t0);
    filter.connect(voiceGain);
    this.connectToDestination(voiceGain, destination);

    // 1) VCO: Sine + Square crossfade with exponential pitch bend
    const sineOsc = audioCtx.createOscillator();
    const sqrOsc = audioCtx.createOscillator();
    sineOsc.type = 'sine';
    sqrOsc.type = 'square';

    const baseFreq = Math.max(24, params.pitch);
    const startFreq = Math.min(16000, baseFreq * (1 + params.bendAmt));
    const bendEnd = t0 + Math.max(0.008, params.bendDec);

    [sineOsc, sqrOsc].forEach((osc) => {
      osc.frequency.setValueAtTime(startFreq, t0);
      osc.frequency.exponentialRampToValueAtTime(baseFreq, bendEnd);
    });

    if (params.modDepth > 0.01) {
      const modOsc = audioCtx.createOscillator();
      const modGain = audioCtx.createGain();
      modOsc.type = 'triangle';
      modOsc.frequency.setValueAtTime(baseFreq * 1.414 + 95, t0);
      modGain.gain.setValueAtTime(params.modDepth * baseFreq * 3.8, t0);
      modGain.gain.exponentialRampToValueAtTime(0.01, t0 + vcoDur);
      modOsc.connect(modGain);
      modGain.connect(sineOsc.frequency);
      modGain.connect(sqrOsc.frequency);
      modOsc.start(t0);
      modOsc.stop(t0 + totalDur);
    }

    const sineGain = audioCtx.createGain();
    const sqrGain = audioCtx.createGain();
    const wave = Math.max(0, Math.min(1, params.wave));
    sineGain.gain.setValueAtTime(1 - wave * 0.72, t0);
    sqrGain.gain.setValueAtTime(wave * 0.52, t0);

    const vcoAmp = audioCtx.createGain();
    vcoAmp.gain.setValueAtTime(0.0001, t0);
    vcoAmp.gain.linearRampToValueAtTime(0.95, t0 + 0.002);
    vcoAmp.gain.exponentialRampToValueAtTime(0.0008, t0 + vcoDur);

    sineOsc.connect(sineGain);
    sqrOsc.connect(sqrGain);
    sineGain.connect(vcoAmp);
    sqrGain.connect(vcoAmp);
    vcoAmp.connect(filter);

    sineOsc.start(t0);
    sqrOsc.start(t0);
    sineOsc.stop(t0 + totalDur);
    sqrOsc.stop(t0 + totalDur);

    if (isLive) {
      sineOsc.onended = () => {
        try {
          filter.disconnect();
          voiceGain.disconnect();
        } catch {
          // Ignore teardown errors.
        }
      };
    }

    // 2) Noise Generator (Pink <-> Blue)
    if (params.noiseLvl > 0.005) {
      const noiseSrc = audioCtx.createBufferSource();
      noiseSrc.buffer = this.createNoiseBuffer(audioCtx, noiseDur + 0.05, params.noiseColor);

      const noiseAmp = audioCtx.createGain();
      noiseAmp.gain.setValueAtTime(0.0001, t0);
      noiseAmp.gain.linearRampToValueAtTime(params.noiseLvl * 0.9, t0 + 0.0015);
      noiseAmp.gain.exponentialRampToValueAtTime(0.0008, t0 + noiseDur);

      noiseSrc.connect(noiseAmp);
      noiseAmp.connect(filter);
      noiseSrc.start(t0);
      noiseSrc.stop(t0 + noiseDur + 0.04);
    }

    // 3) Transient Click Impulse
    if (params.click > 0.01) {
      const clickOsc = audioCtx.createOscillator();
      clickOsc.type = 'triangle';
      clickOsc.frequency.setValueAtTime(2800, t0);
      clickOsc.frequency.exponentialRampToValueAtTime(220, t0 + 0.008);

      const clickAmp = audioCtx.createGain();
      clickAmp.gain.setValueAtTime(params.click * 0.85, t0);
      clickAmp.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.01);

      clickOsc.connect(clickAmp);
      this.connectToDestination(clickAmp, destination);
      clickOsc.start(t0);
      clickOsc.stop(t0 + 0.014);

      if (isLive) {
        clickOsc.onended = () => {
          try {
            clickAmp.disconnect();
          } catch {
            // Ignore teardown errors.
          }
        };
      }
    }
  }

  async auditionAnalogVoice(params: JamBreakzVoiceParams): Promise<void> {
    await this.ensureReady();
    if (!this.masterBus) return;
    const rawCtx = this.getToneContext().rawContext;
    this.scheduleAnalogVoiceHit(rawCtx, this.masterBus, params, rawCtx.currentTime, true);
  }

  async renderAnalogVoiceToBuffer(params: JamBreakzVoiceParams): Promise<AudioBuffer> {
    const sampleRate = this.getToneContext().sampleRate || 44100;
    const dur = Math.min(1.2, Math.max(params.ampDec, params.noiseDec, 0.12) + 0.08);
    const frameCount = Math.ceil(sampleRate * dur);

    const offlineCtx = new OfflineAudioContext(1, frameCount, sampleRate);
    this.scheduleAnalogVoiceHit(offlineCtx, offlineCtx.destination, params, 0, false);

    const rendered = await offlineCtx.startRendering();

    const ch = rendered.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0.001) {
      const scale = 0.92 / peak;
      for (let i = 0; i < ch.length; i++) {
        ch[i] = Math.tanh(ch[i] * scale * 1.15);
      }
    }

    return rendered;
  }

  createReversedBuffer(audioBuffer: AudioBuffer): AudioBuffer {
    const rawCtx = this.getToneContext().rawContext;
    const rev = rawCtx.createBuffer(
      audioBuffer.numberOfChannels,
      audioBuffer.length,
      audioBuffer.sampleRate,
    );
    for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
      const src = audioBuffer.getChannelData(c);
      const dst = rev.getChannelData(c);
      for (let i = 0, len = src.length; i < len; i++) {
        dst[i] = src[len - 1 - i];
      }
    }
    return rev;
  }

  private enqueueTrackBake(
    trackIndex: number,
    getParams: () => JamBreakzVoiceParams,
  ): Promise<AudioBuffer | null> {
    const tr = this.tracks[trackIndex];
    if (!tr) return Promise.resolve(null);
    const nextVersion = (this.trackBakeVersions[trackIndex] ?? 0) + 1;
    this.trackBakeVersions[trackIndex] = nextVersion;

    let resultBuf: AudioBuffer | null = null;
    const task = this.bakeQueue.then(async () => {
      if (this.trackBakeVersions[trackIndex] !== nextVersion) {
        resultBuf = tr.buffer;
        return;
      }
      const buf = await this.renderAnalogVoiceToBuffer(getParams());
      if (this.trackBakeVersions[trackIndex] !== nextVersion) {
        resultBuf = tr.buffer;
        return;
      }
      tr.buffer = buf;
      tr.reversedBuffer = null;
      resultBuf = buf;
    });
    this.bakeQueue = task.catch(() => {
      // Keep queue alive after a render error.
    });
    return task.then(() => resultBuf);
  }

  async captureAnalogVoiceToTrack(
    trackIndex: number,
    params: JamBreakzVoiceParams,
  ): Promise<AudioBuffer | null> {
    await this.ensureReady();
    const tr = this.tracks[trackIndex];
    if (!tr) return null;
    const copiedParams = { ...params };
    tr.voiceParams = copiedParams;
    return this.enqueueTrackBake(trackIndex, () => copiedParams);
  }

  async bakeTrackBuffer(trackIndex: number): Promise<void> {
    const tr = this.tracks[trackIndex];
    if (!tr || !this.state.audioReady) return;
    await this.enqueueTrackBake(
      trackIndex,
      () => tr.voiceParams || VOICE_RECIPES[tr.recipe] || VOICE_RECIPES.kick,
    );
  }

  async bakeAllTrackBuffers(): Promise<void> {
    this._emitStatus('BAKING KIT...', 'on-amber');
    const tasks = this.tracks.map((tr, idx) =>
      this.enqueueTrackBake(
        idx,
        () => tr.voiceParams || VOICE_RECIPES[tr.recipe] || VOICE_RECIPES.kick,
      ),
    );
    await Promise.all(tasks);
    this._emitStatus('LIVE', 'on-mint');
  }

  // ---------------------------------------------------------------------------
  // Audio Graph Initialization
  // ---------------------------------------------------------------------------

  async ensureReady(): Promise<boolean> {
    configureJamBreakzAudioContext();

    const ctx = this.getToneContext();
    try {
      await Tone.start();
      if (ctx.state !== 'running' && typeof ctx.resume === 'function') {
        await ctx.resume();
      }
    } catch (err) {
      console.error('AudioContext unlock failed:', err);
    }

    if (this.state.audioReady) return true;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      this._emitStatus('BAKING KIT...', 'on-amber');

      const transport = this.getToneTransport();
      transport.bpm.value = this.state.bpm;

      // Extra headroom prevents Bluetooth AAC/SBC inter-sample clipping
      this.masterBus = new Tone.Gain(0.78) as unknown as JamBreakzGainNode;

      // 1) Master Mix Filter (input disconnected while bypassed)
      const FilterCtor = Tone.Filter as unknown as new (opts: Record<string, unknown>) => JamBreakzFilterNode;
      const ReverbCtor = Tone.Reverb as unknown as new (opts: Record<string, unknown>) => JamBreakzReverbNode;
      const DelayCtor = Tone.PingPongDelay as unknown as new (
        opts: Record<string, unknown>,
      ) => JamBreakzPingPongDelayNode;

      this.masterFilter = new FilterCtor({
        type: this.state.fillFilterMode,
        frequency: this.state.fillFilterCutoff,
        Q: this.state.fillFilterQ,
      });
      this.masterFilterDry = new Tone.Gain(this.state.fillFilterOn ? 0 : 1) as unknown as JamBreakzGainNode;
      this.masterFilterWet = new Tone.Gain(this.state.fillFilterOn ? 1 : 0) as unknown as JamBreakzGainNode;
      this.masterFilterOut = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;

      this.masterBus.connect(this.masterFilterDry);
      this.masterFilterDry.connect(this.masterFilterOut);
      this.masterFilter.connect(this.masterFilterWet);
      this.masterFilterWet.connect(this.masterFilterOut);
      if (this.state.fillFilterOn) {
        this.masterBus.connect(this.masterFilter);
        this.masterFilterConnected = true;
      }

      // 2) Master Fill Reverb Bus (heavy Tone.Reverb & PingPongDelay nodes are lazy-created on demand)
      this.fillVerbDry = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;
      this.fillVerbWet = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      this.fillVerbOut = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;

      this.masterFilterOut.connect(this.fillVerbDry);
      this.fillVerbDry.connect(this.fillVerbOut);
      this.fillVerbWet.connect(this.fillVerbOut);

      // 3) Master Drive (no 2x oversample on mobile), Compression & -2dB Limiter
      const masterDriveCurve = this.makeShaperCurve(this.state.masterPunch * 0.55, 0);
      this.masterDrive = new Tone.WaveShaper(
        masterDriveCurve,
        SHAPER_SAMPLES,
      ) as unknown as JamBreakzWaveShaperNode;
      this.masterDrive.oversample = 'none';
      this.appliedShaperKeys.set('master', shaperCacheKey(this.state.masterPunch * 0.55, 0));

      this.masterCompressor = new Tone.Compressor({
        threshold: -16,
        ratio: this.state.masterCompRatio,
        attack: this.state.masterCompAttack,
        release: this.state.masterCompRelease,
        knee: this.state.masterCompKnee,
      }) as unknown as JamBreakzCompressorNode;
      this.masterLimiter = new Tone.Limiter(-2.0) as unknown as JamBreakzLimiterNode;
      this.masterWaveform = new Tone.Waveform(128);

      // Do NOT connect masterLimiter directly to Tone.getDestination():
      // route through createMasterAudioTap so local speaker monitoring can be muted
      // cleanly when another peer holds the Mixer role.
      this.fillVerbOut.chain(this.masterDrive, this.masterCompressor, this.masterLimiter);
      const rawCtx = this.getToneContext().rawContext;
      this.masterTap = createMasterAudioTap(this.masterLimiter, rawCtx);
      this.masterLimiter.connect(this.masterWaveform);

      // Global Send FX
      this.dubDelaySendBus = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;
      this.dubDelay = new DelayCtor({
        delayTime: Math.min(1.45, (60 / Math.max(30, this.state.bpm)) * 0.75),
        maxDelay: 1.5,
        feedback: this.state.masterDelayFb,
        wet: 1.0,
      });
      this.dubDelayReturn = new Tone.Gain(0.45) as unknown as JamBreakzGainNode;
      this.dubDelaySendBus.connect(this.dubDelay);
      this.dubDelay.connect(this.dubDelayReturn);
      this.dubDelayReturn.connect(this.masterBus);

      this.roomReverbSendBus = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;
      this.roomReverb = new ReverbCtor({
        decay: 1.65,
        preDelay: 0.012,
        wet: 1.0,
      });
      this.roomReverbDamp = new FilterCtor({
        frequency: 3400,
        type: 'lowpass',
      });
      this.roomReverbReturn = new Tone.Gain(this.state.masterReverbMix) as unknown as JamBreakzGainNode;
      this.roomReverb.chain(this.roomReverbDamp, this.roomReverbReturn, this.masterBus);
      if (this.state.masterReverbMix > 0.001) {
        this.roomReverbSendBus.connect(this.roomReverb);
        this.roomReverbConnected = true;
      }

      // Build per-track audio strips with a native GainNode feeding shaper directly
      this.tracks.forEach((tr, idx) => {
        const nativeInput = rawCtx.createGain();

        const shaper = new Tone.WaveShaper(
          this.makeShaperCurve(tr.drive, tr.crush),
          SHAPER_SAMPLES,
        ) as unknown as JamBreakzWaveShaperNode;
        shaper.oversample = 'none';
        this.appliedShaperKeys.set(`tr-${idx}`, shaperCacheKey(tr.drive, tr.crush));

        const vol = new Tone.Gain(tr.volume) as unknown as JamBreakzGainNode;
        const delaySend = new Tone.Gain(tr.delaySend) as unknown as JamBreakzGainNode;
        const reverbSend = new Tone.Gain(tr.reverbSend) as unknown as JamBreakzGainNode;

        Tone.connect(nativeInput, shaper);
        shaper.connect(vol);
        vol.connect(this.masterBus);

        vol.connect(delaySend);
        delaySend.connect(this.dubDelaySendBus);

        vol.connect(reverbSend);
        reverbSend.connect(this.roomReverbSendBus);

        tr.audioNodes = { nativeInput, shaper, vol, delaySend, reverbSend };
      });

      // Await roomReverb IR first, then bake tracks sequentially (strictly 1 OfflineAudioContext at a time)
      await this.roomReverb.ready;
      await Promise.all(
        this.tracks.map((tr, idx) =>
          this.enqueueTrackBake(
            idx,
            () => tr.voiceParams || VOICE_RECIPES[tr.recipe] || VOICE_RECIPES.kick,
          ),
        ),
      );

      this.state.audioReady = true;
      this._emitStatus('LIVE', 'on-mint');
      this.callbacks.onAudioReady?.();
      this.callbacks.onActivity?.();
      return true;
    })();

    return this.initPromise;
  }

  /**
   * Lazily initializes the 3 expanding fill reverbs (0.45s, 2.2s, 6.5s) and parallel
   * beat 7–8 delay only when the 8-Beat Reverb Build is first engaged, generating IRs
   * sequentially so they never spike startup or live audio playback.
   */
  async ensureFillReverbReady(): Promise<void> {
    await this.ensureReady();
    if (this.fillVerbSmall && this.fillVerbMed && this.fillVerbLarge && this.fillVerbDelay) {
      return;
    }
    if (this.fillVerbInitPromise) {
      return this.fillVerbInitPromise;
    }

    this.fillVerbInitPromise = (async () => {
      const ReverbCtor = Tone.Reverb as unknown as new (opts: Record<string, unknown>) => JamBreakzReverbNode;
      const DelayCtor = Tone.PingPongDelay as unknown as new (
        opts: Record<string, unknown>,
      ) => JamBreakzPingPongDelayNode;

      this.fillVerbSmallGain = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      this.fillVerbMedGain = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      this.fillVerbLargeGain = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      if (this.fillVerbWet) {
        this.fillVerbSmallGain.connect(this.fillVerbWet);
        this.fillVerbMedGain.connect(this.fillVerbWet);
        this.fillVerbLargeGain.connect(this.fillVerbWet);
      }

      const quarterNoteSec = Math.min(1.45, 60 / Math.max(30, this.state.bpm));
      this.fillVerbDelay = new DelayCtor({ delayTime: quarterNoteSec, maxDelay: 1.5, wet: 1.0 });
      this.fillVerbDelayReturn = new Tone.Gain(0) as unknown as JamBreakzGainNode;

      this.fillVerbSmall = new ReverbCtor({ decay: 0.45, preDelay: 0.005, wet: 1.0 });
      await this.fillVerbSmall.ready;

      this.fillVerbMed = new ReverbCtor({ decay: 2.2, preDelay: 0.015, wet: 1.0 });
      await this.fillVerbMed.ready;

      this.fillVerbLarge = new ReverbCtor({ decay: 6.5, preDelay: 0.03, wet: 1.0 });
      await this.fillVerbLarge.ready;
    })();

    return this.fillVerbInitPromise;
  }

  // ---------------------------------------------------------------------------
  // Sample Triggering & Clock-Scheduler Step Handler
  // ---------------------------------------------------------------------------

  private _chokeActiveSource(
    handle: JamBreakzActiveSource,
    trackSources: Set<JamBreakzActiveSource>,
    tr: JamBreakzTrack | undefined,
    t: number,
    fadeTauSec: number,
    stopOffsetSec: number,
  ): void {
    trackSources.delete(handle);
    if (tr && tr.activeSource === handle) {
      tr.activeSource = null;
    }
    try {
      handle.gainNode.gain.cancelScheduledValues(t);
      handle.gainNode.gain.setTargetAtTime(0.0001, t, fadeTauSec);
      handle.src.stop(t + stopOffsetSec);
    } catch {
      // Ignore teardown errors.
    }
  }

  triggerTrackSample(trackIndex: number, time: number, opts: TriggerSampleOptions = {}): void {
    const tr = this.tracks[trackIndex];
    if (!tr || !tr.buffer || !tr.audioNodes) return;

    const rawCtx = this.getToneContext().rawContext;
    const t = Math.max(rawCtx.currentTime, time);

    // Closed Hat (T4 / idx 3) chokes ALL active Open Hat (T5 / idx 4) hits
    if (trackIndex === 3 && this.tracks[4]) {
      const ohSources = this.trackActiveSources[4];
      if (ohSources && ohSources.size > 0) {
        for (const ohHandle of Array.from(ohSources)) {
          this._chokeActiveSource(ohHandle, ohSources, this.tracks[4], t, 0.006, 0.03);
        }
      } else if (this.tracks[4].activeSource) {
        this._chokeActiveSource(this.tracks[4].activeSource, ohSources, this.tracks[4], t, 0.006, 0.03);
      }
    }

    // Enforce per-track voice cap (stealing oldest active voice during rapid rolls/ratchets)
    const activeSet = this.trackActiveSources[trackIndex];
    const maxVoices = Math.max(1, opts.maxVoices ?? MAX_ACTIVE_VOICES_PER_TRACK);
    if (activeSet && activeSet.size >= maxVoices) {
      let overflow = activeSet.size - maxVoices + 1;
      for (const oldest of activeSet) {
        if (overflow <= 0) break;
        this._chokeActiveSource(oldest, activeSet, tr, t, 0.004, 0.02);
        overflow--;
      }
    }

    const useReverse = opts.reverse !== undefined ? opts.reverse : tr.reverse;
    let buf = tr.buffer;
    if (useReverse) {
      if (!tr.reversedBuffer) {
        tr.reversedBuffer = this.createReversedBuffer(tr.buffer);
      }
      buf = tr.reversedBuffer;
    }

    const src = rawCtx.createBufferSource();
    src.buffer = buf;

    const totalSemitones = tr.pitch + (opts.pitch ?? 0);
    const playbackRate = Math.pow(2, totalSemitones / 12);
    src.playbackRate.setValueAtTime(playbackRate, t);

    const envGain = rawCtx.createGain();
    const velocity = Math.max(0.05, Math.min(1.0, opts.velocity ?? 0.9));
    const effectiveDur = Math.max(0.025, (buf.duration / playbackRate) * tr.decay);

    envGain.gain.setValueAtTime(velocity, t);
    if (tr.decay < 0.98) {
      envGain.gain.setValueAtTime(velocity, t + effectiveDur * 0.65);
      envGain.gain.exponentialRampToValueAtTime(0.0001, t + effectiveDur);
    } else {
      const fadeStart = Math.max(t + 0.004, t + effectiveDur - 0.004);
      envGain.gain.setValueAtTime(velocity, fadeStart);
      envGain.gain.linearRampToValueAtTime(0.0001, t + effectiveDur);
    }

    src.connect(envGain);
    envGain.connect(tr.audioNodes.nativeInput);

    src.start(t);
    src.stop(t + effectiveDur + 0.02);

    const handle: JamBreakzActiveSource = { src, gainNode: envGain };
    activeSet?.add(handle);
    tr.activeSource = handle;
    src.onended = () => {
      activeSet?.delete(handle);
      if (tr.activeSource === handle) tr.activeSource = null;
      try {
        src.disconnect();
        envGain.disconnect();
      } catch {
        // Ignore teardown errors.
      }
    };

    if (!opts.suppressActivity) {
      this.callbacks.onActivity?.();
    }

    if (!opts.fromMidiInput) {
      this.callbacks.onTrackMidiTrigger?.(trackIndex, velocity, t);
    }

    if (this.callbacks.onTrackHit) {
      const lastDraw = this.lastTrackHitDrawSec[trackIndex] ?? -1;
      if (lastDraw < 0 || t < lastDraw || t - lastDraw >= TRACK_HIT_DRAW_COALESCE_SEC) {
        this.lastTrackHitDrawSec[trackIndex] = t;
        this.getToneDraw().schedule(() => {
          this.callbacks.onTrackHit?.(trackIndex);
        }, t);
      }
    }
  }

  async auditionTrack(trackIndex: number, velocity = 0.9): Promise<void> {
    await this.ensureReady();
    this.triggerTrackSample(trackIndex, this.getToneContext().rawContext.currentTime, { velocity });
  }

  /**
   * Called by `JamSessionBridge` (`ClockLookaheadScheduler`) for every 16th-note step.
   */
  onSequencerStep(sixteenthIdx: number, audioTimeSec: number, bpm: number): void {
    if (!this.state.audioReady) return;
    const safeSixteenth = Math.max(0, Math.floor(sixteenthIdx));
    this.state.stepCounter = safeSixteenth;

    const safeBpm = Math.max(30, bpm);
    const stepDuration = 15 / safeBpm;
    const nowSec = this.getToneContext().rawContext.currentTime;
    const anySolo = this.tracks.some((t) => t.solo);
    const allRollsOn = this.state.allRollHold || this.state.allRollLatch;
    let triggeredAny = false;

    this.tracks.forEach((tr, idx) => {
      const audible = anySolo ? tr.solo : !tr.muted;
      if (!audible) return;

      // Fills Tab: Apply rolls across ALL audible channels
      if (allRollsOn) {
        const count = this.state.allRollRate;
        const subDur = stepDuration / count;
        const baseVel = idx === 0 ? 0.78 : 0.72;
        const rollVoiceCap = count > 1 ? ROLL_ACTIVE_VOICES_PER_TRACK : MAX_ACTIVE_VOICES_PER_TRACK;
        for (let r = 0; r < count; r++) {
          const vel = count === 1 ? baseVel : baseVel * (0.58 + 0.42 * (r / (count - 1)));
          const pitchLift = count > 1 ? r * 0.4 : 0;
          this.triggerTrackSample(idx, audioTimeSec + r * subDur, {
            velocity: vel,
            pitch: pitchLift,
            maxVoices: rollVoiceCap,
            suppressActivity: true,
          });
          triggeredAny = true;
        }
        return;
      }

      const trackStepIdx = safeSixteenth % Math.max(1, tr.length);
      const step = tr.steps[trackStepIdx];

      // Live HOLD FILL: injects energetic breakbeat snare/ghost/perc stutters
      if (this.state.fillActive) {
        if (idx === 1 && trackStepIdx % 2 === 0) {
          this.triggerTrackSample(idx, audioTimeSec, {
            velocity: 0.88,
            pitch: (trackStepIdx % 4) * 1.5,
            maxVoices: ROLL_ACTIVE_VOICES_PER_TRACK,
            suppressActivity: true,
          });
          this.triggerTrackSample(idx, audioTimeSec + stepDuration * 0.5, {
            velocity: 0.62,
            pitch: (trackStepIdx % 4) * 1.5 + 2,
            maxVoices: ROLL_ACTIVE_VOICES_PER_TRACK,
            suppressActivity: true,
          });
          triggeredAny = true;
          return;
        }
        if (idx === 2 && trackStepIdx % 2 === 1) {
          this.triggerTrackSample(idx, audioTimeSec, {
            velocity: 0.72,
            pitch: -2,
            suppressActivity: true,
          });
          triggeredAny = true;
          return;
        }
        if (idx === 0 && trackStepIdx % 4 !== 0) return;
      }

      if (!step || !step.active) return;
      if (step.prob < 100 && Math.random() * 100 > step.prob) return;

      const microSec = (step.micro || 0) / 1000;
      const baseTime = Math.max(nowSec, audioTimeSec + microSec);
      const ratchet = step.ratchet || 1;
      const stepReverse = step.reverse ? !tr.reverse : tr.reverse;

      if (ratchet === 1) {
        this.triggerTrackSample(idx, baseTime, {
          velocity: step.velocity,
          pitch: step.pitch,
          reverse: stepReverse,
          suppressActivity: true,
        });
        triggeredAny = true;
      } else {
        const subDur = stepDuration / ratchet;
        for (let r = 0; r < ratchet; r++) {
          const rampVel = step.velocity * (0.65 + 0.35 * (r / (ratchet - 1)));
          const rampPitch = step.pitch + r * 0.5;
          this.triggerTrackSample(idx, baseTime + r * subDur, {
            velocity: rampVel,
            pitch: rampPitch,
            reverse: stepReverse,
            maxVoices: ROLL_ACTIVE_VOICES_PER_TRACK,
            suppressActivity: true,
          });
          triggeredAny = true;
        }
      }
    });

    if (triggeredAny) {
      this.callbacks.onActivity?.();
    }

    const selectedTrack = this.tracks[this.state.selectedTrack];
    const activeTrackStep = safeSixteenth % Math.max(1, selectedTrack?.length ?? 16);
    if (this.callbacks.onStep) {
      this.getToneDraw().schedule(() => {
        this.callbacks.onStep?.(activeTrackStep);
      }, Math.max(nowSec, audioTimeSec));
    }
  }

  cancelPendingDraw(): void {
    this.lastTrackHitDrawSec.fill(-1);
    if (!this.state.audioReady) return;
    this.getToneDraw().cancel?.();
  }

  // ---------------------------------------------------------------------------
  // Tempo & Parameter Controls
  // ---------------------------------------------------------------------------

  syncDelayToTempo(bpm: number): void {
    const safeBpm = Math.max(30, bpm);
    if (this.dubDelay) {
      const dottedEighthSec = Math.min(1.45, (60 / safeBpm) * 0.75);
      rampParam(this.dubDelay.delayTime, dottedEighthSec, 0.04);
    }
    if (this.fillVerbDelay) {
      const quarterNoteSec = Math.min(1.45, 60 / safeBpm);
      rampParam(this.fillVerbDelay.delayTime, quarterNoteSec, 0.04);
    }
  }

  setBpm(bpm: number): void {
    this.syncDelayToTempo(bpm);
  }

  setSwing(_swing: number): void {
    // Swing timing is computed directly by ClockLookaheadScheduler via JamSessionBridge.
  }

  updateTrackShaper(trackIndex: number): void {
    const tr = this.tracks[trackIndex];
    if (!tr || !tr.audioNodes) return;
    this.scheduleShaperCurveUpdate(
      `tr-${trackIndex}`,
      tr.audioNodes.shaper,
      () => tr.drive,
      () => tr.crush,
    );
  }

  updateTrackGain(trackIndex: number, volume: number): void {
    const tr = this.tracks[trackIndex];
    if (tr?.audioNodes) rampParam(tr.audioNodes.vol.gain, volume, 0.02);
  }

  updateTrackDelaySend(trackIndex: number, amount: number): void {
    const tr = this.tracks[trackIndex];
    if (tr?.audioNodes) rampParam(tr.audioNodes.delaySend.gain, amount, 0.02);
  }

  updateTrackReverbSend(trackIndex: number, amount: number): void {
    const tr = this.tracks[trackIndex];
    if (tr?.audioNodes) rampParam(tr.audioNodes.reverbSend.gain, amount, 0.02);
  }

  applyKitAudioParams(kit: JamBreakzKitPreset): void {
    this.tracks.forEach((tr, idx) => {
      if (tr.audioNodes) {
        this.applyShaperCurveIfChanged(`tr-${idx}`, tr.audioNodes.shaper, tr.drive, tr.crush);
        rampParam(tr.audioNodes.vol.gain, tr.volume, 0.03);
        rampParam(tr.audioNodes.delaySend.gain, tr.delaySend, 0.03);
        rampParam(tr.audioNodes.reverbSend.gain, tr.reverbSend, 0.03);
      }
    });

    if (this.dubDelay) rampParam(this.dubDelay.feedback, kit.master.delayFb, 0.03);
    this.setMasterReverbMix(kit.master.reverbMix);
    if (this.masterDrive) {
      this.applyShaperCurveIfChanged('master', this.masterDrive, kit.master.punch * 0.55, 0);
    }
    this.setMasterCompKnee(this.state.masterCompKnee);
    this.setMasterCompRatio(this.state.masterCompRatio);
    this.setMasterCompAttack(this.state.masterCompAttack);
    this.setMasterCompRelease(this.state.masterCompRelease);
  }

  setMasterDelayFb(val: number): void {
    if (this.dubDelay) rampParam(this.dubDelay.feedback, val, 0.02);
  }

  private _setRoomReverbConnected(on: boolean): void {
    if (!this.roomReverbSendBus || !this.roomReverb) return;
    if (on) {
      if (this.roomReverbDisconnectTimer !== null) {
        globalThis.clearTimeout(this.roomReverbDisconnectTimer);
        this.roomReverbDisconnectTimer = null;
      }
      if (!this.roomReverbConnected) {
        this.roomReverbSendBus.connect(this.roomReverb);
        this.roomReverbConnected = true;
      }
    } else if (this.roomReverbConnected) {
      try {
        this.roomReverbSendBus.disconnect(this.roomReverb);
      } catch {
        // Ignore teardown errors.
      }
      this.roomReverbConnected = false;
    }
  }

  setMasterReverbMix(val: number): void {
    this.targetRoomReverbMix = val;
    if (!this.roomReverbReturn) return;
    if (val > 0.001) {
      this._setRoomReverbConnected(true);
      rampParam(this.roomReverbReturn.gain, val, 0.02);
    } else {
      rampParam(this.roomReverbReturn.gain, 0, 0.02);
      if (this.roomReverbDisconnectTimer !== null) {
        globalThis.clearTimeout(this.roomReverbDisconnectTimer);
      }
      this.roomReverbDisconnectTimer = globalThis.setTimeout(() => {
        this.roomReverbDisconnectTimer = null;
        if (this.targetRoomReverbMix <= 0.001) {
          this._setRoomReverbConnected(false);
        }
      }, 40);
    }
  }

  setMasterPunch(_val: number): void {
    if (this.masterDrive) {
      this.scheduleShaperCurveUpdate(
        'master',
        this.masterDrive,
        () => this.state.masterPunch * 0.55,
        () => 0,
      );
    }
  }

  setMasterCompKnee(val: number): void {
    if (this.masterCompressor) this.masterCompressor.knee.value = val;
  }

  setMasterCompRatio(val: number): void {
    if (this.masterCompressor) this.masterCompressor.ratio.value = val;
  }

  setMasterCompAttack(val: number): void {
    if (this.masterCompressor) this.masterCompressor.attack.value = val;
  }

  setMasterCompRelease(val: number): void {
    if (this.masterCompressor) this.masterCompressor.release.value = val;
  }

  private _setMasterFilterConnected(on: boolean): void {
    if (!this.masterBus || !this.masterFilter) return;
    if (on) {
      if (this.masterFilterDisconnectTimer !== null) {
        globalThis.clearTimeout(this.masterFilterDisconnectTimer);
        this.masterFilterDisconnectTimer = null;
      }
      if (!this.masterFilterConnected) {
        this.masterBus.connect(this.masterFilter);
        this.masterFilterConnected = true;
      }
    } else if (this.masterFilterConnected) {
      try {
        this.masterBus.disconnect(this.masterFilter);
      } catch {
        // Ignore teardown errors.
      }
      this.masterFilterConnected = false;
    }
  }

  setFillFilterCutoff(cutoff: number): void {
    if (!this.masterFilter) return;
    rampParam(this.masterFilter.frequency, cutoff, 0.03);
  }

  setFillFilterQ(q: number): void {
    if (!this.masterFilter) return;
    rampParam(this.masterFilter.Q, q, 0.02);
  }

  applyFillFilter(): void {
    if (!this.masterFilter || !this.masterFilterDry || !this.masterFilterWet) return;
    if (this.masterFilter.type !== this.state.fillFilterMode) {
      this.masterFilter.type = this.state.fillFilterMode;
    }
    rampParam(this.masterFilter.frequency, this.state.fillFilterCutoff, 0.02);
    rampParam(this.masterFilter.Q, this.state.fillFilterQ, 0.02);
    if (this.state.fillFilterOn) {
      this._setMasterFilterConnected(true);
      rampParam(this.masterFilterDry.gain, 0, 0.015);
      rampParam(this.masterFilterWet.gain, 1, 0.015);
    } else {
      rampParam(this.masterFilterDry.gain, 1, 0.015);
      rampParam(this.masterFilterWet.gain, 0, 0.015);
      if (this.masterFilterDisconnectTimer !== null) {
        globalThis.clearTimeout(this.masterFilterDisconnectTimer);
      }
      this.masterFilterDisconnectTimer = globalThis.setTimeout(() => {
        this.masterFilterDisconnectTimer = null;
        if (!this.state.fillFilterOn) {
          this._setMasterFilterConnected(false);
        }
      }, 35);
    }
  }

  private _getFillVerbStageNodes(stage: FillVerbStage): {
    verb: JamBreakzReverbNode | null;
    gain: JamBreakzGainNode | null;
  } {
    switch (stage) {
      case 'small':
        return { verb: this.fillVerbSmall, gain: this.fillVerbSmallGain };
      case 'med':
        return { verb: this.fillVerbMed, gain: this.fillVerbMedGain };
      case 'large':
        return { verb: this.fillVerbLarge, gain: this.fillVerbLargeGain };
    }
  }

  private _setFillVerbOutputsConnected(on: boolean): void {
    if (
      !this.fillVerbSmall ||
      !this.fillVerbMed ||
      !this.fillVerbLarge ||
      !this.fillVerbSmallGain ||
      !this.fillVerbMedGain ||
      !this.fillVerbLargeGain
    ) {
      return;
    }
    if (on && !this.fillVerbOutputsConnected) {
      this.fillVerbSmall.connect(this.fillVerbSmallGain);
      this.fillVerbMed.connect(this.fillVerbMedGain);
      this.fillVerbLarge.connect(this.fillVerbLargeGain);
      this.fillVerbOutputsConnected = true;
    } else if (!on && this.fillVerbOutputsConnected) {
      try {
        this.fillVerbSmall.disconnect?.(this.fillVerbSmallGain);
        this.fillVerbMed.disconnect?.(this.fillVerbMedGain);
        this.fillVerbLarge.disconnect?.(this.fillVerbLargeGain);
      } catch {
        // Ignore teardown errors.
      }
      this.fillVerbOutputsConnected = false;
    }
  }

  private _setFillVerbStageInputConnected(stage: FillVerbStage, on: boolean): void {
    if (!this.masterFilterOut) return;
    const { verb } = this._getFillVerbStageNodes(stage);
    if (!verb) return;
    if (on && !this.fillVerbStageInputConnected[stage]) {
      this.masterFilterOut.connect(verb);
      this.fillVerbStageInputConnected[stage] = true;
    } else if (!on && this.fillVerbStageInputConnected[stage]) {
      try {
        this.masterFilterOut.disconnect(verb);
      } catch {
        // Ignore teardown errors.
      }
      this.fillVerbStageInputConnected[stage] = false;
    }
  }

  private _setFillVerbDelayConnected(on: boolean): void {
    if (!this.fillVerbOut || !this.fillVerbDelay || !this.fillVerbDelayReturn || !this.masterDrive) {
      return;
    }
    if (on) {
      if (this.fillVerbDelayDisconnectTimer !== null) {
        globalThis.clearTimeout(this.fillVerbDelayDisconnectTimer);
        this.fillVerbDelayDisconnectTimer = null;
      }
      if (!this.fillVerbDelayConnected) {
        this.fillVerbOut.connect(this.fillVerbDelay);
        this.fillVerbDelay.connect(this.fillVerbDelayReturn);
        this.fillVerbDelayReturn.connect(this.masterDrive);
        this.fillVerbDelayConnected = true;
      }
    } else if (this.fillVerbDelayConnected) {
      try {
        this.fillVerbOut.disconnect(this.fillVerbDelay);
        this.fillVerbDelay.disconnect?.(this.fillVerbDelayReturn);
        this.fillVerbDelayReturn.disconnect(this.masterDrive);
      } catch {
        // Ignore teardown errors.
      }
      this.fillVerbDelayConnected = false;
    }
  }

  applyFillReverbProgress(p: number, beatsDone: number): void {
    if (this.fillVerbDisconnectTimer !== null) {
      globalThis.clearTimeout(this.fillVerbDisconnectTimer);
      this.fillVerbDisconnectTimer = null;
    }
    this._setFillVerbOutputsConnected(true);

    let effectiveP = p;
    if (beatsDone >= 7 && this.fillVerbDelay && this.fillVerbDelayReturn) {
      const p2 = 0.8 - (p - 0.8);
      if (this.fillVerbDelayPhase === 'idle') {
        this.fillVerbDelayPhase = 'beat7';
        this._setFillVerbDelayConnected(true);
        rampParam(this.fillVerbDelayReturn.gain, 0.5, 0.04);
      }
      if (beatsDone === 8 && this.fillVerbDelayPhase !== 'beat8') {
        this.fillVerbDelayPhase = 'beat8';
        const halfNoteSec = 120 / Math.max(30, this.state.bpm);
        rampParam(this.fillVerbDelayReturn.gain, 0, halfNoteSec);
        if (this.fillVerbDelayDisconnectTimer !== null) {
          globalThis.clearTimeout(this.fillVerbDelayDisconnectTimer);
        }
        this.fillVerbDelayDisconnectTimer = globalThis.setTimeout(() => {
          this.fillVerbDelayDisconnectTimer = null;
          if (!this.state.fillVerbRunning) {
            this._setFillVerbDelayConnected(false);
          }
        }, Math.round(halfNoteSec * 1000) + 60);
      }
      effectiveP = p2;
    }

    if (
      !this.fillVerbWet ||
      !this.fillVerbDry ||
      !this.fillVerbSmallGain ||
      !this.fillVerbMedGain ||
      !this.fillVerbLargeGain
    ) {
      return;
    }
    const gSmall = Math.max(0, 1 - effectiveP * 2.1);
    const gMed = Math.sin(effectiveP * Math.PI);
    const gLarge = Math.pow(Math.max(0, effectiveP), 1.5);
    const wet = (0.18 + 0.82 * effectiveP) * this.state.fillVerbMaxWet;
    const dry = 1.0 - 0.35 * effectiveP * this.state.fillVerbMaxWet;

    this._setFillVerbStageInputConnected('small', gSmall > 0.001);
    this._setFillVerbStageInputConnected('med', gMed > 0.001);
    this._setFillVerbStageInputConnected('large', gLarge > 0.001);

    rampParam(this.fillVerbSmallGain.gain, gSmall, 0.04);
    rampParam(this.fillVerbMedGain.gain, gMed, 0.04);
    rampParam(this.fillVerbLargeGain.gain, gLarge, 0.04);
    rampParam(this.fillVerbWet.gain, wet, 0.04);
    rampParam(this.fillVerbDry.gain, dry, 0.04);
  }

  resetFillReverbAudio(): void {
    this.fillVerbDelayPhase = 'idle';
    if (this.fillVerbDelayReturn) {
      rampParam(this.fillVerbDelayReturn.gain, 0, 0.08);
    }
    if (
      !this.fillVerbWet ||
      !this.fillVerbDry ||
      !this.fillVerbSmallGain ||
      !this.fillVerbMedGain ||
      !this.fillVerbLargeGain
    ) {
      return;
    }
    rampParam(this.fillVerbWet.gain, 0, 0.08);
    rampParam(this.fillVerbDry.gain, 1.0, 0.08);
    rampParam(this.fillVerbSmallGain.gain, 0, 0.08);
    rampParam(this.fillVerbMedGain.gain, 0, 0.08);
    rampParam(this.fillVerbLargeGain.gain, 0, 0.08);

    if (this.fillVerbDisconnectTimer !== null) {
      globalThis.clearTimeout(this.fillVerbDisconnectTimer);
    }
    this.fillVerbDisconnectTimer = globalThis.setTimeout(() => {
      this.fillVerbDisconnectTimer = null;
      if (!this.state.fillVerbRunning) {
        this._setFillVerbStageInputConnected('small', false);
        this._setFillVerbStageInputConnected('med', false);
        this._setFillVerbStageInputConnected('large', false);
        this._setFillVerbOutputsConnected(false);
        this._setFillVerbDelayConnected(false);
      }
    }, 120);
  }

  getWaveform(): ToneAnalyserLike | null {
    return this.masterWaveform;
  }

  private _emitStatus(text: string, ledClass: string): void {
    this.callbacks.onStatusChange?.(text, ledClass);
  }
}
