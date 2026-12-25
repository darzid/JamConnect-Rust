/**
 * Web Audio console mixer engine & VU metering utilities for JamConnect.
 *
 * Designed to be mounted by any application whenever its local user holds the
 * Host-assigned Mixer role (`audioRouting.enabled && audioRouting.mixerPeerId === assignedPeerId`),
 * completely independent of `appType`.
 *
 * Each incoming WebRTC `jam-audio` stream (plus an optional local instrument bus)
 * feeds a dedicated channel strip (`source -> delay -> gain -> analyser -> masterGain -> masterAnalyser -> destination`)
 * with hardware-style fader tapering, Mute/Solo bus logic, Peak Hold LED metering,
 * and Chromium's muted `<audio>` element sink so remote WebRTC tracks pump reliably
 * into `AudioContext.createMediaStreamSource()` (`crbug.com/933677`).
 */

export const VU_SEGMENT_COUNT = 16;
export const PEAK_HOLD_MS = 900;
export const UNITY_FADER_NORM = 0.75;
export const MAX_BOOST_DB = 6;
export const VU_FLOOR_DB = -54;
export const VU_CEIL_DB = 6;
export const MIN_CHANNEL_DELAY_MS = 0;
export const MAX_CHANNEL_DELAY_MS = 500;

export type VuSegmentZone = 'green' | 'amber' | 'red';

export interface VuSegment {
  index: number;
  lit: boolean;
  peakHold: boolean;
  zone: VuSegmentZone;
}

export interface RmsAndPeak {
  rms: number;
  peak: number;
}

export interface AudioParamLike {
  value: number;
  setTargetAtTime?(target: number, startTime: number, timeConstant: number): unknown;
}

export interface AudioNodeLike {
  connect(destination: unknown): unknown;
  disconnect?(destination?: unknown): void;
}

export interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike;
}

export interface DelayNodeLike extends AudioNodeLike {
  delayTime: AudioParamLike;
}

export interface AnalyserNodeLike extends AudioNodeLike {
  fftSize: number;
  readonly frequencyBinCount: number;
  getFloatTimeDomainData?(array: Float32Array<ArrayBuffer>): void;
  getByteFrequencyData?(array: Uint8Array<ArrayBuffer>): void;
}

export interface AudioContextLike {
  readonly currentTime?: number;
  readonly state?: string;
  readonly destination: unknown;
  resume?(): Promise<void> | unknown;
  createGain(): GainNodeLike;
  createDelay?(maxDelayTime?: number): DelayNodeLike;
  createAnalyser(): AnalyserNodeLike;
  createMediaStreamSource(stream: MediaStream): AudioNodeLike;
}

export interface AudioElementLike {
  muted: boolean;
  autoplay: boolean;
  playsInline: boolean;
  srcObject: MediaStream | MediaSource | Blob | null;
  play?(): Promise<void> | unknown;
  pause?(): void;
  remove?(): void;
}

export interface SinkContainerLike {
  hidden: boolean;
  setAttribute?(name: string, value: string): void;
  appendChild?(child: unknown): unknown;
  remove?(): void;
}

export interface DocumentLike {
  body?: { appendChild(node: unknown): unknown } | null;
  createElement?(tagName: string): unknown;
}

export interface MixerChannelMeta {
  label?: string;
  appType?: string;
  peerId?: number | null;
  faderNorm?: number;
  delayMs?: number;
  muted?: boolean;
  solo?: boolean;
}

export interface MixerChannelEntry {
  id: string;
  peerId: number | null;
  label: string;
  appType: string;
  isLocal: boolean;
  faderNorm: number;
  delayMs: number;
  muted: boolean;
  solo: boolean;
  upstreamBus: AudioNodeLike | null;
  sourceNode: AudioNodeLike;
  delayNode: DelayNodeLike | null;
  channelGain: GainNodeLike;
  analyser: AnalyserNodeLike;
  audioElement: AudioElementLike | null;
  rmsNorm: number;
  peakNorm: number;
  peakHoldNorm: number;
  peakHoldUntilMs: number;
  lastSampleMs: number;
}

export interface MixerChannelState {
  id: string;
  peerId: number | null;
  label: string;
  appType: string;
  isLocal: boolean;
  faderNorm: number;
  delayMs: number;
  muted: boolean;
  solo: boolean;
  effectiveGain: number;
  nominalGain: number;
  dbText: string;
  rmsNorm: number;
  peakHoldNorm: number;
}

export interface MixerMasterState {
  faderNorm: number;
  muted: boolean;
  gain: number;
  dbText: string;
  rmsNorm: number;
  peakHoldNorm: number;
}

export interface MixerMeterSnapshot {
  channels: MixerChannelState[];
  master: MixerMasterState;
}

export interface AudioMixerEngineOptions {
  audioContext?: AudioContextLike | null;
  documentRef?: DocumentLike | null;
}

interface MeterState {
  rmsNorm: number;
  peakNorm: number;
  peakHoldNorm: number;
  peakHoldUntilMs: number;
  lastSampleMs: number;
}

interface AudioContextGlobals {
  AudioContext?: new () => AudioContextLike;
  webkitAudioContext?: new () => AudioContextLike;
}

export function clampChannelDelayMs(delayMs: number): number {
  if (!Number.isFinite(delayMs)) {
    return MIN_CHANNEL_DELAY_MS;
  }
  const clamped = Math.max(MIN_CHANNEL_DELAY_MS, Math.min(MAX_CHANNEL_DELAY_MS, delayMs));
  return Math.round(clamped) || 0;
}

export function formatDelayMs(delayMs: number): string {
  return `${clampChannelDelayMs(delayMs)} ms`;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

/**
 * Convert normalized fader travel (`0..1`, default unity at `0.75`, `+6 dB` at `1.0`)
 * to linear Web Audio gain (`0..~1.995`).
 */
export function faderToGain(norm: number): number {
  const n = clamp01(norm);
  if (n <= 0.0001) {
    return 0;
  }
  if (n <= UNITY_FADER_NORM) {
    return (n / UNITY_FADER_NORM) ** 2;
  }
  const boostDb = ((n - UNITY_FADER_NORM) / (1 - UNITY_FADER_NORM)) * MAX_BOOST_DB;
  return 10 ** (boostDb / 20);
}

/**
 * Convert linear gain to decibels (`-Infinity` at silence).
 */
export function gainToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0.0001) {
    return Number.NEGATIVE_INFINITY;
  }
  return 20 * Math.log10(gain);
}

/**
 * Format a decibel value for display beside a mixer fader.
 */
export function formatDb(db: number): string {
  if (!Number.isFinite(db) || db <= -72) {
    return '-∞ dB';
  }
  const rounded = Math.abs(db) < 0.05 ? 0 : db;
  return `${rounded >= 0 ? '+' : ''}${rounded.toFixed(1)} dB`;
}

/**
 * Compute RMS and peak linear magnitude (`0..+inf`) from time-domain PCM samples (`-1..1`).
 */
export function computeRmsAndPeak(samples: ArrayLike<number> | null | undefined): RmsAndPeak {
  if (!samples || samples.length === 0) {
    return { rms: 0, peak: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i];
    const s = Number.isFinite(raw) ? Math.abs(raw) : 0;
    sumSq += s * s;
    if (s > peak) {
      peak = s;
    }
  }
  return {
    rms: Math.sqrt(sumSq / samples.length),
    peak,
  };
}

/**
 * Map a linear signal amplitude to a normalized `0..1` VU meter position.
 */
export function levelToVuNorm(
  level: number,
  floorDb: number = VU_FLOOR_DB,
  ceilDb: number = VU_CEIL_DB,
): number {
  if (!Number.isFinite(level) || level <= 0.00001) {
    return 0;
  }
  const db = 20 * Math.log10(level);
  if (db <= floorDb) {
    return 0;
  }
  if (db >= ceilDb) {
    return 1;
  }
  return (db - floorDb) / (ceilDb - floorDb);
}

/**
 * Compute discrete LED segment states (`0` = quietest bottom, `segmentCount - 1` = clip top).
 */
export function vuSegmentState(
  rmsNorm: number,
  peakNorm: number,
  segmentCount: number = VU_SEGMENT_COUNT,
): VuSegment[] {
  const count = Math.max(1, Math.floor(segmentCount));
  const clampedRms = clamp01(rmsNorm);
  const clampedPeak = clamp01(peakNorm);
  const litCount = clampedRms <= 0 ? 0 : Math.min(count, Math.ceil(clampedRms * count));
  const peakIdx =
    clampedPeak > 0.001
      ? Math.min(count - 1, Math.max(0, Math.floor(clampedPeak * (count - 0.001))))
      : -1;

  const segments: VuSegment[] = new Array(count);
  for (let index = 0; index < count; index += 1) {
    const zone: VuSegmentZone =
      index >= count - 2 ? 'red' : index >= count - 5 ? 'amber' : 'green';
    segments[index] = {
      index,
      lit: index < litCount,
      peakHold: index === peakIdx,
      zone,
    };
  }
  return segments;
}

function setAudioParamSmooth(
  param: AudioParamLike | null | undefined,
  value: number,
  ctx: AudioContextLike | null,
): void {
  if (!param) {
    return;
  }
  if (
    typeof param.setTargetAtTime === 'function' &&
    ctx &&
    typeof ctx.currentTime === 'number' &&
    Number.isFinite(ctx.currentTime)
  ) {
    param.setTargetAtTime(value, ctx.currentTime, 0.012);
  } else {
    param.value = value;
  }
}

export class AudioMixerEngine {
  ctx: AudioContextLike | null;
  documentRef: DocumentLike | null;
  masterGain: GainNodeLike | null;
  masterAnalyser: AnalyserNodeLike | null;
  masterFaderNorm: number;
  masterMuted: boolean;
  masterMeter: MeterState;
  channels: Map<string, MixerChannelEntry>;
  sampleBuffer: Float32Array<ArrayBuffer> | null;
  sinkContainer: SinkContainerLike | null;

  constructor(options: AudioMixerEngineOptions = {}) {
    this.ctx = options.audioContext ?? null;
    this.documentRef =
      options.documentRef ?? (typeof document !== 'undefined' ? document : null);
    this.masterGain = null;
    this.masterAnalyser = null;
    this.masterFaderNorm = UNITY_FADER_NORM;
    this.masterMuted = false;
    this.masterMeter = {
      rmsNorm: 0,
      peakNorm: 0,
      peakHoldNorm: 0,
      peakHoldUntilMs: 0,
      lastSampleMs: 0,
    };
    this.channels = new Map();
    this.sampleBuffer = null;
    this.sinkContainer = null;
  }

  ensureContext(): AudioContextLike | null {
    if (!this.ctx) {
      const globals = globalThis as AudioContextGlobals;
      const AudioCtx = globals.AudioContext ?? globals.webkitAudioContext;
      if (!AudioCtx) {
        return null;
      }
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
      void this.ctx.resume();
    }
    if (!this.masterGain && typeof this.ctx.createGain === 'function') {
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterMuted ? 0 : faderToGain(this.masterFaderNorm);
      this.masterAnalyser = this.ctx.createAnalyser();
      this.masterAnalyser.fftSize = 256;
      this.masterGain.connect(this.masterAnalyser);
      this.masterAnalyser.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  adoptAudioContext(ctx: AudioContextLike | null | undefined): AudioContextLike | null {
    if (!ctx) {
      return null;
    }
    if (!this.ctx) {
      this.ctx = ctx;
    }
    return this.ensureContext();
  }

  attachHiddenAudioSink(stream: MediaStream): AudioElementLike | null {
    if (!this.documentRef || typeof this.documentRef.createElement !== 'function') {
      return null;
    }
    try {
      const audio = this.documentRef.createElement('audio') as AudioElementLike;
      audio.muted = true;
      audio.autoplay = true;
      audio.playsInline = true;
      audio.srcObject = stream;
      if (!this.sinkContainer && this.documentRef.body) {
        const container = this.documentRef.createElement('div') as SinkContainerLike;
        container.hidden = true;
        container.setAttribute?.('data-jam-audio-sinks', 'true');
        this.documentRef.body.appendChild(container);
        this.sinkContainer = container;
      }
      this.sinkContainer?.appendChild?.(audio);
      const playPromise = audio.play?.() as { catch?: (cb: () => void) => unknown } | undefined;
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {});
      }
      return audio;
    } catch {
      return null;
    }
  }

  addRemoteStream(
    peerId: number,
    stream: MediaStream,
    meta: MixerChannelMeta = {},
  ): MixerChannelEntry | null {
    const id = `peer:${peerId}`;
    this.removeChannel(id);
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) {
      return null;
    }

    const audioElement = this.attachHiddenAudioSink(stream);
    const delayMs = clampChannelDelayMs(meta.delayMs ?? 0);
    const sourceNode = ctx.createMediaStreamSource(stream);
    const delayNode =
      typeof ctx.createDelay === 'function' ? ctx.createDelay(MAX_CHANNEL_DELAY_MS / 1000) : null;
    const channelGain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;

    if (delayNode) {
      delayNode.delayTime.value = delayMs / 1000;
      sourceNode.connect(delayNode);
      delayNode.connect(channelGain);
    } else {
      sourceNode.connect(channelGain);
    }
    channelGain.connect(analyser);
    analyser.connect(this.masterGain);

    const entry: MixerChannelEntry = {
      id,
      peerId,
      label: meta.label || `Peer #${peerId}`,
      appType: meta.appType || 'audio',
      isLocal: false,
      faderNorm:
        typeof meta.faderNorm === 'number' && Number.isFinite(meta.faderNorm)
          ? clamp01(meta.faderNorm)
          : UNITY_FADER_NORM,
      delayMs,
      muted: Boolean(meta.muted),
      solo: Boolean(meta.solo),
      upstreamBus: null,
      sourceNode,
      delayNode,
      channelGain,
      analyser,
      audioElement,
      rmsNorm: 0,
      peakNorm: 0,
      peakHoldNorm: 0,
      peakHoldUntilMs: 0,
      lastSampleMs: 0,
    };

    this.channels.set(id, entry);
    this.recomputeChannelGains();
    return entry;
  }

  removeRemoteStream(peerId: number): boolean {
    return this.removeChannel(`peer:${peerId}`);
  }

  setLocalSource(
    upstreamBus: AudioNodeLike | null | undefined,
    meta: MixerChannelMeta = {},
  ): MixerChannelEntry | null {
    if (!upstreamBus) {
      return null;
    }
    const existing = this.channels.get('local');
    if (existing && existing.upstreamBus === upstreamBus) {
      this.updateChannelMeta('local', meta);
      return existing;
    }
    this.removeChannel('local');
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) {
      return null;
    }

    const delayMs = clampChannelDelayMs(meta.delayMs ?? 0);
    const sourceNode = ctx.createGain();
    sourceNode.gain.value = 1;
    const delayNode =
      typeof ctx.createDelay === 'function' ? ctx.createDelay(MAX_CHANNEL_DELAY_MS / 1000) : null;
    const channelGain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;

    upstreamBus.connect(sourceNode);
    if (delayNode) {
      delayNode.delayTime.value = delayMs / 1000;
      sourceNode.connect(delayNode);
      delayNode.connect(channelGain);
    } else {
      sourceNode.connect(channelGain);
    }
    channelGain.connect(analyser);
    analyser.connect(this.masterGain);

    const entry: MixerChannelEntry = {
      id: 'local',
      peerId: meta.peerId ?? null,
      label: meta.label || 'Local Synth',
      appType: meta.appType || 'local',
      isLocal: true,
      faderNorm:
        typeof meta.faderNorm === 'number' && Number.isFinite(meta.faderNorm)
          ? clamp01(meta.faderNorm)
          : UNITY_FADER_NORM,
      delayMs,
      muted: Boolean(meta.muted),
      solo: Boolean(meta.solo),
      upstreamBus,
      sourceNode,
      delayNode,
      channelGain,
      analyser,
      audioElement: null,
      rmsNorm: 0,
      peakNorm: 0,
      peakHoldNorm: 0,
      peakHoldUntilMs: 0,
      lastSampleMs: 0,
    };

    this.channels.set('local', entry);
    this.recomputeChannelGains();
    return entry;
  }

  removeLocalSource(): boolean {
    return this.removeChannel('local');
  }

  removeChannel(id: string): boolean {
    const entry = this.channels.get(id);
    if (!entry) {
      return false;
    }
    this.channels.delete(id);
    try {
      if (entry.upstreamBus && entry.sourceNode) {
        entry.upstreamBus.disconnect?.(entry.sourceNode);
      } else {
        entry.sourceNode?.disconnect?.();
      }
      entry.delayNode?.disconnect?.();
      entry.channelGain?.disconnect?.();
      entry.analyser?.disconnect?.();
    } catch {
      // Ignore already-disconnected graph edges.
    }
    if (entry.audioElement) {
      try {
        entry.audioElement.pause?.();
        entry.audioElement.srcObject = null;
        entry.audioElement.remove?.();
      } catch {
        // Ignore DOM cleanup failures.
      }
    }
    this.recomputeChannelGains();
    return true;
  }

  updateChannelMeta(id: string, meta: MixerChannelMeta = {}): boolean {
    const entry = this.channels.get(id);
    if (!entry) {
      return false;
    }
    if (typeof meta.label === 'string' && meta.label.trim()) {
      entry.label = meta.label;
    }
    if (typeof meta.appType === 'string' && meta.appType.trim()) {
      entry.appType = meta.appType;
    }
    if (meta.peerId !== undefined) {
      entry.peerId = meta.peerId;
    }
    return true;
  }

  setChannelFader(id: string, norm: number): void {
    const entry = this.channels.get(id);
    if (!entry) {
      return;
    }
    entry.faderNorm = clamp01(norm);
    this.recomputeChannelGains();
  }

  setChannelDelayMs(id: string, delayMs: number): number {
    const entry = this.channels.get(id);
    if (!entry) {
      return MIN_CHANNEL_DELAY_MS;
    }
    const clamped = clampChannelDelayMs(delayMs);
    entry.delayMs = clamped;
    setAudioParamSmooth(entry.delayNode?.delayTime, clamped / 1000, this.ctx);
    return clamped;
  }

  setChannelMute(id: string, muted: boolean): void {
    const entry = this.channels.get(id);
    if (!entry) {
      return;
    }
    entry.muted = Boolean(muted);
    this.recomputeChannelGains();
  }

  setChannelSolo(id: string, solo: boolean): void {
    const entry = this.channels.get(id);
    if (!entry) {
      return;
    }
    entry.solo = Boolean(solo);
    this.recomputeChannelGains();
  }

  setMasterFader(norm: number): void {
    this.masterFaderNorm = clamp01(norm);
    const gain = this.masterMuted ? 0 : faderToGain(this.masterFaderNorm);
    setAudioParamSmooth(this.masterGain?.gain, gain, this.ctx);
  }

  setMasterMute(muted: boolean): void {
    this.masterMuted = Boolean(muted);
    const gain = this.masterMuted ? 0 : faderToGain(this.masterFaderNorm);
    setAudioParamSmooth(this.masterGain?.gain, gain, this.ctx);
  }

  hasAnySolo(): boolean {
    for (const ch of this.channels.values()) {
      if (ch.solo) {
        return true;
      }
    }
    return false;
  }

  effectiveChannelGain(entry: MixerChannelEntry, anySolo: boolean = this.hasAnySolo()): number {
    const active = !entry.muted && (!anySolo || entry.solo);
    return active ? faderToGain(entry.faderNorm) : 0;
  }

  recomputeChannelGains(): void {
    const anySolo = this.hasAnySolo();
    for (const entry of this.channels.values()) {
      const gain = this.effectiveChannelGain(entry, anySolo);
      setAudioParamSmooth(entry.channelGain?.gain, gain, this.ctx);
    }
  }

  getChannelStates(): MixerChannelState[] {
    const anySolo = this.hasAnySolo();
    const list: MixerChannelState[] = [];
    for (const entry of this.channels.values()) {
      const effectiveGain = this.effectiveChannelGain(entry, anySolo);
      const nominalGain = faderToGain(entry.faderNorm);
      list.push({
        id: entry.id,
        peerId: entry.peerId,
        label: entry.label,
        appType: entry.appType,
        isLocal: entry.isLocal,
        faderNorm: entry.faderNorm,
        delayMs: entry.delayMs,
        muted: entry.muted,
        solo: entry.solo,
        effectiveGain,
        nominalGain,
        dbText: entry.muted
          ? 'MUTE'
          : anySolo && !entry.solo
            ? 'DIM'
            : formatDb(gainToDb(nominalGain)),
        rmsNorm: entry.rmsNorm,
        peakHoldNorm: entry.peakHoldNorm,
      });
    }
    list.sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return (a.peerId ?? 0) - (b.peerId ?? 0);
    });
    return list;
  }

  getMasterState(): MixerMasterState {
    const nominalGain = faderToGain(this.masterFaderNorm);
    const effectiveGain = this.masterMuted ? 0 : nominalGain;
    return {
      faderNorm: this.masterFaderNorm,
      muted: this.masterMuted,
      gain: effectiveGain,
      dbText: this.masterMuted ? 'MUTE' : formatDb(gainToDb(nominalGain)),
      rmsNorm: this.masterMeter.rmsNorm,
      peakHoldNorm: this.masterMeter.peakHoldNorm,
    };
  }

  updateMeterState(
    meter: MeterState,
    analyser: AnalyserNodeLike | null | undefined,
    nowMs: number,
  ): void {
    if (!analyser || typeof analyser.getFloatTimeDomainData !== 'function') {
      return;
    }
    const len = analyser.fftSize || 256;
    if (!this.sampleBuffer || this.sampleBuffer.length !== len) {
      this.sampleBuffer = new Float32Array(len);
    }
    analyser.getFloatTimeDomainData(this.sampleBuffer);
    const { rms, peak } = computeRmsAndPeak(this.sampleBuffer);
    const rmsNorm = levelToVuNorm(rms);
    const peakNorm = levelToVuNorm(peak);

    const dtSec =
      meter.lastSampleMs > 0 && nowMs >= meter.lastSampleMs
        ? Math.min(0.25, (nowMs - meter.lastSampleMs) / 1000)
        : 1 / 60;
    meter.lastSampleMs = nowMs;

    meter.rmsNorm =
      rmsNorm >= meter.rmsNorm ? rmsNorm : Math.max(rmsNorm, meter.rmsNorm - dtSec * 2.2);
    meter.peakNorm = peakNorm;

    if (peakNorm >= meter.peakHoldNorm || nowMs >= meter.peakHoldUntilMs + 1200) {
      meter.peakHoldNorm = peakNorm;
      meter.peakHoldUntilMs = nowMs + PEAK_HOLD_MS;
    } else if (nowMs > meter.peakHoldUntilMs) {
      meter.peakHoldNorm = Math.max(peakNorm, meter.peakHoldNorm - dtSec * 0.9);
    }
  }

  sampleMeters(nowMs: number = performance.now()): MixerMeterSnapshot {
    for (const entry of this.channels.values()) {
      this.updateMeterState(entry, entry.analyser, nowMs);
    }
    this.updateMeterState(this.masterMeter, this.masterAnalyser, nowMs);
    return {
      channels: this.getChannelStates(),
      master: this.getMasterState(),
    };
  }

  sampleMasterSpectrum(): Uint8Array<ArrayBuffer> | null {
    if (!this.masterAnalyser || typeof this.masterAnalyser.getByteFrequencyData !== 'function') {
      return null;
    }
    const bins = new Uint8Array(this.masterAnalyser.frequencyBinCount);
    this.masterAnalyser.getByteFrequencyData(bins);
    return bins;
  }

  destroy(): void {
    for (const id of Array.from(this.channels.keys())) {
      this.removeChannel(id);
    }
    try {
      this.masterGain?.disconnect?.();
      this.masterAnalyser?.disconnect?.();
    } catch {
      // Ignore cleanup failures.
    }
    this.masterGain = null;
    this.masterAnalyser = null;
    if (this.sinkContainer) {
      this.sinkContainer.remove?.();
      this.sinkContainer = null;
    }
  }
}
