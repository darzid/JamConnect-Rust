import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ClockLookaheadScheduler,
  beatToSixteenthIndex,
  beatToStepIndex,
  computeScheduledLocalAudioTime,
  computeStepDelaySeconds,
} from '../apps/shared/clock-scheduler.ts';
import { ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';
import { JamTabController, formatLatencyCompMs } from '../apps/shared/jam-tab.ts';
import { isPatternTargetCompatible } from '../apps/shared/jamconnect-app.ts';
import {
  bindBpmTextInput,
  bindTapTempo,
  filterOutliers,
  parseClampedBpmInput,
} from '../apps/shared/tempo-controls.ts';
import {
  JamSessionBridge,
  createMasterAudioTap,
} from '../apps/shared/jam-session-bridge.ts';
import { AudioGraphBase } from '../apps/shared/audiograph-base.ts';
import {
  MultibandCompressorControl,
  axisPctToFreq,
  formatCompactFreq,
  freqToAxisPct,
  reductionDbToBarPct,
  reductionDbToLitLedCount,
} from '../apps/shared/controls/multiband-compressor-control.ts';
import { VisualizerBase } from '../apps/shared/controls/visualizer-base.ts';
import type { AudioGraphParameters, PatternCodec, PatternPayloadState } from '../apps/shared/types.ts';
import {
  JamConnectController,
  Permissions,
  renderPeerRosterSafe,
  type AppEvent,
  type JamConnectorLike,
  type PeerInfo,
  type TargetPeer,
} from '../src/index.ts';

test('clock-scheduler pure math computes step indices, swing, and latency comp accurately', () => {
  assert.equal(beatToStepIndex(0), 0);
  assert.equal(beatToStepIndex(0.25), 1);
  assert.equal(beatToStepIndex(1.0), 4);
  assert.equal(beatToStepIndex(4.0), 0);
  assert.equal(beatToStepIndex(Number.NaN), 0);
  assert.equal(beatToSixteenthIndex(2.5), 10);

  // Even step at 120 BPM (0.5s/beat, 0.125s/16th)
  const evenDelay = computeStepDelaySeconds({
    targetSixteenth: 4,
    currentBeat: 0.9,
    bpm: 120,
    swingPct: 50,
    audioLatencyCompUs: 0,
  });
  assert.ok(Math.abs(evenDelay - 0.05) < 1e-6);

  // Odd step with 50% swing adds 0.5 * 0.5 * 0.125 = 0.03125s
  const oddDelay = computeStepDelaySeconds({
    targetSixteenth: 5,
    currentBeat: 1.25,
    bpm: 120,
    swingPct: 50,
    audioLatencyCompUs: 0,
  });
  assert.ok(Math.abs(oddDelay - 0.03125) < 1e-6);

  // Positive latency comp shifts audio earlier (smaller delay); negative shifts later
  const earlier = computeStepDelaySeconds({
    targetSixteenth: 4,
    currentBeat: 0.8,
    bpm: 120,
    swingPct: 0,
    audioLatencyCompUs: 20_000,
  });
  const later = computeStepDelaySeconds({
    targetSixteenth: 4,
    currentBeat: 0.8,
    bpm: 120,
    swingPct: 0,
    audioLatencyCompUs: -20_000,
  });
  assert.ok(Math.abs(earlier - 0.08) < 1e-6);
  assert.ok(Math.abs(later - 0.12) < 1e-6);

  // Clamped at 0 for late steps
  assert.equal(
    computeStepDelaySeconds({
      targetSixteenth: 0,
      currentBeat: 1,
      bpm: 120,
      swingPct: 0,
      audioLatencyCompUs: 50_000,
    }),
    0,
  );

  // scheduledLocalTimeUs conversion
  assert.ok(Math.abs(computeScheduledLocalAudioTime(1_050_000, 1_000_000, 10) - 10.05) < 1e-6);
  assert.equal(computeScheduledLocalAudioTime(900_000, 1_000_000, 10), 10);
});

test('ClockLookaheadScheduler drives steps from JamConnector clock and falls back offline', () => {
  const scheduled: Array<{ step: number; time: number; sixteenth: number }> = [];
  const mirroredBpms: number[] = [];
  const playTransitions: boolean[] = [];

  let connectedBeat = 0;
  let connectedPlaying = true;
  let connected = true;
  let perfMs = 0;

  const scheduler = new ClockLookaheadScheduler({
    getClockSource: () =>
      connected
        ? {
            getClockReading: () => ({
              effectiveHostTimeUs: 0,
              isPlaying: connectedPlaying,
              beat: connectedBeat,
              phase: connectedBeat % 4,
              bpm: 120,
              quantum: 4,
            }),
            getAudioLatencyCompUs: () => 0,
          }
        : null,
    getOfflineState: () => ({ isPlaying: true, bpm: 150 }),
    getSwingPct: () => 0,
    getAudioNowSec: () => 1.0,
    getNowPerfMs: () => perfMs,
    onMirrorBpm: (bpm) => mirroredBpms.push(bpm),
    onPlayingChanged: (p) => playTransitions.push(p),
    onStep: (step, time, sixteenth) => scheduled.push({ step, time, sixteenth }),
    lookaheadSec: 0.1,
  });

  // At beat 0 (120 BPM = 2 beats/sec), 0.1s lookahead reaches beat 0.2 -> sixteenth 0
  scheduler.tick();
  assert.deepEqual(mirroredBpms, [120]);
  assert.deepEqual(playTransitions, [true]);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].step, 0);

  // Advance to beat 0.35 -> lookahead reaches beat 0.55 -> sixteenths 1 and 2
  connectedBeat = 0.35;
  scheduler.tick();
  assert.deepEqual(
    scheduled.map((s) => s.sixteenth),
    [0, 1, 2],
  );

  // Disconnect -> seamlessly switches to offline 150 BPM monotonic clock
  connected = false;
  scheduler.reset();
  perfMs = 0;
  scheduler.tick();
  assert.equal(mirroredBpms.at(-1), 150);
  const countBefore = scheduled.length;
  perfMs = 150; // 150ms at 150 BPM = 0.375 beats
  scheduler.tick();
  assert.ok(scheduled.length > countBefore);

  // Stop while connected
  connected = true;
  connectedPlaying = false;
  scheduler.tick();
  assert.equal(playTransitions.at(-1), false);
});

test('ParameterCcBridge preserves hardware CCs, allocates deterministically, and clamps round-trips', () => {
  const params: AudioGraphParameters = {
    synth: {
      cutoff: {
        value: 400,
        deviceParameter: 'filter.frequency',
        midiControlMapping: 74,
        range: { min: 100, max: 8000 },
      },
      resonance: {
        value: 2,
        deviceParameter: 'filter.Q',
        midiControlMapping: 71,
        range: { min: 0, max: 20 },
      },
      tune: {
        value: 0,
        deviceParameter: 'oscillator.detune',
        range: { min: -1200, max: 1200, step: 1 },
      },
      waveform: {
        value: 'sawtooth',
        deviceParameter: 'oscillator.type',
        options: ['sawtooth', 'square', 'triangle'],
      },
      enabled: {
        value: true,
        deviceParameter: 'active',
        boolean: true,
      },
    },
  };

  const bridge = new ParameterCcBridge(params);
  assert.equal(bridge.specs.length, 5);

  // Hardware mappings preserved
  assert.equal(bridge.getEntryByParamId('synth.cutoff')?.spec.cc, 74);
  assert.equal(bridge.getEntryByParamId('synth.resonance')?.spec.cc, 71);

  // Remaining params got unique free slots starting at 0
  assert.equal(bridge.getEntryByParamId('synth.tune')?.spec.cc, 0);
  assert.equal(bridge.getEntryByParamId('synth.waveform')?.spec.cc, 1);
  assert.equal(bridge.getEntryByParamId('synth.enabled')?.spec.cc, 2);

  // 14-bit continuous knob round-trip
  const encCutoff = bridge.encodeParamToCc('synth.cutoff', 4050);
  assert.ok(encCutoff && encCutoff.cc === 74 && encCutoff.is14bit);
  const decCutoff = bridge.decodeCcToParam(encCutoff.cc, encCutoff.value, encCutoff.is14bit);
  assert.ok(decCutoff && typeof decCutoff.value === 'number');
  assert.ok(Math.abs(decCutoff.value - 4050) < 2);

  // Options enum round-trip & out-of-range clamping
  const encWave = bridge.encodeParamToCc('synth.waveform', 'square');
  assert.deepEqual(encWave, { cc: 1, value: 1, is14bit: false });
  assert.deepEqual(bridge.decodeCcToParam(1, 99, false), {
    parameterId: 'synth.waveform',
    value: 'triangle',
  });
  assert.deepEqual(bridge.decodeCcToParam(1, -5, false), {
    parameterId: 'synth.waveform',
    value: 'sawtooth',
  });

  // Boolean round-trip
  assert.deepEqual(bridge.encodeParamToCc('synth.enabled', false), {
    cc: 2,
    value: 0,
    is14bit: false,
  });
  assert.deepEqual(bridge.decodeCcToParam(2, 1, false), {
    parameterId: 'synth.enabled',
    value: true,
  });
  assert.deepEqual(bridge.decodeCcToParam(2, 0, false), {
    parameterId: 'synth.enabled',
    value: false,
  });

  // Range overflow rejected above 128 parameters
  const tooMany: AudioGraphParameters = { d: {} };
  for (let i = 0; i < 129; i += 1) {
    tooMany.d[`p${i}`] = { deviceParameter: `p${i}`, boolean: true };
  }
  assert.throws(() => new ParameterCcBridge(tooMany), /MAX_CC_SLOTS/);
});

test('JAM tab latency formatting clamps to -200..+200 ms and peer roster stays XSS-safe', () => {
  assert.equal(formatLatencyCompMs(0), '0 ms');
  assert.equal(formatLatencyCompMs(42), '+42 ms');
  assert.equal(formatLatencyCompMs(-35), '-35 ms');
  assert.equal(formatLatencyCompMs(999), '+200 ms');
  assert.equal(formatLatencyCompMs(-999), '-200 ms');
  assert.equal(formatLatencyCompMs(Number.NaN), '0 ms');

  const controller = new JamConnectController();
  assert.equal(controller.getState().audioLatencyCompMs, 0);

  // Verify hostile remote strings render strictly via textContent, never innerHTML
  const created: Array<{ tag: string; textContent: string; innerHTMLCalls: number; children: unknown[] }> = [];
  const makeEl = (tag: string) => {
    const node = {
      tag,
      className: '',
      type: '',
      title: '',
      checked: false,
      disabled: false,
      textContent: '',
      innerHTMLCalls: 0,
      children: [] as unknown[],
      dataset: {} as Record<string, string>,
      addEventListener() {},
      appendChild(child: unknown) {
        this.children.push(child);
        return child;
      },
      append(...nodes: unknown[]) {
        this.children.push(...nodes);
      },
      setAttribute() {},
      replaceChildren(...nodes: unknown[]) {
        this.children = [...nodes];
      },
      set innerHTML(_v: string) {
        this.innerHTMLCalls += 1;
        throw new Error('innerHTML is forbidden in peer roster rendering');
      },
    };
    created.push(node);
    return node;
  };
  const mockDoc = { createElement: (tag: string) => makeEl(tag) } as unknown as Pick<
    Document,
    'createElement'
  >;
  const container = makeEl('div');
  const hostilePeers: PeerInfo[] = [
    {
      peerId: 1,
      displayName: '<img src=x onerror=alert(1)>',
      appType: '<script>evil()</script>',
      permissions: Permissions.DEFAULT_GUEST,
      rttUs: 12_000,
      supportedCc: [],
      patternSchema: null,
    },
  ];
  renderPeerRosterSafe(mockDoc, container, hostilePeers, true, () => {}, () => {});
  const nameNode = created.find((n) => n.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.ok(nameNode, 'Hostile displayName must appear verbatim as textContent');
  assert.ok(created.every((n) => n.innerHTMLCalls === 0));
});

test('isPatternTargetCompatible prevents cross-app unicast SchemaMismatch while allowing broadcast and same-schema sync', () => {
  const peers = [
    { peerId: 0, patternSchema: 'jam303.full.v1' },
    { peerId: 1, patternSchema: 'jam303.full.v1' },
    { peerId: 2, patternSchema: 'jam909.full.v1' },
    { peerId: 3, patternSchema: 'jam-fm.full.v1' },
    { peerId: 4, patternSchema: null },
  ];

  // Compatible same-schema peer
  assert.equal(isPatternTargetCompatible('jam303.full.v1', { peer: 1 }, peers), true);

  // Incompatible cross-app / null-schema / unknown peers
  assert.equal(isPatternTargetCompatible('jam303.full.v1', { peer: 2 }, peers), false);
  assert.equal(isPatternTargetCompatible('jam303.full.v1', { peer: 3 }, peers), false);
  assert.equal(isPatternTargetCompatible('jam303.full.v1', { peer: 4 }, peers), false);
  assert.equal(isPatternTargetCompatible('jam303.full.v1', { peer: 99 }, peers), false);

  // 'host' checks peer 0's patternSchema
  assert.equal(isPatternTargetCompatible('jam303.full.v1', 'host', peers), true);
  assert.equal(isPatternTargetCompatible('jam909.full.v1', 'host', peers), false);

  // 'broadcast' allowed whenever localSchema is set (core silently filters)
  assert.equal(isPatternTargetCompatible('jam303.full.v1', 'broadcast', peers), true);
  assert.equal(isPatternTargetCompatible(null, 'broadcast', peers), false);
  assert.equal(isPatternTargetCompatible(undefined, { peer: 1 }, peers), false);
});

test('createMasterAudioTap decouples local speaker mute from stream and mixer taps', () => {
  const connected: unknown[] = [];
  const disconnected: unknown[] = [];
  const masterNode = {
    connect(dest: unknown) {
      connected.push(dest);
      return this;
    },
    disconnect(dest?: unknown) {
      disconnected.push(dest);
      return this;
    },
    toDestination() {
      return this;
    },
  };
  const speakerGainNode = {
    gain: { value: 1 },
    connect(dest: unknown) {
      connected.push(dest);
      return this;
    },
    disconnect() {
      disconnected.push('speakerGain');
      return this;
    },
    chain() {
      return this;
    },
    dispose() {},
    toDestination() {
      return this;
    },
  };
  const fakeStream = { id: 'stream-1' } as unknown as MediaStream;
  const fakeStreamDest = { stream: fakeStream } as unknown as MediaStreamAudioDestinationNode;
  const fakeMixerGain = {
    gain: { value: 1 },
    disconnect() {
      disconnected.push('mixerTap');
    },
  } as unknown as GainNode;
  const fakeCtx = {
    createMediaStreamDestination: () => fakeStreamDest,
    createGain: () => fakeMixerGain,
  } as unknown as AudioContext;
  const fakeDest = { id: 'dest' };

  const tap = createMasterAudioTap(masterNode, fakeCtx, {
    createGain: () => speakerGainNode,
    destination: fakeDest,
  });

  assert.equal(tap.getAudioContext(), fakeCtx);
  assert.equal(tap.isLocalSpeakerMuted(), false);
  assert.equal(speakerGainNode.gain.value, 1);

  const streamA = tap.getAudioStream();
  const streamB = tap.getAudioStream();
  assert.equal(streamA, fakeStream);
  assert.equal(streamB, fakeStream);

  const mixerA = tap.getMixerSourceNode();
  const mixerB = tap.getMixerSourceNode();
  assert.equal(mixerA, fakeMixerGain);
  assert.equal(mixerB, fakeMixerGain);

  tap.setLocalSpeakerMuted(true);
  assert.equal(tap.isLocalSpeakerMuted(), true);
  assert.equal(speakerGainNode.gain.value, 0);
  assert.equal(fakeMixerGain.gain.value, 1);
  assert.ok(connected.includes(fakeStreamDest));
  assert.ok(connected.includes(fakeMixerGain));

  tap.dispose();
  assert.ok(disconnected.includes(speakerGainNode));
  assert.ok(disconnected.includes(fakeStreamDest));
  assert.ok(disconnected.includes(fakeMixerGain));
});

test('JamSessionBridge handles offline transport, #47 targeted CC, and cross-app peerJoined sync', async () => {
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
    schemaVersion: 'jam-test.full.v1',
    encode: (state) => Uint8Array.from([Math.round(state.swingPct)]),
    decode: (bytes) => (bytes.length === 1 ? { patterns: {}, swingPct: bytes[0] } : null),
  };

  const sentCc: Array<{ target: TargetPeer; cc: number; value: number; is14bit: boolean }> = [];
  const sentPatterns: Array<{ target: TargetPeer; schema: string; payload: Uint8Array }> = [];
  const appliedParams: Array<{ id: string; value: unknown }> = [];
  const appliedPatterns: PatternPayloadState[] = [];
  const bpms: number[] = [];
  const playingStates: boolean[] = [];
  let eventCb: ((ev: AppEvent) => void) | null = null;
  let currentSwing = 30;
  let audioMuted = false;

  const mockConnector = {
    getVersion: () => '0.1.14',
    getAudioRouting: () => ({ enabled: false, mixerPeerId: null }),
    getClockReading: () => ({
      effectiveHostTimeUs: 0,
      isPlaying: false,
      beat: 0,
      phase: 0,
      bpm: 136,
      quantum: 4,
    }),
    getClockState: () => ({ audioLatencyCompUs: 0 }),
    getPeerId: () => 0,
    setEventCallback: (cb: (ev: AppEvent) => void) => {
      eventCb = cb;
    },
    setRemoteAudioCallback: () => {},
    createInvite: async () => 'JC1:TEST',
    createInviteOffer: async () => 'JC1:TEST',
    sendMidiCC: (target: TargetPeer, _ch: number, cc: number, value: number, is14bit: boolean) => {
      sentCc.push({ target, cc, value, is14bit });
    },
    sendPattern: (target: TargetPeer, _app: string, schema: string, payload: Uint8Array) => {
      sentPatterns.push({ target, schema, payload });
    },
    sendMidiNote: () => {},
    setTransportPlay: () => {},
    setTransportStop: () => {},
    setBpm: () => {},
    setAudioRouting: () => {},
    startAudioStream: async () => {},
    stopAudioStream: () => {},
    updatePeerProfile: () => {},
    requestParamControl: () => {},
    respondParamControl: () => {},
    revokeParamControl: () => {},
    setAudioLatencyCompMs: () => {},
    destroy: () => {},
  } as unknown as JamConnectorLike;

  const tap = {
    getAudioContext: () => null,
    getAudioStream: () => null,
    getMixerSourceNode: () => null,
    setLocalSpeakerMuted: (m: boolean) => {
      audioMuted = m;
    },
    isLocalSpeakerMuted: () => audioMuted,
    dispose: () => {},
  };

  const bridge = new JamSessionBridge({
    appType: 'jam-test',
    defaultDisplayName: 'JamTest',
    defaultBpm: 136,
    jamTabContainer: null,
    params,
    patternCodec: codec,
    connectorFactory: {
      createHost: () => mockConnector,
      createGuest: () => mockConnector,
    },
    callbacks: {
      ensureAudioReady: () => {},
      getMasterAudioTap: () => tap,
      getSwingPct: () => currentSwing,
      onStep: () => {},
      onBpmChanged: (bpm) => bpms.push(bpm),
      onPlayingChanged: (p) => playingStates.push(p),
      getCurrentPatternState: () => ({ patterns: {}, swingPct: currentSwing }),
      applyRemotePatternState: (s) => {
        currentSwing = s.swingPct;
        appliedPatterns.push(s);
      },
      applyRemoteParameter: (id, value) => appliedParams.push({ id, value }),
    },
  });

  // Offline transport and BPM clamping
  await bridge.play();
  assert.equal(bridge.isPlaying, true);
  assert.equal(playingStates.at(-1), true);
  bridge.setBpm(999);
  assert.equal(bridge.bpm, 300);
  bridge.setBpm(10);
  assert.equal(bridge.bpm, 30);
  bridge.setBpm(136);
  bridge.stop();
  assert.equal(bridge.isPlaying, false);

  // Connect as Host
  await bridge.startHostSession('Host');
  assert.equal(bridge.isConnected, true);

  // Cross-app peerJoined (different schema) must NOT trigger unicast sendPattern
  eventCb!({
    type: 'peerJoined',
    peer: {
      peerId: 1,
      displayName: 'Jam909 Guest',
      appType: 'jam909',
      permissions: Permissions.DEFAULT_GUEST,
      rttUs: 0,
      supportedCc: [],
      patternSchema: 'jam909.full.v1',
    },
  });
  assert.equal(sentPatterns.length, 0);

  // Same-schema peerJoined MUST sync immediately via knownPeer before rosterUpdated
  eventCb!({
    type: 'peerJoined',
    peer: {
      peerId: 2,
      displayName: 'SameApp Guest',
      appType: 'jam-test',
      permissions: Permissions.DEFAULT_GUEST,
      rttUs: 0,
      supportedCc: [],
      patternSchema: 'jam-test.full.v1',
    },
  });
  assert.equal(sentPatterns.length, 1);
  assert.deepEqual(sentPatterns[0].target, { peer: 2 });
  assert.equal(sentPatterns[0].schema, 'jam-test.full.v1');
  assert.deepEqual([...sentPatterns[0].payload], [30]);

  // #47 Targeted CC fan-out on outbound parameter change
  eventCb!({
    type: 'paramControlResponded',
    requester: 0,
    target: 2,
    accepted: true,
  } as unknown as AppEvent);
  bridge.notifyParameterChanged('synth.cutoff', 4100);
  assert.equal(sentCc.length, 2);
  assert.equal(sentCc[0].target, 'broadcast');
  assert.deepEqual(sentCc[1].target, { peer: 2 });
  assert.equal(sentCc[0].cc, 74);

  // Incoming untargeted CC must be ignored (#47 consent)
  eventCb!({
    type: 'midiReceived',
    event: {
      kind: 'controlChange',
      sender: 2,
      channel: 0,
      cc: 74,
      value: 8192,
      is14bit: true,
      isTargeted: false,
    },
  } as unknown as AppEvent);
  assert.equal(appliedParams.length, 0);

  // Incoming targeted CC must apply cleanly
  eventCb!({
    type: 'midiReceived',
    event: {
      kind: 'controlChange',
      sender: 2,
      channel: 0,
      cc: 74,
      value: 8192,
      is14bit: true,
      isTargeted: true,
    },
  } as unknown as AppEvent);
  assert.equal(appliedParams.length, 1);
  assert.equal(appliedParams[0].id, 'synth.cutoff');

  // Incoming pattern applies without echo broadcast
  const sentBefore = sentPatterns.length;
  eventCb!({
    type: 'patternReceived',
    sender: 2,
    appType: 'jam-test',
    schemaVersion: 'jam-test.full.v1',
    payload: [45],
  } as unknown as AppEvent);
  assert.equal(appliedPatterns.length, 1);
  assert.equal(appliedPatterns[0].swingPct, 45);
  assert.equal(sentPatterns.length, sentBefore);

  bridge.dispose();
  assert.equal(audioMuted, false);
});

test('VisualizerBase leaves inline styles untouched on hidden canvases and syncs size when visible', () => {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;

  let rectWidth = 0;
  let rectHeight = 0;
  let fillCalls = 0;
  const canvas = {
    width: 96,
    height: 12,
    clientWidth: 0,
    clientHeight: 0,
    style: { width: '', height: '' },
    getBoundingClientRect: () => ({ width: rectWidth, height: rectHeight }),
    getContext: () => ({
      fillStyle: '',
      fillRect: () => {
        fillCalls += 1;
      },
    }),
  };

  (globalThis as { document?: unknown }).document = {
    getElementById: (id: string) => (id === 'test-meter' ? canvas : null),
  };
  (globalThis as { window?: unknown }).window = { devicePixelRatio: 2 };
  (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 1;

  try {
    const vis = new VisualizerBase({ connect: () => ({}) }, 'test-meter');
    assert.equal(canvas.style.width, '');
    assert.equal(canvas.style.height, '');
    assert.equal(canvas.width, 96);
    assert.equal(canvas.height, 12);

    // While hidden (0x0), drawVisualizer skips clearCanvas/draw and leaves style untouched.
    vis.drawVisualizer();
    assert.equal(fillCalls, 0);
    assert.equal(canvas.style.width, '');
    assert.equal(canvas.style.height, '');

    // Once visible, syncCanvasSize updates backing buffer using DPR without mutating style.
    rectWidth = 100;
    rectHeight = 12;
    vis.drawVisualizer();
    assert.equal(fillCalls, 1);
    assert.equal(canvas.width, 200);
    assert.equal(canvas.height, 24);
    assert.equal(canvas.style.width, '');
    assert.equal(canvas.style.height, '');
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWin;
    if (prevRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    else (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf;
  }
});

test('AudioGraphBase inserts Tone.MultibandCompressor before masterCompressor with high-band attenuation and updates parameters', () => {
  const prevTone = (globalThis as { Tone?: unknown }).Tone;
  const connections: Array<{ from: string; to: string }> = [];
  let multibandOptions: Record<string, unknown> | undefined;

  (globalThis as { Tone?: unknown }).Tone = {
    Split: class {
      kind = 'Split';
      connect(dest: { kind?: string }) {
        connections.push({ from: this.kind, to: dest?.kind ?? 'unknown' });
        return this;
      }
      toDestination() {
        return this;
      }
    },
    Merge: class {
      kind = 'Merge';
      connect(dest: { kind?: string }) {
        connections.push({ from: this.kind, to: dest?.kind ?? 'unknown' });
        return this;
      }
      toDestination() {
        return this;
      }
    },
    MultibandCompressor: class {
      kind = 'MultibandCompressor';
      lowFrequency: { value: number };
      highFrequency: { value: number };
      low: { threshold: { value: number } };
      mid: { threshold: { value: number } };
      high: { threshold: { value: number } };
      constructor(opts?: Record<string, unknown>) {
        multibandOptions = opts;
        this.lowFrequency = { value: Number(opts?.lowFrequency ?? 250) };
        this.highFrequency = { value: Number(opts?.highFrequency ?? 2000) };
        this.low = { threshold: { value: Number((opts?.low as { threshold?: number })?.threshold ?? -30) } };
        this.mid = { threshold: { value: Number((opts?.mid as { threshold?: number })?.threshold ?? -24) } };
        this.high = { threshold: { value: Number((opts?.high as { threshold?: number })?.threshold ?? -24) } };
      }
      connect(dest: { kind?: string }) {
        connections.push({ from: this.kind, to: dest?.kind ?? 'unknown' });
        return this;
      }
      toDestination() {
        return this;
      }
    },
    Compressor: class {
      kind = 'Compressor';
      connect(dest: { kind?: string }) {
        connections.push({ from: this.kind, to: dest?.kind ?? 'unknown' });
        return this;
      }
      toDestination() {
        return this;
      }
    },
    Limiter: class {
      kind = 'Limiter';
      connect(dest: { kind?: string }) {
        connections.push({ from: this.kind, to: dest?.kind ?? 'unknown' });
        return this;
      }
      toDestination() {
        return this;
      }
    },
    Gain: class {
      kind = 'Gain';
      gain: { value: number };
      constructor(value = 1) {
        this.gain = { value };
      }
      connect(dest: { kind?: string }) {
        connections.push({ from: this.kind, to: dest?.kind ?? 'unknown' });
        return this;
      }
      toDestination() {
        return this;
      }
    },
  };

  try {
    const params: AudioGraphParameters = {
      multibandCompressor: {
        lowFrequency: { value: 200, deviceParameter: 'lowFrequency.value', range: { min: 100, max: 500 } },
        highFrequency: { value: 2000, deviceParameter: 'highFrequency.value', range: { min: 600, max: 15000 } },
        lowThreshold: { value: 0, deviceParameter: 'low.threshold.value', range: { min: -100, max: 0 } },
        midThreshold: { value: 0, deviceParameter: 'mid.threshold.value', range: { min: -100, max: 0 } },
        highThreshold: { value: -12, deviceParameter: 'high.threshold.value', range: { min: -100, max: 0 } },
      },
    };
    const graph = new AudioGraphBase(params);

    assert.deepEqual(multibandOptions, {
      lowFrequency: 200,
      highFrequency: 2000,
      low: { threshold: 0 },
      mid: { threshold: 0 },
      high: { threshold: -12 },
    });
    assert.equal(graph.devices.effects.multibandCompressor, graph.masterMultibandCompressor);
    assert.equal(graph.getDeviceByName('multibandCompressor'), graph.masterMultibandCompressor);

    assert.ok(
      connections.some((c) => c.from === 'Merge' && c.to === 'MultibandCompressor'),
      'merge should connect to masterMultibandCompressor',
    );
    assert.ok(
      connections.some((c) => c.from === 'MultibandCompressor' && c.to === 'Compressor'),
      'masterMultibandCompressor should connect to masterCompressor',
    );
    assert.ok(
      !connections.some((c) => c.from === 'Merge' && c.to === 'Compressor'),
      'merge should no longer bypass masterMultibandCompressor',
    );
    assert.ok(
      connections.some((c) => c.from === 'Compressor' && c.to === 'Limiter'),
      'masterCompressor should connect to masterLimiter',
    );

    graph.updateParameterValue('multibandCompressor.lowFrequency', 320);
    graph.updateParameterValue('multibandCompressor.highFrequency', 4500);
    graph.updateParameterValue('multibandCompressor.lowThreshold', -6);
    graph.updateParameterValue('multibandCompressor.midThreshold', -9);
    graph.updateParameterValue('multibandCompressor.highThreshold', -18);

    const mb = graph.masterMultibandCompressor as unknown as {
      lowFrequency: { value: number };
      highFrequency: { value: number };
      low: { threshold: { value: number } };
      mid: { threshold: { value: number } };
      high: { threshold: { value: number } };
    };
    assert.equal(mb.lowFrequency.value, 320);
    assert.equal(mb.highFrequency.value, 4500);
    assert.equal(mb.low.threshold.value, -6);
    assert.equal(mb.mid.threshold.value, -9);
    assert.equal(mb.high.threshold.value, -18);
  } finally {
    if (prevTone === undefined) delete (globalThis as { Tone?: unknown }).Tone;
    else (globalThis as { Tone?: unknown }).Tone = prevTone;
  }
});

test('MultibandCompressorControl maps crossovers, updates thresholds, and animates per-band gain reduction bars and LEDs', () => {
  // Pure logarithmic axis and gain reduction helpers
  assert.ok(Math.abs(freqToAxisPct(20) - 0) < 1e-6);
  assert.ok(Math.abs(freqToAxisPct(200) - 100 / 3) < 1e-6);
  assert.ok(Math.abs(freqToAxisPct(2000) - 200 / 3) < 1e-6);
  assert.ok(Math.abs(freqToAxisPct(20000) - 100) < 1e-6);
  assert.ok(Math.abs(axisPctToFreq(freqToAxisPct(1250)) - 1250) < 1e-6);
  assert.equal(formatCompactFreq(200), '200Hz');
  assert.equal(formatCompactFreq(2000), '2.0k');

  assert.equal(reductionDbToBarPct(0), 0);
  assert.equal(reductionDbToBarPct(3), 0);
  assert.ok(Math.abs(reductionDbToBarPct(-18) - 50) < 1e-6);
  assert.equal(reductionDbToBarPct(-48), 100);
  assert.equal(reductionDbToLitLedCount(0), 0);
  assert.equal(reductionDbToLitLedCount(12), 3);
  assert.equal(reductionDbToLitLedCount(30), 5);

  // Mock DOM elements for MultibandCompressorControl
  interface MockMbEl {
    id: string;
    textContent: string;
    style: Record<string, string>;
    parentElement: { style: Record<string, string> } | null;
    classList: {
      toggle(name: string, force?: boolean): void;
      contains(name: string): boolean;
    };
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | undefined;
    addEventListener(): void;
    querySelectorAll(): MockMbEl[];
    _children: MockMbEl[];
    _classes: Set<string>;
  }
  const prevDoc = (globalThis as { document?: unknown }).document;
  const elements = new Map<string, MockMbEl>();
  const makeEl = (id: string): MockMbEl => {
    const classes = new Set<string>();
    const attrs: Record<string, string> = {};
    const children: MockMbEl[] = [];
    const el: MockMbEl = {
      id,
      textContent: '',
      style: {},
      parentElement: null,
      classList: {
        toggle(name: string, force?: boolean) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
      setAttribute(k: string, v: string) {
        attrs[k] = v;
      },
      getAttribute(k: string) {
        return attrs[k];
      },
      addEventListener() {},
      querySelectorAll() {
        return children;
      },
      _children: children,
      _classes: classes,
    };
    elements.set(id, el);
    return el;
  };

  makeEl('mb-meter-bay');
  const ledStrip = makeEl('mb-led-strip');
  for (let i = 0; i < 5; i += 1) {
    ledStrip._children.push(makeEl(`mb-led-${i}`));
  }
  for (const band of ['low', 'mid', 'high']) {
    makeEl(`mb-band-${band}`);
    makeEl(`mb-band-label-${band}`);
    makeEl(`mb-thresh-readout-${band}`);
    makeEl(`mb-bar-${band}`);
    makeEl(`mb-meter-${band}`);
    makeEl(`mb-handle-${band}`);
  }
  makeEl('mb-xover-1');
  makeEl('mb-xover-1-label');
  makeEl('mb-xover-2');
  const xover2Label = makeEl('mb-xover-2-label');
  xover2Label.parentElement = { style: {} };
  makeEl('mb-axis-xover-1');
  makeEl('mb-axis-xover-2');

  (globalThis as { document?: unknown }).document = {
    getElementById: (id: string) => elements.get(id) ?? null,
  };

  try {
    const compressor = {
      low: { reduction: 0 },
      mid: { reduction: 0 },
      high: { reduction: 0 },
    };
    const emitted: Array<{ id: string; value: number; display: string }> = [];
    const control = new MultibandCompressorControl({
      compressor,
      parameterDefs: {
        'multibandCompressor.lowFrequency': { value: 200, deviceParameter: 'lowFrequency.value', range: { min: 100, max: 500 } },
        'multibandCompressor.highFrequency': { value: 2000, deviceParameter: 'highFrequency.value', range: { min: 600, max: 15000 } },
        'multibandCompressor.lowThreshold': { value: 0, deviceParameter: 'low.threshold.value', range: { min: -100, max: 0 } },
        'multibandCompressor.midThreshold': { value: 0, deviceParameter: 'mid.threshold.value', range: { min: -100, max: 0 } },
        'multibandCompressor.highThreshold': { value: -12, deviceParameter: 'high.threshold.value', range: { min: -100, max: 0 } },
      },
      onParameterChange: (id, value, display) => emitted.push({ id, value, display }),
    });

    assert.equal(elements.get('mb-xover-1-label')?.textContent, '200Hz');
    assert.equal(elements.get('mb-xover-2-label')?.textContent, '2.0k');
    assert.equal(elements.get('mb-thresh-readout-low')?.textContent, '0 dB');
    assert.equal(elements.get('mb-thresh-readout-high')?.textContent, '-12 dB');
    assert.equal(elements.get('mb-bar-high')?.style.height, '88%');
    assert.equal(elements.get('mb-meter-high')?.style.height, '0.0%');

    // Update threshold and crossover
    control.setParameterValue('multibandCompressor.highThreshold', -24);
    assert.equal(elements.get('mb-thresh-readout-high')?.textContent, '-24 dB');
    assert.equal(elements.get('mb-bar-high')?.style.height, '76%');
    assert.equal(emitted.at(-1)?.value, -24);

    control.setParameterValue('multibandCompressor.highFrequency', 4000);
    assert.equal(elements.get('mb-xover-2-label')?.textContent, '4.0k');
    assert.equal(elements.get('mb-axis-xover-2')?.textContent, '4000.0 Hz');

    // Simulate live gain reduction per band
    compressor.low.reduction = -9;   // 25% of 36 dB
    compressor.mid.reduction = -18;  // 50% of 36 dB
    compressor.high.reduction = -27; // 75% of 36 dB
    const sample = control.updateMeters(true);
    assert.equal(sample.lowPct, 25);
    assert.equal(sample.midPct, 50);
    assert.equal(sample.highPct, 75);
    assert.equal(sample.litLeds, 5);
    assert.equal(elements.get('mb-meter-low')?.style.height, '25.0%');
    assert.equal(elements.get('mb-meter-mid')?.style.height, '50.0%');
    assert.equal(elements.get('mb-meter-high')?.style.height, '75.0%');
    assert.ok(ledStrip._children.every((dot) => dot.classList.contains('bg-led-cyan')));

    // Smooth release when reduction returns to 0
    compressor.low.reduction = 0;
    compressor.mid.reduction = 0;
    compressor.high.reduction = 0;
    const decayed = control.updateMeters(true);
    assert.ok(decayed.highPct > 0 && decayed.highPct < 75, 'meter bar should smoothly decay on release');
    assert.equal(decayed.litLeds, 0);

    // Once idle at 0%, repeated updateMeters() calls skip redundant DOM height & class mutations
    for (let i = 0; i < 60; i += 1) {
      control.updateMeters(true);
    }
    const lowMeter = elements.get('mb-meter-low')!;
    let heightWrites = 0;
    let currentHeight = lowMeter.style.height;
    Object.defineProperty(lowMeter.style, 'height', {
      get: () => currentHeight,
      set: (v: string) => {
        heightWrites += 1;
        currentHeight = v;
      },
      configurable: true,
    });
    control.updateMeters(true);
    control.updateMeters(true);
    assert.equal(heightWrites, 0, 'Idle updateMeters must not write unchanged style.height');
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
  }
});

test('VisualizerBase uses ResizeObserver to avoid per-frame getBoundingClientRect layout thrashing', () => {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const prevRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;

  let bcrCalls = 0;
  let fillCalls = 0;
  const observerRef: {
    cb: ((entries: Array<{ contentRect: { width: number; height: number } }>) => void) | null;
  } = { cb: null };

  class MockResizeObserver {
    constructor(cb: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {
      observerRef.cb = cb;
    }
    observe() {}
    disconnect() {}
  }

  const canvas = {
    width: 100,
    height: 20,
    clientWidth: 100,
    clientHeight: 20,
    style: { width: '', height: '' },
    getBoundingClientRect: () => {
      bcrCalls += 1;
      return { width: 100, height: 20 };
    },
    getContext: () => ({
      fillStyle: '',
      fillRect: () => {
        fillCalls += 1;
      },
    }),
  };

  (globalThis as { document?: unknown }).document = {
    getElementById: (id: string) => (id === 'ro-canvas' ? canvas : null),
  };
  (globalThis as { window?: unknown }).window = { devicePixelRatio: 1 };
  (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = () => 1;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;

  try {
    const vis = new VisualizerBase({ connect: () => ({}) }, 'ro-canvas');
    assert.equal(bcrCalls, 1, 'Initial sync measures once');

    // Subsequent frames must reuse cached dimensions without calling getBoundingClientRect
    vis.drawVisualizer();
    vis.drawVisualizer();
    vis.drawVisualizer();
    assert.equal(bcrCalls, 1, 'Frames must not call getBoundingClientRect while size is clean');
    assert.equal(fillCalls, 3);

    // ResizeObserver notification updates backing size without calling getBoundingClientRect
    observerRef.cb?.([{ contentRect: { width: 240, height: 48 } }]);
    vis.drawVisualizer();
    assert.equal(bcrCalls, 1);
    assert.equal(canvas.width, 240);
    assert.equal(canvas.height, 48);

    vis.dispose();
  } finally {
    if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWin;
    if (prevRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    else (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf;
    if (prevRO === undefined) delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    else (globalThis as { ResizeObserver?: unknown }).ResizeObserver = prevRO;
  }
});

test('ClockLookaheadScheduler suspends 25ms interval polling and skips Tone.now() while stopped offline', () => {
  let audioNowCalls = 0;
  let offlinePlaying = false;
  let connected = false;

  const scheduler = new ClockLookaheadScheduler({
    getClockSource: () =>
      connected
        ? {
            getClockReading: () => ({
              effectiveHostTimeUs: 0,
              isPlaying: false,
              beat: 0,
              phase: 0,
              bpm: 120,
              quantum: 4,
            }),
            getAudioLatencyCompUs: () => 0,
          }
        : null,
    getOfflineState: () => ({ isPlaying: offlinePlaying, bpm: 136 }),
    getSwingPct: () => 0,
    getAudioNowSec: () => {
      audioNowCalls += 1;
      return 1.0;
    },
    getNowPerfMs: () => 0,
    onStep: () => {},
  });

  try {
    scheduler.start();
    assert.equal(scheduler.isRunning, true);
    assert.equal(scheduler.isPolling, false, 'Interval must not arm while stopped and offline');

    scheduler.tick();
    assert.equal(audioNowCalls, 0, 'Idle offline tick must not touch Tone.now()');
    assert.equal(scheduler.isPolling, false);

    // Offline play arms polling immediately on tick()
    offlinePlaying = true;
    scheduler.tick();
    assert.equal(scheduler.isPolling, true);
    assert.ok(audioNowCalls >= 1);

    // Offline stop disarms polling again
    offlinePlaying = false;
    scheduler.tick();
    assert.equal(scheduler.isPolling, false);

    // Attaching a JamConnector arms polling even while stopped so remote starts are observed
    connected = true;
    scheduler.tick();
    assert.equal(scheduler.isPolling, true);

    // Disconnecting returns to idle non-polling state
    connected = false;
    scheduler.tick();
    assert.equal(scheduler.isPolling, false);
  } finally {
    scheduler.stop();
    assert.equal(scheduler.isRunning, false);
    assert.equal(scheduler.isPolling, false);
  }
});

test('bindBpmTextInput allows typing 1 -> 12 -> 126 without premature min/max validation and commits on Enter/blur', () => {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  let blurCount = 0;
  const fakeInput = {
    value: '124',
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((x) => x !== fn));
    },
    blur() {
      blurCount += 1;
      for (const fn of listeners.get('blur') ?? []) fn({});
    },
    dispatch(type: string, ev: Record<string, unknown> = {}) {
      let prevented = false;
      const eventObj = { ...ev, preventDefault: () => { prevented = true; } };
      for (const fn of listeners.get(type) ?? []) fn(eventObj);
      return prevented;
    },
  };

  let currentBpm = 124;
  let editable = true;
  const committed: number[] = [];

  const dispose = bindBpmTextInput({
    input: fakeInput as unknown as HTMLInputElement,
    getCurrentBpm: () => currentBpm,
    minBpm: 30,
    maxBpm: 300,
    canEdit: () => editable,
    onCommitBpm: (bpm) => {
      currentBpm = bpm;
      committed.push(bpm);
    },
  });

  // Typing "1", "12", "126" must never clamp or commit during input events
  for (const partial of ['', '1', '12', '126']) {
    fakeInput.value = partial;
    fakeInput.dispatch('input');
    assert.equal(fakeInput.value, partial);
    assert.deepEqual(committed, []);
  }

  // Pressing Enter commits 126 once and blurs cleanly without double-committing
  const enterPrevented = fakeInput.dispatch('keydown', { key: 'Enter' });
  assert.equal(enterPrevented, true);
  assert.equal(blurCount, 1);
  assert.equal(currentBpm, 126);
  assert.equal(fakeInput.value, '126');
  assert.deepEqual(committed, [126]);

  // Out-of-range values clamp only on commit (blur)
  fakeInput.value = '999';
  fakeInput.dispatch('input');
  assert.equal(fakeInput.value, '999');
  fakeInput.dispatch('blur');
  assert.equal(currentBpm, 300);
  assert.equal(fakeInput.value, '300');

  fakeInput.value = '10';
  fakeInput.dispatch('blur');
  assert.equal(currentBpm, 30);
  assert.equal(fakeInput.value, '30');

  // Empty or non-numeric input reverts to current BPM without committing
  const beforeInvalid = committed.length;
  fakeInput.value = '';
  fakeInput.dispatch('blur');
  assert.equal(fakeInput.value, '30');
  assert.equal(committed.length, beforeInvalid);

  fakeInput.value = 'abc';
  fakeInput.dispatch('blur');
  assert.equal(fakeInput.value, '30');
  assert.equal(committed.length, beforeInvalid);

  // Escape reverts and blurs without committing
  fakeInput.value = '175';
  fakeInput.dispatch('keydown', { key: 'Escape' });
  assert.equal(fakeInput.value, '30');
  assert.equal(committed.length, beforeInvalid);

  // ArrowUp / ArrowDown step by 1 immediately
  fakeInput.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(currentBpm, 31);
  assert.equal(fakeInput.value, '31');
  fakeInput.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(currentBpm, 30);
  assert.equal(fakeInput.value, '30');

  // Permission gating blocks edits and reverts
  editable = false;
  fakeInput.value = '140';
  fakeInput.dispatch('blur');
  assert.equal(currentBpm, 30);
  assert.equal(fakeInput.value, '30');

  assert.equal(parseClampedBpmInput(' 126.4 ', 30, 300), 126);
  assert.equal(parseClampedBpmInput('   ', 30, 300), null);

  dispose();
});

test('bindTapTempo computes outlier-filtered BPM from label taps and respects tempo permission', () => {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const classes = new Set<string>();
  const target = {
    style: { animation: '' },
    offsetHeight: 16,
    classList: {
      add: (c: string) => classes.add(c),
      has: (c: string) => classes.has(c),
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((x) => x !== fn));
    },
    click() {
      for (const fn of listeners.get('click') ?? []) {
        fn({ preventDefault() {} });
      }
    },
  };

  let now = 1000;
  let scheduledFn: (() => void) | null = null;
  let nextTimerId = 1;
  const previews: number[] = [];
  const committed: number[] = [];
  let canTempo = true;

  const binding = bindTapTempo({
    target: target as unknown as HTMLElement,
    canSetTempo: () => canTempo,
    onPreviewBpm: (bpm) => previews.push(bpm),
    onCommitBpm: (bpm) => committed.push(bpm),
    nowMs: () => now,
    setTimer: (fn) => {
      scheduledFn = fn;
      return nextTimerId++ as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: () => {
      scheduledFn = null;
    },
  });

  // 4 steady taps at 500 ms intervals => 120 BPM
  target.click();
  assert.equal(classes.has('beat'), true);
  now += 500;
  target.click();
  now += 500;
  target.click();
  now += 500;
  target.click();

  assert.deepEqual(previews, [120, 120]);
  assert.deepEqual(committed, []);

  // Timeout fires after reset threshold and commits averaged BPM
  assert.ok(scheduledFn);
  const fireTimer = scheduledFn as () => void;
  scheduledFn = null;
  fireTimer();
  assert.deepEqual(committed, [120]);

  // Revoking tempo permission while a tap-tempo timer is pending must block the delayed commit
  now += 2000;
  target.click();
  now += 400;
  target.click();
  now += 400;
  target.click();
  assert.ok(scheduledFn);
  canTempo = false;
  const revokedTimer = scheduledFn as () => void;
  scheduledFn = null;
  revokedTimer();
  assert.deepEqual(committed, [120], 'Delayed tap-tempo commit must be skipped once tempo editing is locked');

  // Verify permission gating also blocks new taps
  now += 2000;
  target.click();
  assert.equal(scheduledFn, null);

  // Verify filterOutliers drops extreme spike
  const out = filterOutliers([500, 502, 498, 501, 499, 1200]);
  assert.ok(out.outliers.includes(1200));
  assert.ok(!out.filtered.includes(1200));

  binding.dispose();
});

test('JamTabController audio latency -/+ buttons step by 1 ms and clamp to -200..+200 ms', () => {
  interface MockNode {
    tag: string;
    className: string;
    type: string;
    value: string;
    min: string;
    max: string;
    step: string;
    title: string;
    hidden: boolean;
    disabled: boolean;
    checked: boolean;
    readOnly: boolean;
    maxLength: number;
    placeholder: string;
    playsInline: boolean;
    muted: boolean;
    accept: string;
    textContent: string;
    style: Record<string, string>;
    dataset: Record<string, string>;
    attributes: Record<string, string>;
    children: MockNode[];
    listeners: Map<string, Array<(ev: unknown) => void>>;
    addEventListener(type: string, fn: (ev: unknown) => void): void;
    appendChild(child: MockNode): MockNode;
    append(...nodes: Array<MockNode | string>): void;
    replaceChildren(...nodes: Array<MockNode | string>): void;
    setAttribute(name: string, val: string): void;
    click(): void;
  }

  const allNodes: MockNode[] = [];
  const makeNode = (tag: string): MockNode => {
    const node: MockNode = {
      tag,
      className: '',
      type: '',
      value: '',
      min: '',
      max: '',
      step: '',
      title: '',
      hidden: false,
      disabled: false,
      checked: false,
      readOnly: false,
      maxLength: 0,
      placeholder: '',
      playsInline: false,
      muted: false,
      accept: '',
      textContent: '',
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      listeners: new Map(),
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n !== 'string') this.children.push(n);
        }
      },
      replaceChildren(...nodes) {
        this.children = nodes.filter((n): n is MockNode => typeof n !== 'string');
      },
      setAttribute(name, val) {
        this.attributes[name] = val;
      },
      click() {
        for (const fn of this.listeners.get('click') ?? []) fn({});
      },
    };
    allNodes.push(node);
    return node;
  };

  const mockDoc = {
    createElement: (tag: string) => makeNode(tag),
    createTextNode: (text: string) => text,
  } as unknown as Document;

  const container = makeNode('div');
  const controller = new JamConnectController();
  const observedLatency: number[] = [];

  const tab = new JamTabController({
    container: container as unknown as HTMLElement,
    appType: 'jam303',
    defaultDisplayName: 'Jam303',
    controller,
    doc: mockDoc,
    callbacks: {
      onStartHost: async () => {},
      onStartGuest: async () => {},
      onDisplayNameChanged: () => {},
      onDisconnect: () => {},
      onLatencyCompChanged: (ms) => {
        observedLatency.push(ms);
        controller.setAudioLatencyCompMs(ms);
      },
      onAssignMixer: () => {},
      onRequestParamControl: () => {},
      onRespondParamControl: () => {},
      onRevokeParamControl: () => {},
      getAudioMixerSource: () => null,
    },
  });

  const decBtn = allNodes.find((n) => n.dataset.jcAction === 'latency-dec');
  const incBtn = allNodes.find((n) => n.dataset.jcAction === 'latency-inc');
  const slider = allNodes.find((n) => n.dataset.jcLatencySlider === 'true');
  const valEl = allNodes.find((n) => n.className === 'jc-latency-val');

  assert.ok(decBtn, 'JamTabController must render audio latency decrement button');
  assert.ok(incBtn, 'JamTabController must render audio latency increment button');
  assert.ok(slider, 'JamTabController must render audio latency slider');
  assert.ok(valEl, 'JamTabController must render audio latency value readout');

  incBtn.click();
  assert.equal(slider.value, '1');
  assert.equal(valEl.textContent, '+1 ms');
  assert.equal(observedLatency.at(-1), 1);

  decBtn.click();
  decBtn.click();
  assert.equal(slider.value, '-1');
  assert.equal(valEl.textContent, '-1 ms');
  assert.equal(observedLatency.at(-1), -1);

  // Clamps at bounds
  controller.setAudioLatencyCompMs(200);
  incBtn.click();
  assert.equal(slider.value, '200');
  assert.equal(valEl.textContent, '+200 ms');

  controller.setAudioLatencyCompMs(-200);
  decBtn.click();
  assert.equal(slider.value, '-200');
  assert.equal(valEl.textContent, '-200 ms');

  tab.dispose();
});

test('All JamConnect apps expose tap-tempo, +/- BPM buttons, deferred BPM text input, and latency steppers in HTML', () => {
  for (const app of ['jam303', 'jam909', 'jamFM']) {
    const html = readFileSync(
      fileURLToPath(new URL(`../apps/${app}/index.html`, import.meta.url)),
      'utf8',
    );
    assert.ok(html.includes('id="tempo-label"'), `${app} must expose tap-tempo #tempo-label`);
    assert.ok(html.includes('id="tempo-dec"'), `${app} must expose #tempo-dec button`);
    assert.ok(html.includes('id="tempo-inc"'), `${app} must expose #tempo-inc button`);
    const tempoInputMatch = html.match(/<input[^>]*id="tempo-val"[^>]*>/);
    assert.ok(tempoInputMatch, `${app} must expose #tempo-val input`);
    assert.ok(
      !tempoInputMatch[0].includes('readonly'),
      `${app} #tempo-val must be directly editable without readonly`,
    );
    assert.ok(
      !tempoInputMatch[0].includes('min=') && !tempoInputMatch[0].includes('max='),
      `${app} #tempo-val must not enforce HTML min/max validation while typing`,
    );
  }

  const breakzHtml = readFileSync(
    fileURLToPath(new URL('../apps/jamBREAKZ/index.html', import.meta.url)),
    'utf8',
  );
  const breakzBpmMatch = breakzHtml.match(/<input[^>]*id="bpm-input"[^>]*>/);
  assert.ok(breakzBpmMatch, 'jamBREAKZ must expose #bpm-input');
  assert.ok(
    !breakzBpmMatch[0].includes('min=') && !breakzBpmMatch[0].includes('max='),
    'jamBREAKZ #bpm-input must not enforce HTML min/max validation while typing',
  );

  const bassHtml = readFileSync(
    fileURLToPath(new URL('../apps/jamBASS/index.html', import.meta.url)),
    'utf8',
  );
  assert.ok(bassHtml.includes('id="btn-bpm-dec"'), 'jamBASS must expose #btn-bpm-dec');
  assert.ok(bassHtml.includes('id="btn-bpm-inc"'), 'jamBASS must expose #btn-bpm-inc');
  const bassBpmMatch = bassHtml.match(/<input[^>]*id="input-bpm-val"[^>]*>/);
  assert.ok(bassBpmMatch, 'jamBASS must expose #input-bpm-val');
  assert.ok(
    !bassBpmMatch[0].includes('min=') && !bassBpmMatch[0].includes('max='),
    'jamBASS #input-bpm-val must not enforce HTML min/max validation while typing',
  );

  const demoHtml = readFileSync(
    fileURLToPath(new URL('../demo/index.html', import.meta.url)),
    'utf8',
  );
  assert.ok(demoHtml.includes('id="latency-dec"'), 'demo must expose #latency-dec');
  assert.ok(demoHtml.includes('id="latency-inc"'), 'demo must expose #latency-inc');

  const modalSrc = readFileSync(
    fileURLToPath(new URL('../src/jam-connect-modal.ts', import.meta.url)),
    'utf8',
  );
  assert.ok(modalSrc.includes('id="jc-latency-dec"'), 'modal must expose #jc-latency-dec');
  assert.ok(modalSrc.includes('id="jc-latency-inc"'), 'modal must expose #jc-latency-inc');
});



