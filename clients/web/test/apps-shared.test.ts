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
import type { AudioGraphParameters } from '../apps/shared/types.ts';
import {
  JamConnectController,
  Permissions,
  renderPeerRosterSafe,
  type PeerInfo,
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

