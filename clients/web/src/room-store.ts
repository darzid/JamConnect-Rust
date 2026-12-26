import {
  clampChannelDelayMs,
  type MixerChannelState,
  type MixerMasterState,
} from './mixer.ts';
import {
  Permissions,
  clampAudioLatencyCompMs,
  type PeerInfo,
} from './types.ts';

export const ROOM_BUNDLE_SCHEMA = 'jamconnect.rooms.v1' as const;
export const SESSION_BUNDLE_SCHEMA = 'jamconnect.sessions.v1' as const;
export const ROOMS_STORAGE_KEY = 'jamconnect.rooms.v1';
export const SESSIONS_STORAGE_KEY = 'jamconnect.sessions.v1';
export const ACTIVE_ROOM_STORAGE_KEY = 'jamconnect.activeRoomId.v1';
export const ACTIVE_SESSION_STORAGE_KEY = 'jamconnect.activeSessionId.v1';
export const LOCAL_CLIENT_ID_STORAGE_KEY = 'jamconnect.clientId.v1';
export const USERNAME_STORAGE_KEY = 'jamconnect.username.v1';
export const MAX_IMPORT_BUNDLE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_IMPORT_BUNDLE_WITH_RUNS_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_SAVED_ROOMS = 100;
export const MAX_SAVED_PEERS_PER_ROOM = 64;
export const MAX_SAVED_CHANNELS_PER_ROOM = 64;
export const MAX_RUN_SUMMARIES_PER_SESSION = 200;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STRIP_CHARS_RE = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SavedPeerRecord {
  peerKey: string;
  displayName: string;
  appType: string;
  permissions: number;
  isMixer: boolean;
  lastSeenAt: string;
}

export interface SavedMixerChannelState {
  label: string;
  appType: string;
  faderNorm: number;
  delayMs: number;
  muted: boolean;
  solo: boolean;
}

export interface SavedMixerState {
  masterFaderNorm: number;
  masterMuted: boolean;
  localChannel?: SavedMixerChannelState;
  channelsByPeerKey: Record<string, SavedMixerChannelState>;
}

export interface SavedAppSnapshot {
  appType: string;
  bpm: number;
  swingPct: number;
  volume?: number;
  state: Record<string, unknown>;
}

export interface SavedRunSummary {
  runId: string;
  sessionId: string;
  startedAt: string;
  durationBeats: number;
  eventCount: number;
  userName: string;
  userId: string;
  appType: string;
}

export interface SavedJamRoom {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  role: 'host' | 'guest';
  localDisplayName: string;
  localClientId: string;
  appType: string;
  bpm: number;
  audioLatencyCompMs: number;
  mixerAssignedToLocal: boolean;
  peers: SavedPeerRecord[];
  mixer: SavedMixerState;
  appSnapshots: Record<string, SavedAppSnapshot>;
  runs?: SavedRunSummary[];
}

export type SavedJamSession = SavedJamRoom;

export interface ExportedRoomsBundle {
  schema: typeof ROOM_BUNDLE_SCHEMA;
  exportedAt: string;
  rooms: SavedJamRoom[];
}

export interface ExportedSessionsBundle {
  schema: typeof SESSION_BUNDLE_SCHEMA;
  exportedAt: string;
  sessions: SavedJamSession[];
  runs?: unknown[];
}

export interface ImportRoomsResult {
  imported: SavedJamRoom[];
  created: number;
  updated: number;
  skipped: number;
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Storage access can throw in restricted browser contexts.
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clamp01(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, value));
}

function clampBpm(value: unknown, fallback = 120): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(30, Math.min(300, Math.round(value)));
}

function clampSwingPct(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

function clampIsoTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value !== 'string') return fallbackIso;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return fallbackIso;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return fallbackIso;
  return new Date(parsed).toISOString();
}

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteCount; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length * 3;
}

/**
 * Strips control, zero-width, and BiDi formatting characters before trimming
 * and truncating to `maxLen`.
 */
export function sanitizeRoomText(raw: unknown, maxLen: number, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(STRIP_CHARS_RE, '').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, maxLen);
}

/**
 * Canonical cross-session peer key used to match returning peers and mixer strips.
 */
export function makePeerIdentityKey(displayName: string, appType: string): string {
  const name = sanitizeRoomText(displayName, 64, 'jammer').toLowerCase();
  const app = sanitizeRoomText(appType, 64, 'unknown').toLowerCase();
  return `${name}::${app}`;
}

export function createRoomId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `room-${randomHex(8)}`;
}

export const createSessionId = createRoomId;

/**
 * Generates a random 7-digit default username such as `user1357486`.
 */
export function generateRandomUsername(): string {
  let num: number;
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    num = 1_000_000 + (buf[0] % 9_000_000);
  } else {
    num = 1_000_000 + Math.floor(Math.random() * 9_000_000);
  }
  return `user${num}`;
}

export function getOrCreateLocalUsername(storage?: StorageLike | null): string {
  const store = storage === undefined ? defaultStorage() : storage;
  if (store) {
    try {
      const existing = store.getItem(USERNAME_STORAGE_KEY);
      const cleaned = sanitizeRoomText(existing, 40, '');
      if (cleaned) return cleaned;
    } catch {
      // Ignore storage read errors.
    }
  }
  const generated = generateRandomUsername();
  if (store) {
    try {
      store.setItem(USERNAME_STORAGE_KEY, generated);
    } catch {
      // Ignore storage write errors.
    }
  }
  return generated;
}

export function setLocalUsername(username: string, storage?: StorageLike | null): string {
  const cleaned = sanitizeRoomText(username, 40, '');
  if (!cleaned) {
    return getOrCreateLocalUsername(storage);
  }
  const store = storage === undefined ? defaultStorage() : storage;
  if (store) {
    try {
      store.setItem(USERNAME_STORAGE_KEY, cleaned);
    } catch {
      // Ignore storage write errors.
    }
  }
  return cleaned;
}

/**
 * Formats the default Jam Session name in local time: `"Jam Session YYYY-MM-DD HH:mm"`.
 */
export function formatDefaultSessionName(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  return `Jam Session ${y}-${m}-${d} ${hh}:${mm}`;
}

/**
 * Returns unique display names for participants in a Jam Session (local user first).
 */
export function listSessionParticipants(
  session: Pick<SavedJamSession, 'localDisplayName' | 'peers'>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const cleaned = sanitizeRoomText(raw, 64, '');
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };
  add(session.localDisplayName);
  for (const peer of session.peers) {
    add(peer.displayName);
  }
  return out;
}

/**
 * Formats a Jam Session list row title including participants, e.g.
 * `"Jam Session 2026-12-25 21:30 - Pete, Sam, Tom"`.
 */
export function formatSessionListTitle(
  session: Pick<SavedJamSession, 'name' | 'localDisplayName' | 'peers'>,
): string {
  const participants = listSessionParticipants(session);
  if (participants.length === 0) return session.name;
  return `${session.name} - ${participants.join(', ')}`;
}

export function getOrCreateLocalClientId(storage?: StorageLike | null): string {
  const store = storage === undefined ? defaultStorage() : storage;
  if (store) {
    try {
      const existing = store.getItem(LOCAL_CLIENT_ID_STORAGE_KEY);
      const cleaned = sanitizeRoomText(existing, 64, '');
      if (cleaned) return cleaned;
    } catch {
      // Ignore storage read errors.
    }
  }
  const generated =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `client-${randomHex(12)}`;
  if (store) {
    try {
      store.setItem(LOCAL_CLIENT_ID_STORAGE_KEY, generated);
    } catch {
      // Ignore storage write errors.
    }
  }
  return generated;
}

export function createEmptyMixerState(): SavedMixerState {
  return {
    masterFaderNorm: 0.8,
    masterMuted: false,
    channelsByPeerKey: {},
  };
}

/**
 * Rejects dangerous prototype-pollution keys anywhere in an imported object tree.
 */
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
    if (FORBIDDEN_KEYS.has(key)) {
      return true;
    }
    if (hasForbiddenKey((value as Record<string, unknown>)[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

function cloneSafeJson(value: unknown, depth = 0): unknown {
  if (depth > 24) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneSafeJson(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue;
      out[key] = cloneSafeJson(val, depth + 1);
    }
    return out;
  }
  return null;
}

function sanitizeMixerChannel(raw: unknown): SavedMixerChannelState | null {
  if (!isPlainRecord(raw)) return null;
  const label = sanitizeRoomText(raw.label, 64, 'Channel');
  const appType = sanitizeRoomText(raw.appType, 64, 'unknown');
  return {
    label,
    appType,
    faderNorm: clamp01(raw.faderNorm, 0.75),
    delayMs: clampChannelDelayMs(typeof raw.delayMs === 'number' ? raw.delayMs : 0),
    muted: Boolean(raw.muted),
    solo: Boolean(raw.solo),
  };
}

function sanitizeMixerState(raw: unknown): SavedMixerState {
  if (!isPlainRecord(raw)) {
    return createEmptyMixerState();
  }
  const channelsByPeerKey: Record<string, SavedMixerChannelState> = {};
  if (isPlainRecord(raw.channelsByPeerKey)) {
    let count = 0;
    for (const [key, val] of Object.entries(raw.channelsByPeerKey)) {
      if (FORBIDDEN_KEYS.has(key) || count >= MAX_SAVED_CHANNELS_PER_ROOM) continue;
      const sanitizedKey = sanitizeRoomText(key, 140, '');
      const sanitizedChannel = sanitizeMixerChannel(val);
      if (!sanitizedKey || !sanitizedChannel) continue;
      channelsByPeerKey[sanitizedKey] = sanitizedChannel;
      count += 1;
    }
  }
  const localChannel = raw.localChannel ? sanitizeMixerChannel(raw.localChannel) : null;
  const state: SavedMixerState = {
    masterFaderNorm: clamp01(raw.masterFaderNorm, 0.8),
    masterMuted: Boolean(raw.masterMuted),
    channelsByPeerKey,
  };
  if (localChannel) {
    state.localChannel = localChannel;
  }
  return state;
}

function sanitizePeerRecord(raw: unknown, fallbackIso: string): SavedPeerRecord | null {
  if (!isPlainRecord(raw)) return null;
  const displayName = sanitizeRoomText(raw.displayName, 64, 'Jammer');
  const appType = sanitizeRoomText(raw.appType, 64, 'unknown');
  const peerKey = sanitizeRoomText(
    raw.peerKey,
    140,
    makePeerIdentityKey(displayName, appType),
  );
  const rawPerms =
    typeof raw.permissions === 'number' && Number.isFinite(raw.permissions)
      ? Math.trunc(raw.permissions)
      : Permissions.DEFAULT_GUEST;
  return {
    peerKey,
    displayName,
    appType,
    permissions: rawPerms & Permissions.ALL,
    isMixer: Boolean(raw.isMixer),
    lastSeenAt: clampIsoTimestamp(raw.lastSeenAt, fallbackIso),
  };
}

function sanitizeAppSnapshot(rawKey: string, raw: unknown): SavedAppSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  if (hasForbiddenKey(raw)) return null;
  const appType = sanitizeRoomText(raw.appType ?? rawKey, 64, 'unknown');
  const stateObj = isPlainRecord(raw.state)
    ? (cloneSafeJson(raw.state) as Record<string, unknown>)
    : {};
  const snapshot: SavedAppSnapshot = {
    appType,
    bpm: clampBpm(raw.bpm, 120),
    swingPct: clampSwingPct(raw.swingPct, 0),
    state: stateObj,
  };
  if (typeof raw.volume === 'number' && Number.isFinite(raw.volume)) {
    snapshot.volume = Math.max(0, Math.min(100, raw.volume));
  }
  return snapshot;
}

function sanitizeRunSummary(raw: unknown, fallbackIso: string): SavedRunSummary | null {
  if (!isPlainRecord(raw)) return null;
  const runId = sanitizeRoomText(raw.runId, 80, '');
  const sessionId = sanitizeRoomText(raw.sessionId, 80, '');
  if (!runId || !sessionId) return null;
  const durationBeats =
    typeof raw.durationBeats === 'number' && Number.isFinite(raw.durationBeats)
      ? Math.max(0, raw.durationBeats)
      : 0;
  const eventCount =
    typeof raw.eventCount === 'number' && Number.isFinite(raw.eventCount)
      ? Math.max(0, Math.trunc(raw.eventCount))
      : 0;
  return {
    runId,
    sessionId,
    startedAt: clampIsoTimestamp(raw.startedAt, fallbackIso),
    durationBeats,
    eventCount,
    userName: sanitizeRoomText(raw.userName, 64, 'Jammer'),
    userId: sanitizeRoomText(raw.userId, 64, 'unknown-client'),
    appType: sanitizeRoomText(raw.appType, 64, 'unknown'),
  };
}

/**
 * Validates and sanitizes an untrusted Jam Session / room record from `localStorage`
 * or an imported JSON bundle. Returns `null` when structurally invalid or unsafe.
 */
export function sanitizeSavedRoom(raw: unknown): SavedJamRoom | null {
  if (!isPlainRecord(raw)) return null;
  if (hasForbiddenKey(raw)) return null;

  const id = sanitizeRoomText(raw.id, 80, '');
  const name = sanitizeRoomText(raw.name, 64, '');
  if (!id || !name) return null;

  const role = raw.role === 'host' || raw.role === 'guest' ? raw.role : null;
  if (!role) return null;

  const nowIso = new Date().toISOString();
  const createdAt = clampIsoTimestamp(raw.createdAt, nowIso);
  const updatedAt = clampIsoTimestamp(raw.updatedAt, createdAt);
  const localDisplayName = sanitizeRoomText(raw.localDisplayName, 64, 'Jammer');
  const localClientId = sanitizeRoomText(raw.localClientId, 64, 'unknown-client');
  const appType = sanitizeRoomText(raw.appType, 64, 'unknown');
  const bpm = clampBpm(raw.bpm, 120);
  const audioLatencyCompMs = clampAudioLatencyCompMs(
    typeof raw.audioLatencyCompMs === 'number' ? raw.audioLatencyCompMs : 0,
  );

  const peers: SavedPeerRecord[] = [];
  const seenKeys = new Set<string>();
  if (Array.isArray(raw.peers)) {
    for (const p of raw.peers) {
      if (peers.length >= MAX_SAVED_PEERS_PER_ROOM) break;
      const sanitized = sanitizePeerRecord(p, updatedAt);
      if (!sanitized || seenKeys.has(sanitized.peerKey)) continue;
      seenKeys.add(sanitized.peerKey);
      peers.push(sanitized);
    }
  }

  const mixer = sanitizeMixerState(raw.mixer);

  const appSnapshots: Record<string, SavedAppSnapshot> = {};
  if (isPlainRecord(raw.appSnapshots)) {
    for (const [key, val] of Object.entries(raw.appSnapshots)) {
      if (FORBIDDEN_KEYS.has(key)) return null;
      const safeKey = sanitizeRoomText(key, 64, '');
      const snap = sanitizeAppSnapshot(safeKey, val);
      if (!safeKey || !snap) continue;
      appSnapshots[safeKey] = snap;
    }
  }

  const result: SavedJamRoom = {
    id,
    name,
    createdAt,
    updatedAt,
    role,
    localDisplayName,
    localClientId,
    appType,
    bpm,
    audioLatencyCompMs,
    mixerAssignedToLocal: Boolean(raw.mixerAssignedToLocal),
    peers,
    mixer,
    appSnapshots,
  };

  if (Array.isArray(raw.runs)) {
    const runs: SavedRunSummary[] = [];
    const seenRunIds = new Set<string>();
    for (const item of raw.runs) {
      if (runs.length >= MAX_RUN_SUMMARIES_PER_SESSION) break;
      const summary = sanitizeRunSummary(item, updatedAt);
      if (!summary || seenRunIds.has(summary.runId)) continue;
      seenRunIds.add(summary.runId);
      runs.push(summary);
    }
    if (runs.length > 0) {
      result.runs = runs;
    }
  }

  return result;
}

export const sanitizeSavedSession = sanitizeSavedRoom;

/**
 * Matches a returning peer against saved records (exact `displayName::appType`
 * key first, then case-insensitive `displayName` fallback).
 */
export function findSavedPeer(
  room: SavedJamRoom,
  peer: Pick<PeerInfo, 'displayName' | 'appType'>,
): SavedPeerRecord | null {
  const exactKey = makePeerIdentityKey(peer.displayName, peer.appType);
  const exact = room.peers.find((p) => p.peerKey === exactKey);
  if (exact) return exact;

  const nameLower = sanitizeRoomText(peer.displayName, 64, '').toLowerCase();
  if (!nameLower) return null;
  return room.peers.find((p) => p.displayName.trim().toLowerCase() === nameLower) ?? null;
}

/**
 * Matches a returning peer's audio stream against saved mixer channel strips.
 */
export function findSavedMixerChannel(
  room: SavedJamRoom,
  peer: Pick<PeerInfo, 'displayName' | 'appType'>,
): SavedMixerChannelState | null {
  const exactKey = makePeerIdentityKey(peer.displayName, peer.appType);
  const exact = Object.prototype.hasOwnProperty.call(room.mixer.channelsByPeerKey, exactKey)
    ? room.mixer.channelsByPeerKey[exactKey]
    : undefined;
  if (exact) return exact;

  const nameLower = sanitizeRoomText(peer.displayName, 64, '').toLowerCase();
  if (!nameLower) return null;
  const prefix = `${nameLower}::`;
  for (const [key, ch] of Object.entries(room.mixer.channelsByPeerKey)) {
    if (key.startsWith(prefix)) return ch;
    if (ch.label.trim().toLowerCase() === nameLower) return ch;
  }
  return null;
}

/**
 * Merges live remote peers into previously saved peer records so offline peers
 * from earlier sessions (e.g., Gabi absent on Tuesday) are preserved.
 */
export function mergeSavedPeers(
  existing: ReadonlyArray<SavedPeerRecord>,
  livePeers: ReadonlyArray<PeerInfo>,
  localPeerId: number | null,
  mixerPeerId: number | null,
  nowIso: string,
): SavedPeerRecord[] {
  const byKey = new Map<string, SavedPeerRecord>();
  const hasLiveMixerAssignment = mixerPeerId !== null;

  for (const rec of existing) {
    byKey.set(rec.peerKey, {
      ...rec,
      // When a live mixer assignment is active, clear stale mixer flags before
      // applying the live owner so at most one peer holds Mixer.
      isMixer: hasLiveMixerAssignment ? false : rec.isMixer,
    });
  }

  for (const peer of livePeers) {
    if (localPeerId !== null && peer.peerId === localPeerId) continue;
    const displayName = sanitizeRoomText(peer.displayName, 64, 'Jammer');
    const appType = sanitizeRoomText(peer.appType, 64, 'unknown');
    const peerKey = makePeerIdentityKey(displayName, appType);
    byKey.set(peerKey, {
      peerKey,
      displayName,
      appType,
      permissions: peer.permissions & Permissions.ALL,
      isMixer: mixerPeerId !== null && peer.peerId === mixerPeerId,
      lastSeenAt: nowIso,
    });
  }

  return Array.from(byKey.values()).slice(0, MAX_SAVED_PEERS_PER_ROOM);
}

/**
 * Merges live mixer master/channel settings into existing saved mixer state,
 * preserving strips for peers that are currently offline.
 */
export function mergeSavedMixerState(
  existing: SavedMixerState | undefined,
  master: MixerMasterState,
  channels: ReadonlyArray<MixerChannelState>,
  livePeers: ReadonlyArray<PeerInfo>,
): SavedMixerState {
  const channelsByPeerKey: Record<string, SavedMixerChannelState> = {};
  if (existing?.channelsByPeerKey) {
    for (const [key, ch] of Object.entries(existing.channelsByPeerKey)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      channelsByPeerKey[key] = { ...ch };
    }
  }

  let localChannel: SavedMixerChannelState | undefined = existing?.localChannel
    ? { ...existing.localChannel }
    : undefined;

  for (const ch of channels) {
    const entry: SavedMixerChannelState = {
      label: sanitizeRoomText(ch.label, 64, 'Channel'),
      appType: sanitizeRoomText(ch.appType, 64, 'unknown'),
      faderNorm: clamp01(ch.faderNorm, 0.75),
      delayMs: clampChannelDelayMs(ch.delayMs),
      muted: Boolean(ch.muted),
      solo: Boolean(ch.solo),
    };
    if (ch.isLocal) {
      localChannel = entry;
      continue;
    }
    const peer =
      ch.peerId !== null ? livePeers.find((p) => p.peerId === ch.peerId) : undefined;
    const key = makePeerIdentityKey(
      peer?.displayName ?? ch.label,
      peer?.appType ?? ch.appType,
    );
    channelsByPeerKey[key] = entry;
  }

  const next: SavedMixerState = {
    masterFaderNorm: clamp01(master.faderNorm, 0.8),
    masterMuted: Boolean(master.muted),
    channelsByPeerKey,
  };
  if (localChannel) {
    next.localChannel = localChannel;
  }
  return next;
}

/**
 * Parses and strictly validates an exported `jamconnect.sessions.v1` (or legacy
 * `jamconnect.rooms.v1`) JSON bundle. Returns `null` if the payload is oversized,
 * invalid JSON, wrong schema, or contains dangerous keys (`__proto__`, `constructor`, `prototype`).
 */
export function parseAndValidateRoomsBundle(
  jsonText: string,
  maxBytes: number = MAX_IMPORT_BUNDLE_BYTES,
): { rooms: SavedJamRoom[]; skipped: number; runs?: unknown[]; schema: string } | null {
  if (typeof jsonText !== 'string') return null;
  if (utf8ByteLength(jsonText) > maxBytes) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  if (!isPlainRecord(parsed)) return null;
  if (hasForbiddenKey(parsed)) return null;

  let rawItems: unknown[] | null = null;
  let schema = '';
  if (parsed.schema === SESSION_BUNDLE_SCHEMA && Array.isArray(parsed.sessions)) {
    rawItems = parsed.sessions;
    schema = SESSION_BUNDLE_SCHEMA;
  } else if (parsed.schema === ROOM_BUNDLE_SCHEMA && Array.isArray(parsed.rooms)) {
    rawItems = parsed.rooms;
    schema = ROOM_BUNDLE_SCHEMA;
  } else {
    return null;
  }

  const rooms: SavedJamRoom[] = [];
  const seenIds = new Set<string>();
  let skipped = 0;

  for (const item of rawItems) {
    if (rooms.length >= MAX_SAVED_ROOMS) {
      skipped += 1;
      continue;
    }
    const sanitized = sanitizeSavedRoom(item);
    if (!sanitized || seenIds.has(sanitized.id)) {
      skipped += 1;
      continue;
    }
    seenIds.add(sanitized.id);
    rooms.push(sanitized);
  }

  const result: { rooms: SavedJamRoom[]; skipped: number; runs?: unknown[]; schema: string } = {
    rooms,
    skipped,
    schema,
  };
  if (Array.isArray(parsed.runs)) {
    result.runs = parsed.runs;
  }
  return result;
}

export const parseAndValidateSessionsBundle = parseAndValidateRoomsBundle;

export function buildRoomsExportFilename(
  rooms: ReadonlyArray<Pick<SavedJamRoom, 'name'>>,
  now: Date = new Date(),
): string {
  const datePart = now.toISOString().slice(0, 10);
  if (rooms.length === 1) {
    const slug = sanitizeRoomText(rooms[0].name, 40, 'room')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return `jamconnect-room-${slug || 'room'}-${datePart}.json`;
  }
  return `jamconnect-rooms-${rooms.length}-${datePart}.json`;
}

export function buildSessionsExportFilename(
  sessions: ReadonlyArray<Pick<SavedJamSession, 'name'>>,
  now: Date = new Date(),
): string {
  const datePart = now.toISOString().slice(0, 10);
  if (sessions.length === 1) {
    const slug = sanitizeRoomText(sessions[0].name, 40, 'session')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return `jamconnect-session-${slug || 'session'}-${datePart}.json`;
  }
  return `jamconnect-sessions-${sessions.length}-${datePart}.json`;
}

/**
 * Serverless `localStorage`-backed store for Jam Sessions (formerly hibernated rooms).
 * Seamlessly migrates any legacy `jamconnect.rooms.v1` records on first read.
 */
export class RoomStore {
  private _storage: StorageLike | null;
  private _migrated = false;

  constructor(storage?: StorageLike | null) {
    this._storage = storage === undefined ? defaultStorage() : storage;
  }

  getStorage(): StorageLike | null {
    return this._storage;
  }

  private _ensureMigrated(): void {
    if (this._migrated || !this._storage) return;
    this._migrated = true;
    try {
      const existingSessions = this._storage.getItem(SESSIONS_STORAGE_KEY);
      if (!existingSessions) {
        const legacyRooms = this._storage.getItem(ROOMS_STORAGE_KEY);
        if (legacyRooms) {
          this._storage.setItem(SESSIONS_STORAGE_KEY, legacyRooms);
        }
      }
      const existingActive = this._storage.getItem(ACTIVE_SESSION_STORAGE_KEY);
      if (!existingActive) {
        const legacyActive = this._storage.getItem(ACTIVE_ROOM_STORAGE_KEY);
        if (legacyActive) {
          this._storage.setItem(ACTIVE_SESSION_STORAGE_KEY, legacyActive);
        }
      }
    } catch {
      // Ignore storage access errors during migration.
    }
  }

  listRooms(): SavedJamRoom[] {
    const rooms = this._readAll();
    rooms.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return rooms;
  }

  listSessions(): SavedJamSession[] {
    return this.listRooms();
  }

  getLocalClientId(): string {
    return getOrCreateLocalClientId(this._storage);
  }

  getLocalUsername(): string {
    return getOrCreateLocalUsername(this._storage);
  }

  setLocalUsername(username: string): string {
    return setLocalUsername(username, this._storage);
  }

  getRoom(id: string): SavedJamRoom | null {
    if (!id) return null;
    return this._readAll().find((r) => r.id === id) ?? null;
  }

  getSession(id: string): SavedJamSession | null {
    return this.getRoom(id);
  }

  getActiveRoomId(): string | null {
    if (!this._storage) return null;
    this._ensureMigrated();
    try {
      const id = this._storage.getItem(ACTIVE_SESSION_STORAGE_KEY);
      if (!id) return null;
      return this.getRoom(id) ? id : null;
    } catch {
      return null;
    }
  }

  getActiveSessionId(): string | null {
    return this.getActiveRoomId();
  }

  setActiveRoomId(id: string | null): void {
    if (!this._storage) return;
    this._ensureMigrated();
    try {
      if (!id) {
        this._storage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
        this._storage.removeItem(ACTIVE_ROOM_STORAGE_KEY);
      } else {
        this._storage.setItem(ACTIVE_SESSION_STORAGE_KEY, id);
      }
    } catch {
      // Ignore storage write errors.
    }
  }

  setActiveSessionId(id: string | null): void {
    this.setActiveRoomId(id);
  }

  saveRoom(room: SavedJamRoom): SavedJamRoom {
    const sanitized = sanitizeSavedRoom(room);
    if (!sanitized) {
      throw new Error('Invalid Jam Session record');
    }
    const rooms = this._readAll();
    const idx = rooms.findIndex((r) => r.id === sanitized.id);
    if (idx >= 0) {
      rooms[idx] = sanitized;
    } else {
      rooms.unshift(sanitized);
    }
    this._writeAll(rooms.slice(0, MAX_SAVED_ROOMS));
    return sanitized;
  }

  saveSession(session: SavedJamSession): SavedJamSession {
    return this.saveRoom(session);
  }

  renameRoom(id: string, nextName: string): SavedJamRoom | null {
    const cleaned = sanitizeRoomText(nextName, 64, '');
    if (!cleaned) return null;
    const rooms = this._readAll();
    const idx = rooms.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    const updated: SavedJamRoom = {
      ...rooms[idx],
      name: cleaned,
      updatedAt: new Date().toISOString(),
    };
    rooms[idx] = updated;
    this._writeAll(rooms);
    return updated;
  }

  renameSession(id: string, nextName: string): SavedJamSession | null {
    return this.renameRoom(id, nextName);
  }

  deleteRoom(id: string): boolean {
    const rooms = this._readAll();
    const next = rooms.filter((r) => r.id !== id);
    if (next.length === rooms.length) return false;
    this._writeAll(next);
    if (this.getActiveRoomIdRaw() === id) {
      this.setActiveRoomId(null);
    }
    return true;
  }

  deleteSession(id: string): boolean {
    return this.deleteRoom(id);
  }

  exportRooms(roomIds?: ReadonlyArray<string>): ExportedRoomsBundle {
    const all = this.listRooms();
    const selected =
      roomIds && roomIds.length > 0
        ? all.filter((r) => roomIds.includes(r.id))
        : all;
    return {
      schema: ROOM_BUNDLE_SCHEMA,
      exportedAt: new Date().toISOString(),
      rooms: selected,
    };
  }

  exportSessions(
    sessionIds?: ReadonlyArray<string>,
    runs?: unknown[],
  ): ExportedSessionsBundle {
    const all = this.listRooms();
    const selected =
      sessionIds && sessionIds.length > 0
        ? all.filter((r) => sessionIds.includes(r.id))
        : all;
    const bundle: ExportedSessionsBundle = {
      schema: SESSION_BUNDLE_SCHEMA,
      exportedAt: new Date().toISOString(),
      sessions: selected,
    };
    if (runs && runs.length > 0) {
      bundle.runs = runs;
    }
    return bundle;
  }

  importBundleJson(
    jsonText: string,
    maxBytes: number = MAX_IMPORT_BUNDLE_BYTES,
  ): ImportRoomsResult & { rawRuns?: unknown[] } {
    const parsed = parseAndValidateRoomsBundle(jsonText, maxBytes);
    if (!parsed) {
      throw new Error(
        `Invalid Jam Session bundle: expected ${SESSION_BUNDLE_SCHEMA} or ${ROOM_BUNDLE_SCHEMA} JSON under ${Math.round(
          maxBytes / (1024 * 1024),
        )} MiB`,
      );
    }
    const existing = this._readAll();
    const byId = new Map<string, SavedJamRoom>(existing.map((r) => [r.id, r]));
    let created = 0;
    let updated = 0;

    for (const room of parsed.rooms) {
      if (byId.has(room.id)) {
        updated += 1;
      } else {
        created += 1;
      }
      byId.set(room.id, room);
    }

    const merged = Array.from(byId.values())
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, MAX_SAVED_ROOMS);
    this._writeAll(merged);

    const out: ImportRoomsResult & { rawRuns?: unknown[] } = {
      imported: parsed.rooms,
      created,
      updated,
      skipped: parsed.skipped,
    };
    if (parsed.runs) {
      out.rawRuns = parsed.runs;
    }
    return out;
  }

  private getActiveRoomIdRaw(): string | null {
    if (!this._storage) return null;
    this._ensureMigrated();
    try {
      return this._storage.getItem(ACTIVE_SESSION_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  private _readAll(): SavedJamRoom[] {
    if (!this._storage) return [];
    this._ensureMigrated();
    try {
      const raw = this._storage.getItem(SESSIONS_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || hasForbiddenKey(parsed)) return [];
      const valid: SavedJamRoom[] = [];
      const seen = new Set<string>();
      for (const item of parsed) {
        if (valid.length >= MAX_SAVED_ROOMS) break;
        const sanitized = sanitizeSavedRoom(item);
        if (!sanitized || seen.has(sanitized.id)) continue;
        seen.add(sanitized.id);
        valid.push(sanitized);
      }
      return valid;
    } catch {
      return [];
    }
  }

  private _writeAll(rooms: SavedJamRoom[]): void {
    if (!this._storage) return;
    this._ensureMigrated();
    try {
      this._storage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(rooms));
    } catch {
      // Ignore quota / storage errors.
    }
  }
}

export class JamSessionStore extends RoomStore {}
