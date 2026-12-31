/**
 * Shared live Web Audio -> 16-bit stereo PCM WAV recorder for JamConnect demo apps.
 *
 * Supports two recording workflows:
 * 1. **Arm before Play:** Clicking Record while stopped enters `'armed'`; capture
 *    starts sample-accurately as soon as playback starts.
 * 2. **Bar-quantized Record while Playing:** Clicking Record during playback enters
 *    `'waiting'` and starts sample-accurate capture at the start of the next bar
 *    (next Step 1 / `stepIdx === 0`), catching an already-scheduled lookahead bar
 *    start when there is still enough lead time.
 *
 * Audio is captured live from the active Web Audio master bus (using an inline
 * `AudioWorkletProcessor` with automatic `ScriptProcessorNode` fallback for
 * non-secure HTTP LAN contexts), so real-time knob tweaks and live performance
 * controls are captured faithfully.
 */

export type RecorderState = 'idle' | 'armed' | 'waiting' | 'recording';

export interface PcmCaptureChunk {
  left: Float32Array;
  right: Float32Array;
}

export interface RecordedWavResult {
  blob: Blob;
  filename: string;
  durationSec: number;
  sampleRate: number;
  frameCount: number;
}

export interface PcmCaptureBackend {
  readonly sampleRate: number;
  start(startTimeSec: number | null): void;
  stop(): Promise<PcmCaptureChunk[]>;
  cancel(): void;
  dispose(): void;
}

export interface AudioTapSource {
  ctx: AudioContext;
  sourceNode: AudioNode;
}

export type RecorderStateListener = (state: RecorderState, elapsedSec: number) => void;

export interface LiveWavRecorderOptions {
  appName: string;
  ensureAudioReady: () => Promise<void> | void;
  getAudioSource: () => AudioTapSource | null;
  isPlaying: () => boolean;
  getBpm: () => number;
  /** Current raw AudioContext time in seconds (defaults to `getAudioSource()?.ctx.currentTime ?? 0`). */
  getCurrentAudioTimeSec?: () => number;
  /** Optional wall-clock milliseconds source for timers and testing. */
  getNowMs?: () => number;
  /** Optional UI scheduler synced to Web Audio time (defaults to `Tone.Draw.schedule` / `setTimeout`). */
  scheduleUiAt?: (audioTimeSec: number, callback: () => void) => () => void;
  /** Optional capture backend factory (defaults to `createWebAudioCaptureBackend`). */
  createCaptureBackend?: (ctx: AudioContext, sourceNode: AudioNode) => Promise<PcmCaptureBackend>;
  /** Optional download hook (defaults to `triggerWavDownload`). */
  downloadWav?: (blob: Blob, filename: string) => void;
  /** Optional callback fired whenever a WAV recording finishes and is saved. */
  onSaved?: (result: RecordedWavResult) => void;
  /** Optional callback fired if recording initialization or saving fails. */
  onError?: (error: Error) => void;
  doc?: Document;
}

const WORKLET_PROCESSOR_NAME = 'jamconnect-wav-recorder-processor';
const WORKLET_CHUNK_FRAMES = 4096;
const LOOKAHEAD_CATCHUP_MARGIN_SEC = 0.015;
const STOP_FLUSH_TIMEOUT_MS = 1000;
const TIMER_INTERVAL_MS = 250;

const registeredWorkletContexts = new WeakSet<AudioContext>();
const workletRegistrationPromises = new WeakMap<AudioContext, Promise<void>>();

const WORKLET_PROCESSOR_SOURCE = `
class JamConnectWavRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunkSize = ${WORKLET_CHUNK_FRAMES};
    this._left = new Float32Array(this._chunkSize);
    this._right = new Float32Array(this._chunkSize);
    this._offset = 0;
    this._state = 'idle';
    this._startTimeSec = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'start') {
        this._offset = 0;
        if (typeof msg.startTimeSec === 'number' && Number.isFinite(msg.startTimeSec)) {
          this._startTimeSec = msg.startTimeSec;
          this._state = 'scheduled';
        } else {
          this._state = 'recording';
        }
      } else if (msg.type === 'stop') {
        if (this._offset > 0) {
          const left = this._left.slice(0, this._offset);
          const right = this._right.slice(0, this._offset);
          this._offset = 0;
          this.port.postMessage({ type: 'chunk', left, right }, [left.buffer, right.buffer]);
        }
        this._state = 'idle';
        this.port.postMessage({ type: 'stopped' });
      } else if (msg.type === 'cancel') {
        this._offset = 0;
        this._state = 'idle';
      }
    };
  }

  process(inputs) {
    if (this._state === 'idle') return true;
    const input = inputs[0];
    const ch0 = input && input.length > 0 ? input[0] : null;
    const ch1 = input && input.length > 1 ? input[1] : ch0;
    const blockLen = ch0 ? ch0.length : 128;

    let startIdx = 0;
    if (this._state === 'scheduled') {
      const blockStart = currentTime;
      const blockEnd = blockStart + blockLen / sampleRate;
      if (blockEnd <= this._startTimeSec) {
        return true;
      }
      startIdx = Math.max(
        0,
        Math.min(blockLen, Math.round((this._startTimeSec - blockStart) * sampleRate)),
      );
      this._state = 'recording';
    }

    for (let i = startIdx; i < blockLen; i++) {
      this._left[this._offset] = ch0 ? ch0[i] : 0;
      this._right[this._offset] = ch1 ? ch1[i] : 0;
      this._offset += 1;
      if (this._offset >= this._chunkSize) {
        const left = this._left;
        const right = this._right;
        this._left = new Float32Array(this._chunkSize);
        this._right = new Float32Array(this._chunkSize);
        this._offset = 0;
        this.port.postMessage({ type: 'chunk', left, right }, [left.buffer, right.buffer]);
      }
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  try {
    registerProcessor('${WORKLET_PROCESSOR_NAME}', JamConnectWavRecorderProcessor);
  } catch (_err) {
    // Already registered on this AudioContext.
  }
}
`;

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Encodes stereo Float32 PCM chunks into a standard 16-bit little-endian stereo WAV ArrayBuffer.
 */
export function encodePcmToWav(
  leftChunks: readonly Float32Array[],
  rightChunks: readonly Float32Array[],
  sampleRate: number,
): ArrayBuffer {
  const safeSampleRate =
    Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 44100;
  const numChannels = 2;
  const bytesPerSample = 2;

  let totalFrames = 0;
  for (let i = 0; i < leftChunks.length; i += 1) {
    totalFrames += leftChunks[i].length;
  }

  const dataByteLength = totalFrames * numChannels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, safeSampleRate, true);
  view.setUint32(28, safeSampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let byteOffset = 44;
  for (let c = 0; c < leftChunks.length; c += 1) {
    const left = leftChunks[c];
    const right = rightChunks[c] ?? left;
    const len = left.length;
    for (let i = 0; i < len; i += 1) {
      const rawL = left[i];
      const rawR = i < right.length ? right[i] : rawL;
      const clampedL = Number.isFinite(rawL) ? Math.max(-1, Math.min(1, rawL)) : 0;
      const clampedR = Number.isFinite(rawR) ? Math.max(-1, Math.min(1, rawR)) : 0;
      const intL = clampedL < 0 ? Math.round(clampedL * 0x8000) : Math.round(clampedL * 0x7fff);
      const intR = clampedR < 0 ? Math.round(clampedR * 0x8000) : Math.round(clampedR * 0x7fff);
      view.setInt16(byteOffset, intL, true);
      view.setInt16(byteOffset + 2, intR, true);
      byteOffset += 4;
    }
  }

  return buffer;
}

/**
 * Encodes stereo Float32 PCM chunks into a downloadable `audio/wav` Blob.
 */
export function encodePcmToWavBlob(
  leftChunks: readonly Float32Array[],
  rightChunks: readonly Float32Array[],
  sampleRate: number,
): Blob {
  return new Blob([encodePcmToWav(leftChunks, rightChunks, sampleRate)], { type: 'audio/wav' });
}

/**
 * Builds a clean, filesystem-safe recording filename such as
 * `jam303-124bpm-20261231-201500.wav`.
 */
export function buildRecordingFilename(appName: string, bpm: number, date = new Date()): string {
  const slug =
    appName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'jamconnect';
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? Math.round(bpm) : 120;
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return `${slug}-${safeBpm}bpm-${stamp}.wav`;
}

/**
 * Formats an elapsed duration in seconds as `MM:SS`.
 */
export function formatRecordingDuration(seconds: number): string {
  const totalSec = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Triggers a browser download for a WAV Blob and revokes the object URL cleanly.
 */
export function triggerWavDownload(blob: Blob, filename: string, doc?: Document): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null);
  if (!targetDoc || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return;
  }
  const url = URL.createObjectURL(blob);
  const anchor = targetDoc.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  targetDoc.body?.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore cleanup errors.
    }
  }, 5000);
}

async function ensureWorkletModuleLoaded(ctx: AudioContext): Promise<void> {
  if (registeredWorkletContexts.has(ctx)) return;
  let pending = workletRegistrationPromises.get(ctx);
  if (!pending) {
    pending = (async () => {
      const blob = new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      try {
        await ctx.audioWorklet.addModule(url);
        registeredWorkletContexts.add(ctx);
      } finally {
        URL.revokeObjectURL(url);
      }
    })();
    workletRegistrationPromises.set(ctx, pending);
  }
  try {
    await pending;
  } catch (err) {
    workletRegistrationPromises.delete(ctx);
    throw err;
  }
}

async function createAudioWorkletBackend(
  ctx: AudioContext,
  sourceNode: AudioNode,
): Promise<PcmCaptureBackend> {
  await ensureWorkletModuleLoaded(ctx);

  const workletNode = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
  });
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;

  sourceNode.connect(workletNode);
  workletNode.connect(silentGain);
  silentGain.connect(ctx.destination);

  let chunks: PcmCaptureChunk[] = [];
  let pendingStopResolve: ((chunks: PcmCaptureChunk[]) => void) | null = null;
  let pendingStopTimer: ReturnType<typeof setTimeout> | null = null;

  const resolveStop = (): void => {
    if (pendingStopTimer !== null) {
      clearTimeout(pendingStopTimer);
      pendingStopTimer = null;
    }
    if (pendingStopResolve) {
      const resolve = pendingStopResolve;
      pendingStopResolve = null;
      const result = chunks;
      chunks = [];
      resolve(result);
    }
  };

  workletNode.port.onmessage = (event: MessageEvent) => {
    const msg = event.data as {
      type?: string;
      left?: Float32Array;
      right?: Float32Array;
    } | null;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'chunk' && msg.left && msg.right) {
      chunks.push({ left: msg.left, right: msg.right });
    } else if (msg.type === 'stopped') {
      resolveStop();
    }
  };

  return {
    sampleRate: ctx.sampleRate,
    start(startTimeSec: number | null): void {
      chunks = [];
      workletNode.port.postMessage({ type: 'start', startTimeSec });
    },
    stop(): Promise<PcmCaptureChunk[]> {
      return new Promise<PcmCaptureChunk[]>((resolve) => {
        pendingStopResolve = resolve;
        pendingStopTimer = setTimeout(() => {
          resolveStop();
        }, STOP_FLUSH_TIMEOUT_MS);
        workletNode.port.postMessage({ type: 'stop' });
      });
    },
    cancel(): void {
      workletNode.port.postMessage({ type: 'cancel' });
      chunks = [];
      resolveStop();
    },
    dispose(): void {
      workletNode.port.postMessage({ type: 'cancel' });
      workletNode.port.onmessage = null;
      chunks = [];
      resolveStop();
      try {
        sourceNode.disconnect(workletNode);
      } catch {
        // Ignore teardown errors.
      }
      try {
        workletNode.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      try {
        silentGain.disconnect();
      } catch {
        // Ignore teardown errors.
      }
    },
  };
}

function createScriptProcessorBackend(
  ctx: AudioContext,
  sourceNode: AudioNode,
): PcmCaptureBackend {
  const processor = ctx.createScriptProcessor(WORKLET_CHUNK_FRAMES, 2, 2);
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;

  sourceNode.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(ctx.destination);

  let mode: 'idle' | 'scheduled' | 'recording' = 'idle';
  let scheduledStartSec = 0;
  let chunks: PcmCaptureChunk[] = [];

  processor.onaudioprocess = (event: AudioProcessingEvent) => {
    if (mode === 'idle') return;
    const input = event.inputBuffer;
    const ch0 = input.getChannelData(0);
    const ch1 = input.numberOfChannels > 1 ? input.getChannelData(1) : ch0;
    const blockLen = ch0.length;

    let startIdx = 0;
    if (mode === 'scheduled') {
      const blockEnd = ctx.currentTime;
      const blockStart = blockEnd - blockLen / ctx.sampleRate;
      if (blockEnd <= scheduledStartSec) {
        return;
      }
      startIdx = Math.max(
        0,
        Math.min(blockLen, Math.round((scheduledStartSec - blockStart) * ctx.sampleRate)),
      );
      mode = 'recording';
    }

    if (startIdx < blockLen) {
      chunks.push({
        left: ch0.slice(startIdx),
        right: ch1.slice(startIdx),
      });
    }
  };

  return {
    sampleRate: ctx.sampleRate,
    start(startTimeSec: number | null): void {
      chunks = [];
      if (typeof startTimeSec === 'number' && Number.isFinite(startTimeSec)) {
        scheduledStartSec = startTimeSec;
        mode = 'scheduled';
      } else {
        mode = 'recording';
      }
    },
    async stop(): Promise<PcmCaptureChunk[]> {
      mode = 'idle';
      const result = chunks;
      chunks = [];
      return result;
    },
    cancel(): void {
      mode = 'idle';
      chunks = [];
    },
    dispose(): void {
      mode = 'idle';
      processor.onaudioprocess = null;
      chunks = [];
      try {
        sourceNode.disconnect(processor);
      } catch {
        // Ignore teardown errors.
      }
      try {
        processor.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      try {
        silentGain.disconnect();
      } catch {
        // Ignore teardown errors.
      }
    },
  };
}

/**
 * Creates a live PCM capture backend attached to `sourceNode`, preferring
 * `AudioWorkletNode` and falling back cleanly to `ScriptProcessorNode` in
 * non-secure contexts (e.g., plain HTTP LAN sessions).
 */
export async function createWebAudioCaptureBackend(
  ctx: AudioContext,
  sourceNode: AudioNode,
): Promise<PcmCaptureBackend> {
  if (
    typeof AudioWorkletNode !== 'undefined' &&
    ctx.audioWorklet &&
    typeof ctx.audioWorklet.addModule === 'function'
  ) {
    try {
      return await createAudioWorkletBackend(ctx, sourceNode);
    } catch {
      // Fall through to ScriptProcessorNode fallback.
    }
  }
  if (typeof ctx.createScriptProcessor === 'function') {
    return createScriptProcessorBackend(ctx, sourceNode);
  }
  throw new Error('Live audio recording is not supported in this browser audio context.');
}

/**
 * Shared live WAV recording controller for all JamConnect demo apps.
 */
export class LiveWavRecorder {
  private readonly _opts: LiveWavRecorderOptions;
  private readonly _listeners = new Set<RecorderStateListener>();
  private readonly _buttonCleanups: Array<() => void> = [];

  private _state: RecorderState = 'idle';
  private _backend: PcmCaptureBackend | null = null;
  private _backendPromise: Promise<PcmCaptureBackend | null> | null = null;
  private _backendCtx: AudioContext | null = null;
  private _backendSource: AudioNode | null = null;

  private _pendingArmStart = false;
  private _captureActive = false;
  private _scheduledStartSec: number | null = null;
  private _pendingBackendStartSec: number | null | undefined = undefined;
  private _lastBarStartTimeSec = -Infinity;
  private _recordingStartAudioSec = 0;
  private _recordingStartPerfMs = 0;
  private _stopping = false;
  private _disposed = false;

  private _cancelScheduledUi: (() => void) | null = null;
  private _timerId: ReturnType<typeof setInterval> | null = null;

  constructor(options: LiveWavRecorderOptions) {
    this._opts = options;
  }

  get state(): RecorderState {
    return this._state;
  }

  get isArmed(): boolean {
    return this._state === 'armed';
  }

  get isWaiting(): boolean {
    return this._state === 'waiting';
  }

  get isRecording(): boolean {
    return this._state === 'recording';
  }

  private _nowMs(): number {
    if (this._opts.getNowMs) return this._opts.getNowMs();
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  private _currentAudioTimeSec(): number {
    if (this._opts.getCurrentAudioTimeSec) {
      return this._opts.getCurrentAudioTimeSec();
    }
    const src = this._opts.getAudioSource();
    if (src?.ctx && Number.isFinite(src.ctx.currentTime)) {
      return src.ctx.currentTime;
    }
    return 0;
  }

  private _computeElapsedSec(): number {
    if (this._state !== 'recording') return 0;
    const audioNow = this._currentAudioTimeSec();
    if (this._recordingStartAudioSec > 0 && audioNow >= this._recordingStartAudioSec) {
      return Math.max(0, audioNow - this._recordingStartAudioSec);
    }
    return Math.max(0, (this._nowMs() - this._recordingStartPerfMs) / 1000);
  }

  subscribe(listener: RecorderStateListener): () => void {
    this._listeners.add(listener);
    listener(this._state, this._computeElapsedSec());
    return () => {
      this._listeners.delete(listener);
    };
  }

  private _emit(): void {
    const elapsed = this._computeElapsedSec();
    for (const listener of this._listeners) {
      listener(this._state, elapsed);
    }
  }

  private _setState(next: RecorderState): void {
    if (this._state === next) return;
    this._state = next;
    if (next === 'recording') {
      this._startElapsedTimer();
    } else {
      this._stopElapsedTimer();
    }
    this._emit();
  }

  private _startElapsedTimer(): void {
    this._stopElapsedTimer();
    this._timerId = setInterval(() => {
      if (this._state === 'recording') {
        this._emit();
      }
    }, TIMER_INTERVAL_MS);
  }

  private _stopElapsedTimer(): void {
    if (this._timerId !== null) {
      clearInterval(this._timerId);
      this._timerId = null;
    }
  }

  private _clearScheduledUi(): void {
    if (this._cancelScheduledUi) {
      this._cancelScheduledUi();
      this._cancelScheduledUi = null;
    }
  }

  private _scheduleUiAt(audioTimeSec: number, callback: () => void): void {
    this._clearScheduledUi();
    if (this._opts.scheduleUiAt) {
      this._cancelScheduledUi = this._opts.scheduleUiAt(audioTimeSec, callback);
      return;
    }
    const nowSec = this._currentAudioTimeSec();
    const delaySec = audioTimeSec - nowSec;
    if (!Number.isFinite(delaySec) || delaySec <= 0.005) {
      callback();
      return;
    }
    let cancelled = false;
    if (typeof Tone !== 'undefined' && Tone.Draw?.schedule) {
      Tone.Draw.schedule(() => {
        if (!cancelled) callback();
      }, audioTimeSec);
      this._cancelScheduledUi = () => {
        cancelled = true;
      };
      return;
    }
    const handle = setTimeout(() => {
      if (!cancelled) callback();
    }, Math.max(0, Math.round(delaySec * 1000)));
    this._cancelScheduledUi = () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }

  /**
   * Ensures the Web Audio engine and PCM capture backend are initialized and connected.
   * Safe to call repeatedly; concurrent calls share the same initialization promise.
   */
  async ensureReady(): Promise<boolean> {
    if (this._disposed) return false;

    const currentSource = this._opts.getAudioSource();
    if (
      this._backend &&
      currentSource &&
      this._backendCtx === currentSource.ctx &&
      this._backendSource === currentSource.sourceNode
    ) {
      return true;
    }

    if (this._backendPromise) {
      const existing = await this._backendPromise;
      return existing !== null;
    }

    const factory = this._opts.createCaptureBackend ?? createWebAudioCaptureBackend;
    let initTask: Promise<PcmCaptureBackend | null> | null = null;
    initTask = (async (): Promise<PcmCaptureBackend | null> => {
      try {
        await this._opts.ensureAudioReady();
        if (this._disposed) return null;
        const src = this._opts.getAudioSource();
        if (!src) return null;

        if (this._backend && (this._backendCtx !== src.ctx || this._backendSource !== src.sourceNode)) {
          this._backend.dispose();
          this._backend = null;
        }

        const backend = await factory(src.ctx, src.sourceNode);
        if (this._disposed) {
          backend.dispose();
          return null;
        }
        this._backend = backend;
        this._backendCtx = src.ctx;
        this._backendSource = src.sourceNode;

        // Flush any start command that arrived while the worklet module was loading.
        if (this._captureActive && this._pendingBackendStartSec !== undefined) {
          const startAt = this._pendingBackendStartSec;
          this._pendingBackendStartSec = undefined;
          backend.start(startAt);
        }
        return backend;
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this._opts.onError?.(error);
        return null;
      } finally {
        if (this._backendPromise === initTask) {
          this._backendPromise = null;
        }
      }
    })();

    this._backendPromise = initTask;
    const result = await initTask;
    return result !== null;
  }

  private _hasCaptureStartedInAudioTime(): boolean {
    if (!this._captureActive) return false;
    if (this._state === 'recording') return true;
    if (this._scheduledStartSec === null) return true;
    return this._currentAudioTimeSec() >= this._scheduledStartSec;
  }

  /**
   * Toggle recording from the Record UI button:
   * - Stopped & idle -> arm (`'armed'`)
   * - Stopped & armed -> disarm (`'idle'`)
   * - Playing & idle -> queue for next bar (`'waiting'`, catching an upcoming lookahead Step 1 if still ahead)
   * - Playing & waiting -> cancel queued recording (`'idle'`)
   * - Recording -> stop capture and download WAV (`'idle'`) while playback continues
   */
  async toggle(): Promise<void> {
    if (this._disposed || this._stopping) return;

    if (this._hasCaptureStartedInAudioTime()) {
      await this.stopAndSave();
      return;
    }

    if (this._state === 'armed' || this._state === 'waiting') {
      this.cancel();
      return;
    }

    const playing = this._opts.isPlaying();
    if (!playing) {
      this._pendingArmStart = false;
      this._setState('armed');
      void this.ensureReady();
      return;
    }

    this._pendingArmStart = false;
    this._setState('waiting');
    void this.ensureReady();

    // If the lookahead scheduler already scheduled the upcoming Step 1 (bar start)
    // and it has not sounded yet, latch onto it so the user doesn't wait a full extra bar.
    const nowSec = this._currentAudioTimeSec();
    if (this._lastBarStartTimeSec > nowSec + LOOKAHEAD_CATCHUP_MARGIN_SEC) {
      this._beginCaptureAt(this._lastBarStartTimeSec, false);
    }
  }

  /**
   * Hook called by `ClockLookaheadScheduler`'s `onPlayingChanged` callback.
   */
  onTransportPlayingChanged(isPlaying: boolean): void {
    if (this._disposed) return;

    if (isPlaying) {
      if (this._state === 'armed') {
        this._pendingArmStart = true;
      }
      return;
    }

    // Transport stopped.
    this._pendingArmStart = false;
    this._lastBarStartTimeSec = -Infinity;

    if (this._hasCaptureStartedInAudioTime()) {
      void this.stopAndSave();
    } else if (this._state === 'waiting' || this._captureActive) {
      this.cancel();
    }
  }

  /**
   * Hook called by `ClockLookaheadScheduler`'s `onStep` callback for every 16th-note step.
   */
  onStepScheduled(stepIdx: number, audioTimeSec: number): void {
    if (this._disposed) return;

    if (stepIdx === 0) {
      this._lastBarStartTimeSec = audioTimeSec;
    }

    if (this._pendingArmStart && this._state === 'armed') {
      this._pendingArmStart = false;
      this._beginCaptureAt(audioTimeSec, true);
      return;
    }

    if (this._state === 'waiting' && stepIdx === 0 && !this._captureActive) {
      this._beginCaptureAt(audioTimeSec, false);
    }
  }

  private _beginCaptureAt(audioTimeSec: number, immediateVisual: boolean): void {
    this._captureActive = true;
    this._scheduledStartSec = audioTimeSec;

    if (this._backend) {
      this._pendingBackendStartSec = undefined;
      this._backend.start(audioTimeSec);
    } else {
      this._pendingBackendStartSec = audioTimeSec;
      void this.ensureReady();
    }

    const enterRecordingVisual = (): void => {
      if (!this._captureActive || this._disposed) return;
      this._recordingStartAudioSec = audioTimeSec;
      this._recordingStartPerfMs = this._nowMs();
      this._setState('recording');
    };

    if (immediateVisual) {
      enterRecordingVisual();
    } else {
      this._scheduleUiAt(audioTimeSec, enterRecordingVisual);
    }
  }

  /**
   * Stops an active recording, encodes captured stereo PCM to 16-bit WAV, and
   * triggers download. Returns `null` if no audio frames were captured.
   */
  async stopAndSave(): Promise<RecordedWavResult | null> {
    if (this._stopping) return null;

    this._clearScheduledUi();
    this._pendingArmStart = false;

    if (!this._captureActive) {
      this._scheduledStartSec = null;
      this._pendingBackendStartSec = undefined;
      this._setState('idle');
      return null;
    }

    this._stopping = true;
    this._captureActive = false;
    this._scheduledStartSec = null;
    this._pendingBackendStartSec = undefined;
    this._setState('idle');

    try {
      const backend = this._backend ?? (this._backendPromise ? await this._backendPromise : null);
      if (!backend) {
        return null;
      }

      const chunks = await backend.stop();
      let frameCount = 0;
      const leftChunks: Float32Array[] = [];
      const rightChunks: Float32Array[] = [];
      for (const chunk of chunks) {
        if (chunk.left.length > 0) {
          leftChunks.push(chunk.left);
          rightChunks.push(chunk.right);
          frameCount += chunk.left.length;
        }
      }

      if (frameCount === 0) {
        return null;
      }

      const sampleRate = backend.sampleRate > 0 ? backend.sampleRate : 44100;
      const blob = encodePcmToWavBlob(leftChunks, rightChunks, sampleRate);
      const filename = buildRecordingFilename(this._opts.appName, this._opts.getBpm());
      const durationSec = frameCount / sampleRate;

      const download =
        this._opts.downloadWav ??
        ((wavBlob: Blob, wavName: string) => triggerWavDownload(wavBlob, wavName, this._opts.doc));
      download(blob, filename);

      const result: RecordedWavResult = {
        blob,
        filename,
        durationSec,
        sampleRate,
        frameCount,
      };
      this._opts.onSaved?.(result);
      return result;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this._opts.onError?.(error);
      return null;
    } finally {
      this._stopping = false;
    }
  }

  /**
   * Cancels an armed, waiting, or pre-start capture without downloading a WAV file.
   */
  cancel(): void {
    this._clearScheduledUi();
    this._pendingArmStart = false;
    this._scheduledStartSec = null;
    this._pendingBackendStartSec = undefined;
    if (this._captureActive) {
      this._captureActive = false;
      this._backend?.cancel();
    }
    this._setState('idle');
  }

  /**
   * Binds a Record button element (containing `.jc-record-label` or plain text) to
   * this recorder's click action and live visual state (`data-record-state`,
   * `aria-pressed`, label text, and tooltip).
   */
  bindButton(button: HTMLButtonElement | null): () => void {
    if (!button) return () => {};

    const onClick = (): void => {
      void this.toggle();
    };
    button.addEventListener('click', onClick);

    const labelEl = button.querySelector<HTMLElement>('.jc-record-label');
    const unsubscribe = this.subscribe((state, elapsedSec) => {
      button.dataset.recordState = state;
      button.setAttribute('aria-pressed', String(state !== 'idle'));

      let labelText = 'REC';
      let titleText =
        'Record live audio to WAV (arm before play, or press while playing to start at next bar)';
      if (state === 'armed') {
        labelText = 'ARMED';
        titleText = 'Record armed — starts when Play is pressed (click to disarm)';
      } else if (state === 'waiting') {
        labelText = 'BAR 1';
        titleText = 'Queued — recording starts at the next bar (Step 1). Click to cancel.';
      } else if (state === 'recording') {
        labelText = formatRecordingDuration(elapsedSec);
        titleText = 'Recording live WAV — click to stop and save (or press Stop)';
      }

      button.title = titleText;
      if (labelEl) {
        labelEl.textContent = labelText;
      } else {
        button.textContent = labelText;
      }
    });

    const cleanup = (): void => {
      button.removeEventListener('click', onClick);
      unsubscribe();
    };
    this._buttonCleanups.push(cleanup);
    return cleanup;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._clearScheduledUi();
    this._stopElapsedTimer();
    this._pendingArmStart = false;
    this._captureActive = false;
    this._scheduledStartSec = null;
    this._pendingBackendStartSec = undefined;

    for (const cleanup of this._buttonCleanups.splice(0)) {
      cleanup();
    }
    this._listeners.clear();

    if (this._backend) {
      this._backend.dispose();
      this._backend = null;
    }
    this._backendCtx = null;
    this._backendSource = null;
    this._backendPromise = null;
  }
}
