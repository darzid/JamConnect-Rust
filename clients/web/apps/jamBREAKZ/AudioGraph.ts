import { createMasterAudioTap, type MasterAudioTap } from '../shared/jam-session-bridge.ts';
import {
  SHAPER_SAMPLES,
  VOICE_RECIPES,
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
}

function rampParam(param: JamBreakzParamLike | undefined, target: number, timeSec: number | string): void {
  if (!param) return;
  if (typeof param.rampTo === 'function') {
    param.rampTo(target, timeSec);
  } else {
    param.value = target;
  }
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
  private cachedNoisePools: NoisePoolCache | null = null;
  private pendingShaperRaf = new Map<string, number>();

  // Master & Send Bus Nodes
  private masterBus: JamBreakzGainNode | null = null;
  private masterFilter: JamBreakzFilterNode | null = null;
  private masterFilterDry: JamBreakzGainNode | null = null;
  private masterFilterWet: JamBreakzGainNode | null = null;
  private masterFilterOut: JamBreakzGainNode | null = null;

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

  private masterDrive: JamBreakzWaveShaperNode | null = null;
  private masterCompressor: JamBreakzCompressorNode | null = null;
  private masterLimiter: JamBreakzLimiterNode | null = null;
  private masterTap: MasterAudioTap | null = null;
  private masterWaveform: ToneAnalyserLike | null = null;

  private dubDelay: JamBreakzPingPongDelayNode | null = null;
  private dubDelayReturn: JamBreakzGainNode | null = null;
  private roomReverb: JamBreakzReverbNode | null = null;
  private roomReverbDamp: JamBreakzFilterNode | null = null;
  private roomReverbReturn: JamBreakzGainNode | null = null;

  private contextConfigured = false;
  private fillVerbConnected = false;
  private fillVerbDisconnectTimer = 0;

  constructor(options: AudioGraphOptions) {
    this.state = options.state;
    this.tracks = options.tracks;
    this.callbacks = options.callbacks ?? {};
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
    const samples = SHAPER_SAMPLES;
    const curve = new Float32Array(samples);
    const gain = 1 + driveAmt * 14;
    const quantSteps = crushAmt > 0.02 ? Math.max(3, Math.round(28 - crushAmt * 25)) : 0;
    const denom = samples - 1;

    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / denom - 1;
      let y = Math.tanh(x * gain);
      if (quantSteps > 0) {
        y = Math.round(y * quantSteps) / quantSteps;
      }
      curve[i] = y;
    }
    return curve;
  }

  scheduleShaperCurveUpdate(
    key: string,
    shaperNode: JamBreakzWaveShaperNode | null,
    getDrive: () => number,
    getCrush: () => number,
  ): void {
    if (!shaperNode || this.pendingShaperRaf.has(key)) return;
    const rafId = requestAnimationFrame(() => {
      this.pendingShaperRaf.delete(key);
      shaperNode.curve = this.makeShaperCurve(getDrive(), getCrush());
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

  async captureAnalogVoiceToTrack(
    trackIndex: number,
    params: JamBreakzVoiceParams,
  ): Promise<AudioBuffer | null> {
    await this.ensureReady();
    const tr = this.tracks[trackIndex];
    if (!tr) return null;
    tr.voiceParams = { ...params };
    const buf = await this.renderAnalogVoiceToBuffer(params);
    tr.buffer = buf;
    tr.reversedBuffer = this.createReversedBuffer(buf);
    return buf;
  }

  async bakeTrackBuffer(trackIndex: number): Promise<void> {
    const tr = this.tracks[trackIndex];
    if (!tr || !this.state.audioReady) return;
    const recipe = tr.voiceParams || VOICE_RECIPES[tr.recipe] || VOICE_RECIPES.kick;
    const buf = await this.renderAnalogVoiceToBuffer(recipe);
    tr.buffer = buf;
    tr.reversedBuffer = this.createReversedBuffer(buf);
  }

  async bakeAllTrackBuffers(): Promise<void> {
    this._emitStatus('BAKING KIT...', 'on-amber');
    await Promise.all(
      this.tracks.map(async (tr) => {
        const recipe = tr.voiceParams || VOICE_RECIPES[tr.recipe] || VOICE_RECIPES.kick;
        const buf = await this.renderAnalogVoiceToBuffer(recipe);
        tr.buffer = buf;
        tr.reversedBuffer = this.createReversedBuffer(buf);
      }),
    );
    this._emitStatus('LIVE', 'on-mint');
  }

  // ---------------------------------------------------------------------------
  // Audio Graph Initialization
  // ---------------------------------------------------------------------------

  async ensureReady(): Promise<boolean> {
    if (!this.contextConfigured) {
      this.contextConfigured = true;
      Tone.setContext(
        new Tone.Context({
          latencyHint: 'playback',
          lookAhead: 0.12,
        }),
      );
    }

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
      transport.swing = this.state.swing;
      transport.swingSubdivision = '16n';

      // Extra headroom prevents Bluetooth AAC/SBC inter-sample clipping
      this.masterBus = new Tone.Gain(0.78) as unknown as JamBreakzGainNode;

      // 1) Master Mix Filter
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
      this.masterBus.connect(this.masterFilter);
      this.masterFilter.connect(this.masterFilterWet);
      this.masterFilterWet.connect(this.masterFilterOut);

      // 2) Master 8-Beat Expanding Room Reverb (inputs disconnected until active!)
      this.fillVerbSmall = new ReverbCtor({ decay: 0.45, preDelay: 0.005, wet: 1.0 });
      this.fillVerbMed = new ReverbCtor({ decay: 2.2, preDelay: 0.015, wet: 1.0 });
      this.fillVerbLarge = new ReverbCtor({ decay: 6.5, preDelay: 0.03, wet: 1.0 });

      this.fillVerbSmallGain = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      this.fillVerbMedGain = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      this.fillVerbLargeGain = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      this.fillVerbDry = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;
      this.fillVerbWet = new Tone.Gain(0) as unknown as JamBreakzGainNode;
      this.fillVerbOut = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;
      this.fillVerbDelay = new DelayCtor({ delayTime: '4n', wet: 0 });

      this.masterFilterOut.connect(this.fillVerbDry);
      this.fillVerbDry.connect(this.fillVerbOut);

      this.fillVerbSmall.connect(this.fillVerbSmallGain);
      this.fillVerbSmallGain.connect(this.fillVerbWet);
      this.fillVerbMed.connect(this.fillVerbMedGain);
      this.fillVerbMedGain.connect(this.fillVerbWet);
      this.fillVerbLarge.connect(this.fillVerbLargeGain);
      this.fillVerbLargeGain.connect(this.fillVerbWet);
      this.fillVerbWet.connect(this.fillVerbOut);

      this.fillVerbOut.connect(this.fillVerbDelay);

      // 3) Master Drive (no 2x oversample on mobile), Compression & -2dB Limiter
      this.masterDrive = new Tone.WaveShaper(
        this.makeShaperCurve(this.state.masterPunch * 0.55, 0),
        SHAPER_SAMPLES,
      ) as unknown as JamBreakzWaveShaperNode;
      this.masterDrive.oversample = 'none';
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
      this.fillVerbDelay.chain(this.masterDrive, this.masterCompressor, this.masterLimiter);
      const rawCtx = this.getToneContext().rawContext;
      this.masterTap = createMasterAudioTap(this.masterLimiter, rawCtx);
      this.masterLimiter.connect(this.masterWaveform);

      // Global Send FX
      this.dubDelay = new DelayCtor({
        delayTime: Math.min(1.45, (60 / Math.max(30, this.state.bpm)) * 0.75),
        maxDelay: 1.5,
        feedback: this.state.masterDelayFb,
        wet: 1.0,
      });
      this.dubDelayReturn = new Tone.Gain(0.45) as unknown as JamBreakzGainNode;
      this.dubDelay.connect(this.dubDelayReturn);
      this.dubDelayReturn.connect(this.masterBus);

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

      // Build per-track audio strips with a native GainNode entry point
      this.tracks.forEach((tr) => {
        const nativeInput = rawCtx.createGain();
        const input = new Tone.Gain(1.0) as unknown as JamBreakzGainNode;
        Tone.connect(nativeInput, input);

        const shaper = new Tone.WaveShaper(
          this.makeShaperCurve(tr.drive, tr.crush),
          SHAPER_SAMPLES,
        ) as unknown as JamBreakzWaveShaperNode;
        const vol = new Tone.Gain(tr.volume) as unknown as JamBreakzGainNode;
        const delaySend = new Tone.Gain(tr.delaySend) as unknown as JamBreakzGainNode;
        const reverbSend = new Tone.Gain(tr.reverbSend) as unknown as JamBreakzGainNode;

        input.connect(shaper);
        shaper.connect(vol);
        vol.connect(this.masterBus);

        vol.connect(delaySend);
        delaySend.connect(this.dubDelay);

        vol.connect(reverbSend);
        reverbSend.connect(this.roomReverb);

        tr.audioNodes = { nativeInput, input, shaper, vol, delaySend, reverbSend };
      });

      await Promise.all([
        this.roomReverb.ready,
        this.fillVerbSmall.ready,
        this.fillVerbMed.ready,
        this.fillVerbLarge.ready,
        ...this.tracks.map(async (tr) => {
          const recipe = tr.voiceParams || VOICE_RECIPES[tr.recipe] || VOICE_RECIPES.kick;
          const buf = await this.renderAnalogVoiceToBuffer(recipe);
          tr.buffer = buf;
          tr.reversedBuffer = this.createReversedBuffer(buf);
        }),
      ]);

      this.state.audioReady = true;
      this._emitStatus('LIVE', 'on-mint');
      this.callbacks.onAudioReady?.();
      this.callbacks.onActivity?.();
      return true;
    })();

    return this.initPromise;
  }

  // ---------------------------------------------------------------------------
  // Sample Triggering & Clock-Scheduler Step Handler
  // ---------------------------------------------------------------------------

  triggerTrackSample(trackIndex: number, time: number, opts: TriggerSampleOptions = {}): void {
    const tr = this.tracks[trackIndex];
    if (!tr || !tr.buffer || !tr.audioNodes) return;

    const rawCtx = this.getToneContext().rawContext;
    const t = Math.max(rawCtx.currentTime, time);

    // Closed Hat (T4 / idx 3) chokes Open Hat (T5 / idx 4)
    if (trackIndex === 3 && this.tracks[4]?.activeSource) {
      try {
        this.tracks[4].activeSource.gainNode.gain.cancelScheduledValues(t);
        this.tracks[4].activeSource.gainNode.gain.setTargetAtTime(0.0001, t, 0.006);
        this.tracks[4].activeSource.src.stop(t + 0.03);
      } catch {
        // Ignore teardown errors.
      }
      this.tracks[4].activeSource = null;
    }

    const useReverse = opts.reverse !== undefined ? opts.reverse : tr.reverse;
    const buf = useReverse && tr.reversedBuffer ? tr.reversedBuffer : tr.buffer;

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

    const handle = { src, gainNode: envGain };
    tr.activeSource = handle;
    src.onended = () => {
      if (tr.activeSource === handle) tr.activeSource = null;
      try {
        src.disconnect();
        envGain.disconnect();
      } catch {
        // Ignore teardown errors.
      }
    };

    this.callbacks.onActivity?.();

    if (!opts.fromMidiInput) {
      this.callbacks.onTrackMidiTrigger?.(trackIndex, velocity, t);
    }

    if (this.callbacks.onTrackHit) {
      this.getToneDraw().schedule(() => {
        this.callbacks.onTrackHit?.(trackIndex);
      }, time);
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

    this.tracks.forEach((tr, idx) => {
      const audible = anySolo ? tr.solo : !tr.muted;
      if (!audible) return;

      // Fills Tab: Apply rolls across ALL audible channels
      if (allRollsOn) {
        const count = this.state.allRollRate;
        const subDur = stepDuration / count;
        const baseVel = idx === 0 ? 0.78 : 0.72;
        for (let r = 0; r < count; r++) {
          const vel = count === 1 ? baseVel : baseVel * (0.58 + 0.42 * (r / (count - 1)));
          const pitchLift = count > 1 ? r * 0.4 : 0;
          this.triggerTrackSample(idx, audioTimeSec + r * subDur, {
            velocity: vel,
            pitch: pitchLift,
          });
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
          });
          this.triggerTrackSample(idx, audioTimeSec + stepDuration * 0.5, {
            velocity: 0.62,
            pitch: (trackStepIdx % 4) * 1.5 + 2,
          });
          return;
        }
        if (idx === 2 && trackStepIdx % 2 === 1) {
          this.triggerTrackSample(idx, audioTimeSec, { velocity: 0.72, pitch: -2 });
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
        });
      } else {
        const subDur = stepDuration / ratchet;
        for (let r = 0; r < ratchet; r++) {
          const rampVel = step.velocity * (0.65 + 0.35 * (r / (ratchet - 1)));
          const rampPitch = step.pitch + r * 0.5;
          this.triggerTrackSample(idx, baseTime + r * subDur, {
            velocity: rampVel,
            pitch: rampPitch,
            reverse: stepReverse,
          });
        }
      }
    });

    const selectedTrack = this.tracks[this.state.selectedTrack];
    const activeTrackStep = safeSixteenth % Math.max(1, selectedTrack?.length ?? 16);
    if (this.callbacks.onStep) {
      this.getToneDraw().schedule(() => {
        this.callbacks.onStep?.(activeTrackStep);
      }, audioTimeSec);
    }
  }

  cancelPendingDraw(): void {
    if (!this.state.audioReady) return;
    this.getToneDraw().cancel?.();
  }

  // ---------------------------------------------------------------------------
  // Tempo & Parameter Controls
  // ---------------------------------------------------------------------------

  syncDelayToTempo(bpm: number): void {
    if (!this.dubDelay) return;
    const dottedEighthSec = Math.min(1.45, (60 / Math.max(30, bpm)) * 0.75);
    rampParam(this.dubDelay.delayTime, dottedEighthSec, 0.04);
  }

  setBpm(bpm: number): void {
    this.syncDelayToTempo(bpm);
  }

  setSwing(swing: number): void {
    if (!this.state.audioReady) return;
    this.getToneTransport().swing = swing;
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
    this.tracks.forEach((tr) => {
      if (tr.audioNodes) {
        tr.audioNodes.shaper.curve = this.makeShaperCurve(tr.drive, tr.crush);
        rampParam(tr.audioNodes.vol.gain, tr.volume, 0.03);
        rampParam(tr.audioNodes.delaySend.gain, tr.delaySend, 0.03);
        rampParam(tr.audioNodes.reverbSend.gain, tr.reverbSend, 0.03);
      }
    });

    if (this.dubDelay) rampParam(this.dubDelay.feedback, kit.master.delayFb, 0.03);
    if (this.roomReverbReturn) rampParam(this.roomReverbReturn.gain, kit.master.reverbMix, 0.03);
    if (this.masterDrive) {
      this.masterDrive.curve = this.makeShaperCurve(kit.master.punch * 0.55, 0);
    }
    this.setMasterCompKnee(this.state.masterCompKnee);
    this.setMasterCompRatio(this.state.masterCompRatio);
    this.setMasterCompAttack(this.state.masterCompAttack);
    this.setMasterCompRelease(this.state.masterCompRelease);
  }

  setMasterDelayFb(val: number): void {
    if (this.dubDelay) rampParam(this.dubDelay.feedback, val, 0.02);
  }

  setMasterReverbMix(val: number): void {
    if (this.roomReverbReturn) rampParam(this.roomReverbReturn.gain, val, 0.02);
  }

  setMasterPunch(val: number): void {
    if (this.masterDrive) {
      this.scheduleShaperCurveUpdate(
        'master',
        this.masterDrive,
        () => val * 0.55,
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

  applyFillFilter(): void {
    if (!this.masterFilter || !this.masterFilterDry || !this.masterFilterWet) return;
    this.masterFilter.type = this.state.fillFilterMode;
    rampParam(this.masterFilter.frequency, this.state.fillFilterCutoff, 0.02);
    rampParam(this.masterFilter.Q, this.state.fillFilterQ, 0.02);
    rampParam(this.masterFilterDry.gain, this.state.fillFilterOn ? 0 : 1, 0.015);
    rampParam(this.masterFilterWet.gain, this.state.fillFilterOn ? 1 : 0, 0.015);
  }

  private _setFillVerbConnected(on: boolean): void {
    if (!this.masterFilterOut || !this.fillVerbSmall || !this.fillVerbMed || !this.fillVerbLarge) {
      return;
    }
    if (on && !this.fillVerbConnected) {
      clearTimeout(this.fillVerbDisconnectTimer);
      this.masterFilterOut.connect(this.fillVerbSmall);
      this.masterFilterOut.connect(this.fillVerbMed);
      this.masterFilterOut.connect(this.fillVerbLarge);
      this.fillVerbConnected = true;
    } else if (!on && this.fillVerbConnected) {
      try {
        this.masterFilterOut.disconnect(this.fillVerbSmall);
        this.masterFilterOut.disconnect(this.fillVerbMed);
        this.masterFilterOut.disconnect(this.fillVerbLarge);
      } catch {
        // Ignore teardown errors.
      }
      this.fillVerbConnected = false;
    }
  }

  applyFillReverbProgress(p: number, beatsDone: number): void {
    this._setFillVerbConnected(true);

    let effectiveP = p;
    if (beatsDone >= 7 && this.fillVerbDelay) {
      const p2 = 0.8 - (p - 0.8);
      rampParam(this.fillVerbDelay.wet, 0.5, 0.04);
      if (beatsDone === 8) rampParam(this.fillVerbDelay.wet, 0, '2n');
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

    rampParam(this.fillVerbSmallGain.gain, gSmall, 0.04);
    rampParam(this.fillVerbMedGain.gain, gMed, 0.04);
    rampParam(this.fillVerbLargeGain.gain, gLarge, 0.04);
    rampParam(this.fillVerbWet.gain, wet, 0.04);
    rampParam(this.fillVerbDry.gain, dry, 0.04);
  }

  resetFillReverbAudio(): void {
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

    clearTimeout(this.fillVerbDisconnectTimer);
    this.fillVerbDisconnectTimer = window.setTimeout(() => {
      if (!this.state.fillVerbRunning) this._setFillVerbConnected(false);
    }, 120);
  }

  getWaveform(): ToneAnalyserLike | null {
    return this.masterWaveform;
  }

  private _emitStatus(text: string, ledClass: string): void {
    this.callbacks.onStatusChange?.(text, ledClass);
  }
}
