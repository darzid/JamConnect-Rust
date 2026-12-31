import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ClockLookaheadScheduler,
  beatToSixteenthIndex,
  beatToStepIndex,
  computeScheduledLocalAudioTime,
  computeStepDelaySeconds,
} from '../apps/shared/clock-scheduler.ts';
import { ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';
import { formatLatencyCompMs } from '../apps/shared/jam-tab.ts';
import { isPatternTargetCompatible } from '../apps/shared/jamconnect-app.ts';
import {
  JamSessionBridge,
  createMasterAudioTap,
} from '../apps/shared/jam-session-bridge.ts';
import { AudioGraphBase } from '../apps/shared/audiograph-base.ts';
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


