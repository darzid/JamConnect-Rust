import type {
  AudioDeviceLike,
  AudioDevicesRegistry,
  AudioGraphParameters,
  AudioGraphParameterValues,
} from './types.ts';

export interface IMidiOutput {
  id: string;
  name?: string;
  send(data: number[], time?: number): void;
  sendControlChange(ccNumber: number, midiValue: number, channel: number): void;
}

export class AudioGraphBase {
  params: AudioGraphParameters;
  isAudioStarted: boolean;
  onAudioInitialized: (() => void) | null;
  devices: AudioDevicesRegistry;
  deviceGains: Record<string, ToneGainLike>;
  groupBus: ToneAudioNodeLike;
  merge: ToneAudioNodeLike;
  masterMultibandCompressor: ToneMultibandCompressorLike;
  masterCompressor: ToneAudioNodeLike;
  masterLimiter: ToneAudioNodeLike;
  makeupGain: ToneGainLike;
  masterLevel: ToneGainLike;
  localSpeakerGain: ToneGainLike;
  activeMidiInput: MIDIInput | null;
  activeMidiOutput: IMidiOutput | null;
  isPlaying: boolean;

  private _streamDest: MediaStreamAudioDestinationNode | null = null;
  private _mixerTap: GainNode | null = null;
  private _localSpeakerMuted = false;

  constructor(
    parameters: AudioGraphParameters,
    limiterThreshold = 0,
    compressorThreshold = 0,
    compressorRatio = 1,
  ) {
    this.params = parameters;
    this.isAudioStarted = false;
    this.onAudioInitialized = null;
    this.activeMidiInput = null;
    this.activeMidiOutput = null;

    this.devices = {
      instruments: {},
      modules: {},
      effects: {},
    };
    this.deviceGains = {};

    this.groupBus = new Tone.Split(2);
    this.merge = new Tone.Merge();
    this.groupBus.connect(this.merge, 0, 0);
    this.groupBus.connect(this.merge, 1, 1);

    this.masterMultibandCompressor = new Tone.MultibandCompressor({
      lowFrequency: 200,
      highFrequency: 2000,
      low: { threshold: 0 },
      mid: { threshold: 0 },
      high: { threshold: -12 },
    });
    this.devices.effects.multibandCompressor = this.masterMultibandCompressor;
    this.merge.connect(this.masterMultibandCompressor);

    this.masterCompressor = new Tone.Compressor(compressorThreshold, compressorRatio);
    this.devices.effects.compressor = this.masterCompressor;
    this.masterMultibandCompressor.connect(this.masterCompressor);

    this.masterLimiter = new Tone.Limiter(limiterThreshold);
    this.devices.effects.limiter = this.masterLimiter;
    this.masterCompressor.connect(this.masterLimiter);

    const makeupGainLevel = limiterThreshold !== 0 ? -limiterThreshold : 1;
    this.makeupGain = new Tone.Gain(makeupGainLevel);
    Object.defineProperty(this.masterLimiter, 'makeup', {
      get: () => this.makeupGain.gain.value,
      set: (val: number) => {
        this.makeupGain.gain.value = val;
      },
    });

    this.masterLimiter.connect(this.makeupGain);

    this.masterLevel = new Tone.Gain();
    this.makeupGain.connect(this.masterLevel);

    // Separate local speaker monitoring gain so muting local speakers (e.g., when
    // routing audio to a Mixer peer) never silences outbound `jam-audio` streaming.
    this.localSpeakerGain = new Tone.Gain(1);
    this.masterLevel.connect(this.localSpeakerGain);

    this.isPlaying = false;
  }

  get volume(): number {
    return this.masterLevel.gain.value;
  }
  set volume(value: number) {
    this.masterLevel.gain.value = value;
  }

  get output(): ToneGainLike {
    return this.masterLevel;
  }

  getAudioContext(): AudioContext | null {
    const toneCtx = typeof Tone !== 'undefined' && Tone.getContext ? Tone.getContext() : null;
    if (!toneCtx) return null;
    return toneCtx.rawContext ?? (toneCtx as unknown as AudioContext);
  }

  /**
   * Lazily creates and returns a `MediaStream` tapping the post-fader `masterLevel`
   * bus for WebRTC `jam-audio` streaming.
   */
  getAudioStream(): MediaStream | null {
    const dest = this._ensureStreamDestination();
    return dest ? dest.stream : null;
  }

  /**
   * Returns a genuine native Web Audio `GainNode` tapping `masterLevel` for
   * `AudioMixerEngine` (`DelayNode` / `GainNode` wiring and `disconnect()`).
   */
  getMixerSourceNode(): AudioNode | null {
    if (this._mixerTap) {
      return this._mixerTap;
    }
    const rawCtx = this.getAudioContext();
    if (!rawCtx || typeof rawCtx.createGain !== 'function') {
      return null;
    }
    const tap = rawCtx.createGain();
    tap.gain.value = 1;
    this.masterLevel.connect(tap);
    this._mixerTap = tap;
    return tap;
  }

  setLocalSpeakerMuted(muted: boolean): void {
    this._localSpeakerMuted = muted;
    this.localSpeakerGain.gain.value = muted ? 0 : 1;
  }

  isLocalSpeakerMuted(): boolean {
    return this._localSpeakerMuted;
  }

  private _ensureStreamDestination(): MediaStreamAudioDestinationNode | null {
    if (this._streamDest) {
      return this._streamDest;
    }
    const rawCtx = this.getAudioContext();
    if (!rawCtx || typeof rawCtx.createMediaStreamDestination !== 'function') {
      return null;
    }
    const dest = rawCtx.createMediaStreamDestination();
    this.masterLevel.connect(dest);
    this._streamDest = dest;
    return dest;
  }

  connect(destination: unknown): void {
    this.output.connect(destination);
  }

  toDestination(): void {
    this.localSpeakerGain.toDestination();
  }

  async initializeAudio(): Promise<void> {
    if (this.isAudioStarted) return;
    try {
      await Tone.start();
      this.isAudioStarted = true;
      await this.setupMidiClock();
      this.onAudioInitialized?.();
    } catch (err) {
      console.error(err);
    }
  }

  async setupMidiClock(): Promise<void> {}

  start(): boolean {
    if (this.isPlaying) return false;
    this.isPlaying = true;
    return true;
  }

  stop(): boolean {
    if (!this.isPlaying) return false;
    this.isPlaying = false;
    return true;
  }

  getDeviceByName(name: string): AudioDeviceLike {
    let device = this.devices.instruments[name];
    if (device) return device;
    device = this.devices.modules[name];
    if (device) return device;
    device = this.devices.effects[name];
    if (device) return device;
    throw new Error(`No device found with name ${name}`);
  }

  getInstrumentByMidiChannel(midiChannel: number): AudioDeviceLike | undefined {
    const instrumentName = Object.keys(this.devices.instruments)[midiChannel - 1];
    return instrumentName ? this.devices.instruments[instrumentName] : undefined;
  }

  getParameterValues(): AudioGraphParameterValues {
    const parameterValues: AudioGraphParameterValues = {};
    Object.keys(this.params).forEach((deviceName) => {
      parameterValues[deviceName] = {};
      Object.keys(this.params[deviceName]).forEach((parameterName) => {
        parameterValues[deviceName][parameterName] = this.params[deviceName][parameterName].value;
      });
    });
    return parameterValues;
  }

  setParameterValues(parameterValues: AudioGraphParameterValues): void {
    Object.keys(parameterValues).forEach((deviceName) => {
      Object.keys(parameterValues[deviceName]).forEach((parameterName) => {
        if (this.params[deviceName]?.[parameterName]) {
          this.params[deviceName][parameterName].value =
            parameterValues[deviceName][parameterName];
        }
      });
    });
  }

  updateParameterValue(parameterId: string, parameterValue: unknown): void {
    const [deviceName, parameterName] = parameterId.split('.');
    this.updateDeviceParameterValue(deviceName, parameterName, parameterValue);
  }

  updateDeviceParameterValue(
    deviceName: string,
    parameterName: string,
    parameterValue: unknown,
  ): void {
    AudioGraphBase.updateDeviceParameter(
      this.getDeviceByName(deviceName),
      this.params[deviceName][parameterName].deviceParameter,
      parameterValue,
    );
    this.params[deviceName][parameterName].value = parameterValue;
  }

  getParameterMidiControlMapping(parameterId: string): number | undefined {
    const [deviceName, parameterName] = parameterId.split('.');
    return this.params[deviceName]?.[parameterName]?.midiControlMapping;
  }

  getMidiControlParameter(midiCc: number): string | null {
    for (const deviceName of Object.keys(this.params)) {
      for (const parameterName of Object.keys(this.params[deviceName])) {
        const mapping = this.params[deviceName][parameterName].midiControlMapping;
        if (mapping !== undefined && mapping === midiCc) {
          return `${deviceName}.${parameterName}`;
        }
      }
    }
    return null;
  }

  convertNormalizedValue(parameterId: string, normalizedValue: number): number {
    const [deviceName, parameterName] = parameterId.split('.');
    const param = this.params[deviceName][parameterName];
    if (param.range) {
      const min = param.range.min ?? param.min ?? 0;
      const max = param.range.max ?? param.max ?? 1;
      return min + normalizedValue * (max - min);
    }
    return normalizedValue;
  }

  getMidiValue(parameterId: string, value: number): number {
    const [deviceName, parameterName] = parameterId.split('.');
    const param = this.params[deviceName][parameterName];
    if (param.range) {
      const min = param.range.min ?? param.min ?? 0;
      const max = param.range.max ?? param.max ?? 1;
      const range = max - min;
      return range === 0 ? 0 : Math.round(Math.max(0, Math.min(127, ((value - min) / range) * 127)));
    }
    return Math.round(Math.max(0, Math.min(127, value)));
  }

  onMidiNoteOn(channel: number, note: string | number, velocity: number, time?: number): void {
    const instrument = this.getInstrumentByMidiChannel(channel);
    instrument?.triggerAttack?.(note, velocity, time);
  }

  onMidiNoteOff(channel: number, note: string | number, time?: number): void {
    const instrument = this.getInstrumentByMidiChannel(channel);
    instrument?.triggerRelease?.(note, time);
  }

  onMidiControlChange(
    _channel: number,
    controlNumber: number,
    _controlName: string,
    value: number,
    _time?: number,
  ): void {
    const parameterId = this.getMidiControlParameter(controlNumber);
    if (parameterId) {
      this.updateParameterValue(parameterId, value);
    }
  }

  static createDeviceGain(
    groupBus: ToneAudioNodeLike,
    device: AudioDeviceLike,
    level: number,
    effectDevice: AudioDeviceLike | null = null,
    effectLevel = 0,
  ): ToneGainLike {
    const deviceGain = new Tone.Gain(level);
    device.connect(deviceGain);
    deviceGain.connect(groupBus);
    Object.defineProperty(device, 'level', {
      get: () => deviceGain.gain.value,
      set: (value: number) => {
        deviceGain.gain.value = value;
      },
    });
    if (effectDevice && effectDevice.name) {
      const effectGain = new Tone.Gain(effectLevel);
      deviceGain.connect(effectGain);
      effectGain.connect(effectDevice);
      Object.defineProperty(device, effectDevice.name.toLowerCase(), {
        get: () => effectGain.gain.value,
        set: (value: number) => {
          effectGain.gain.value = value;
        },
      });
    }
    return deviceGain;
  }

  static createDeviceSend(
    _groupBus: ToneAudioNodeLike,
    device: AudioDeviceLike,
    deviceGain: ToneGainLike,
    effectDevice: AudioDeviceLike,
    effectLevel = 0,
  ): void {
    const effectGain = new Tone.Gain(effectLevel);
    deviceGain.connect(effectGain);
    effectGain.connect(effectDevice);
    if (effectDevice.name) {
      Object.defineProperty(device, effectDevice.name.toLowerCase(), {
        get: () => effectGain.gain.value,
        set: (value: number) => {
          effectGain.gain.value = value;
        },
      });
    }
  }

  static getDeviceParameter(device: AudioDeviceLike, parameterPath: string): unknown {
    const parts = parameterPath.split('.');
    const name = parts[parts.length - 1];
    const parameterContext = AudioGraphBase.getDeviceParameterParent(device, parameterPath);
    return parameterContext[name];
  }

  static getDeviceParameterParent(
    device: AudioDeviceLike,
    parameterPath: string,
  ): Record<string, unknown> {
    const parts = parameterPath.split('.');
    let parameterContext: Record<string, unknown> = device;
    for (let partIndex = 0; partIndex < parts.length - 1; partIndex++) {
      parameterContext = parameterContext[parts[partIndex]] as Record<string, unknown>;
    }
    return parameterContext;
  }

  static updateDeviceParameter(
    device: AudioDeviceLike,
    parameterPath: string,
    value: unknown,
  ): void {
    const parts = parameterPath.split('.');
    const parameterName = parts[parts.length - 1];
    const parameterParent = AudioGraphBase.getDeviceParameterParent(device, parameterPath);
    parameterParent[parameterName] = value;
  }

  static getDeviceParameterValue(device: AudioDeviceLike, parameterPath: string): unknown {
    const parts = parameterPath.split('.');
    const parameterName = parts[parts.length - 1];
    try {
      const parameterParent = AudioGraphBase.getDeviceParameterParent(device, parameterPath);
      return parameterParent[parameterName];
    } catch (error) {
      console.error('Error ' + String(error), device);
      return undefined;
    }
  }
}
