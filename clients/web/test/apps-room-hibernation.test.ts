import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  JamConnectController,
  MAX_IMPORT_BUNDLE_BYTES,
  Permissions,
  ROOM_BUNDLE_SCHEMA,
  RoomStore,
  buildRoomsExportFilename,
  findSavedMixerChannel,
  findSavedPeer,
  getOrCreateLocalClientId,
  makePeerIdentityKey,
  mergeSavedMixerState,
  mergeSavedPeers,
  parseAndValidateRoomsBundle,
  sanitizeRoomText,
  sanitizeSavedRoom,
  type JamConnectorLike,
  type PeerInfo,
  type SavedAppSnapshot,
  type SavedJamRoom,
  type StorageLike,
} from '../src/index.ts';
import { JamTabController } from '../apps/shared/jam-tab.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeRoom(overrides: Partial<SavedJamRoom> = {}): SavedJamRoom {
  const now = '2026-12-25T12:00:00.000Z';
  return {
    id: overrides.id ?? 'room-1',
    name: overrides.name ?? 'Monday Acid Jam',
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    role: overrides.role ?? 'host',
    localDisplayName: overrides.localDisplayName ?? 'Pete',
    localClientId: overrides.localClientId ?? 'client-pete',
    appType: overrides.appType ?? 'jam303',
    bpm: overrides.bpm ?? 144,
    audioLatencyCompMs: overrides.audioLatencyCompMs ?? -15,
    mixerAssignedToLocal: overrides.mixerAssignedToLocal ?? false,
    peers: overrides.peers ?? [],
    mixer: overrides.mixer ?? {
      masterFaderNorm: 0.8,
      masterMuted: false,
      channelsByPeerKey: {},
    },
    appSnapshots: overrides.appSnapshots ?? {},
  };
}

test('RoomStore CRUD, sorting, activeRoomId, and stable clientId', () => {
  const storage = createMemoryStorage();
  const store = new RoomStore(storage);

  const clientId1 = getOrCreateLocalClientId(storage);
  const clientId2 = getOrCreateLocalClientId(storage);
  assert.equal(clientId1, clientId2);
  assert.ok(clientId1.length > 0);

  store.saveRoom(makeRoom({ id: 'r-old', name: 'Old Jam', updatedAt: '2026-12-20T10:00:00.000Z' }));
  store.saveRoom(makeRoom({ id: 'r-new', name: 'New Jam', updatedAt: '2026-12-25T10:00:00.000Z' }));
  assert.deepEqual(
    store.listRooms().map((r) => r.id),
    ['r-new', 'r-old'],
  );

  store.setActiveRoomId('r-old');
  assert.equal(store.getActiveRoomId(), 'r-old');

  const renamed = store.renameRoom('r-old', 'Monday Revisited');
  assert.equal(renamed?.name, 'Monday Revisited');
  assert.equal(store.listRooms()[0].id, 'r-old');

  assert.equal(store.deleteRoom('r-old'), true);
  assert.equal(store.getActiveRoomId(), null);
  assert.equal(store.deleteRoom('missing'), false);
  assert.deepEqual(
    store.listRooms().map((r) => r.id),
    ['r-new'],
  );
});

test('RoomStore multi-room export/import round-trip and filename helper', () => {
  const srcStore = new RoomStore(createMemoryStorage());
  const r1 = srcStore.saveRoom(makeRoom({ id: 'a', name: 'Monday Acid Jam', bpm: 138 }));
  const r2 = srcStore.saveRoom(makeRoom({ id: 'b', name: 'Tuesday Breakz', bpm: 152 }));
  srcStore.saveRoom(makeRoom({ id: 'c', name: 'Wednesday Bass', bpm: 142 }));

  const singleBundle = srcStore.exportRooms([r1.id]);
  assert.equal(singleBundle.schema, ROOM_BUNDLE_SCHEMA);
  assert.equal(singleBundle.rooms.length, 1);
  assert.match(
    buildRoomsExportFilename(singleBundle.rooms, new Date('2026-12-25T00:00:00Z')),
    /^jamconnect-room-monday-acid-jam-2026-12-25\.json$/,
  );

  const subsetBundle = srcStore.exportRooms([r1.id, r2.id]);
  assert.equal(subsetBundle.rooms.length, 2);
  assert.equal(
    buildRoomsExportFilename(subsetBundle.rooms, new Date('2026-12-25T00:00:00Z')),
    'jamconnect-rooms-2-2026-12-25.json',
  );

  const allBundle = srcStore.exportRooms();
  assert.equal(allBundle.rooms.length, 3);

  const dstStore = new RoomStore(createMemoryStorage());
  const first = dstStore.importBundleJson(JSON.stringify(subsetBundle));
  assert.equal(first.created, 2);
  assert.equal(first.updated, 0);
  assert.equal(first.skipped, 0);

  const second = dstStore.importBundleJson(JSON.stringify(allBundle));
  assert.equal(second.created, 1);
  assert.equal(second.updated, 2);
  assert.equal(dstStore.listRooms().length, 3);
});

test('Room validation rejects wrong schema, oversized payloads, prototype pollution, and clamps values', () => {
  assert.equal(parseAndValidateRoomsBundle('not json'), null);
  assert.equal(parseAndValidateRoomsBundle(JSON.stringify({ schema: 'wrong', rooms: [] })), null);
  assert.equal(
    parseAndValidateRoomsBundle('{"schema":"jamconnect.rooms.v1","rooms":[{"__proto__":{"polluted":true}}]}'),
    null,
  );
  assert.equal(parseAndValidateRoomsBundle('x'.repeat(MAX_IMPORT_BUNDLE_BYTES + 1)), null);

  assert.equal(sanitizeRoomText('\u0000\u202E  Evil\u200BName  ', 64, 'fallback'), 'EvilName');

  const sanitized = sanitizeSavedRoom({
    id: 'r-clamp',
    name: '  Clamped\u0007Room  ',
    role: 'host',
    bpm: 999,
    audioLatencyCompMs: -999,
    peers: [
      {
        displayName: 'Charles',
        appType: 'jam909',
        permissions: 0xffffffff,
        isMixer: true,
      },
    ],
    mixer: {
      masterFaderNorm: 9,
      masterMuted: false,
      channelsByPeerKey: {
        'charles::jam909': {
          label: 'Charles',
          appType: 'jam909',
          faderNorm: -3,
          delayMs: 9999,
          muted: false,
          solo: true,
        },
      },
    },
    appSnapshots: {
      jam303: {
        appType: 'jam303',
        bpm: 5,
        swingPct: 250,
        volume: 150,
        state: { ok: true },
      },
    },
  });

  assert.ok(sanitized);
  assert.equal(sanitized.name, 'ClampedRoom');
  assert.equal(sanitized.bpm, 300);
  assert.equal(sanitized.audioLatencyCompMs, -200);
  assert.equal(sanitized.peers[0].permissions, Permissions.ALL);
  assert.equal(sanitized.mixer.masterFaderNorm, 1);
  assert.equal(sanitized.mixer.channelsByPeerKey['charles::jam909'].faderNorm, 0);
  assert.equal(sanitized.mixer.channelsByPeerKey['charles::jam909'].delayMs, 500);
  assert.equal(sanitized.appSnapshots.jam303.bpm, 30);
  assert.equal(sanitized.appSnapshots.jam303.swingPct, 100);
  assert.equal(sanitized.appSnapshots.jam303.volume, 100);
});

test('mergeSavedPeers and mergeSavedMixerState preserve offline peers and match fallback names', () => {
  const mondayPeers: PeerInfo[] = [
    {
      peerId: 1,
      displayName: 'Charles',
      appType: 'jam909',
      permissions: Permissions.DEFAULT_GUEST | Permissions.CAN_TEMPO,
      rttUs: 1000,
      supportedCc: [],
      patternSchema: 'jam909.full.v1',
    },
    {
      peerId: 2,
      displayName: 'Gabi',
      appType: 'jam-fm',
      permissions: Permissions.DEFAULT_GUEST | Permissions.CAN_TRANSPORT,
      rttUs: 1000,
      supportedCc: [],
      patternSchema: 'jam-fm.full.v1',
    },
  ];

  const afterMonday = mergeSavedPeers(
    [],
    mondayPeers,
    0,
    1,
    '2026-12-21T20:00:00.000Z',
  );
  assert.equal(afterMonday.length, 2);

  // On Tuesday only Charles shows up (Gabi offline) and Charles stays Mixer
  const afterTuesday = mergeSavedPeers(
    afterMonday,
    [mondayPeers[0]],
    0,
    1,
    '2026-12-22T20:00:00.000Z',
  );
  assert.equal(afterTuesday.length, 2);
  assert.ok(afterTuesday.some((p) => p.peerKey === makePeerIdentityKey('Gabi', 'jam-fm')));
  assert.equal(afterTuesday.find((p) => p.displayName === 'Charles')?.isMixer, true);
  assert.equal(afterTuesday.find((p) => p.displayName === 'Gabi')?.isMixer, false);

  const mixerAfterMonday = mergeSavedMixerState(
    undefined,
    { faderNorm: 0.7, muted: false, gain: 1, dbText: '0.0 dB', rmsNorm: 0, peakHoldNorm: 0 },
    [
      {
        id: 'local',
        peerId: null,
        label: 'Pete (Local)',
        appType: 'jam303',
        isLocal: true,
        faderNorm: 0.6,
        delayMs: 12,
        muted: false,
        solo: false,
        effectiveGain: 1,
        nominalGain: 1,
        dbText: '0.0 dB',
        rmsNorm: 0,
        peakHoldNorm: 0,
      },
      {
        id: 'peer-1',
        peerId: 1,
        label: 'Charles',
        appType: 'jam909',
        isLocal: false,
        faderNorm: 0.5,
        delayMs: 125,
        muted: false,
        solo: true,
        effectiveGain: 1,
        nominalGain: 1,
        dbText: '0.0 dB',
        rmsNorm: 0,
        peakHoldNorm: 0,
      },
    ],
    mondayPeers,
  );

  const mixerAfterTuesday = mergeSavedMixerState(
    mixerAfterMonday,
    { faderNorm: 0.85, muted: true, gain: 0, dbText: '-∞ dB', rmsNorm: 0, peakHoldNorm: 0 },
    [
      {
        id: 'peer-2',
        peerId: 2,
        label: 'Gabi',
        appType: 'jam-fm',
        isLocal: false,
        faderNorm: 0.9,
        delayMs: 40,
        muted: false,
        solo: false,
        effectiveGain: 1,
        nominalGain: 1,
        dbText: '0.0 dB',
        rmsNorm: 0,
        peakHoldNorm: 0,
      },
    ],
    mondayPeers,
  );

  assert.equal(mixerAfterTuesday.masterFaderNorm, 0.85);
  assert.equal(mixerAfterTuesday.masterMuted, true);
  assert.equal(mixerAfterTuesday.localChannel?.delayMs, 12);
  assert.equal(mixerAfterTuesday.channelsByPeerKey['charles::jam909'].delayMs, 125);
  assert.equal(mixerAfterTuesday.channelsByPeerKey['gabi::jam-fm'].delayMs, 40);

  const room = makeRoom({ peers: afterTuesday, mixer: mixerAfterTuesday });
  assert.equal(findSavedPeer(room, { displayName: 'CHARLES', appType: 'jam909' })?.displayName, 'Charles');
  assert.equal(findSavedPeer(room, { displayName: 'Charles', appType: 'jam303' })?.displayName, 'Charles');
  assert.equal(findSavedMixerChannel(room, { displayName: 'Charles', appType: 'jam303' })?.delayMs, 125);
});

test('JamConnectController.setPeerPermissions enforces Host-only and masks bitmask', () => {
  const calls: Array<{ peerId: number; perms: number }> = [];
  const makeMockConnector = () =>
    ({
      getVersion: () => '0.1.14',
      getAudioRouting: () => ({ enabled: false, mixerPeerId: null }),
      setEventCallback: () => {},
      setPeerPermissions: (peerId: number, perms: number) => calls.push({ peerId, perms }),
    }) as unknown as JamConnectorLike;

  const guestCtrl = new JamConnectController();
  guestCtrl.attachConnector('guest', makeMockConnector());
  guestCtrl.setPeerPermissions(1, Permissions.ALL);
  assert.equal(calls.length, 0);

  const hostCtrl = new JamConnectController();
  hostCtrl.attachConnector('host', makeMockConnector());
  hostCtrl.setPeerPermissions(2, Permissions.CAN_TEMPO | 0xff00);
  assert.deepEqual(calls, [{ peerId: 2, perms: Permissions.CAN_TEMPO }]);
});

test('JamTabController hibernates, restores snapshot, auto-rehydrates returning peer permissions/mixer, and stays XSS-safe', async () => {
  const storage = createMemoryStorage();
  const store = new RoomStore(storage);

  const createdNodes: Array<{ textContent: string; innerHTMLCalls: number }> = [];
  const makeMockEl = (tag: string): any => {
    const el: any = {
      tagName: tag.toUpperCase(),
      className: '',
      type: '',
      value: '',
      title: '',
      placeholder: '',
      accept: '',
      checked: false,
      disabled: false,
      hidden: false,
      readOnly: false,
      maxLength: 0,
      min: '',
      max: '',
      step: '',
      textContent: '',
      innerHTMLCalls: 0,
      style: {},
      dataset: {},
      children: [] as unknown[],
      listeners: new Map<string, Array<() => void>>(),
      addEventListener(name: string, cb: () => void) {
        const list = this.listeners.get(name) ?? [];
        list.push(cb);
        this.listeners.set(name, list);
      },
      appendChild(child: unknown) {
        this.children.push(child);
        return child;
      },
      append(...nodes: unknown[]) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes: unknown[]) {
        this.children = [...nodes];
      },
      setAttribute() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      click() {},
      select() {},
      classList: {
        add() {},
        remove() {},
        toggle() {},
      },
      set innerHTML(_v: string) {
        this.innerHTMLCalls += 1;
        throw new Error('innerHTML is forbidden in JamTabController');
      },
    };
    createdNodes.push(el);
    return el;
  };
  const mockDoc = {
    createElement: (tag: string) => makeMockEl(tag),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
    importNode: (node: unknown) => node,
  } as unknown as Document;

  const permCalls: Array<{ peerId: number; perms: number }> = [];
  const mixerAssignments: Array<number | null> = [];
  const restoredSnapshots: SavedAppSnapshot[] = [];
  let hostStarts = 0;

  const makeMockConnector = () =>
    ({
      getVersion: () => '0.1.14',
      getAudioRouting: () => ({ enabled: false, mixerPeerId: null }),
      setEventCallback: () => {},
      setPeerPermissions: (peerId: number, perms: number) => permCalls.push({ peerId, perms }),
      setAudioRouting: (_enabled: boolean, mixerPeerId: number | null) =>
        mixerAssignments.push(mixerPeerId),
      setAudioLatencyCompMs: () => {},
      updatePeerProfile: () => {},
      createInvite: async () => ({ peerId: 1, payload: 'JC1:TEST', qrSvg: '' }),
    }) as unknown as JamConnectorLike;

  // Monday: Hibernate room with hostile XSS name, Charles with CAN_TEMPO + Mixer, and 125ms mixer delay
  const mondayCtrl = new JamConnectController();
  mondayCtrl.attachConnector('host', makeMockConnector());
  mondayCtrl.handleEvent({
    type: 'rosterUpdated',
    peers: [
      {
        peerId: 0,
        displayName: 'Pete',
        appType: 'jam303',
        permissions: Permissions.ALL,
        rttUs: 0,
        supportedCc: [],
        patternSchema: 'jam303.full.v1',
      },
      {
        peerId: 1,
        displayName: 'Charles',
        appType: 'jam909',
        permissions: Permissions.DEFAULT_GUEST | Permissions.CAN_TEMPO,
        rttUs: 5000,
        supportedCc: [],
        patternSchema: 'jam909.full.v1',
      },
    ],
  });
  mondayCtrl.handleEvent({
    type: 'audioRoutingChanged',
    routing: { enabled: true, mixerPeerId: 1 },
  });

  const mondayTab = new JamTabController({
    container: makeMockEl('div'),
    appType: 'jam303',
    defaultDisplayName: 'Pete',
    controller: mondayCtrl,
    doc: mockDoc,
    roomStore: store,
    callbacks: {
      onStartHost: async () => {},
      onStartGuest: async () => {},
      onDisplayNameChanged: () => {},
      onDisconnect: () => {},
      onLatencyCompChanged: () => {},
      onAssignMixer: (peerId) => mondayCtrl.assignMixerRole(peerId),
      onRequestParamControl: () => {},
      onRespondParamControl: () => {},
      onRevokeParamControl: () => {},
      getAudioMixerSource: () => null,
      getCurrentBpm: () => 144,
      captureAppSnapshot: () => ({
        appType: 'jam303',
        bpm: 144,
        swingPct: 25,
        state: { step0: true },
      }),
    },
  });
  const saved = mondayTab.hibernateCurrentRoom('<img src=x onerror=alert(1)> Acid');
  assert.equal(saved.peers.length, 1);
  assert.equal(saved.peers[0].isMixer, true);
  assert.equal(saved.peers[0].permissions, Permissions.DEFAULT_GUEST | Permissions.CAN_TEMPO);
  assert.equal(createdNodes.every((n) => n.innerHTMLCalls === 0), true);
  assert.ok(createdNodes.some((n) => n.textContent.includes('<img src=x onerror=alert(1)> Acid')));

  // Simulate saved custom remote mixer strip (delay 125ms, fader 0.42)
  saved.mixer.channelsByPeerKey['charles::jam909'] = {
    label: 'Charles',
    appType: 'jam909',
    faderNorm: 0.42,
    delayMs: 125,
    muted: false,
    solo: true,
  };
  store.saveRoom(saved);

  // Tuesday: Fresh controller + JamTabController backed by same RoomStore
  permCalls.length = 0;
  mixerAssignments.length = 0;
  const tuesdayCtrl = new JamConnectController();
  const tuesdayTab = new JamTabController({
    container: makeMockEl('div'),
    appType: 'jam303',
    defaultDisplayName: 'Jam303',
    controller: tuesdayCtrl,
    doc: mockDoc,
    roomStore: store,
    callbacks: {
      onStartHost: async () => {
        hostStarts += 1;
        tuesdayCtrl.attachConnector('host', makeMockConnector());
      },
      onStartGuest: async () => {},
      onDisplayNameChanged: () => {},
      onDisconnect: () => {},
      onLatencyCompChanged: () => {},
      onAssignMixer: (peerId) => {
        mixerAssignments.push(peerId);
        tuesdayCtrl.assignMixerRole(peerId);
      },
      onRequestParamControl: () => {},
      onRespondParamControl: () => {},
      onRevokeParamControl: () => {},
      getAudioMixerSource: () => null,
      restoreAppSnapshot: (snap) => {
        restoredSnapshots.push(snap);
      },
    },
  });

  await tuesdayTab.reopenRoom(saved.id);
  assert.equal(hostStarts, 1);
  assert.equal(restoredSnapshots.length, 1);
  assert.equal(restoredSnapshots[0].bpm, 144);
  assert.equal(restoredSnapshots[0].swingPct, 25);

  // Charles reconnects with a brand-new peerId (7) and default permissions
  tuesdayCtrl.handleEvent({
    type: 'rosterUpdated',
    peers: [
      {
        peerId: 0,
        displayName: 'Pete',
        appType: 'jam303',
        permissions: Permissions.ALL,
        rttUs: 0,
        supportedCc: [],
        patternSchema: 'jam303.full.v1',
      },
      {
        peerId: 7,
        displayName: 'Charles',
        appType: 'jam909',
        permissions: Permissions.DEFAULT_GUEST,
        rttUs: 6000,
        supportedCc: [],
        patternSchema: 'jam909.full.v1',
      },
    ],
  });

  assert.deepEqual(permCalls, [
    { peerId: 7, perms: Permissions.DEFAULT_GUEST | Permissions.CAN_TEMPO },
  ]);
  assert.ok(mixerAssignments.includes(7));

  mondayTab.dispose();
  tuesdayTab.dispose();
});

test('JamTabController offline role selection, reopen role overrides, imported-room display name protection, and button labels', async () => {
  const storage = createMemoryStorage();
  const store = new RoomStore(storage);

  const createdNodes: Array<{
    tagName: string;
    textContent: string;
    value: string;
    dataset: Record<string, string>;
  }> = [];
  const makeMockEl = (tag: string): any => {
    const el: any = {
      tagName: tag.toUpperCase(),
      className: '',
      type: '',
      value: '',
      title: '',
      placeholder: '',
      accept: '',
      checked: false,
      disabled: false,
      hidden: false,
      readOnly: false,
      maxLength: 0,
      min: '',
      max: '',
      step: '',
      textContent: '',
      style: {},
      dataset: {},
      children: [] as unknown[],
      addEventListener() {},
      appendChild(child: unknown) {
        this.children.push(child);
        return child;
      },
      append(...nodes: unknown[]) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes: unknown[]) {
        this.children = [...nodes];
      },
      setAttribute() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      click() {},
      select() {},
      classList: {
        add() {},
        remove() {},
        toggle() {},
      },
    };
    createdNodes.push(el);
    return el;
  };
  const mockDoc = {
    createElement: (tag: string) => makeMockEl(tag),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
    importNode: (node: unknown) => node,
  } as unknown as Document;

  const startedRoles: Array<{ role: 'host' | 'guest'; displayName: string }> = [];
  store.setLocalUsername('LocalCharles');
  const ctrl = new JamConnectController();
  const tab = new JamTabController({
    container: makeMockEl('div'),
    appType: 'jam303',
    defaultDisplayName: 'LocalCharles',
    controller: ctrl,
    doc: mockDoc,
    roomStore: store,
    callbacks: {
      onStartHost: async (name) => {
        startedRoles.push({ role: 'host', displayName: name });
      },
      onStartGuest: async (name) => {
        startedRoles.push({ role: 'guest', displayName: name });
      },
      onDisplayNameChanged: () => {},
      onDisconnect: () => {},
      onLatencyCompChanged: () => {},
      onAssignMixer: () => {},
      onRequestParamControl: () => {},
      onRespondParamControl: () => {},
      onRevokeParamControl: () => {},
      getAudioMixerSource: () => null,
    },
  });

  // Offline hibernate explicitly as 'guest'
  const guestRoom = tab.hibernateCurrentRoom('Offline Guest Room', null, 'guest');
  assert.equal(guestRoom.role, 'guest');
  assert.ok(createdNodes.some((n) => n.textContent === 'Rejoin as Guest'));
  assert.ok(createdNodes.some((n) => n.textContent === 'Host Instead'));

  // Override Guest room -> Host Instead
  await tab.reopenRoom(guestRoom.id, 'host');
  assert.deepEqual(startedRoles.at(-1), { role: 'host', displayName: 'LocalCharles' });

  // Imported Host room from another user (different localClientId)
  const importedHost = store.saveRoom(
    makeRoom({
      id: 'imported-host-1',
      name: 'Pete Exported Jam',
      role: 'host',
      localDisplayName: 'Pete',
      localClientId: 'different-device-id-pete',
    }),
  );
  await tab.reopenRoom(importedHost.id, 'guest');
  assert.deepEqual(startedRoles.at(-1), { role: 'guest', displayName: 'LocalCharles' });
  assert.equal(tab.getDisplayName(), 'LocalCharles');
  assert.ok(createdNodes.some((n) => n.textContent === 'Reopen as Host'));
  assert.ok(createdNodes.some((n) => n.textContent === 'Join as Guest'));
  assert.ok(createdNodes.some((n) => n.textContent === 'Imported'));

  // Loading an imported room directly also keeps the local display name
  await tab.loadRoomState(importedHost.id);
  assert.equal(tab.getDisplayName(), 'LocalCharles');

  tab.dispose();
});
