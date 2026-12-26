import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AutomationPlayer,
  AutomationRecorder,
  CONTINUOUS_COALESCE_BEATS,
  JamConnectController,
  MAX_IMPORT_BUNDLE_WITH_RUNS_BYTES,
  Permissions,
  RoomStore,
  RunStore,
  sanitizeJamSessionRun,
  summarizeJamSessionRun,
  type AppEvent,
  type AutomationEvent,
  type JamConnectorLike,
  type JamSessionRun,
  type SavedAppSnapshot,
  type StorageLike,
} from '../src/index.ts';
import { ClockLookaheadScheduler } from '../apps/shared/clock-scheduler.ts';
import { JamTabController } from '../apps/shared/jam-tab.ts';
import {
  JamSessionBridge,
} from '../apps/shared/jam-session-bridge.ts';
import type {
  AudioGraphParameters,
  PatternCodec,
  PatternPayloadState,
} from '../apps/shared/types.ts';

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeSnapshot(bpm = 120, cutoff = 50): SavedAppSnapshot {
  return {
    appType: 'jam303',
    bpm,
    swingPct: 0,
    state: { cutoff },
  };
}

function makeSampleRun(overrides?: Partial<JamSessionRun>): JamSessionRun {
  return {
    runId: 'run-1',
    sessionId: 'sess-1',
    startedAt: '2026-12-25T21:30:00.000Z',
    durationBeats: 8,
    userName: 'Pete',
    userId: 'client-1',
    appType: 'jam303',
    initialSnapshot: makeSnapshot(120, 40),
    events: [
      [0.5, 'p', 'cutoff', 60],
      [2.0, 'b', 128],
    ],
    ...overrides,
  };
}

function makeMockConnector(): JamConnectorLike & {
  sentCc: Array<{ target: unknown; cc: number; value: number; is14bit: boolean }>;
  sentPatterns: Array<{ target: unknown; schema: string; bytes: Uint8Array }>;
  bpmCalls: number[];
  emit: (ev: AppEvent) => void;
} {
  let cb: ((ev: AppEvent) => void) | null = null;
  const sentCc: Array<{ target: unknown; cc: number; value: number; is14bit: boolean }> = [];
  const sentPatterns: Array<{ target: unknown; schema: string; bytes: Uint8Array }> = [];
  const bpmCalls: number[] = [];
  let isPlaying = false;
  let bpm = 120;

  return {
    sentCc,
    sentPatterns,
    bpmCalls,
    emit: (ev) => cb?.(ev),
    getVersion: () => '0.1.0',
    setEventCallback: (fn) => {
      cb = fn;
    },
    createInvite: async () => ({ peerId: 1, payload: 'JC1:test', qrSvg: '<svg></svg>' }),
    acceptInvite: async () => ({ payload: 'JA1:test', qrSvg: '<svg></svg>' }),
    completeHandshake: async () => {},
    play: () => {
      isPlaying = true;
    },
    pause: () => {
      isPlaying = false;
    },
    stop: () => {
      isPlaying = false;
    },
    setBpm: (next) => {
      bpm = next;
      bpmCalls.push(next);
    },
    setAudioLatencyCompMs: () => {},
    getClockState: () => ({
      currentOffsetUs: 0,
      audioLatencyCompUs: 0,
      transport: { revision: 0, isPlaying, bpm, anchorHostTimeUs: 0, anchorBeat: 0, quantum: 4 },
    }),
    getClockReading: () => ({
      effectiveHostTimeUs: 0,
      isPlaying,
      beat: 0,
      phase: 0,
      bpm,
      quantum: 4,
    }),
    sendMidiNote: () => {},
    sendMidiCC: (target, _ch, cc, value, is14bit) => {
      sentCc.push({ target, cc, value, is14bit });
    },
    sendPattern: (target, _appType, schema, bytes) => {
      sentPatterns.push({ target, schema, bytes });
    },
    setPeerPermissions: () => {},
    setDefaultGuestPermissions: () => {},
    kickPeer: () => {},
    updatePeerProfile: () => {},
    setSessionMeta: () => {},
    getSessionMeta: () => ({ sessionId: '', sessionName: '' }),
    getAudioRouting: () => ({ enabled: false, mixerPeerId: null }),
    setAudioRouting: () => {},
    startAudioStream: async () => {},
    stopAudioStream: () => {},
    setRemoteAudioCallback: () => {},
    requestParamControl: () => {},
    respondParamControl: () => {},
    revokeParamControl: () => {},
    tick: () => {},
    disconnect: () => {
      isPlaying = false;
    },
  };
}

// ---------------------------------------------------------------------------
// AutomationRecorder
// ---------------------------------------------------------------------------

test('AutomationRecorder captures all 6 event kinds, deduplicates, coalesces, and caps', () => {
  const rec = new AutomationRecorder({ maxEvents: 10, coalesceBeats: CONTINUOUS_COALESCE_BEATS });
  rec.beginRun(
    { sessionId: 's1', userName: 'Pete', userId: 'c1', appType: 'jam303' },
    makeSnapshot(120, 40),
  );

  // All 6 kinds
  assert.equal(rec.recordEvent([0.5, 'p', 'cutoff', 60]), true);
  // Consecutive duplicate dropped
  assert.equal(rec.recordEvent([0.75, 'p', 'cutoff', 60]), false);
  // Continuous drag within 1/64 beat coalesces in place
  assert.equal(rec.recordEvent([0.5 + 0.005, 'p', 'cutoff', 72]), true);
  assert.equal(rec.eventCount, 1);

  assert.equal(rec.recordEvent([1.0, 'b', 130]), true);
  assert.equal(rec.recordEvent([1.25, 'w', 25]), true);
  assert.equal(rec.recordEvent([1.5, 'v', 80]), true);
  // Discrete events are never coalesced
  assert.equal(rec.recordEvent([2.0, 'pat', { step: 1 }]), true);
  assert.equal(rec.recordEvent([2.001, 'pat', { step: 2 }]), true);
  assert.equal(rec.recordEvent([2.5, 'm', 'local', 'mute', true]), true);
  assert.equal(rec.recordEvent([2.501, 'm', 'local', 'mute', false]), true);
  // Non-numeric parameter is discrete
  assert.equal(rec.recordEvent([3.0, 'p', 'waveform', 'saw']), true);
  assert.equal(rec.recordEvent([3.001, 'p', 'waveform', 'sqr']), true);

  assert.equal(rec.eventCount, 10);
  // Cap enforced
  assert.equal(rec.recordEvent([4.0, 'b', 140]), false);
  assert.equal(rec.isTruncated, true);

  const run = rec.finishRun(2.0);
  assert.ok(run);
  assert.equal(run.truncated, true);
  assert.equal(run.events.length, 10);
  assert.deepEqual(run.events[0], [0.505, 'p', 'cutoff', 72]);
  // durationBeats >= max(requested, lastEventBeat)
  assert.ok(run.durationBeats >= 3.001);
  // Recorder reset after finishRun
  assert.equal(rec.isRecording, false);
  assert.equal(rec.eventCount, 0);
});

// ---------------------------------------------------------------------------
// AutomationPlayer
// ---------------------------------------------------------------------------

test('AutomationPlayer drains monotonically, respects touch override, and resets on stop', () => {
  const run = makeSampleRun({
    events: [
      [0.5, 'p', 'cutoff', 60],
      [1.0, 'p', 'res', 30],
      [1.5, 'p', 'cutoff', 90],
      [2.0, 'b', 128],
    ],
  });
  const player = new AutomationPlayer();
  player.loadRun(run);
  assert.equal(player.isLoaded, true);
  assert.equal(player.isPlaying, false);

  player.startPlayback();
  assert.equal(player.isPlaying, true);
  assert.deepEqual(player.drainDueEvents(0.6), [[0.5, 'p', 'cutoff', 60]]);

  // Manual touch overrides cutoff for remainder of pass, while res/bpm continue
  player.markTouched('p', 'cutoff');
  assert.equal(player.isTouched('p', 'cutoff'), true);
  assert.deepEqual(player.drainDueEvents(2.5), [
    [1.0, 'p', 'res', 30],
    [2.0, 'b', 128],
  ]);

  // Stop resets cursor and clears touched set
  player.stopPlayback();
  assert.equal(player.isPlaying, false);
  assert.equal(player.isTouched('p', 'cutoff'), false);

  player.startPlayback();
  assert.equal(player.drainDueEvents(2.5).length, 4);
});

// ---------------------------------------------------------------------------
// RunStore + sanitization
// ---------------------------------------------------------------------------

test('RunStore supports CRUD, newest-first ordering, export/import, and blocks prototype pollution', async () => {
  const store = new RunStore({ forceMemory: true });
  const r1 = makeSampleRun({ runId: 'run-a', sessionId: 'sess-1', startedAt: '2026-12-25T10:00:00.000Z' });
  const r2 = makeSampleRun({ runId: 'run-b', sessionId: 'sess-1', startedAt: '2026-12-25T12:00:00.000Z' });
  const r3 = makeSampleRun({ runId: 'run-c', sessionId: 'sess-2', startedAt: '2026-12-25T11:00:00.000Z' });

  await store.saveRun(r1);
  await store.saveRun(r2);
  await store.saveRun(r3);

  assert.equal((await store.getRun('run-b'))?.runId, 'run-b');
  const sess1 = await store.listRunsForSession('sess-1');
  assert.deepEqual(sess1.map((r) => r.runId), ['run-b', 'run-a']);

  const exported = await store.exportRunsForSessions(['sess-1']);
  assert.equal(exported.length, 2);

  assert.equal(await store.deleteRun('run-a'), true);
  assert.equal(await store.getRun('run-a'), null);
  assert.equal(await store.deleteRunsForSession('sess-1'), 1);
  assert.equal((await store.listRunsForSession('sess-1')).length, 0);

  // Import rejects prototype pollution and keeps valid runs
  const badProto = JSON.parse('{"runId":"bad","sessionId":"s","initialSnapshot":{"appType":"x","state":{}},"events":[],"__proto__":{"polluted":true}}');
  const badEventRun = makeSampleRun({
    runId: 'run-sorted',
    sessionId: 'sess-9',
    events: [
      [3.0, 'b', 140],
      [1.0, 'p', 'cutoff', 88],
      ['not-a-beat' as unknown as number, 'b', 120],
    ],
  });
  const imported = await store.importRuns([badProto, badEventRun]);
  assert.equal(imported.skipped, 1);
  assert.equal(imported.imported.length, 1);
  assert.deepEqual(imported.imported[0].events, [
    [1.0, 'p', 'cutoff', 88],
    [3.0, 'b', 140],
  ]);

  assert.equal(sanitizeJamSessionRun(JSON.parse('{"runId":"r","sessionId":"s","initialSnapshot":{"appType":"x","state":{"constructor":{}}},"events":[]}')), null);
  assert.equal(sanitizeJamSessionRun(JSON.parse('{"runId":"r","sessionId":"s","initialSnapshot":{"appType":"x","state":{"prototype":{}}},"events":[]}')), null);
});

// ---------------------------------------------------------------------------
// ClockLookaheadScheduler
// ---------------------------------------------------------------------------

test('ClockLookaheadScheduler exposes getCurrentBeat and fires onBeatTick while playing', () => {
  let playing = false;
  let nowMs = 0;
  const ticks: number[] = [];

  const scheduler = new ClockLookaheadScheduler({
    getClockSource: () => null,
    getOfflineState: () => ({ isPlaying: playing, bpm: 120 }),
    getSwingPct: () => 0,
    getAudioNowSec: () => nowMs / 1000,
    getNowPerfMs: () => nowMs,
    onStep: () => {},
    onBeatTick: (beat) => ticks.push(beat),
  });

  scheduler.tick();
  assert.equal(scheduler.getCurrentBeat(), 0);
  assert.equal(ticks.length, 0);

  playing = true;
  scheduler.tick(); // beat 0
  nowMs = 500; // 1 beat at 120 BPM
  scheduler.tick();
  nowMs = 1500; // 3 beats at 120 BPM
  scheduler.tick();

  assert.equal(scheduler.getCurrentBeat(), 3);
  assert.deepEqual(ticks, [0, 1, 3]);

  playing = false;
  scheduler.tick();
  assert.equal(scheduler.getCurrentBeat(), 0);
});

// ---------------------------------------------------------------------------
// JamTabController: pre-arm, retroactive mid-run arm, discard, replay, export/import
// ---------------------------------------------------------------------------

function createTabHarness(storage?: StorageLike) {
  let snapshot = makeSnapshot(120, 40);
  let currentBeat = 0;
  const applied: AutomationEvent[] = [];
  const restored: SavedAppSnapshot[] = [];
  const controller = new JamConnectController();
  const tab = new JamTabController({
    container: null,
    appType: 'jam303',
    defaultDisplayName: 'Tester',
    controller,
    roomStore: new RoomStore(storage ?? createMemoryStorage()),
    runStore: new RunStore({ forceMemory: true }),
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
      getCurrentBpm: () => snapshot.bpm,
      isPlaying: () => false,
      getCurrentBeat: () => currentBeat,
      captureAppSnapshot: () => JSON.parse(JSON.stringify(snapshot)) as SavedAppSnapshot,
      restoreAppSnapshot: (snap) => {
        snapshot = JSON.parse(JSON.stringify(snap)) as SavedAppSnapshot;
        restored.push(snapshot);
      },
      applyAutomationEvent: (ev) => {
        applied.push(ev);
      },
    },
  });
  return {
    tab,
    applied,
    restored,
    getSnapshot: () => snapshot,
    setSnapshot: (s: SavedAppSnapshot) => {
      snapshot = s;
    },
    setBeat: (b: number) => {
      currentBeat = b;
    },
  };
}

test('JamTabController pre-armed recording saves run & summary on Stop with accurate durationBeats', async () => {
  const h = createTabHarness();
  const session = h.tab.ensureHostSession();
  h.tab.setRecordArmed(true);

  h.tab.onPlaybackStateChanged(true);
  h.setBeat(1.0);
  h.tab.processReplayTick(1.0);
  h.tab.recordAutomationEvent([1.0, 'p', 'cutoff', 75]);
  h.setBeat(4.0);
  h.tab.processReplayTick(4.0);
  // Simulate ClockLookaheadScheduler resetting beat to 0 before onPlayingChanged(false)
  h.setBeat(0);
  h.setSnapshot(makeSnapshot(120, 75));
  h.tab.onPlaybackStateChanged(false);

  const runs = await h.tab.runStore.listRunsForSession(session.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].durationBeats, 4);
  assert.deepEqual(runs[0].events, [[1, 'p', 'cutoff', 75]]);
  assert.equal(runs[0].initialSnapshot.state.cutoff, 40);

  const updatedSession = h.tab.roomStore.getRoom(session.id);
  assert.equal(updatedSession?.runs?.length, 1);
  assert.equal(updatedSession?.runs?.[0].runId, runs[0].runId);
  assert.equal(updatedSession?.appSnapshots.jam303.state.cutoff, 75);
});

test('JamTabController retroactive mid-run arming captures events from 0:0:0', async () => {
  const h = createTabHarness();
  const session = h.tab.ensureHostSession();
  assert.equal(h.tab.isRecordArmed, false);

  h.tab.onPlaybackStateChanged(true);
  h.tab.recordAutomationEvent([0.5, 'p', 'cutoff', 55]);
  h.tab.recordAutomationEvent([1.5, 'b', 126]);
  // Arm mid-run
  h.tab.setRecordArmed(true);
  h.tab.recordAutomationEvent([2.5, 'p', 'cutoff', 95]);
  h.setBeat(0);
  h.tab.onPlaybackStateChanged(false);

  const runs = await h.tab.runStore.listRunsForSession(session.id);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].events, [
    [0.5, 'p', 'cutoff', 55],
    [1.5, 'b', 126],
    [2.5, 'p', 'cutoff', 95],
  ]);
  assert.ok(runs[0].durationBeats >= 2.5);
});

test('JamTabController unarmed Play->Stop discards buffered automation events', async () => {
  const h = createTabHarness();
  const session = h.tab.ensureHostSession();
  h.tab.onPlaybackStateChanged(true);
  h.tab.recordAutomationEvent([0.5, 'p', 'cutoff', 65]);
  h.tab.onPlaybackStateChanged(false);

  assert.equal((await h.tab.runStore.listRunsForSession(session.id)).length, 0);
  assert.equal(h.tab.roomStore.getRoom(session.id)?.runs, undefined);
});

test('JamTabController loads run, replays with touch override, clears, and deletes cleanly', async () => {
  const h = createTabHarness();
  const session = h.tab.ensureHostSession();
  const run = makeSampleRun({
    sessionId: session.id,
    initialSnapshot: makeSnapshot(118, 22),
    events: [
      [0.5, 'p', 'cutoff', 70],
      [1.0, 'p', 'res', 50],
      [2.0, 'p', 'cutoff', 99],
    ],
  });
  await h.tab.runStore.saveRun(run);
  h.tab.roomStore.saveRoom({ ...session, runs: [summarizeJamSessionRun(run)] });

  const loaded = await h.tab.loadRunForReplay(run.runId);
  assert.ok(loaded);
  assert.equal(h.tab.getLoadedRunId(), run.runId);
  assert.equal(h.getSnapshot().state.cutoff, 22);

  h.tab.onPlaybackStateChanged(true);
  h.tab.processReplayTick(0.6);
  assert.deepEqual(h.applied, [[0.5, 'p', 'cutoff', 70]]);

  // Manual touch overrides cutoff
  h.tab.notifyLocalTouch('p', 'cutoff');
  h.tab.processReplayTick(2.5);
  assert.deepEqual(h.applied, [
    [0.5, 'p', 'cutoff', 70],
    [1.0, 'p', 'res', 50],
  ]);

  h.tab.onPlaybackStateChanged(false);
  h.tab.clearLoadedRun();
  assert.equal(h.tab.getLoadedRunId(), null);

  h.applied.length = 0;
  h.tab.onPlaybackStateChanged(true);
  h.tab.processReplayTick(3.0);
  assert.equal(h.applied.length, 0);

  await h.tab.deleteRunFromSession(session.id, run.runId);
  assert.equal(await h.tab.runStore.getRun(run.runId), null);
  assert.equal(h.tab.roomStore.getRoom(session.id)?.runs, undefined);
});

test('JamTabController exports and imports sessions with full IndexedDB runs (16 MiB cap)', async () => {
  const h1 = createTabHarness();
  const session = h1.tab.ensureHostSession();
  const run = makeSampleRun({ sessionId: session.id, runId: 'run-export-1' });
  await h1.tab.runStore.saveRun(run);
  h1.tab.roomStore.saveRoom({ ...session, runs: [summarizeJamSessionRun(run)] });

  const exportedRuns = await h1.tab.runStore.exportRunsForSessions([session.id]);
  const bundle = h1.tab.roomStore.exportSessions([session.id], exportedRuns);
  const jsonText = JSON.stringify(bundle);
  assert.ok(MAX_IMPORT_BUNDLE_WITH_RUNS_BYTES === 16 * 1024 * 1024);

  const h2 = createTabHarness();
  const importedCount = await h2.tab.importRoomsFromTextAsync(jsonText);
  assert.equal(importedCount, 1);
  const importedRun = await h2.tab.runStore.getRun('run-export-1');
  assert.ok(importedRun);
  assert.deepEqual(importedRun.events, run.events);
  assert.equal(h2.tab.roomStore.getRoom(session.id)?.runs?.[0].runId, 'run-export-1');
});

// ---------------------------------------------------------------------------
// JamSessionBridge: offline recording, #47 accepted CC, echo suppression
// ---------------------------------------------------------------------------

function createBridgeHarness(connector?: JamConnectorLike) {
  const appliedParams: Array<{ id: string; value: unknown }> = [];
  const appliedPatterns: PatternPayloadState[] = [];
  let patternState: PatternPayloadState = {
    patterns: { kick: [{ active: true }, { active: false }] },
    swingPct: 0,
  };
  let nowMs = 0;

  const params: AudioGraphParameters = {
    synth: {
      cutoff: {
        value: 500,
        deviceParameter: 'filter.frequency',
        midiControlMapping: 74,
        range: { min: 100, max: 8100 },
      },
    },
  };

  const codec: PatternCodec = {
    schemaVersion: 'jam-breakz.full.v1',
    encode: (s: PatternPayloadState) => new TextEncoder().encode(JSON.stringify(s)),
    decode: (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as PatternPayloadState,
  };

  const bridge = new JamSessionBridge({
    appType: 'jam-breakz',
    defaultDisplayName: 'BreakzUser',
    defaultBpm: 120,
    params,
    patternCodec: codec,
    jamTabContainer: null,
    getAudioNowSec: () => nowMs / 1000,
    getNowPerfMs: () => nowMs,
    connectorFactory: connector
      ? { createHost: () => connector, createGuest: () => connector }
      : undefined,
    callbacks: {
      ensureAudioReady: async () => {},
      onPlayingChanged: () => {},
      onBpmChanged: () => {},
      getSwingPct: () => patternState.swingPct,
      getCurrentPatternState: () => patternState,
      applyRemotePatternState: (next) => {
        patternState = next;
        appliedPatterns.push(next);
      },
      applyRemoteParameter: (id, value) => {
        appliedParams.push({ id, value });
      },
      onStep: () => {},
      getMasterAudioTap: () => null,
    },
  });

  return {
    bridge,
    appliedParams,
    appliedPatterns,
    setNowMs: (ms: number) => {
      nowMs = ms;
    },
    setPatternState: (next: PatternPayloadState) => {
      patternState = next;
    },
  };
}

function withMockLocalStorage<T>(fn: () => Promise<T>): Promise<T> {
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const mem = createMemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', {
    value: mem,
    configurable: true,
    writable: true,
  });
  return fn().finally(() => {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });
}

test('JamSessionBridge records standalone offline parameter, pattern, and BPM changes', () =>
  withMockLocalStorage(async () => {
    const { bridge, setNowMs, setPatternState } = createBridgeHarness();
    assert.equal(bridge.isConnected, false);

    const session = bridge.jamTab.ensureHostSession();
    bridge.jamTab.setRecordArmed(true);

    await bridge.play();
    bridge.scheduler.tick(); // beat 0

    setNowMs(500); // beat 1 at 120 BPM
    bridge.scheduler.tick();
    bridge.notifyParameterChanged('synth.cutoff', 80);

    setNowMs(1000); // beat 2
    bridge.scheduler.tick();
    setPatternState({ patterns: { kick: [{ active: true }, { active: true }] }, swingPct: 12 });
    bridge.notifyPatternChanged();

    setNowMs(1500); // beat 3
    bridge.scheduler.tick();
    bridge.setBpm(132);

    bridge.stop();

    const runs = await bridge.jamTab.runStore.listRunsForSession(session.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].events.length, 3);
    assert.deepEqual(runs[0].events[0], [1, 'p', 'synth.cutoff', 80]);
    assert.equal(runs[0].events[1][1], 'pat');
    assert.deepEqual(runs[0].events[2], [3, 'b', 132]);
    assert.ok(runs[0].durationBeats >= 3);
  }));

test('JamSessionBridge records accepted #47 targeted CC, ignores broadcast CC, and suppresses replay echo', () =>
  withMockLocalStorage(async () => {
    const mockConn = makeMockConnector();
    const { bridge, appliedParams, setNowMs } = createBridgeHarness(mockConn);

    await bridge.startHostSession('HostBreakz');
    mockConn.emit({
      type: 'welcomeReceived',
      assignedPeerId: 0,
      permissions: Permissions.ALL,
      transport: { revision: 1, isPlaying: false, bpm: 120, anchorHostTimeUs: 0, anchorBeat: 0, quantum: 4 },
    });

    const session = bridge.jamTab.ensureHostSession();
    bridge.jamTab.setRecordArmed(true);

    mockConn.emit({
      type: 'transportChanged',
      transport: { revision: 2, isPlaying: true, bpm: 120, anchorHostTimeUs: 0, anchorBeat: 0, quantum: 4 },
    });
    setNowMs(250);
    bridge.scheduler.tick();

    // Unaccepted broadcast CC must be ignored
    mockConn.emit({
      type: 'midiReceived',
      event: {
        kind: 'controlChange',
        sender: 2,
        channel: 0,
        cc: 74,
        value: 33,
        is14bit: false,
        isTargeted: false,
        scheduledLocalTimeUs: 0,
      },
    });
    assert.equal(appliedParams.length, 0);

    // Accepted #47 targeted CC is applied and recorded
    mockConn.emit({
      type: 'midiReceived',
      event: {
        kind: 'controlChange',
        sender: 2,
        channel: 0,
        cc: 74,
        value: 99,
        is14bit: false,
        isTargeted: true,
        scheduledLocalTimeUs: 0,
      },
    });
    assert.equal(appliedParams.length, 1);
    assert.equal(appliedParams[0].id, 'synth.cutoff');

    // Replaying automation must NOT re-record or echo CC/patterns over connector
    const sentCcBefore = mockConn.sentCc.length;
    const sentPatBefore = mockConn.sentPatterns.length;
    const countBefore = bridge.jamTab.recorder.eventCount;

    bridge.applyAutomationEvent([1.0, 'p', 'synth.cutoff', 44]);
    bridge.applyAutomationEvent([1.5, 'pat', { patterns: { kick: [{ active: true }] }, swingPct: 5 }]);

    assert.equal(mockConn.sentCc.length, sentCcBefore);
    assert.equal(mockConn.sentPatterns.length, sentPatBefore);
    assert.equal(bridge.jamTab.recorder.eventCount, countBefore);

    // Host BPM replay drives transport
    bridge.applyAutomationEvent([2.0, 'b', 140]);
    assert.deepEqual(mockConn.bpmCalls, [140]);

    mockConn.emit({
      type: 'transportChanged',
      transport: { revision: 3, isPlaying: false, bpm: 140, anchorHostTimeUs: 0, anchorBeat: 0, quantum: 4 },
    });

    const runs = await bridge.jamTab.runStore.listRunsForSession(session.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].events.length, 1);
    assert.equal(runs[0].events[0][1], 'p');
    assert.equal(runs[0].events[0][2], 'synth.cutoff');
  }));
