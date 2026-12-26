import type { SavedAppSnapshot, SavedMixerState, SavedRunSummary } from './room-store.ts';
import { createRoomId, sanitizeRoomText } from './room-store.ts';

export const MAX_RUN_EVENTS = 100_000;
export const CONTINUOUS_COALESCE_BEATS = 1 / 64;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type AutomationMixerField = 'fader' | 'mute' | 'solo' | 'delay';

/**
 * Compact beat-stamped automation event tuple:
 * - `[beat, 'p', parameterId, value]` — synth/FX parameter change (local UI, MIDI, or accepted remote CC)
 * - `[beat, 'b', bpm]` — BPM change
 * - `[beat, 'w', swingPct]` — swing percentage change
 * - `[beat, 'v', volume]` — master volume change
 * - `[beat, 'pat', patternPayload]` — pattern/mute/solo/preset/DynamicEQ state snapshot
 * - `[beat, 'm', channelKey, field, value]` — mixer strip or `'master'` change
 */
export type AutomationEvent =
  | [beat: number, kind: 'p', parameterId: string, value: number | string | boolean]
  | [beat: number, kind: 'b', bpm: number]
  | [beat: number, kind: 'w', swingPct: number]
  | [beat: number, kind: 'v', volume: number]
  | [beat: number, kind: 'pat', payload: Record<string, unknown>]
  | [
      beat: number,
      kind: 'm',
      channelKey: string,
      field: AutomationMixerField,
      value: number | boolean,
    ];

export interface JamSessionRun {
  runId: string;
  sessionId: string;
  startedAt: string;
  durationBeats: number;
  userName: string;
  userId: string;
  appType: string;
  initialSnapshot: SavedAppSnapshot;
  initialMixer?: SavedMixerState;
  events: AutomationEvent[];
  truncated?: boolean;
}

export interface RunStartMeta {
  sessionId: string;
  userName: string;
  userId: string;
  appType: string;
  startedAt?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 24 || value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasForbiddenKey(item, depth + 1)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function cloneSafeJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function roundBeat(beat: number): number {
  if (!Number.isFinite(beat) || beat < 0) return 0;
  return Math.round(beat * 10_000) / 10_000;
}

export function eventControlKey(event: AutomationEvent): string {
  switch (event[1]) {
    case 'p':
      return `p:${event[2]}`;
    case 'b':
      return 'b:bpm';
    case 'w':
      return 'w:swing';
    case 'v':
      return 'v:volume';
    case 'pat':
      return 'pat:pattern';
    case 'm':
      return `m:${event[2]}:${event[3]}`;
  }
}

export function isContinuousEvent(event: AutomationEvent): boolean {
  switch (event[1]) {
    case 'p':
      return typeof event[3] === 'number';
    case 'b':
    case 'w':
    case 'v':
      return true;
    case 'm':
      return event[3] === 'fader' || event[3] === 'delay';
    case 'pat':
      return false;
  }
}

function eventValueSignature(event: AutomationEvent): string {
  switch (event[1]) {
    case 'p':
      return typeof event[3] === 'number'
        ? `n:${Math.round(event[3] * 10_000) / 10_000}`
        : `${typeof event[3]}:${String(event[3])}`;
    case 'b':
    case 'w':
    case 'v':
      return `n:${Math.round(event[2] * 10_000) / 10_000}`;
    case 'm':
      return typeof event[4] === 'number'
        ? `n:${Math.round(event[4] * 10_000) / 10_000}`
        : `b:${String(event[4])}`;
    case 'pat':
      return JSON.stringify(event[2]);
  }
}

/**
 * In-memory beat-stamped recorder capturing local state mutations from beat `0.0`
 * until Stop. Performs zero storage I/O while recording.
 */
export class AutomationRecorder {
  private _meta: {
    runId: string;
    sessionId: string;
    startedAt: string;
    userName: string;
    userId: string;
    appType: string;
  } | null = null;
  private _initialSnapshot: SavedAppSnapshot | null = null;
  private _initialMixer: SavedMixerState | undefined;
  private _events: AutomationEvent[] = [];
  private _lastIndexByKey = new Map<string, number>();
  private _lastSigByKey = new Map<string, string>();
  private _truncated = false;
  private _maxEvents: number;
  private _coalesceBeats: number;

  constructor(options?: { maxEvents?: number; coalesceBeats?: number }) {
    this._maxEvents = options?.maxEvents ?? MAX_RUN_EVENTS;
    this._coalesceBeats = options?.coalesceBeats ?? CONTINUOUS_COALESCE_BEATS;
  }

  get isRecording(): boolean {
    return this._meta !== null;
  }

  get eventCount(): number {
    return this._events.length;
  }

  get isTruncated(): boolean {
    return this._truncated;
  }

  beginRun(
    meta: RunStartMeta,
    initialSnapshot: SavedAppSnapshot,
    initialMixer?: SavedMixerState,
  ): void {
    this._meta = {
      runId: `run-${createRoomId()}`,
      sessionId: meta.sessionId,
      startedAt: meta.startedAt ?? new Date().toISOString(),
      userName: sanitizeRoomText(meta.userName, 64, 'Jammer'),
      userId: sanitizeRoomText(meta.userId, 64, 'unknown-client'),
      appType: sanitizeRoomText(meta.appType, 64, 'unknown'),
    };
    this._initialSnapshot = cloneSafeJson(initialSnapshot);
    this._initialMixer = initialMixer ? cloneSafeJson(initialMixer) : undefined;
    this._events = [];
    this._lastIndexByKey.clear();
    this._lastSigByKey.clear();
    this._truncated = false;
  }

  recordEvent(event: AutomationEvent): boolean {
    if (!this._meta) return false;
    const normalized = this._normalizeEvent(event);
    const key = eventControlKey(normalized);
    const sig = eventValueSignature(normalized);

    if (this._lastSigByKey.get(key) === sig) {
      return false;
    }

    const lastIdx = this._lastIndexByKey.get(key);
    if (
      isContinuousEvent(normalized) &&
      lastIdx !== undefined &&
      this._events[lastIdx] &&
      Math.abs(normalized[0] - this._events[lastIdx][0]) < this._coalesceBeats
    ) {
      this._events[lastIdx] = normalized;
      this._lastSigByKey.set(key, sig);
      return true;
    }

    if (this._events.length >= this._maxEvents) {
      this._truncated = true;
      return false;
    }

    this._lastIndexByKey.set(key, this._events.length);
    this._lastSigByKey.set(key, sig);
    this._events.push(normalized);
    return true;
  }

  finishRun(durationBeats: number): JamSessionRun | null {
    if (!this._meta || !this._initialSnapshot) return null;
    const lastEventBeat = this._events.length > 0 ? this._events[this._events.length - 1][0] : 0;
    const safeDuration = roundBeat(Math.max(durationBeats, lastEventBeat));
    const run: JamSessionRun = {
      runId: this._meta.runId,
      sessionId: this._meta.sessionId,
      startedAt: this._meta.startedAt,
      durationBeats: safeDuration,
      userName: this._meta.userName,
      userId: this._meta.userId,
      appType: this._meta.appType,
      initialSnapshot: this._initialSnapshot,
      ...(this._initialMixer ? { initialMixer: this._initialMixer } : {}),
      events: this._events,
      ...(this._truncated ? { truncated: true } : {}),
    };
    this.discardRun();
    return run;
  }

  discardRun(): void {
    this._meta = null;
    this._initialSnapshot = null;
    this._initialMixer = undefined;
    this._events = [];
    this._lastIndexByKey.clear();
    this._lastSigByKey.clear();
    this._truncated = false;
  }

  private _normalizeEvent(event: AutomationEvent): AutomationEvent {
    const beat = roundBeat(event[0]);
    switch (event[1]) {
      case 'p':
        return [beat, 'p', event[2], event[3]];
      case 'b':
        return [beat, 'b', event[2]];
      case 'w':
        return [beat, 'w', event[2]];
      case 'v':
        return [beat, 'v', event[2]];
      case 'pat':
        return [beat, 'pat', cloneSafeJson(event[2])];
      case 'm':
        return [beat, 'm', event[2], event[3], event[4]];
    }
  }
}

/**
 * Beat-synchronized replay cursor with per-control live touch-override.
 */
export class AutomationPlayer {
  private _run: JamSessionRun | null = null;
  private _cursor = 0;
  private _active = false;
  private _touchedKeys = new Set<string>();

  loadRun(run: JamSessionRun | null): void {
    this._run = run;
    this._cursor = 0;
    this._touchedKeys.clear();
    this._active = false;
  }

  getLoadedRun(): JamSessionRun | null {
    return this._run;
  }

  get isLoaded(): boolean {
    return this._run !== null;
  }

  get isPlaying(): boolean {
    return this._active && this._run !== null;
  }

  startPlayback(): void {
    this._cursor = 0;
    this._touchedKeys.clear();
    this._active = this._run !== null;
  }

  stopPlayback(): void {
    this._active = false;
    this._cursor = 0;
    this._touchedKeys.clear();
  }

  /**
   * Suppresses automation replay for a specific control for the remainder of the
   * current playback pass so manual knob/slider tweaks never fight the replay.
   */
  markTouched(kind: AutomationEvent[1], key: string): void {
    if (!this._active) return;
    this._touchedKeys.add(`${kind}:${key}`);
  }

  isTouched(kind: AutomationEvent[1], key: string): boolean {
    return this._touchedKeys.has(`${kind}:${key}`);
  }

  drainDueEvents(currentBeat: number): AutomationEvent[] {
    if (!this._active || !this._run) return [];
    const due: AutomationEvent[] = [];
    const events = this._run.events;
    while (this._cursor < events.length && events[this._cursor][0] <= currentBeat) {
      const ev = events[this._cursor];
      this._cursor += 1;
      const key = eventControlKey(ev);
      if (this._touchedKeys.has(key)) continue;
      due.push(ev);
    }
    return due;
  }
}

export function summarizeJamSessionRun(run: JamSessionRun): SavedRunSummary {
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    startedAt: run.startedAt,
    durationBeats: roundBeat(run.durationBeats),
    eventCount: run.events.length,
    userName: run.userName,
    userId: run.userId,
    appType: run.appType,
  };
}

function sanitizeAutomationEvent(raw: unknown): AutomationEvent | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const beat = typeof raw[0] === 'number' && Number.isFinite(raw[0]) ? roundBeat(raw[0]) : null;
  if (beat === null) return null;
  const kind = raw[1];
  switch (kind) {
    case 'p': {
      if (raw.length < 4 || typeof raw[2] !== 'string') return null;
      const key = sanitizeRoomText(raw[2], 128, '');
      const val = raw[3];
      if (!key) return null;
      if (typeof val === 'number' && Number.isFinite(val)) return [beat, 'p', key, val];
      if (typeof val === 'string') return [beat, 'p', key, val.slice(0, 128)];
      if (typeof val === 'boolean') return [beat, 'p', key, val];
      return null;
    }
    case 'b': {
      if (typeof raw[2] !== 'number' || !Number.isFinite(raw[2])) return null;
      return [beat, 'b', Math.max(30, Math.min(300, Math.round(raw[2])))];
    }
    case 'w': {
      if (typeof raw[2] !== 'number' || !Number.isFinite(raw[2])) return null;
      return [beat, 'w', Math.max(0, Math.min(100, Math.round(raw[2])))];
    }
    case 'v': {
      if (typeof raw[2] !== 'number' || !Number.isFinite(raw[2])) return null;
      return [beat, 'v', Math.max(0, Math.min(100, raw[2]))];
    }
    case 'pat': {
      if (!isPlainRecord(raw[2]) || hasForbiddenKey(raw[2])) return null;
      return [beat, 'pat', cloneSafeJson(raw[2])];
    }
    case 'm': {
      if (raw.length < 5 || typeof raw[2] !== 'string') return null;
      const channelKey = sanitizeRoomText(raw[2], 140, '');
      const field = raw[3];
      const val = raw[4];
      if (!channelKey) return null;
      if (field === 'fader' || field === 'delay') {
        if (typeof val !== 'number' || !Number.isFinite(val)) return null;
        return [beat, 'm', channelKey, field, val];
      }
      if (field === 'mute' || field === 'solo') {
        return [beat, 'm', channelKey, field, Boolean(val)];
      }
      return null;
    }
    default:
      return null;
  }
}

export function sanitizeJamSessionRun(raw: unknown): JamSessionRun | null {
  if (!isPlainRecord(raw) || hasForbiddenKey(raw)) return null;
  const runId = sanitizeRoomText(raw.runId, 80, '');
  const sessionId = sanitizeRoomText(raw.sessionId, 80, '');
  if (!runId || !sessionId) return null;

  const nowIso = new Date().toISOString();
  const startedAtRaw = typeof raw.startedAt === 'string' ? raw.startedAt : nowIso;
  const startedAt = Number.isFinite(Date.parse(startedAtRaw))
    ? new Date(Date.parse(startedAtRaw)).toISOString()
    : nowIso;
  const durationBeats =
    typeof raw.durationBeats === 'number' && Number.isFinite(raw.durationBeats)
      ? roundBeat(raw.durationBeats)
      : 0;
  const userName = sanitizeRoomText(raw.userName, 64, 'Jammer');
  const userId = sanitizeRoomText(raw.userId, 64, 'unknown-client');
  const appType = sanitizeRoomText(raw.appType, 64, 'unknown');

  if (!isPlainRecord(raw.initialSnapshot)) return null;
  const snap = cloneSafeJson(raw.initialSnapshot) as unknown as SavedAppSnapshot;
  if (typeof snap.appType !== 'string' || !isPlainRecord(snap.state)) return null;

  const events: AutomationEvent[] = [];
  if (Array.isArray(raw.events)) {
    for (const item of raw.events) {
      if (events.length >= MAX_RUN_EVENTS) break;
      const sanitized = sanitizeAutomationEvent(item);
      if (sanitized) events.push(sanitized);
    }
  }
  events.sort((a, b) => a[0] - b[0]);

  const out: JamSessionRun = {
    runId,
    sessionId,
    startedAt,
    durationBeats,
    userName,
    userId,
    appType,
    initialSnapshot: snap,
    events,
  };
  if (isPlainRecord(raw.initialMixer)) {
    out.initialMixer = cloneSafeJson(raw.initialMixer) as unknown as SavedMixerState;
  }
  if (raw.truncated === true) {
    out.truncated = true;
  }
  return out;
}
