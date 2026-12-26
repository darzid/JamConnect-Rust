import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACTIVE_ROOM_STORAGE_KEY,
  ACTIVE_SESSION_STORAGE_KEY,
  JamConnectController,
  JamSessionStore,
  Permissions,
  ROOMS_STORAGE_KEY,
  ROOM_BUNDLE_SCHEMA,
  SESSIONS_STORAGE_KEY,
  SESSION_BUNDLE_SCHEMA,
  formatDefaultSessionName,
  formatSessionListTitle,
  generateRandomUsername,
  getOrCreateLocalUsername,
  listSessionParticipants,
  setLocalUsername,
  type AppEvent,
  type JamConnectorLike,
  type SavedAppSnapshot,
  type SavedJamSession,
  type StorageLike,
} from '../src/index.ts';
import { JamTabController } from '../apps/shared/jam-tab.ts';

function createCountingStorage(): StorageLike & { writes: number; map: Map<string, string> } {
  const map = new Map<string, string>();
  const storage = {
    writes: 0,
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      storage.writes += 1;
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
  return storage;
}

function makeMockEl(tag: string): HTMLElement {
  const children: unknown[] = [];
  const listeners = new Map<string, Array<(e?: unknown) => void>>();
  const attrs = new Map<string, string>();
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    className: '',
    textContent: '',
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    type: '',
    min: '',
    max: '',
    step: '',
    maxLength: 0,
    placeholder: '',
    title: '',
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string>,
    classList: {
      toggle: () => {},
      add: () => {},
      remove: () => {},
      contains: () => false,
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    appendChild: (node: unknown) => {
      children.push(node);
      return node;
    },
    append: (...nodes: unknown[]) => {
      children.push(...nodes);
    },
    replaceChildren: (...nodes: unknown[]) => {
      children.length = 0;
      children.push(...nodes);
    },
    addEventListener: (ev: string, fn: (e?: unknown) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    dispatchEvent: (ev: string) => {
      for (const fn of listeners.get(ev) ?? []) fn();
    },
    click: () => {
      for (const fn of listeners.get('click') ?? []) fn();
    },
    querySelectorAll: () => [],
    querySelector: () => null,
    children,
  };
  return el as unknown as HTMLElement;
}

function makeMockDoc(createdNodes: Array<{ textContent: string; dataset: Record<string, string>; click: () => void; value: string }>) {
  return {
    createElement: (tag: string) => {
      const el = makeMockEl(tag);
      createdNodes.push(el as unknown as { textContent: string; dataset: Record<string, string>; click: () => void; value: string });
      return el;
    },
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
    importNode: (node: unknown) => node,
  } as unknown as Document;
}

function makeMockConnector(): JamConnectorLike & {
  sentMeta: Array<{ sessionId: string; sessionName: string }>;
  emit: (ev: AppEvent) => void;
} {
  let cb: ((ev: AppEvent) => void) | null = null;
  const sentMeta: Array<{ sessionId: string; sessionName: string }> = [];
  return {
    sentMeta,
    emit: (ev) => cb?.(ev),
    getVersion: () => '0.1.0',
    setEventCallback: (fn) => {
      cb = fn;
    },
    createInvite: async () => ({ peerId: 1, payload: 'JC1:test', qrSvg: '<svg></svg>' }),
    acceptInvite: async () => ({ payload: 'JA1:test', qrSvg: '<svg></svg>' }),
    completeHandshake: async () => {},
    play: () => {},
    pause: () => {},
    stop: () => {},
    setBpm: () => {},
    setAudioLatencyCompMs: () => {},
    getClockState: () => ({
      currentOffsetUs: 0,
      audioLatencyCompUs: 0,
      transport: { revision: 0, isPlaying: false, bpm: 120, anchorHostTimeUs: 0, anchorBeat: 0, quantum: 4 },
    }),
    getClockReading: () => ({
      effectiveHostTimeUs: 0,
      isPlaying: false,
      beat: 0,
      phase: 0,
      bpm: 120,
      quantum: 4,
    }),
    sendMidiNote: () => {},
    sendMidiCC: () => {},
    sendPattern: () => {},
    setAudioRouting: () => {},
    getAudioRouting: () => ({ enabled: false, mixerPeerId: null }),
    setSessionMeta: (sessionId, sessionName) => {
      sentMeta.push({ sessionId, sessionName });
    },
    getSessionMeta: () => sentMeta.at(-1) ?? { sessionId: '', sessionName: '' },
    startAudioStream: async () => {},
    stopAudioStream: () => {},
    setRemoteAudioCallback: () => {},
    setPeerPermissions: () => {},
    setDefaultGuestPermissions: () => {},
    kickPeer: () => {},
    disconnect: () => {},
  };
}

test('random username generation, persistence, and editing', () => {
  const storage = createCountingStorage();
  const sample = generateRandomUsername();
  assert.match(sample, /^user\d{7}$/);

  const first = getOrCreateLocalUsername(storage);
  assert.match(first, /^user\d{7}$/);
  const second = getOrCreateLocalUsername(storage);
  assert.equal(second, first);

  const updated = setLocalUsername('  Pete\u0007  ', storage);
  assert.equal(updated, 'Pete');
  assert.equal(getOrCreateLocalUsername(storage), 'Pete');
  assert.equal(setLocalUsername('   ', storage), 'Pete');
});

test('default session timestamp naming and participant list formatting', () => {
  const d = new Date(2026, 11, 25, 21, 30);
  assert.equal(formatDefaultSessionName(d), 'Jam Session 2026-12-25 21:30');

  const session: Pick<SavedJamSession, 'name' | 'localDisplayName' | 'peers'> = {
    name: 'Jam Session 2026-12-25 21:30',
    localDisplayName: 'Pete',
    peers: [
      { peerKey: 'sam::jam909', displayName: 'Sam', appType: 'jam909', permissions: Permissions.DEFAULT_GUEST, isMixer: false, lastSeenAt: '2026-12-25T21:30:00.000Z' },
      { peerKey: 'pete::jam303', displayName: 'pete', appType: 'jam303', permissions: Permissions.DEFAULT_GUEST, isMixer: false, lastSeenAt: '2026-12-25T21:30:00.000Z' },
      { peerKey: 'tom::jam-fm', displayName: 'Tom', appType: 'jam-fm', permissions: Permissions.DEFAULT_GUEST, isMixer: false, lastSeenAt: '2026-12-25T21:30:00.000Z' },
    ],
  };
  assert.deepEqual(listSessionParticipants(session), ['Pete', 'Sam', 'Tom']);
  assert.equal(formatSessionListTitle(session), 'Jam Session 2026-12-25 21:30 - Pete, Sam, Tom');
});

test('JamSessionStore migrates legacy jamconnect.rooms.v1 storage and accepts both bundle schemas', () => {
  const storage = createCountingStorage();
  const legacyRoom: SavedJamSession = {
    id: 'legacy-1',
    name: 'Legacy Room',
    createdAt: '2026-12-20T12:21:00.000Z',
    updatedAt: '2026-12-20T12:21:00.000Z',
    role: 'host',
    localDisplayName: 'Andrew',
    localClientId: 'c-andrew',
    appType: 'jam303',
    bpm: 132,
    audioLatencyCompMs: 0,
    mixerAssignedToLocal: false,
    peers: [
      { peerKey: 'tom::jam909', displayName: 'Tom', appType: 'jam909', permissions: Permissions.DEFAULT_GUEST, isMixer: false, lastSeenAt: '2026-12-20T12:21:00.000Z' },
    ],
    mixer: { masterFaderNorm: 0.8, masterMuted: false, channelsByPeerKey: {} },
    appSnapshots: {},
  };
  storage.setItem(ROOMS_STORAGE_KEY, JSON.stringify([legacyRoom]));
  storage.setItem(ACTIVE_ROOM_STORAGE_KEY, 'legacy-1');

  const store = new JamSessionStore(storage);
  assert.equal(store.listSessions().length, 1);
  assert.equal(store.getActiveSessionId(), 'legacy-1');
  assert.ok(storage.getItem(SESSIONS_STORAGE_KEY));
  assert.equal(storage.getItem(ACTIVE_SESSION_STORAGE_KEY), 'legacy-1');

  const sessionsBundle = store.exportSessions(['legacy-1']);
  assert.equal(sessionsBundle.schema, SESSION_BUNDLE_SCHEMA);
  const dst = new JamSessionStore(createCountingStorage());
  assert.equal(dst.importBundleJson(JSON.stringify(sessionsBundle)).created, 1);

  const legacyBundleJson = JSON.stringify({
    schema: ROOM_BUNDLE_SCHEMA,
    exportedAt: '2026-12-25T00:00:00.000Z',
    rooms: [{ ...legacyRoom, id: 'legacy-2', name: 'Old Export' }],
  });
  assert.equal(dst.importBundleJson(legacyBundleJson).created, 1);
  assert.equal(dst.listSessions().length, 2);
});

test('Host ensureHostSession + rename broadcast, Guest adoptHostSessionMeta, and zero-write auto-save during playback', async () => {
  const storage = createCountingStorage();
  const store = new JamSessionStore(storage);
  const createdNodes: Array<{ textContent: string; dataset: Record<string, string>; click: () => void; value: string }> = [];
  const doc = makeMockDoc(createdNodes);
  let playing = false;
  let bpm = 128;

  const ctrl = new JamConnectController();
  const conn = makeMockConnector();
  const tab = new JamTabController({
    container: makeMockEl('div'),
    appType: 'jam303',
    defaultDisplayName: 'Jam303',
    controller: ctrl,
    doc,
    roomStore: store,
    autoSaveDebounceMs: 25,
    callbacks: {
      onStartHost: async () => {},
      onStartGuest: async () => {},
      onDisplayNameChanged: () => {},
      onDisconnect: () => {},
      onLatencyCompChanged: () => {},
      onAssignMixer: () => {},
      onRequestParamControl: () => {},
      onRespondParamControl: () => {},
      onRevokeParamControl: () => {},
      getAudioMixerSource: () => null,
      isPlaying: () => playing,
      getCurrentBpm: () => bpm,
      captureAppSnapshot: (): SavedAppSnapshot => ({
        appType: 'jam303',
        bpm,
        swingPct: 0,
        state: { parameters: { tb303: { cutoff: 420 } } },
      }),
    },
  });

  // First-visit auto-generated username
  assert.match(tab.getDisplayName(), /^user\d{7}$/);

  // Auto-create session on Host start
  const hostSession = tab.ensureHostSession();
  assert.match(hostSession.name, /^Jam Session \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(store.getActiveSessionId(), hostSession.id);

  // Attach Host connector and rename active session -> propagates via setSessionMeta
  ctrl.attachConnector('host', conn);
  const renameBtn = createdNodes.find((n) => n.dataset?.jcRoomRename === hostSession.id);
  assert.ok(renameBtn, 'rename button should exist');
  renameBtn.click();
  const renameInput = createdNodes.find((n) => n.dataset?.jcRoomRenameInput === hostSession.id);
  assert.ok(renameInput, 'rename input should exist');
  renameInput.value = 'Friday Acid';
  const saveRenameBtn = createdNodes.filter((n) => n.textContent === 'Save').at(-1);
  saveRenameBtn?.click();
  assert.deepEqual(conn.sentMeta.at(-1), {
    sessionId: hostSession.id,
    sessionName: 'Friday Acid',
  });

  // Zero writes while playing
  playing = true;
  bpm = 140;
  const writesBeforePlay = storage.writes;
  tab.onPlaybackStateChanged(true);
  tab.markSessionDirty();
  tab.markSessionDirty();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(storage.writes, writesBeforePlay, 'no localStorage writes allowed during playback');

  // Stop flushes immediately
  playing = false;
  tab.onPlaybackStateChanged(false);
  assert.ok(storage.writes > writesBeforePlay, 'dirty session must flush on Stop');
  assert.equal(store.getSession(hostSession.id)?.bpm, 140);

  // Debounced auto-save when stopped
  const writesAfterStop = storage.writes;
  bpm = 145;
  tab.markSessionDirty();
  assert.equal(storage.writes, writesAfterStop, 'stopped edit should debounce before writing');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(storage.writes > writesAfterStop, 'debounced auto-save should persist when stopped');
  assert.equal(store.getSession(hostSession.id)?.bpm, 145);

  // Guest adopts Host session metadata without clobbering local snapshot
  const guestStorage = createCountingStorage();
  const guestStore = new JamSessionStore(guestStorage);
  const guestCtrl = new JamConnectController();
  const guestTab = new JamTabController({
    container: makeMockEl('div'),
    appType: 'jam909',
    defaultDisplayName: 'Jam909',
    controller: guestCtrl,
    doc: makeMockDoc([]),
    roomStore: guestStore,
    callbacks: {
      onStartHost: async () => {},
      onStartGuest: async () => {},
      onDisplayNameChanged: () => {},
      onDisconnect: () => {},
      onLatencyCompChanged: () => {},
      onAssignMixer: () => {},
      onRequestParamControl: () => {},
      onRespondParamControl: () => {},
      onRevokeParamControl: () => {},
      getAudioMixerSource: () => null,
      captureAppSnapshot: () => ({
        appType: 'jam909',
        bpm: 138,
        swingPct: 12,
        state: { presetName: 'TechnoKit' },
      }),
    },
  });

  const adopted = guestTab.adoptHostSessionMeta('shared-host-id', 'Jam Session 2026-12-25 21:30');
  assert.equal(adopted?.id, 'shared-host-id');
  assert.equal(adopted?.role, 'guest');
  assert.equal(adopted?.appSnapshots.jam909?.state.presetName, 'TechnoKit');
  assert.equal(guestStore.getActiveSessionId(), 'shared-host-id');

  const renamedGuest = guestTab.adoptHostSessionMeta('shared-host-id', 'Renamed By Host');
  assert.equal(renamedGuest?.name, 'Renamed By Host');
  assert.equal(renamedGuest?.appSnapshots.jam909?.state.presetName, 'TechnoKit');

  tab.dispose();
  guestTab.dispose();
});
