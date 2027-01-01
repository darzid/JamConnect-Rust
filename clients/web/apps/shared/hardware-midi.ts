import type { IMidiOutput } from './audiograph-base.ts';
import { MIDI_PPQN } from './clock-scheduler.ts';

export const MIDI_STATUS_NOTE_OFF = 0x80;
export const MIDI_STATUS_NOTE_ON = 0x90;
export const MIDI_STATUS_CC = 0xb0;
export const MIDI_STATUS_SPP = 0xf2;
export const MIDI_STATUS_CLOCK = 0xf8;
export const MIDI_STATUS_START = 0xfa;
export const MIDI_STATUS_CONTINUE = 0xfb;
export const MIDI_STATUS_STOP = 0xfc;
export const MIDI_CC_ALL_NOTES_OFF = 123;

export const MIN_MIDI_LATENCY_MS = -200;
export const MAX_MIDI_LATENCY_MS = 200;

const MIN_RX_CLOCK_INTERVAL_MS = 5; // 500 BPM ceiling
const MAX_RX_CLOCK_INTERVAL_MS = 200; // 12.5 BPM floor
const RX_CLOCK_GAP_RESET_MS = 500;
const RX_CLOCK_WINDOW_SIZE = MIDI_PPQN;
const RX_CLOCK_MIN_SAMPLES = 6; // 1/16th note for quick initial tempo lock

export interface MidiInputLike {
  readonly id: string;
  readonly name?: string | null;
  readonly state?: string;
  onmidimessage: ((event: MIDIMessageEvent) => void) | null;
}

export interface MidiOutputLike {
  readonly id: string;
  readonly name?: string | null;
  readonly state?: string;
  send(data: number[] | Uint8Array, timestamp?: number): void;
}

export interface MidiAccessLike {
  readonly inputs: ReadonlyMap<string, MidiInputLike>;
  readonly outputs: ReadonlyMap<string, MidiOutputLike>;
  onstatechange: ((event: Event) => void) | null;
}

export interface HardwareMidiCallbacks {
  onMidiStart?: () => void;
  onMidiContinue?: () => void;
  onMidiStop?: () => void;
  onMidiClockBpm?: (bpm: number) => void;
  onMidiNoteOn?: (channel: number, note: number, velocity: number) => void;
  onMidiNoteOff?: (channel: number, note: number) => void;
  onMidiCC?: (channel: number, cc: number, value: number) => void;
  onDevicesChanged?: (input: MidiInputLike | null, output: MidiOutputLike | null) => void;
}

export interface HardwareMidiElements {
  inputSelect?: HTMLSelectElement | null;
  outputSelect?: HTMLSelectElement | null;
  inputDot?: HTMLElement | null;
  outputDot?: HTMLElement | null;
  latencySlider?: HTMLInputElement | null;
  latencyOutput?: HTMLElement | null;
  latencyDecBtn?: HTMLButtonElement | null;
  latencyIncBtn?: HTMLButtonElement | null;
}

export interface HardwareMidiOptions {
  themeColorName?: string;
  elements?: HardwareMidiElements;
  callbacks?: HardwareMidiCallbacks;
  doc?: Document;
  requestMIDIAccess?: (options?: MIDIOptions) => Promise<MidiAccessLike>;
  getNowPerfMs?: () => number;
  getAudioNowSec?: () => number;
  getAudioContext?: () => AudioContext | null;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * Convert a Tone.js note duration token (e.g. `"16n"`, `"8n."`, `"4n"`) or
 * numeric seconds value into seconds at the given BPM.
 */
export function resolveNoteDurationSeconds(
  duration: string | number | undefined,
  bpm: number,
): number {
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const beatSec = 60 / safeBpm;
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    return duration;
  }
  switch (duration) {
    case '32n':
      return beatSec / 8;
    case '16n':
      return beatSec / 4;
    case '16n.':
      return (beatSec / 4) * 1.5;
    case '8n':
      return beatSec / 2;
    case '8n.':
      return (beatSec / 2) * 1.5;
    case '4n':
      return beatSec;
    case '4n.':
      return beatSec * 1.5;
    case '2n':
      return beatSec * 2;
    case '1m':
      return beatSec * 4;
    default:
      return beatSec / 4;
  }
}

/**
 * Unified Web MIDI I/O, transport start/stop, and 24-PPQN MIDI Clock manager
 * shared across all JamConnect-Rust web demo apps.
 *
 * Uses the native browser Web MIDI API (`navigator.requestMIDIAccess`) with
 * zero external dependencies and strict `textContent`-only DOM updates.
 */
export class HardwareMidiManager {
  private _themeColorName: string;
  private _callbacks: HardwareMidiCallbacks;
  private _doc: Document | null;
  private _requestMIDIAccess?: (options?: MIDIOptions) => Promise<MidiAccessLike>;
  private _getNowPerfMs: () => number;
  private _getAudioNowSec: () => number;
  private _getAudioContext: () => AudioContext | null;

  private _inputSelect: HTMLSelectElement | null = null;
  private _outputSelect: HTMLSelectElement | null = null;
  private _inputDot: HTMLElement | null = null;
  private _outputDot: HTMLElement | null = null;
  private _latencySlider: HTMLInputElement | null = null;
  private _latencyOutput: HTMLElement | null = null;
  private _latencyDecBtn: HTMLButtonElement | null = null;
  private _latencyIncBtn: HTMLButtonElement | null = null;

  private _midiAccess: MidiAccessLike | null = null;
  private _activeInput: MidiInputLike | null = null;
  private _activeOutput: MidiOutputLike | null = null;
  private _activeOutputAdapter: IMidiOutput | null = null;
  private _userClearedInput = false;
  private _userClearedOutput = false;

  private _latencyCompensationMs = 0;
  private _isClockPlaying = false;
  private _externalTransportActive = false;
  private _hardwareInputGuardDepth = 0;
  private _activeOutputNotes = new Map<string, { channel: number; note: number; endTimeMs: number }>();

  // Incoming 24-PPQN MIDI clock tempo estimator
  private _lastRxClockMs: number | null = null;
  private _rxClockIntervals: number[] = [];
  private _rxClockCount = 0;
  private _lastReportedRxBpm: number | null = null;

  private _onInputSelectChange: (() => void) | null = null;
  private _onOutputSelectChange: (() => void) | null = null;
  private _onLatencySliderInput: (() => void) | null = null;
  private _onLatencyDecClick: (() => void) | null = null;
  private _onLatencyIncClick: (() => void) | null = null;
  private _initialized = false;

  constructor(options: HardwareMidiOptions = {}) {
    this._themeColorName = options.themeColorName ?? 'emerald';
    this._callbacks = options.callbacks ?? {};
    this._doc = options.doc ?? (typeof document !== 'undefined' ? document : null);
    this._requestMIDIAccess = options.requestMIDIAccess;
    this._getNowPerfMs =
      options.getNowPerfMs ??
      (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this._getAudioNowSec =
      options.getAudioNowSec ?? (() => (typeof Tone !== 'undefined' ? Tone.now() : 0));
    this._getAudioContext =
      options.getAudioContext ??
      (() => {
        const toneCtx = typeof Tone !== 'undefined' && Tone.getContext ? Tone.getContext() : null;
        if (!toneCtx) return null;
        return toneCtx.rawContext ?? (toneCtx as unknown as AudioContext);
      });

    this._resolveElements(options.elements);
    this._bindLatencySlider();
  }

  get activeInput(): MidiInputLike | null {
    return this._activeInput;
  }

  get activeOutput(): MidiOutputLike | null {
    return this._activeOutput;
  }

  get activeOutputAdapter(): IMidiOutput | null {
    return this._activeOutputAdapter;
  }

  get latencyCompensationMs(): number {
    return this._latencyCompensationMs;
  }

  set latencyCompensationMs(ms: number) {
    const { min, max } = this._getLatencyBounds();
    const clamped = clampInt(ms, min, max);
    this._latencyCompensationMs = clamped;
    if (this._latencySlider) {
      this._latencySlider.value = String(clamped);
    }
    if (this._latencyOutput) {
      this._latencyOutput.textContent = String(clamped);
    }
  }

  private _getLatencyBounds(): { min: number; max: number } {
    const rawMin = this._latencySlider?.min;
    const rawMax = this._latencySlider?.max;
    const parsedMin = rawMin !== undefined && rawMin !== '' ? Number(rawMin) : Number.NaN;
    const parsedMax = rawMax !== undefined && rawMax !== '' ? Number(rawMax) : Number.NaN;
    const min = Number.isFinite(parsedMin)
      ? Math.max(MIN_MIDI_LATENCY_MS, Math.round(parsedMin))
      : MIN_MIDI_LATENCY_MS;
    const max = Number.isFinite(parsedMax)
      ? Math.min(MAX_MIDI_LATENCY_MS, Math.round(parsedMax))
      : MAX_MIDI_LATENCY_MS;
    return min <= max ? { min, max } : { min: MIN_MIDI_LATENCY_MS, max: MAX_MIDI_LATENCY_MS };
  }

  /** True while applying an incoming hardware MIDI event to prevent echo loops. */
  get isApplyingHardwareMidiInput(): boolean {
    return this._hardwareInputGuardDepth > 0;
  }

  get isClockPlaying(): boolean {
    return this._isClockPlaying;
  }

  private _resolveElements(explicit?: HardwareMidiElements): void {
    const doc = this._doc;
    this._inputSelect =
      explicit?.inputSelect !== undefined
        ? explicit.inputSelect
        : (doc?.getElementById('midi-input-select') as HTMLSelectElement | null) ?? null;
    this._outputSelect =
      explicit?.outputSelect !== undefined
        ? explicit.outputSelect
        : (doc?.getElementById('midi-output-select') as HTMLSelectElement | null) ?? null;
    this._inputDot =
      explicit?.inputDot !== undefined
        ? explicit.inputDot
        : (doc?.getElementById('midi-input-dot') ?? doc?.getElementById('midi-dot')) ?? null;
    this._outputDot =
      explicit?.outputDot !== undefined
        ? explicit.outputDot
        : doc?.getElementById('midi-output-dot') ?? null;
    this._latencySlider =
      explicit?.latencySlider !== undefined
        ? explicit.latencySlider
        : (doc?.getElementById('latency-compensation') as HTMLInputElement | null) ?? null;
    this._latencyOutput =
      explicit?.latencyOutput !== undefined
        ? explicit.latencyOutput
        : doc?.getElementById('latency-compensation-value') ?? null;
    this._latencyDecBtn =
      explicit?.latencyDecBtn !== undefined
        ? explicit.latencyDecBtn
        : (doc?.getElementById('latency-compensation-dec') as HTMLButtonElement | null) ?? null;
    this._latencyIncBtn =
      explicit?.latencyIncBtn !== undefined
        ? explicit.latencyIncBtn
        : (doc?.getElementById('latency-compensation-inc') as HTMLButtonElement | null) ?? null;
  }

  private _bindLatencySlider(): void {
    if (this._latencySlider) {
      const { min, max } = this._getLatencyBounds();
      const initial = Number(this._latencySlider.value);
      this._latencyCompensationMs = Number.isFinite(initial) ? clampInt(initial, min, max) : 0;
      if (this._latencyOutput) {
        this._latencyOutput.textContent = String(this._latencyCompensationMs);
      }
      this._onLatencySliderInput = () => {
        const val = Number(this._latencySlider?.value ?? 0);
        this.latencyCompensationMs = Number.isFinite(val) ? val : 0;
      };
      this._latencySlider.addEventListener('input', this._onLatencySliderInput);
    }

    if (this._latencyDecBtn) {
      this._onLatencyDecClick = () => {
        this.latencyCompensationMs = this._latencyCompensationMs - 1;
      };
      this._latencyDecBtn.addEventListener('click', this._onLatencyDecClick);
    }

    if (this._latencyIncBtn) {
      this._onLatencyIncClick = () => {
        this.latencyCompensationMs = this._latencyCompensationMs + 1;
      };
      this._latencyIncBtn.addEventListener('click', this._onLatencyIncClick);
    }
  }

  /**
   * Request Web MIDI access, populate selectors, auto-select available devices,
   * and subscribe to hot-plug `statechange` notifications.
   */
  async init(): Promise<boolean> {
    if (this._initialized) return this._midiAccess !== null;
    this._initialized = true;

    const requestFn =
      this._requestMIDIAccess ??
      (typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function'
        ? (opts?: MIDIOptions) =>
            navigator.requestMIDIAccess(opts) as unknown as Promise<MidiAccessLike>
        : null);

    if (!requestFn) {
      this._updateDots();
      return false;
    }

    try {
      let access: MidiAccessLike;
      try {
        access = await requestFn({ sysex: false });
      } catch {
        access = await requestFn();
      }
      this._midiAccess = access;

      this._onInputSelectChange = () => {
        const selectedId = this._inputSelect?.value ?? '';
        this._userClearedInput = selectedId === '';
        this.selectInput(selectedId || null);
      };
      this._inputSelect?.addEventListener('change', this._onInputSelectChange);

      this._onOutputSelectChange = () => {
        const selectedId = this._outputSelect?.value ?? '';
        this._userClearedOutput = selectedId === '';
        this.selectOutput(selectedId || null);
      };
      this._outputSelect?.addEventListener('change', this._onOutputSelectChange);

      access.onstatechange = () => this.refreshDevices();
      this.refreshDevices();
      return true;
    } catch {
      this._updateDots();
      return false;
    }
  }

  /**
   * Re-read available MIDI inputs and outputs, update dropdown DOM safely via
   * `textContent`, preserve active selections, and auto-select devices on attach.
   */
  refreshDevices(): void {
    const access = this._midiAccess;
    if (!access) return;

    const inputs = Array.from(access.inputs.values()).filter(
      (port) => port.state !== 'disconnected',
    );
    const outputs = Array.from(access.outputs.values()).filter(
      (port) => port.state !== 'disconnected',
    );

    // Clear stale input if it disconnected
    if (this._activeInput && !inputs.some((p) => p.id === this._activeInput!.id)) {
      this._detachInput();
    }

    // Clear stale output if it disconnected
    if (this._activeOutput && !outputs.some((p) => p.id === this._activeOutput!.id)) {
      this._activeOutput = null;
      this._activeOutputAdapter = null;
      this._activeOutputNotes.clear();
    }

    // Auto-select first input unless user explicitly chose "No Input"
    if (!this._activeInput && !this._userClearedInput && inputs.length > 0) {
      this._attachInput(inputs[0]);
    }

    // Auto-select matching-name output (or first output) unless user explicitly chose "No Output"
    if (!this._activeOutput && !this._userClearedOutput && outputs.length > 0) {
      const matched =
        this._activeInput?.name
          ? outputs.find((out) => out.name === this._activeInput!.name) ?? null
          : null;
      this._attachOutput(matched ?? outputs[0]);
    }

    this._renderSelectOptions(
      this._inputSelect,
      inputs,
      'No MIDI Input',
      'MIDI Input',
      this._activeInput?.id ?? '',
    );
    this._renderSelectOptions(
      this._outputSelect,
      outputs,
      'No MIDI Output',
      'MIDI Output',
      this._activeOutput?.id ?? '',
    );
    this._updateDots();
    this._callbacks.onDevicesChanged?.(this._activeInput, this._activeOutput);
  }

  /** Programmatically select a MIDI input by port id (or `null` to disconnect). */
  selectInput(inputId: string | null): void {
    this._detachInput();
    if (inputId && this._midiAccess) {
      const port = this._midiAccess.inputs.get(inputId) ?? null;
      if (port && port.state !== 'disconnected') {
        this._attachInput(port);
      }
    }
    if (this._inputSelect) {
      this._inputSelect.value = this._activeInput?.id ?? '';
    }
    this._updateDots();
    this._callbacks.onDevicesChanged?.(this._activeInput, this._activeOutput);
  }

  /** Programmatically select a MIDI output by port id (or `null` to disconnect). */
  selectOutput(outputId: string | null): void {
    const prevOutput = this._activeOutput;
    const nextPort =
      outputId && this._midiAccess ? (this._midiAccess.outputs.get(outputId) ?? null) : null;
    const validNext = nextPort && nextPort.state !== 'disconnected' ? nextPort : null;

    if (prevOutput && prevOutput.id !== validNext?.id && this._isClockPlaying) {
      // Stop external gear cleanly before detaching the previous MIDI output.
      this._flushActiveNotesOnOutput(prevOutput, this._getNowPerfMs());
      if (prevOutput.state !== 'disconnected') {
        this._safeSend(prevOutput, [MIDI_STATUS_STOP], this._getNowPerfMs());
      }
    }

    this._activeOutput = null;
    this._activeOutputAdapter = null;
    this._activeOutputNotes.clear();

    if (validNext) {
      this._attachOutput(validNext);
      if (this._isClockPlaying && !(this._externalTransportActive && this._isSamePortLoopback())) {
        this._safeSend(
          validNext,
          [MIDI_STATUS_CONTINUE],
          Math.max(0, this._getNowPerfMs() + this._latencyCompensationMs),
        );
      }
    }

    if (this._outputSelect) {
      this._outputSelect.value = validNext?.id ?? '';
    }
    this._updateDots();
    this._callbacks.onDevicesChanged?.(this._activeInput, validNext);
  }

  /**
   * Convert a Web Audio timestamp (seconds) into a Web MIDI `DOMHighResTimeStamp` (ms),
   * applying the hardware MIDI latency compensation slider and optional extra shift.
   */
  audioTimeToMidiMs(audioTimeSec?: number, extraShiftMs = 0): number {
    const offsetMs = this._latencyCompensationMs + extraShiftMs;
    if (audioTimeSec === undefined || !Number.isFinite(audioTimeSec)) {
      return Math.max(0, this._getNowPerfMs() + offsetMs);
    }
    const rawCtx = this._getAudioContext();
    const ts = rawCtx?.getOutputTimestamp?.();
    if (
      ts &&
      typeof ts.contextTime === 'number' &&
      ts.contextTime > 0 &&
      typeof ts.performanceTime === 'number' &&
      ts.performanceTime > 0
    ) {
      return Math.max(0, ts.performanceTime + (audioTimeSec - ts.contextTime) * 1000 + offsetMs);
    }
    const audioNow = this._getAudioNowSec();
    return Math.max(0, this._getNowPerfMs() + (audioTimeSec - audioNow) * 1000 + offsetMs);
  }

  /**
   * Send MIDI Start (`0xFA`) from the beginning or SPP (`0xF2`) + Continue (`0xFB`)
   * when resuming/joining mid-session.
   */
  sendClockStart(perfTimeMs: number, sixteenthPosition = 0): void {
    this._isClockPlaying = true;
    const output = this._activeOutput;
    if (!output || output.state === 'disconnected') return;
    if (this._externalTransportActive && this._isSamePortLoopback()) return;

    const baseMs = Math.max(0, perfTimeMs + this._latencyCompensationMs);
    if (sixteenthPosition <= 0) {
      // Shift Start 0.1 ms earlier so hardware always processes 0xFA before pulse 0.
      this._safeSend(output, [MIDI_STATUS_START], Math.max(0, baseMs - 0.1));
      return;
    }

    const sppSteps = clampInt(sixteenthPosition, 0, 16_383);
    const lsb = sppSteps & 0x7f;
    const msb = (sppSteps >> 7) & 0x7f;
    this._safeSend(output, [MIDI_STATUS_SPP, lsb, msb], Math.max(0, baseMs - 0.2));
    this._safeSend(output, [MIDI_STATUS_CONTINUE], Math.max(0, baseMs - 0.1));
  }

  /** Send a single 24-PPQN MIDI Timing Clock pulse (`0xF8`). */
  sendClockPulse(perfTimeMs: number): void {
    const output = this._activeOutput;
    if (!output || output.state === 'disconnected') return;
    if (this._externalTransportActive && this._isSamePortLoopback()) return;
    const tsMs = Math.max(0, perfTimeMs + this._latencyCompensationMs);
    this._safeSend(output, [MIDI_STATUS_CLOCK], tsMs);
  }

  /** Send MIDI Stop (`0xFC`) and release any active output notes cleanly. */
  sendClockStop(perfTimeMs?: number): void {
    const wasExternal = this._externalTransportActive;
    this._isClockPlaying = false;
    this._externalTransportActive = false;

    const output = this._activeOutput;
    if (!output || output.state === 'disconnected') {
      this._activeOutputNotes.clear();
      return;
    }
    const baseMs = Math.max(
      0,
      (perfTimeMs ?? this._getNowPerfMs()) + this._latencyCompensationMs,
    );
    this._flushActiveNotesOnOutput(output, baseMs);
    if (!(wasExternal && this._isSamePortLoopback())) {
      this._safeSend(output, [MIDI_STATUS_STOP], baseMs);
    }
  }

  /** Send a 7-bit Control Change message (`0xB0 | channel, cc, value7`). */
  sendControlChange(
    cc: number,
    value7: number,
    channel = 0,
    audioTimeSec?: number,
  ): void {
    const output = this._activeOutput;
    if (!output || output.state === 'disconnected' || this.isApplyingHardwareMidiInput) return;
    const ch = clampInt(channel, 0, 15);
    const ccNum = clampInt(cc, 0, 127);
    const val = clampInt(value7, 0, 127);
    this._safeSend(
      output,
      [MIDI_STATUS_CC | ch, ccNum, val],
      this.audioTimeToMidiMs(audioTimeSec),
    );
  }

  /** Send MIDI Note On (`0x90 | channel, note, velocity`). */
  sendNoteOn(
    note: number,
    velocity = 100,
    channel = 0,
    audioTimeSec?: number,
  ): void {
    const output = this._activeOutput;
    if (!output || output.state === 'disconnected' || this.isApplyingHardwareMidiInput) return;
    const ch = clampInt(channel, 0, 15);
    const n = clampInt(note, 0, 127);
    const v = clampInt(velocity, 1, 127);
    const tsMs = this.audioTimeToMidiMs(audioTimeSec);
    this._activeOutputNotes.set(`${ch}:${n}`, { channel: ch, note: n, endTimeMs: Infinity });
    this._safeSend(output, [MIDI_STATUS_NOTE_ON | ch, n, v], tsMs);
  }

  /** Send MIDI Note Off (`0x80 | channel, note, 0`). */
  sendNoteOff(note: number, channel = 0, audioTimeSec?: number): void {
    const output = this._activeOutput;
    if (!output || output.state === 'disconnected' || this.isApplyingHardwareMidiInput) return;
    const ch = clampInt(channel, 0, 15);
    const n = clampInt(note, 0, 127);
    const tsMs = this.audioTimeToMidiMs(audioTimeSec);
    this._activeOutputNotes.delete(`${ch}:${n}`);
    this._safeSend(output, [MIDI_STATUS_NOTE_OFF | ch, n, 0], tsMs);
  }

  /**
   * Schedule a MIDI Note On followed by a timestamped MIDI Note Off after
   * `durationSec` seconds on the selected MIDI output.
   */
  sendNoteTrigger(
    note: number,
    velocity: number,
    durationSec: number,
    channel = 0,
    audioTimeSec?: number,
  ): void {
    const output = this._activeOutput;
    if (!output || output.state === 'disconnected' || this.isApplyingHardwareMidiInput) return;
    const ch = clampInt(channel, 0, 15);
    const n = clampInt(note, 0, 127);
    const v = clampInt(velocity, 1, 127);
    const startMs = this.audioTimeToMidiMs(audioTimeSec);
    const gateMs = Math.max(20, (Number.isFinite(durationSec) ? durationSec : 0.1) * 1000);
    const endMs = startMs + gateMs;

    this._pruneExpiredOutputNotes(startMs);
    this._activeOutputNotes.set(`${ch}:${n}`, { channel: ch, note: n, endTimeMs: endMs });
    this._safeSend(output, [MIDI_STATUS_NOTE_ON | ch, n, v], startMs);
    this._safeSend(output, [MIDI_STATUS_NOTE_OFF | ch, n, 0], endMs);
  }

  /** Send raw MIDI bytes to the selected output with latency compensation. */
  sendRaw(data: number[], perfTimeMs?: number): void {
    const output = this._activeOutput;
    if (!output || output.state === 'disconnected') return;
    const tsMs = Math.max(
      0,
      (perfTimeMs ?? this._getNowPerfMs()) + this._latencyCompensationMs,
    );
    this._safeSend(output, data, tsMs);
  }

  /**
   * Parse and dispatch a raw Web MIDI `MIDIMessageEvent` (public for direct
   * testing and external bridge forwarding).
   */
  handleMidiMessage(event: Pick<MIDIMessageEvent, 'data' | 'timeStamp'>): void {
    const data = event.data;
    if (!data || data.length === 0) return;

    const status = data[0];

    // System Real-Time messages are single-byte and may arrive interleaved at any time.
    if (status === MIDI_STATUS_START) {
      this._resetRxClock();
      this._externalTransportActive = true;
      this._runWithHardwareInputGuard(() => {
        this._callbacks.onMidiStart?.();
      });
      return;
    }
    if (status === MIDI_STATUS_CONTINUE) {
      this._resetRxClock();
      this._externalTransportActive = true;
      this._runWithHardwareInputGuard(() => {
        (this._callbacks.onMidiContinue ?? this._callbacks.onMidiStart)?.();
      });
      return;
    }
    if (status === MIDI_STATUS_STOP) {
      this._resetRxClock();
      this._runWithHardwareInputGuard(() => {
        this._callbacks.onMidiStop?.();
      });
      this._externalTransportActive = false;
      return;
    }
    if (status === MIDI_STATUS_CLOCK) {
      const tsMs =
        typeof event.timeStamp === 'number' && Number.isFinite(event.timeStamp) && event.timeStamp > 0
          ? event.timeStamp
          : this._getNowPerfMs();
      this._handleIncomingClockPulse(tsMs);
      return;
    }

    if (data.length < 3) return;
    const command = status & 0xf0;
    const channel = status & 0x0f;
    const d1 = data[1] & 0x7f;
    const d2 = data[2] & 0x7f;

    if (command === MIDI_STATUS_NOTE_ON && d2 > 0) {
      this._runWithHardwareInputGuard(() => {
        this._callbacks.onMidiNoteOn?.(channel, d1, d2);
      });
    } else if (command === MIDI_STATUS_NOTE_OFF || (command === MIDI_STATUS_NOTE_ON && d2 === 0)) {
      this._runWithHardwareInputGuard(() => {
        this._callbacks.onMidiNoteOff?.(channel, d1);
      });
    } else if (command === MIDI_STATUS_CC) {
      this._runWithHardwareInputGuard(() => {
        this._callbacks.onMidiCC?.(channel, d1, d2);
      });
    }
  }

  /** Tear down listeners and send MIDI Stop if clock was active. */
  dispose(): void {
    if (this._isClockPlaying) {
      this.sendClockStop();
    }
    this._detachInput();
    this._activeOutput = null;
    this._activeOutputAdapter = null;
    this._activeOutputNotes.clear();
    if (this._midiAccess) {
      this._midiAccess.onstatechange = null;
      this._midiAccess = null;
    }
    if (this._inputSelect && this._onInputSelectChange) {
      this._inputSelect.removeEventListener('change', this._onInputSelectChange);
    }
    if (this._outputSelect && this._onOutputSelectChange) {
      this._outputSelect.removeEventListener('change', this._onOutputSelectChange);
    }
    if (this._latencySlider && this._onLatencySliderInput) {
      this._latencySlider.removeEventListener('input', this._onLatencySliderInput);
    }
    if (this._latencyDecBtn && this._onLatencyDecClick) {
      this._latencyDecBtn.removeEventListener('click', this._onLatencyDecClick);
    }
    if (this._latencyIncBtn && this._onLatencyIncClick) {
      this._latencyIncBtn.removeEventListener('click', this._onLatencyIncClick);
    }
    this._onInputSelectChange = null;
    this._onOutputSelectChange = null;
    this._onLatencySliderInput = null;
    this._onLatencyDecClick = null;
    this._onLatencyIncClick = null;
  }

  private _runWithHardwareInputGuard(fn: () => void): void {
    this._hardwareInputGuardDepth += 1;
    try {
      fn();
    } finally {
      this._hardwareInputGuardDepth -= 1;
    }
  }

  private _isSamePortLoopback(): boolean {
    if (!this._activeInput || !this._activeOutput) return false;
    if (this._activeInput.id === this._activeOutput.id) return true;
    const inName = this._activeInput.name?.trim();
    const outName = this._activeOutput.name?.trim();
    return Boolean(inName && outName && inName === outName);
  }

  private _attachInput(input: MidiInputLike): void {
    this._detachInput();
    this._activeInput = input;
    input.onmidimessage = (event: MIDIMessageEvent) => this.handleMidiMessage(event);
  }

  private _detachInput(): void {
    if (this._activeInput) {
      this._activeInput.onmidimessage = null;
      this._activeInput = null;
    }
    this._resetRxClock();
  }

  private _attachOutput(output: MidiOutputLike): void {
    this._activeOutput = output;
    this._activeOutputAdapter = {
      id: output.id,
      name: output.name ?? 'MIDI Output',
      send: (data: number[], time?: number) => this.sendRaw(data, time),
      sendControlChange: (ccNumber: number, midiValue: number, channel: number) => {
        // Legacy IMidiOutput uses 1-based MIDI channel (1..16).
        this.sendControlChange(ccNumber, midiValue, Math.max(0, channel - 1));
      },
    };
  }

  private _resetRxClock(): void {
    this._lastRxClockMs = null;
    this._rxClockIntervals = [];
    this._rxClockCount = 0;
    this._lastReportedRxBpm = null;
  }

  private _handleIncomingClockPulse(tsMs: number): void {
    // Prevent our own outgoing clock from feeding back into local BPM on loopback ports.
    if (this._isClockPlaying && !this._externalTransportActive && this._isSamePortLoopback()) {
      return;
    }

    if (this._lastRxClockMs === null) {
      this._lastRxClockMs = tsMs;
      return;
    }

    const dt = tsMs - this._lastRxClockMs;
    this._lastRxClockMs = tsMs;

    if (dt > RX_CLOCK_GAP_RESET_MS) {
      this._rxClockIntervals = [];
      this._rxClockCount = 0;
      return;
    }
    if (dt < MIN_RX_CLOCK_INTERVAL_MS || dt > MAX_RX_CLOCK_INTERVAL_MS) {
      return;
    }

    this._rxClockIntervals.push(dt);
    if (this._rxClockIntervals.length > RX_CLOCK_WINDOW_SIZE) {
      this._rxClockIntervals.shift();
    }
    this._rxClockCount += 1;

    if (
      this._rxClockIntervals.length >= RX_CLOCK_MIN_SAMPLES &&
      this._rxClockCount % RX_CLOCK_MIN_SAMPLES === 0
    ) {
      const avgDt =
        this._rxClockIntervals.reduce((acc, v) => acc + v, 0) / this._rxClockIntervals.length;
      if (avgDt > 0) {
        const estimatedBpm = clampInt(60_000 / (avgDt * MIDI_PPQN), 30, 300);
        if (estimatedBpm !== this._lastReportedRxBpm) {
          this._lastReportedRxBpm = estimatedBpm;
          this._runWithHardwareInputGuard(() => {
            this._callbacks.onMidiClockBpm?.(estimatedBpm);
          });
        }
      }
    }
  }

  private _pruneExpiredOutputNotes(nowMs: number): void {
    for (const [key, entry] of this._activeOutputNotes) {
      if (entry.endTimeMs <= nowMs) {
        this._activeOutputNotes.delete(key);
      }
    }
  }

  private _flushActiveNotesOnOutput(output: MidiOutputLike, nowMs: number): void {
    if (output.state === 'disconnected') {
      this._activeOutputNotes.clear();
      return;
    }
    for (const { channel, note, endTimeMs } of this._activeOutputNotes.values()) {
      if (endTimeMs > nowMs) {
        this._safeSend(output, [MIDI_STATUS_NOTE_OFF | channel, note, 0], nowMs);
      }
    }
    this._activeOutputNotes.clear();
  }

  private _safeSend(output: MidiOutputLike, data: number[], timestampMs?: number): void {
    try {
      if (timestampMs !== undefined && Number.isFinite(timestampMs)) {
        output.send(data, timestampMs);
      } else {
        output.send(data);
      }
    } catch {
      // Ignore transient Web MIDI port send errors (e.g. abrupt hot-unplug).
    }
  }

  private _renderSelectOptions(
    select: HTMLSelectElement | null,
    ports: ReadonlyArray<{ id: string; name?: string | null }>,
    emptyLabel: string,
    fallbackName: string,
    selectedId: string,
  ): void {
    if (!select || !this._doc) return;
    select.replaceChildren();

    const noneOpt = this._doc.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = emptyLabel;
    select.appendChild(noneOpt);

    for (const port of ports) {
      const opt = this._doc.createElement('option');
      opt.value = port.id;
      opt.textContent = port.name || fallbackName;
      select.appendChild(opt);
    }

    select.value = selectedId && ports.some((p) => p.id === selectedId) ? selectedId : '';
  }

  private _updateDots(): void {
    const activeClass = `w-2 h-2 rounded-full bg-${this._themeColorName}-400 shadow-sm shadow-${this._themeColorName}-400`;
    const inactiveClass = 'w-2 h-2 rounded-full bg-slate-500';
    if (this._inputDot) {
      this._inputDot.className = this._activeInput ? activeClass : inactiveClass;
    }
    if (this._outputDot) {
      this._outputDot.className = this._activeOutput ? activeClass : inactiveClass;
    }
  }
}
