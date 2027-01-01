import { AudioGraphBase } from '../shared/audiograph-base.ts';
import type { AudioDeviceLike, AudioGraphParameters } from '../shared/types.ts';
import { TR909Ride } from './devices/TR909Ride.ts';
import { TR909Rimshot } from './devices/TR909Rimshot.ts';
import { TR909Snare } from './devices/TR909Snare.ts';
import { TR909TomVoice } from './devices/TR909Toms.ts';
import { type Jam909Parameters, parameters } from './jam909-audiograph-params.ts';
import {
  DRUM_PAD_NOTE_NAMES,
  DRUM_TRACKS,
  isDrumInstrumentName,
  type DrumInstrumentName,
} from './jam909-codec.ts';

export type { DrumInstrumentName };

export const DRUM_SYNTH_PARAMETERS: ReadonlySet<string> = new Set([
  'decay',
  'tune',
  'pitchDecay',
]);

/**
 * Returns true only when `parameterId` affects the offline-synthesized waveform
 * of a drum voice (`tune`, `decay`, `pitchDecay`). Post-synth mixer/send controls
 * (`level`, `drive`, `reverb`) apply on channel-strip gains and never require
 * switching into live synthesis or re-rendering a drum buffer.
 */
export function isDrumSynthParameter(parameterId: string): boolean {
  const [deviceName, paramName] = parameterId.split('.');
  return Boolean(
    deviceName &&
      paramName &&
      isDrumInstrumentName(deviceName) &&
      DRUM_SYNTH_PARAMETERS.has(paramName),
  );
}

let jam909ContextConfigured = false;

/**
 * Configure Tone.js with a `playback` latency hint and `0.12s` lookAhead before
 * instantiating any audio nodes, matching Tone.js Performance wiki guidance.
 */
export function configureJam909AudioContext(): boolean {
  if (jam909ContextConfigured) return false;
  if (
    typeof Tone === 'undefined' ||
    typeof Tone.setContext !== 'function' ||
    typeof Tone.Context !== 'function'
  ) {
    return false;
  }
  jam909ContextConfigured = true;
  try {
    Tone.setContext(
      new Tone.Context({
        latencyHint: 'playback',
        lookAhead: 0.12,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Return the current Web Audio clock time without Tone.js's `lookAhead` offset
 * so interactive pad hits trigger immediately instead of waiting `context.lookAhead`.
 */
export function getImmediateAudioTime(
  rawCtx?: Pick<AudioContext, 'currentTime'> | null,
): number {
  if (typeof Tone !== 'undefined' && typeof Tone.immediate === 'function') {
    return Tone.immediate();
  }
  if (rawCtx && typeof rawCtx.currentTime === 'number' && Number.isFinite(rawCtx.currentTime)) {
    return rawCtx.currentTime;
  }
  if (typeof Tone !== 'undefined') {
    const toneCtx = typeof Tone.getContext === 'function' ? Tone.getContext() : null;
    const ctxTime = toneCtx?.rawContext?.currentTime ?? toneCtx?.currentTime;
    if (typeof ctxTime === 'number' && Number.isFinite(ctxTime)) {
      return ctxTime;
    }
    if (typeof Tone.now === 'function') {
      return Tone.now();
    }
  }
  return 0;
}

/**
 * Compute a tight offline render duration (in seconds) for a drum voice based on
 * its current decay setting so short voices bake quickly without clipping tails.
 */
export function computeDrumRenderDuration(
  instrumentName: string,
  params: Jam909Parameters,
): number {
  switch (instrumentName) {
    case 'BD':
      return Math.min(0.9, Math.max(0.25, params.BD.decay.value + 0.25));
    case 'SD':
      return Math.min(0.75, Math.max(0.25, params.SD.decay.value + 0.25));
    case 'CP':
      return Math.min(0.65, Math.max(0.2, params.CP.decay.value + 0.25));
    case 'LT':
      return Math.min(1.05, Math.max(0.3, 0.1 + params.LT.decay.value * 0.75 + 0.15));
    case 'MT':
      return Math.min(0.95, Math.max(0.25, 0.1 + params.MT.decay.value * 0.75 + 0.15));
    case 'HT':
      return Math.min(0.95, Math.max(0.25, 0.1 + params.HT.decay.value * 0.75 + 0.15));
    case 'CH':
      return Math.min(0.45, Math.max(0.15, params.CH.decay.value + 0.22));
    case 'OH':
      return Math.min(1.5, Math.max(0.35, params.OH.decay.value + 0.35));
    case 'RS':
      return Math.min(0.45, Math.max(0.25, params.RS.decay.value + 0.25));
    case 'RC':
      return Math.min(4.0, Math.max(0.5, params.RC.decay.value + 0.3));
    default:
      return 0.8;
  }
}

export interface DrumVoiceLike extends AudioDeviceLike {
  note?: string;
  padNote?: string;
  duration?: string;
  toDestination(): this;
  disconnect?(destination?: unknown): void;
  triggerAttack?(...args: unknown[]): void;
  triggerAttackRelease?(...args: unknown[]): void;
  triggerRelease?(time?: number | string): void;
  dispose?(): void;
}

export interface DrumRenderCallbacks {
  onStart?: (instrumentName: DrumInstrumentName) => void;
  onComplete?: (instrumentName: DrumInstrumentName) => void;
  onError?: (instrumentName: DrumInstrumentName, error: unknown) => void;
}

interface ActiveNativeHit {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

const REVERB_UPDATE_DEBOUNCE_MS = 180;
const DISTORTION_UPDATE_THROTTLE_MS = 32;
const LIVE_VOICE_RELEASE_GRACE_MS = 150;

export class Jam909AudioGraph extends AudioGraphBase {
  jam909Params: Jam909Parameters;
  sampleBuffers: Record<string, ToneAudioBufferLike | null>;
  bakedAudioBuffers: Record<string, AudioBuffer | null>;
  liveMode: Record<string, boolean>;
  liveVoices: Record<string, DrumVoiceLike | null>;
  players: Record<string, TonePlayerNode | null>;

  private _reverbNode: ToneReverbNode;
  private _distortionNode: ToneDistortionNode;
  private _nativeChannelInputs: Record<string, GainNode | null> = {};
  private _activeOhHits: Set<ActiveNativeHit> = new Set();
  private _liveDisposeTimers: Record<string, ReturnType<typeof setTimeout> | undefined> = {};

  // Serialized offline bake queue prevents Tone.Offline global-context races and CPU spikes.
  private _renderQueue: Promise<void> = Promise.resolve();
  private _renderVersions: Record<string, number> = {};

  // Reverb IR regeneration debounce & deduplication state.
  private _appliedReverbPreDelay: number;
  private _appliedReverbDecay: number;
  private _pendingReverbPreDelay: number | null = null;
  private _pendingReverbDecay: number | null = null;
  private _reverbUpdateTimer: ReturnType<typeof setTimeout> | null = null;

  // Distortion WaveShaper curve throttle & deduplication state.
  private _appliedDistortionAmount: number;
  private _appliedDistortionOversample: 'none' | '2x' | '4x';
  private _pendingDistortionAmount: number | null = null;
  private _distortionUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private _lastDistortionApplyMs = 0;

  constructor() {
    super(parameters, -1, -30, 3);
    this.jam909Params = parameters;

    this._appliedReverbPreDelay = this.jam909Params.reverb.preDelay.value;
    this._appliedReverbDecay = this.jam909Params.reverb.decay.value;
    const reverb = new Tone.Reverb({
      preDelay: this._appliedReverbPreDelay,
      decay: this._appliedReverbDecay,
    }).connect(this.groupBus);
    this._reverbNode = reverb;
    this.devices.effects.reverb = reverb as unknown as AudioDeviceLike;

    this._appliedDistortionAmount = this.jam909Params.distortion.distortion.value;
    this._appliedDistortionOversample = this.jam909Params.distortion.oversample.value;
    const distortion = new Tone.Distortion({
      distortion: this._appliedDistortionAmount,
      oversample: this._appliedDistortionOversample,
      wet: 1,
    }).connect(this.groupBus);
    this._distortionNode = distortion;
    this.devices.effects.distortion = distortion as unknown as AudioDeviceLike;

    this.sampleBuffers = {};
    this.bakedAudioBuffers = {};
    this.liveMode = {};
    this.liveVoices = {};
    this.players = {};

    for (const drum of DRUM_TRACKS) {
      this.sampleBuffers[drum] = null;
      this.bakedAudioBuffers[drum] = null;
      this.liveMode[drum] = false;
      this.liveVoices[drum] = null;
      this.players[drum] = null;
      this._nativeChannelInputs[drum] = null;
      this._renderVersions[drum] = 0;

      const drumParams = this.jam909Params[drum];
      const channelProxy = this._createDrumChannelProxy(drum);
      this.devices.instruments[drum] = channelProxy;

      const deviceGain = new Tone.Gain(drumParams.level.value);
      deviceGain.connect(this.groupBus);
      this.deviceGains[drum] = deviceGain;

      const reverbSend = new Tone.Gain(drumParams.reverb.value);
      deviceGain.connect(reverbSend);
      reverbSend.connect(this.devices.effects.reverb);

      const driveSend = new Tone.Gain(drumParams.drive.value);
      deviceGain.connect(driveSend);
      driveSend.connect(this.devices.effects.distortion);

      Object.defineProperty(channelProxy, 'level', {
        get: () => deviceGain.gain.value,
        set: (value: number) => {
          deviceGain.gain.value = value;
        },
        enumerable: true,
        configurable: true,
      });

      Object.defineProperty(channelProxy, 'reverb', {
        get: () => reverbSend.gain.value,
        set: (value: number) => {
          reverbSend.gain.value = value;
        },
        enumerable: true,
        configurable: true,
      });

      Object.defineProperty(channelProxy, 'distortion', {
        get: () => driveSend.gain.value,
        set: (value: number) => {
          driveSend.gain.value = value;
        },
        enumerable: true,
        configurable: true,
      });
    }
  }

  /**
   * Lightweight proxy registered in `this.devices.instruments[drum]` so
   * `AudioGraphBase` parameter binding, MIDI CC mapping, and `SequencerBase`
   * work without keeping 10 heavy live drum synth graphs permanently wired.
   */
  private _createDrumChannelProxy(drum: DrumInstrumentName): AudioDeviceLike {
    const graph = this;
    const proxy: AudioDeviceLike = {
      padNote: DRUM_PAD_NOTE_NAMES[drum],
      connect(destination: unknown) {
        graph.deviceGains[drum]?.connect(destination);
        return this;
      },
    };

    if (drum === 'BD' || drum === 'CH' || drum === 'OH') {
      proxy.envelope = {
        get decay(): number {
          return graph.jam909Params[drum].decay.value;
        },
        set decay(val: number) {
          const live = graph.liveVoices[drum] as ToneSynthLike | null;
          if (live) live.envelope.decay = val;
        },
      };
      proxy.detune = {
        get value(): number {
          return graph.jam909Params[drum].tune.value;
        },
        set value(val: number) {
          const live = graph.liveVoices[drum] as ToneSynthLike | null;
          if (live) live.detune.value = val;
        },
      };
      if (drum === 'BD') {
        Object.defineProperty(proxy, 'pitchDecay', {
          get: () => graph.jam909Params.BD.pitchDecay.value,
          set: (val: number) => {
            const live = graph.liveVoices.BD as (ToneSynthLike & { pitchDecay?: number }) | null;
            if (live) live.pitchDecay = val;
          },
          enumerable: true,
          configurable: true,
        });
      }
    } else if (drum === 'SD') {
      proxy.bodySynth = {
        envelope: {
          get decay(): number {
            return graph.jam909Params.SD.decay.value;
          },
          set decay(val: number) {
            const live = graph.liveVoices.SD as TR909Snare | null;
            if (live) live.bodySynth.envelope.decay = val;
          },
        },
        detune: {
          get value(): number {
            return graph.jam909Params.SD.tune.value;
          },
          set value(val: number) {
            const live = graph.liveVoices.SD as TR909Snare | null;
            if (live) live.bodySynth.detune.value = val;
          },
        },
      };
    } else if (drum === 'CP') {
      proxy.envelope = {
        get decay(): number {
          return graph.jam909Params.CP.decay.value;
        },
        set decay(val: number) {
          const live = graph.liveVoices.CP as ToneNoiseSynthLike | null;
          if (live) live.envelope.decay = val;
        },
      };
    } else if (drum === 'LT' || drum === 'MT' || drum === 'HT' || drum === 'RS' || drum === 'RC') {
      Object.defineProperty(proxy, 'decay', {
        get: () => graph.jam909Params[drum].decay.value,
        set: (val: number) => {
          const live = graph.liveVoices[drum] as (DrumVoiceLike & { decay?: number }) | null;
          if (live) live.decay = val;
        },
        enumerable: true,
        configurable: true,
      });
      Object.defineProperty(proxy, 'tune', {
        get: () => graph.jam909Params[drum].tune.value,
        set: (val: number) => {
          const live = graph.liveVoices[drum] as (DrumVoiceLike & { tune?: number }) | null;
          if (live) live.tune = val;
        },
        enumerable: true,
        configurable: true,
      });
    }

    return proxy;
  }

  override updateDeviceParameterValue(
    deviceName: string,
    parameterName: string,
    parameterValue: unknown,
  ): void {
    // Debounce & deduplicate Tone.Reverb decay/preDelay so dragging knobs or
    // startup initialization does not spawn repeated OfflineAudioContext IR renders.
    if (deviceName === 'reverb' && (parameterName === 'decay' || parameterName === 'preDelay')) {
      const numeric = Number(parameterValue);
      if (!Number.isFinite(numeric)) return;
      this.params[deviceName][parameterName].value = numeric;

      const applied =
        parameterName === 'decay' ? this._appliedReverbDecay : this._appliedReverbPreDelay;
      if (Math.abs(applied - numeric) < 1e-6) {
        if (parameterName === 'decay') this._pendingReverbDecay = null;
        else this._pendingReverbPreDelay = null;
        return;
      }

      if (parameterName === 'decay') this._pendingReverbDecay = numeric;
      else this._pendingReverbPreDelay = numeric;

      if (this._reverbUpdateTimer !== null) {
        clearTimeout(this._reverbUpdateTimer);
      }
      this._reverbUpdateTimer = setTimeout(() => {
        this._reverbUpdateTimer = null;
        this.flushPendingReverbUpdates();
      }, REVERB_UPDATE_DEBOUNCE_MS);
      return;
    }

    // Throttle & deduplicate Tone.Distortion curve regeneration (4096-sample Float32Array).
    if (deviceName === 'distortion' && parameterName === 'distortion') {
      const numeric = Number(parameterValue);
      if (!Number.isFinite(numeric)) return;
      this.params.distortion.distortion.value = numeric;

      if (
        this._pendingDistortionAmount === null &&
        Math.abs(this._appliedDistortionAmount - numeric) < 1e-6
      ) {
        return;
      }

      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (
        this._distortionUpdateTimer === null &&
        now - this._lastDistortionApplyMs >= DISTORTION_UPDATE_THROTTLE_MS
      ) {
        this._applyDistortionAmount(numeric, now);
        return;
      }

      this._pendingDistortionAmount = numeric;
      if (this._distortionUpdateTimer === null) {
        const remaining = Math.max(
          0,
          DISTORTION_UPDATE_THROTTLE_MS - (now - this._lastDistortionApplyMs),
        );
        this._distortionUpdateTimer = setTimeout(() => {
          this._distortionUpdateTimer = null;
          if (this._pendingDistortionAmount !== null) {
            const next = this._pendingDistortionAmount;
            this._pendingDistortionAmount = null;
            this._applyDistortionAmount(
              next,
              typeof performance !== 'undefined' ? performance.now() : Date.now(),
            );
          }
        }, remaining);
      }
      return;
    }

    if (deviceName === 'distortion' && parameterName === 'oversample') {
      const next = String(parameterValue) as 'none' | '2x' | '4x';
      this.params.distortion.oversample.value = next;
      if (this._appliedDistortionOversample === next) return;
      this._appliedDistortionOversample = next;
      this._distortionNode.oversample = next;
      return;
    }

    super.updateDeviceParameterValue(deviceName, parameterName, parameterValue);
  }

  private _applyDistortionAmount(amount: number, nowMs: number): void {
    if (Math.abs(this._appliedDistortionAmount - amount) < 1e-6) return;
    this._appliedDistortionAmount = amount;
    this._lastDistortionApplyMs = nowMs;
    this._distortionNode.distortion = amount;
  }

  /**
   * Immediately apply any debounced reverb decay/preDelay updates (useful for tests or teardown).
   */
  flushPendingReverbUpdates(): void {
    if (this._reverbUpdateTimer !== null) {
      clearTimeout(this._reverbUpdateTimer);
      this._reverbUpdateTimer = null;
    }
    if (
      this._pendingReverbPreDelay !== null &&
      Math.abs(this._appliedReverbPreDelay - this._pendingReverbPreDelay) >= 1e-6
    ) {
      this._appliedReverbPreDelay = this._pendingReverbPreDelay;
      this._reverbNode.preDelay = this._pendingReverbPreDelay;
    }
    this._pendingReverbPreDelay = null;

    if (
      this._pendingReverbDecay !== null &&
      Math.abs(this._appliedReverbDecay - this._pendingReverbDecay) >= 1e-6
    ) {
      this._appliedReverbDecay = this._pendingReverbDecay;
      this._reverbNode.decay = this._pendingReverbDecay;
    }
    this._pendingReverbDecay = null;
  }

  /**
   * Lazily mounts a single drum's live synthesis graph for instant feedback while
   * tweaking sound-shaping knobs or before its initial offline buffer has baked.
   */
  ensureLiveVoice(instrumentName: DrumInstrumentName): DrumVoiceLike {
    const pendingDispose = this._liveDisposeTimers[instrumentName];
    if (pendingDispose !== undefined) {
      clearTimeout(pendingDispose);
      this._liveDisposeTimers[instrumentName] = undefined;
    }
    const existing = this.liveVoices[instrumentName];
    if (existing) return existing;

    const voice = this._createVoiceForInstrument(instrumentName);
    voice.connect(this.deviceGains[instrumentName]);
    this.liveVoices[instrumentName] = voice;
    return voice;
  }

  enterLiveMode(instrumentName: DrumInstrumentName): void {
    this.liveMode[instrumentName] = true;
    this.ensureLiveVoice(instrumentName);
  }

  /**
   * Switches a drum back to pre-rendered sample playback and disconnects/disposes
   * its temporary live synth graph so idle synths consume zero audio-thread CPU.
   */
  exitLiveMode(instrumentName: DrumInstrumentName, immediate = false): void {
    this.liveMode[instrumentName] = false;
    const pendingDispose = this._liveDisposeTimers[instrumentName];
    if (pendingDispose !== undefined) {
      clearTimeout(pendingDispose);
      this._liveDisposeTimers[instrumentName] = undefined;
    }

    const teardown = () => {
      this._liveDisposeTimers[instrumentName] = undefined;
      if (this.liveMode[instrumentName]) return;
      const voice = this.liveVoices[instrumentName];
      if (!voice) return;
      this.liveVoices[instrumentName] = null;
      try {
        voice.disconnect?.();
      } catch {
        // Ignore disconnect errors on partially torn-down graphs.
      }
      try {
        voice.dispose?.();
      } catch {
        // Ignore dispose errors.
      }
    };

    if (immediate) {
      teardown();
    } else {
      this._liveDisposeTimers[instrumentName] = setTimeout(teardown, LIVE_VOICE_RELEASE_GRACE_MS);
    }
  }

  private _getNativeChannelInput(instrumentName: DrumInstrumentName): GainNode | null {
    const existing = this._nativeChannelInputs[instrumentName];
    if (existing) return existing;
    const rawCtx = this.getAudioContext();
    if (!rawCtx || typeof rawCtx.createGain !== 'function') {
      return null;
    }
    const inputGain = rawCtx.createGain();
    inputGain.gain.value = 1;
    const dest = this.deviceGains[instrumentName];
    if (typeof Tone !== 'undefined' && typeof Tone.connect === 'function') {
      Tone.connect(inputGain, dest);
    } else {
      inputGain.connect(dest as unknown as AudioNode);
    }
    this._nativeChannelInputs[instrumentName] = inputGain;
    return inputGain;
  }

  private _chokeOpenHat(time: number): void {
    const ohLive = this.liveVoices.OH;
    ohLive?.triggerRelease?.(time);

    const ohPlayer = this.players.OH;
    if (ohPlayer && ohPlayer.loaded) {
      ohPlayer.stop(time);
    }

    if (this._activeOhHits.size === 0) return;
    const rawCtx = this.getAudioContext();
    const stopAt = Math.max(time, rawCtx?.currentTime ?? time);
    for (const hit of this._activeOhHits) {
      try {
        hit.gain.gain.cancelScheduledValues(stopAt);
        hit.gain.gain.setValueAtTime(hit.gain.gain.value, stopAt);
        hit.gain.gain.linearRampToValueAtTime(0, stopAt + 0.005);
        hit.source.stop(stopAt + 0.006);
      } catch {
        // Ignore if source already ended.
      }
    }
    this._activeOhHits.clear();
  }

  /**
   * Trigger a drum voice using its baked mono `AudioBuffer` via a lightweight
   * native `AudioBufferSourceNode` + velocity `GainNode` whenever available,
   * falling back to an on-demand live synth only during knob tweaks or startup.
   */
  triggerDrumHit(instrumentName: string, time: number, accent: boolean): void {
    if (!isDrumInstrumentName(instrumentName)) return;
    const velocity = accent ? 1 : 0.7;

    // Hi-hat choke group: CH stops OH cleanly.
    if (instrumentName === 'CH') {
      this._chokeOpenHat(time);
    }

    const isLive = this.liveMode[instrumentName];
    if (!isLive) {
      const bakedBuffer = this.bakedAudioBuffers[instrumentName];
      const rawCtx = this.getAudioContext();
      if (bakedBuffer && rawCtx && typeof rawCtx.createBufferSource === 'function') {
        const channelInput = this._getNativeChannelInput(instrumentName);
        if (channelInput) {
          const src = rawCtx.createBufferSource();
          src.buffer = bakedBuffer;
          const hitGain = rawCtx.createGain();
          const startAt = Math.max(time, rawCtx.currentTime);
          hitGain.gain.setValueAtTime(velocity, startAt);
          src.connect(hitGain);
          hitGain.connect(channelInput);

          let trackedHit: ActiveNativeHit | null = null;
          if (instrumentName === 'OH') {
            trackedHit = { source: src, gain: hitGain };
            this._activeOhHits.add(trackedHit);
          }

          src.onended = () => {
            if (trackedHit) {
              this._activeOhHits.delete(trackedHit);
            }
            try {
              src.disconnect();
              hitGain.disconnect();
            } catch {
              // Ignore teardown errors.
            }
          };

          src.start(startAt);
          return;
        }
      }

      const player = this.players[instrumentName];
      if (player && player.loaded) {
        player.start(time, 0);
        return;
      }
    }

    const voice = this.ensureLiveVoice(instrumentName);
    this.playDrum(voice, time, velocity);
  }

  /**
   * Queue an offline sample bake for `instrumentName`. Renders execute strictly
   * sequentially so concurrent `Tone.Offline` calls never race on Tone's global
   * AudioContext, and superseded requests for the same drum are coalesced.
   */
  enqueueDrumRender(
    instrumentName: DrumInstrumentName,
    callbacks: DrumRenderCallbacks = {},
  ): Promise<void> {
    const version = (this._renderVersions[instrumentName] ?? 0) + 1;
    this._renderVersions[instrumentName] = version;

    const job = this._renderQueue.then(async () => {
      // Skip stale renders superseded by a newer tweak for this drum.
      if (this._renderVersions[instrumentName] !== version) {
        return;
      }
      callbacks.onStart?.(instrumentName);
      try {
        const newBuffer = await this.renderDrumBuffer(instrumentName, this.params);
        if (this._renderVersions[instrumentName] !== version) {
          newBuffer.dispose?.();
          return;
        }
        const prevBuffer = this.sampleBuffers[instrumentName];
        this.sampleBuffers[instrumentName] = newBuffer;
        const rawAudioBuffer = newBuffer.get?.() ?? null;
        this.bakedAudioBuffers[instrumentName] = rawAudioBuffer;

        // Maintain Tone.Player fallback only when native AudioBuffer playback isn't available.
        if (!rawAudioBuffer) {
          let player = this.players[instrumentName];
          if (!player && typeof Tone.Player === 'function') {
            player = new Tone.Player().connect(this.deviceGains[instrumentName]);
            this.players[instrumentName] = player;
          }
          if (player) {
            player.buffer = newBuffer;
          }
        }

        if (prevBuffer && prevBuffer !== newBuffer) {
          prevBuffer.dispose?.();
        }
        this.exitLiveMode(instrumentName);
        callbacks.onComplete?.(instrumentName);
      } catch (err) {
        callbacks.onError?.(instrumentName, err);
      }
    });

    this._renderQueue = job.catch(() => {});
    return job;
  }

  /**
   * Pre-render all 10 drum buffers sequentially after audio initialization,
   * prioritizing audible (`level > 0`) drums first so live synths are retired quickly.
   */
  prerenderAllDrums(callbacks: DrumRenderCallbacks = {}): Promise<void> {
    const prioritized = [...DRUM_TRACKS].sort((a, b) => {
      const aActive = this.jam909Params[a].level.value > 0 ? 0 : 1;
      const bActive = this.jam909Params[b].level.value > 0 ? 0 : 1;
      return aActive - bActive;
    });

    let lastPromise: Promise<void> = Promise.resolve();
    for (const drum of prioritized) {
      lastPromise = this.enqueueDrumRender(drum, callbacks);
    }
    return lastPromise;
  }

  async renderDrumBuffer(
    instrumentName: string,
    _currentParams?: AudioGraphParameters,
  ): Promise<ToneAudioBufferLike> {
    const duration = computeDrumRenderDuration(instrumentName, this.jam909Params);
    let offlineVoice: DrumVoiceLike | undefined;

    // Synchronous callback + mono (1 channel) keeps Tone.Offline's global
    // setContext swap atomic within a single microtask and halves render cost.
    try {
      const buffer = await Tone.Offline(
        () => {
          if (isDrumInstrumentName(instrumentName)) {
            offlineVoice = this._createVoiceForInstrument(instrumentName).toDestination();
            this.playDrum(offlineVoice, 0, 1.0);
          }
        },
        duration,
        1,
      );
      return buffer;
    } finally {
      try {
        offlineVoice?.dispose?.();
      } catch {
        // Ignore cleanup errors on completed OfflineAudioContext nodes.
      }
    }
  }

  private _createVoiceForInstrument(instrumentName: DrumInstrumentName): DrumVoiceLike {
    switch (instrumentName) {
      case 'BD':
        return this.createBD() as unknown as DrumVoiceLike;
      case 'SD':
        return this.createSD() as unknown as DrumVoiceLike;
      case 'CP':
        return this.createCP() as unknown as DrumVoiceLike;
      case 'LT':
        return this.createLT() as unknown as DrumVoiceLike;
      case 'MT':
        return this.createMT() as unknown as DrumVoiceLike;
      case 'HT':
        return this.createHT() as unknown as DrumVoiceLike;
      case 'CH':
        return this.createCH() as unknown as DrumVoiceLike;
      case 'OH':
        return this.createOH() as unknown as DrumVoiceLike;
      case 'RS':
        return this.createRS() as unknown as DrumVoiceLike;
      case 'RC':
        return this.createRC() as unknown as DrumVoiceLike;
    }
  }

  playDrum(instrument: DrumVoiceLike, time: number, velocity: number): void {
    if (instrument.duration) {
      if (instrument.note) {
        instrument.triggerAttackRelease?.(instrument.note, instrument.duration, time, velocity);
      } else {
        instrument.triggerAttackRelease?.(instrument.duration, time, velocity);
      }
    } else {
      if (instrument.note) {
        instrument.triggerAttack?.(instrument.note, time, velocity);
      } else {
        instrument.triggerAttack?.(time, velocity);
      }
    }
  }

  createBD(): ToneSynthLike {
    const BD = new Tone.MembraneSynth({
      pitchDecay: this.jam909Params.BD.pitchDecay.value,
      octaves: 6,
      detune: this.jam909Params.BD.tune.value,
      oscillator: { type: 'sine' },
      envelope: {
        attack: 0.005,
        decay: this.jam909Params.BD.decay.value,
        sustain: 0,
        release: 0.2,
      },
    });
    BD.note = 'C1';
    BD.padNote = DRUM_PAD_NOTE_NAMES.BD;
    BD.duration = '';
    return BD;
  }

  createSD(): TR909Snare {
    const SD = new TR909Snare();
    SD.bodySynth.detune.value = this.jam909Params.SD.tune.value;
    SD.bodySynth.envelope.decay = this.jam909Params.SD.decay.value;
    SD.note = 'C2';
    SD.padNote = DRUM_PAD_NOTE_NAMES.SD;
    SD.duration = '16n';
    return SD;
  }

  createCP(): ToneNoiseSynthLike {
    const CP = new Tone.NoiseSynth({
      noise: { type: 'pink' },
      envelope: {
        attack: 0.003,
        decay: this.jam909Params.CP.decay.value,
        sustain: 0,
        release: 0.2,
      },
    });
    CP.note = '';
    CP.padNote = DRUM_PAD_NOTE_NAMES.CP;
    CP.duration = '16n';
    return CP;
  }

  createLT(): TR909TomVoice {
    const LT = new TR909TomVoice('low', {
      tune: this.jam909Params.LT.tune.value,
      decay: this.jam909Params.LT.decay.value,
      level: 1,
    });
    LT.note = '';
    LT.padNote = DRUM_PAD_NOTE_NAMES.LT;
    return LT;
  }

  createMT(): TR909TomVoice {
    const MT = new TR909TomVoice('mid', {
      tune: this.jam909Params.MT.tune.value,
      decay: this.jam909Params.MT.decay.value,
      level: 1,
    });
    MT.note = '';
    MT.padNote = DRUM_PAD_NOTE_NAMES.MT;
    return MT;
  }

  createHT(): TR909TomVoice {
    const HT = new TR909TomVoice('hi', {
      tune: this.jam909Params.HT.tune.value,
      decay: this.jam909Params.HT.decay.value,
      level: 1,
    });
    HT.note = '';
    HT.padNote = DRUM_PAD_NOTE_NAMES.HT;
    return HT;
  }

  createRS(): TR909Rimshot {
    const RS = new TR909Rimshot();
    RS.tune = this.jam909Params.RS.tune.value;
    RS.decay = this.jam909Params.RS.decay.value;
    RS.note = '';
    RS.padNote = DRUM_PAD_NOTE_NAMES.RS;
    RS.duration = '';
    return RS;
  }

  createCH(): ToneSynthLike {
    const CH = new Tone.MetalSynth({
      detune: this.jam909Params.CH.tune.value,
      envelope: {
        attack: 0.001,
        decay: this.jam909Params.CH.decay.value,
        sustain: 0,
        release: 0.2,
      },
      harmonicity: 0.65,
      modulationIndex: 1,
      octaves: 0.832,
    });
    CH.note = 'G3';
    CH.padNote = DRUM_PAD_NOTE_NAMES.CH;
    CH.duration = '';
    return CH;
  }

  createOH(): ToneSynthLike {
    const OH = new Tone.MetalSynth({
      detune: this.jam909Params.OH.tune.value,
      envelope: {
        attack: 0.001,
        decay: this.jam909Params.OH.decay.value,
        sustain: 0.0,
        release: 0.2,
      },
      harmonicity: 0.65,
      modulationIndex: 1,
      octaves: 0.832,
    });
    OH.note = 'G3';
    OH.padNote = DRUM_PAD_NOTE_NAMES.OH;
    OH.duration = '2n';
    return OH;
  }

  createRC(): TR909Ride {
    const RC = new TR909Ride();
    RC.tune = this.jam909Params.RC.tune.value;
    RC.decay = this.jam909Params.RC.decay.value;
    RC.note = '';
    RC.padNote = DRUM_PAD_NOTE_NAMES.RC;
    RC.duration = '';
    return RC;
  }

  dispose(): void {
    if (this._reverbUpdateTimer !== null) {
      clearTimeout(this._reverbUpdateTimer);
      this._reverbUpdateTimer = null;
    }
    if (this._distortionUpdateTimer !== null) {
      clearTimeout(this._distortionUpdateTimer);
      this._distortionUpdateTimer = null;
    }
    for (const drum of DRUM_TRACKS) {
      this.exitLiveMode(drum, true);
      this.sampleBuffers[drum]?.dispose?.();
      this.sampleBuffers[drum] = null;
      this.bakedAudioBuffers[drum] = null;
      this.players[drum]?.dispose();
      this.players[drum] = null;
      this._nativeChannelInputs[drum]?.disconnect();
      this._nativeChannelInputs[drum] = null;
    }
  }
}
