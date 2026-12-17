import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteCcController, buildTargetPeer, discoverControllablePeers } from '../demo/controller.mjs';
import {
  APP_PROFILES,
  FM_PATTERN_BYTE_LENGTH,
  PATTERN_BYTE_LENGTH,
  PATTERN_STEPS,
  beatToTransportPosition,
  decodeFmPatternBytes,
  decodePatternBytes,
  decodePatternForSchema,
  encodeFmPatternBytes,
  encodePatternBytes,
  encodePatternForProfile,
  midiNoteName,
  midiNoteToFreq,
} from '../demo/pattern.mjs';
import { DemoSynthEngine, FM_HARMONIC_RATIOS, fmRatioFromNorm } from '../demo/synth.mjs';
import {
  MAX_VISUALIZER_BURSTS,
  MusicVisualizerEngine,
  VISUALIZER_BANDS,
} from '../demo/visualizer.mjs';

test('encodePatternBytes and decodePatternBytes round-trip 303 and 909 patterns in 48 bytes', () => {
  for (const key of ['jam303', 'jam909'] as const) {
    const original = APP_PROFILES[key].defaultSteps;
    const encoded = encodePatternBytes(original);
    assert.equal(encoded.length, PATTERN_BYTE_LENGTH);
    assert.equal(encoded.length, 48);

    const decoded = decodePatternBytes(encoded);
    assert.ok(decoded);
    assert.equal(decoded.length, PATTERN_STEPS);
    assert.deepEqual(decoded, original);
  }

  assert.equal(decodePatternBytes(new Uint8Array(10)), null);
  assert.equal(decodePatternBytes(null), null);
});

test('jam-fm pattern codec round-trips 16 steps + 4-byte FM patch in 52 bytes', () => {
  const originalSteps = APP_PROFILES['jam-fm'].defaultSteps;
  const fmPatch = { fmIndex: 92, fmRatio: 71, attack: 14, decay: 88 };

  const encoded = encodeFmPatternBytes(originalSteps, fmPatch);
  assert.equal(encoded.length, FM_PATTERN_BYTE_LENGTH);
  assert.equal(encoded.length, 52);

  const decoded = decodeFmPatternBytes(encoded);
  assert.ok(decoded);
  assert.deepEqual(decoded.steps, originalSteps);
  assert.deepEqual(decoded.fmPatch, fmPatch);

  // Profile-aware helpers dispatch cleanly by app profile and schema version
  const viaProfile = encodePatternForProfile('jam-fm', originalSteps, fmPatch);
  assert.deepEqual(viaProfile, encoded);
  const viaSchema = decodePatternForSchema('jam-fm.pattern.v1', viaProfile);
  assert.deepEqual(viaSchema, { steps: originalSteps, fmPatch });

  // Truncated buffer (< 52 bytes) is rejected for jam-fm.pattern.v1
  assert.equal(decodeFmPatternBytes(new Uint8Array(48)), null);
  assert.equal(decodePatternForSchema('jam-fm.pattern.v1', new Uint8Array(48)), null);
});

test('beatToTransportPosition maps continuous beats to Bar:Beat:16th accurately', () => {
  assert.deepEqual(beatToTransportPosition(0, 4), {
    totalStep: 0,
    bar: 1,
    beatInBar: 1,
    sixteenthInBeat: 1,
    stepIndex: 0,
  });

  // Beat 1.5 = bar 1, beat 2, 16th 3 (total step 6)
  assert.deepEqual(beatToTransportPosition(1.5, 4), {
    totalStep: 6,
    bar: 1,
    beatInBar: 2,
    sixteenthInBeat: 3,
    stepIndex: 6,
  });

  // Beat 4.25 = bar 2, beat 1, 16th 2 (total step 17, wraps stepIndex to 1)
  assert.deepEqual(beatToTransportPosition(4.25, 4), {
    totalStep: 17,
    bar: 2,
    beatInBar: 1,
    sixteenthInBeat: 2,
    stepIndex: 1,
  });

  // Negative or NaN beat clamps cleanly to step 0
  assert.equal(beatToTransportPosition(-5, 4).totalStep, 0);
  assert.equal(beatToTransportPosition(Number.NaN, 4).totalStep, 0);
});

test('MIDI note helpers and DemoSynthEngine CC normalization & FM voice graph behave accurately', () => {
  assert.ok(Math.abs(midiNoteToFreq(69) - 440) < 1e-9);
  assert.equal(midiNoteName(60), 'C4');
  assert.equal(midiNoteName(36), 'C2');

  assert.equal(fmRatioFromNorm(0), FM_HARMONIC_RATIOS[0]);
  assert.equal(fmRatioFromNorm(1), FM_HARMONIC_RATIOS[FM_HARMONIC_RATIOS.length - 1]);

  const synth = new DemoSynthEngine();
  assert.deepEqual(synth.applyMidiCC(74, 127, false), { param: 'cutoff', norm: 1 });
  assert.deepEqual(synth.applyMidiCC(71, 8192, true), {
    param: 'resonance',
    norm: 8192 / 16383,
  });
  assert.deepEqual(synth.applyMidiCC(75, 0, false), { param: 'decay', norm: 0 });
  assert.deepEqual(synth.applyMidiCC(73, 64, false), { param: 'attack', norm: 64 / 127 });
  assert.deepEqual(synth.applyMidiCC(76, 16383, true), { param: 'detune', norm: 1 });
  assert.equal(synth.applyMidiCC(1, 64, false), null);

  synth.applyFmPatch({ fmIndex: 100, fmRatio: 50, attack: 20, decay: 80 });
  assert.deepEqual(synth.getFmPatch(), { fmIndex: 100, fmRatio: 50, attack: 20, decay: 80 });

  // Verify 2-operator FM voice builds carrier + modulator oscillators routed into carrier.frequency
  const createdOscillators: Array<{
    type: string;
    frequency: { setValueAtTime: (v: number, t: number) => void; values: number[] };
    detune: { setValueAtTime: (v: number, t: number) => void; values: number[] };
    connections: unknown[];
    started: boolean;
    stopped: boolean;
  }> = [];
  const createdGains: Array<{ connections: unknown[] }> = [];

  const makeParam = () => {
    const values: number[] = [];
    return {
      value: 0,
      values,
      setValueAtTime(v: number) {
        values.push(v);
      },
      linearRampToValueAtTime(v: number) {
        values.push(v);
      },
      exponentialRampToValueAtTime(v: number) {
        values.push(v);
      },
      setTargetAtTime(v: number) {
        values.push(v);
      },
    };
  };

  const mockCtx = {
    currentTime: 1.0,
    state: 'running',
    destination: { kind: 'destination' },
    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: makeParam(),
        detune: makeParam(),
        connections: [] as unknown[],
        started: false,
        stopped: false,
        connect(dest: unknown) {
          this.connections.push(dest);
        },
        start() {
          this.started = true;
        },
        stop() {
          this.stopped = true;
        },
      };
      createdOscillators.push(osc);
      return osc;
    },
    createGain() {
      const gain = {
        gain: makeParam(),
        connections: [] as unknown[],
        connect(dest: unknown) {
          this.connections.push(dest);
        },
      };
      createdGains.push(gain);
      return gain;
    },
  };

  synth.ctx = mockCtx;
  synth.master = mockCtx.createGain();
  synth.triggerNote('jam-fm', 69, 110, 0);

  assert.equal(createdOscillators.length, 2, 'FM voice must instantiate carrier + modulator');
  const [carrier, modulator] = createdOscillators;
  assert.ok(carrier.started && carrier.stopped);
  assert.ok(modulator.started && modulator.stopped);
  assert.ok(Math.abs(carrier.frequency.values[0] - 440) < 1e-6);
  // Modulator connects to modGain, which connects directly to carrier.frequency
  const modGain = createdGains[1];
  assert.equal(modulator.connections[0], modGain);
  assert.equal(modGain.connections[0], carrier.frequency);

  // Controller & visualizer modes do not synthesize local notes
  const prevCount = createdOscillators.length;
  synth.triggerNote('controller', 60, 100, 0);
  synth.triggerNote('visualizer', 60, 100, 0);
  assert.equal(createdOscillators.length, prevCount);
});

test('RemoteCcController discovers peer supported_cc specs from RosterUpdate and sends clamped MidiCC', () => {
  assert.equal(buildTargetPeer(0), 'host');
  assert.deepEqual(buildTargetPeer(3), { peer: 3 });
  assert.equal(buildTargetPeer('broadcast'), 'broadcast');

  const roster = [
    {
      peerId: 0,
      displayName: 'Acid Host',
      appType: 'jam303',
      rttUs: 0,
      supportedCc: [
        { cc: 74, name: 'Cutoff', min: 10, max: 120, is_14bit: false },
        { cc: 74, name: 'Duplicate Cutoff', min: 0, max: 127, is_14bit: false },
        { cc: 200, name: 'Invalid CC', min: 0, max: 127, is_14bit: false },
      ],
    },
    {
      peerId: 2,
      displayName: 'FM Guest',
      appType: 'jam-fm',
      rttUs: 4200,
      supportedCc: [
        { cc: 76, name: 'Mod Detune', min: 0, max: 16383, is_14bit: true },
        { cc: 73, name: '   ', min: 0, max: 127, is_14bit: false },
      ],
    },
    {
      peerId: 3,
      displayName: 'My Controller',
      appType: 'controller',
      rttUs: 3000,
      supportedCc: [{ cc: 74, name: 'Ignored Self', min: 0, max: 127, is_14bit: false }],
    },
    {
      peerId: 4,
      displayName: 'TV Visualizer',
      appType: 'visualizer',
      rttUs: 5000,
      supportedCc: [],
    },
  ];

  const discovered = discoverControllablePeers(roster, 3);
  assert.equal(discovered.length, 2);
  assert.equal(discovered[0].peerId, 0);
  assert.equal(discovered[0].controls.length, 1);
  assert.equal(discovered[1].peerId, 2);
  assert.equal(discovered[1].controls[0].is14bit, true);
  assert.equal(discovered[1].controls[1].name, 'CC 73');

  const controller = new RemoteCcController();
  controller.updateRoster(roster, 3);
  assert.equal(controller.getControlValue(0, 74), 65); // midpoint of [10, 120]

  const sent: Array<unknown[]> = [];
  const sendFn = (...args: unknown[]) => sent.push(args);

  // Unicast to Host (clamped to max 120)
  const hostDispatch = controller.setControlValue(0, 74, 999, sendFn);
  assert.deepEqual(hostDispatch, {
    target: 'host',
    peerId: 0,
    channel: 0,
    cc: 74,
    name: 'Cutoff',
    value: 120,
    is14bit: false,
  });

  // Unicast 14-bit CC to Guest #2
  const fmDispatch = controller.setControlValue(2, 76, 12345, sendFn);
  assert.deepEqual(fmDispatch, {
    target: { peer: 2 },
    peerId: 2,
    channel: 0,
    cc: 76,
    name: 'Mod Detune',
    value: 12345,
    is14bit: true,
  });

  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], ['host', 0, 74, 120, false]);
  assert.deepEqual(sent[1], [{ peer: 2 }, 0, 76, 12345, true]);

  // Incoming CC updates tracked slider state
  assert.equal(controller.recordIncomingCc(0, 74, 42), true);
  assert.equal(controller.getControlValue(0, 74), 42);
  assert.equal(controller.recordIncomingCc(99, 74, 42), false);

  // Removing peer from roster prunes stale entries
  controller.updateRoster([roster[0]], 3);
  assert.equal(controller.getTargets().length, 1);
  assert.equal(controller.getControlSpec(2, 76), null);
});

test('MusicVisualizerEngine responds to beat phase, MIDI notes, MIDI CCs, and renders to Canvas 2D', () => {
  const viz = new MusicVisualizerEngine();

  // Downbeat on bar 1 (beat 0.0, phase 0.0) produces maximum beat + downbeat pulse
  const downbeat = viz.updateClock(
    { isPlaying: true, beat: 0.0, phase: 0.0, bpm: 128, quantum: 4 },
    1000,
  );
  assert.equal(downbeat.isPlaying, true);
  assert.equal(downbeat.activeStep, 0);
  assert.ok(downbeat.beatPulse > 0.99);
  assert.ok(downbeat.downbeatPulse > 0.99);
  assert.equal(downbeat.bands.length, VISUALIZER_BANDS);

  // Incoming MIDI notes spawn bursts (capped cleanly) and ignore note-off
  assert.equal(viz.onMidiNote({ sender: 1, note: 60, velocity: 100, isOn: false }), null);
  const burst = viz.onMidiNote({ sender: 1, note: 60, velocity: 127, isOn: true });
  assert.ok(burst);
  assert.equal(burst.note, 60);
  assert.ok(viz.bands[60 % VISUALIZER_BANDS] >= 0.99);

  for (let i = 0; i < MAX_VISUALIZER_BURSTS + 15; i += 1) {
    viz.onMidiNote({ sender: 2, note: 36 + (i % 24), velocity: 100, isOn: true });
  }
  assert.equal(viz.getFrameState().burstCount, MAX_VISUALIZER_BURSTS);

  // MIDI CC modulates visual styling parameters
  assert.deepEqual(viz.onMidiCC({ cc: 74, value: 127, is14bit: false }), {
    param: 'brightness',
    norm: 1,
  });
  assert.deepEqual(viz.onMidiCC({ cc: 71, value: 64, is14bit: false }), {
    param: 'symmetry',
    norm: 64 / 127,
  });
  assert.deepEqual(viz.onMidiCC({ cc: 75, value: 0, is14bit: false }), {
    param: 'trailDecay',
    norm: 0,
  });
  assert.deepEqual(viz.onMidiCC({ cc: 76, value: 8192, is14bit: true }), {
    param: 'hueShift',
    norm: 8192 / 16383,
  });

  // Advancing clock decays and eventually prunes bursts
  for (let t = 1100; t <= 4000; t += 100) {
    viz.updateClock({ isPlaying: false, beat: 0, phase: 0, bpm: 128, quantum: 4 }, t);
  }
  assert.equal(viz.getFrameState().burstCount, 0);

  // Canvas 2D rendering executes cleanly against a minimal mock context
  let drawOps = 0;
  const mockCanvasCtx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    fillRect() {
      drawOps += 1;
    },
    createRadialGradient() {
      return { addColorStop() {} };
    },
    beginPath() {},
    arc() {},
    moveTo() {},
    lineTo() {},
    fill() {
      drawOps += 1;
    },
    stroke() {
      drawOps += 1;
    },
  };
  viz.onMidiNote({ sender: 0, note: 64, velocity: 120, isOn: true });
  viz.updateClock({ isPlaying: true, beat: 1.25, phase: 1.25, bpm: 128, quantum: 4 }, 4016);
  viz.renderToCanvas(mockCanvasCtx, 800, 300);
  assert.ok(drawOps > 20, 'renderToCanvas must draw background, halo, phase ring, bursts, and bars');
});
