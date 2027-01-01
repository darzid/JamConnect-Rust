import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parameters } from '../apps/jam909/jam909-audiograph-params.ts';
import {
  Jam909AudioGraph,
  computeDrumRenderDuration,
  getImmediateAudioTime,
  isDrumSynthParameter,
} from '../apps/jam909/jam909-audiograph.ts';
import { TR909Ride, createBitCrushCurve } from '../apps/jam909/devices/TR909Ride.ts';
import {
  DRUM_PAD_NOTE_NAMES,
  DRUM_TO_MIDI_NOTE,
  DRUM_TRACKS,
  JAM909_PATTERN_BYTE_LENGTH,
  JAM909_PATTERN_FORMAT_VERSION,
  JAM909_PATTERN_SCHEMA_VERSION,
  JAM909_STEPS,
  MIDI_NOTE_TO_DRUM,
  drumToMidiNote,
  jam909PatternCodec,
  midiNoteToDrum,
  padNoteToMidiNote,
} from '../apps/jam909/jam909-codec.ts';
import { MAX_CC_SLOTS, ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';
import type { InstrumentPatterns } from '../apps/shared/types.ts';

function buildFullTestPatterns(): InstrumentPatterns {
  const patterns: InstrumentPatterns = {};
  DRUM_TRACKS.forEach((track, trackIdx) => {
    patterns[track] = Array.from({ length: JAM909_STEPS }, (_, stepIdx) => ({
      gate: (stepIdx + trackIdx) % 3 === 0 || (trackIdx === 9 && stepIdx === 15),
      accent: (stepIdx * 3 + trackIdx) % 5 === 0,
    }));
  });
  return patterns;
}

test('jam909.full.v1 codec round-trips all 10 tracks × 16 steps × gate/accent and swing', () => {
  assert.equal(jam909PatternCodec.schemaVersion, 'jam909.full.v1');
  assert.equal(JAM909_PATTERN_SCHEMA_VERSION, 'jam909.full.v1');
  assert.equal(DRUM_TRACKS.length, 10);
  // 2-byte header (version + swing) + 10 tracks * 4 bytes (gate u16 + accent u16) = 42 bytes
  assert.equal(JAM909_PATTERN_BYTE_LENGTH, 42);

  const patterns = buildFullTestPatterns();
  const encoded = jam909PatternCodec.encode({ patterns, swingPct: 37 });
  assert.equal(encoded.byteLength, JAM909_PATTERN_BYTE_LENGTH);
  assert.equal(encoded[0], JAM909_PATTERN_FORMAT_VERSION);
  assert.equal(encoded[1], 37);

  const decoded = jam909PatternCodec.decode(encoded, 'jam909.full.v1');
  assert.ok(decoded, 'valid buffer should decode');
  assert.equal(decoded.swingPct, 37);
  assert.deepEqual(Object.keys(decoded.patterns), [...DRUM_TRACKS]);

  for (const track of DRUM_TRACKS) {
    assert.equal(decoded.patterns[track].length, JAM909_STEPS);
    assert.deepEqual(decoded.patterns[track], patterns[track], `track ${track} should round-trip`);
  }

  // Decode without explicit schemaVersion argument also works.
  const decodedImplicit = jam909PatternCodec.decode(encoded);
  assert.ok(decodedImplicit);
  assert.equal(decodedImplicit.swingPct, 37);

  // Sparse / missing tracks encode safely as all false.
  const sparse = jam909PatternCodec.encode({
    patterns: { BD: [{ gate: true, accent: true }] },
    swingPct: 0,
  });
  const sparseDecoded = jam909PatternCodec.decode(sparse);
  assert.ok(sparseDecoded);
  assert.equal(sparseDecoded.patterns.BD[0].gate, true);
  assert.equal(sparseDecoded.patterns.BD[0].accent, true);
  assert.equal(sparseDecoded.patterns.BD[1].gate, false);
  assert.equal(sparseDecoded.patterns.SD.every((s) => !s.gate && !s.accent), true);
});

test('jam909.full.v1 codec clamps swing on encode and rejects malformed/wrong-length buffers', () => {
  const emptyPatterns: InstrumentPatterns = {};

  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: -25 }))?.swingPct, 0);
  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 145 }))?.swingPct, 100);
  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 18.6 }))?.swingPct, 19);
  assert.equal(jam909PatternCodec.decode(jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: Number.NaN }))?.swingPct, 0);

  // Wrong lengths
  assert.equal(jam909PatternCodec.decode(new Uint8Array(0)), null);
  assert.equal(jam909PatternCodec.decode(new Uint8Array(1)), null);
  assert.equal(jam909PatternCodec.decode(new Uint8Array(JAM909_PATTERN_BYTE_LENGTH - 1)), null);
  assert.equal(jam909PatternCodec.decode(new Uint8Array(JAM909_PATTERN_BYTE_LENGTH + 1)), null);

  // Wrong format version byte
  const badVersion = jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 10 });
  badVersion[0] = 0x02;
  assert.equal(jam909PatternCodec.decode(badVersion), null);

  // Out-of-range swing byte (> 100)
  const badSwing = jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 10 });
  badSwing[1] = 101;
  assert.equal(jam909PatternCodec.decode(badSwing), null);

  // Wrong schemaVersion
  const valid = jam909PatternCodec.encode({ patterns: emptyPatterns, swingPct: 20 });
  assert.equal(jam909PatternCodec.decode(valid, 'jam303.full.v1'), null);
  assert.equal(jam909PatternCodec.decode(valid, 'jam909.full.v2'), null);
});

test('Jam909 drum MIDI note mapping is complete and round-trips bijectively', () => {
  assert.equal(Object.keys(DRUM_TO_MIDI_NOTE).length, DRUM_TRACKS.length);
  assert.equal(Object.keys(MIDI_NOTE_TO_DRUM).length, DRUM_TRACKS.length);
  assert.equal(Object.keys(DRUM_PAD_NOTE_NAMES).length, DRUM_TRACKS.length);

  const seenNotes = new Set<number>();
  for (const drum of DRUM_TRACKS) {
    const midi = drumToMidiNote(drum);
    assert.ok(Number.isInteger(midi) && midi >= 0 && midi <= 127);
    assert.ok(!seenNotes.has(midi), `duplicate MIDI note ${midi} for ${drum}`);
    seenNotes.add(midi);

    assert.equal(midiNoteToDrum(midi), drum);
    assert.equal(midiNoteToDrum(String(midi)), drum);
    assert.equal(midiNoteToDrum(DRUM_PAD_NOTE_NAMES[drum]), drum);
    assert.equal(padNoteToMidiNote(DRUM_PAD_NOTE_NAMES[drum]), midi);
    assert.equal(padNoteToMidiNote(midi), midi);
  }

  assert.equal(midiNoteToDrum(99), null);
  assert.equal(midiNoteToDrum(36.5), null);
  assert.equal(midiNoteToDrum('Z9'), null);
  assert.equal(padNoteToMidiNote('Z9'), null);
  assert.equal(padNoteToMidiNote(128), null);
});

test('ParameterCcBridge maps all Jam909 parameters to unique CCs 0..127 and clamps encode/decode', () => {
  const bridge = new ParameterCcBridge(parameters);

  let totalParams = 0;
  for (const dev of Object.keys(parameters)) {
    totalParams += Object.keys(parameters[dev]).length;
  }

  assert.equal(totalParams, 78);
  assert.equal(bridge.specs.length, totalParams);
  assert.ok(bridge.specs.length <= MAX_CC_SLOTS);

  // Verify multibandCompressor parameter definitions & device bindings
  assert.deepEqual(parameters.multibandCompressor.lowFrequency, {
    value: 200,
    deviceParameter: 'lowFrequency.value',
    range: { min: 100, max: 500, displayValueUnit: 'Hz' },
  });
  assert.deepEqual(parameters.multibandCompressor.highFrequency, {
    value: 2000,
    deviceParameter: 'highFrequency.value',
    range: { min: 600, max: 15000, displayValueUnit: 'Hz' },
  });
  assert.deepEqual(parameters.multibandCompressor.lowThreshold, {
    value: 0,
    deviceParameter: 'low.threshold.value',
    range: { min: -100, max: 0, displayValueUnit: 'db' },
  });
  assert.deepEqual(parameters.multibandCompressor.midThreshold, {
    value: 0,
    deviceParameter: 'mid.threshold.value',
    range: { min: -100, max: 0, displayValueUnit: 'db' },
  });
  assert.deepEqual(parameters.multibandCompressor.highThreshold, {
    value: -12,
    deviceParameter: 'high.threshold.value',
    range: { min: -100, max: 0, displayValueUnit: 'db' },
  });
  assert.equal(parameters.multibandCompressor.lowAttack.deviceParameter, 'low.attack.value');
  assert.equal(parameters.multibandCompressor.midRelease.deviceParameter, 'mid.release.value');
  assert.equal(parameters.multibandCompressor.highRatio.deviceParameter, 'high.ratio.value');
  assert.equal(parameters.multibandCompressor.highKnee.deviceParameter, 'high.knee.value');

  // Every CC is unique and within 0..127
  const usedCcs = new Set<number>();
  for (const spec of bridge.specs) {
    assert.ok(Number.isInteger(spec.cc) && spec.cc >= 0 && spec.cc < MAX_CC_SLOTS);
    assert.ok(!usedCcs.has(spec.cc), `duplicate CC ${spec.cc} for ${spec.name}`);
    usedCcs.add(spec.cc);
  }

  // Explicit hardware mapping preserved for reverb.decay (CC 91)
  assert.equal(bridge.getEntryByParamId('reverb.decay')?.spec.cc, 91);

  // Continuous knob encode/decode round-trip and clamping
  const bdTune = bridge.encodeParamToCc('BD.tune', 186.24);
  assert.ok(bdTune && bdTune.is14bit);
  const bdTuneDecoded = bridge.decodeCcToParam(bdTune.cc, bdTune.value, bdTune.is14bit);
  assert.ok(bdTuneDecoded && typeof bdTuneDecoded.value === 'number');
  assert.ok(Math.abs(bdTuneDecoded.value - 186.24) < 0.5);

  const clampedHigh = bridge.encodeParamToCc('BD.tune', 99999);
  assert.ok(clampedHigh);
  assert.equal(clampedHigh.value, 16_383);

  const clampedLow = bridge.encodeParamToCc('BD.tune', -99999);
  assert.ok(clampedLow);
  assert.equal(clampedLow.value, 0);

  // Option parameter (distortion.oversample) round-trip and clamping
  const ov = bridge.encodeParamToCc('distortion.oversample', '4x');
  assert.ok(ov && !ov.is14bit);
  assert.equal(ov.value, 2);
  assert.deepEqual(bridge.decodeCcToParam(ov.cc, 99, false), {
    parameterId: 'distortion.oversample',
    value: '4x',
  });
  assert.deepEqual(bridge.decodeCcToParam(ov.cc, -5, false), {
    parameterId: 'distortion.oversample',
    value: 'none',
  });
});

test('Jam909 index.html removes legacy scripts/SW and keeps unified JAM tab + MIDI selectors', () => {
  const html = readFileSync(
    fileURLToPath(new URL('../apps/jam909/index.html', import.meta.url)),
    'utf8',
  );

  // Legacy scripts and SW completely removed
  for (const forbidden of [
    'system.js',
    'config.js',
    'peerjs',
    'qrcodejs',
    'html5-qrcode',
    'eruda',
    'jam909-service-worker.js',
    'id="invite-btn"',
    'id="join-btn"',
    'id="resync-btn"',
    'id="jamconnect"',
  ]) {
    assert.ok(!html.includes(forbidden), `index.html must not contain ${forbidden}`);
  }

  // Required unified shell hooks & assets
  for (const required of [
    'href="../shared/styles.css"',
    'href="./css/jam909.css"',
    'src="../dist/apps/jam909/jam909-app.js"',
    'type="module"',
    'href="../"',
    'id="jam-tab-root"',
    'id="midi-input-select"',
    'id="midi-output-select"',
    'id="comp-reductionmeter-canvas"',
    'id="limiter-reductionmeter-canvas"',
    'id="mixer-toggle"',
  ]) {
    assert.ok(html.includes(required), `index.html must contain ${required}`);
  }
});

test('Jam909 SOUND tab groups Multiband Compressor, Compressor, and Limiter in Master Bus FX unaffected by Minimize', () => {
  const html = readFileSync(
    fileURLToPath(new URL('../apps/jam909/index.html', import.meta.url)),
    'utf8',
  );

  const rotaryIdx = html.indexOf('id="rotary-knobs"');
  const masterBusIdx = html.indexOf('id="master-bus-fx"');
  const mbIdx = html.indexOf('id="multibandCompressor"');
  const compIdx = html.indexOf('id="compressor"');
  const limIdx = html.indexOf('id="limiter"');

  assert.ok(rotaryIdx >= 0, 'Expected #rotary-knobs in jam909/index.html');
  assert.ok(masterBusIdx > rotaryIdx, 'Expected #master-bus-fx below #rotary-knobs');
  assert.ok(mbIdx > masterBusIdx, 'Expected #multibandCompressor inside #master-bus-fx');
  assert.ok(compIdx > mbIdx, 'Expected #compressor after #multibandCompressor');
  assert.ok(limIdx > compIdx, 'Expected #limiter after #compressor');

  // Compressor and Limiter must no longer live inside #rotary-knobs
  const rotarySection = html.slice(rotaryIdx, masterBusIdx);
  assert.ok(!rotarySection.includes('id="compressor-knobs"'));
  assert.ok(!rotarySection.includes('id="limiter-knobs"'));

  // Master Bus FX cards must not carry .device-knobs or .device-knobs-title (so Minimize ignores them)
  const seqTabIdx = html.indexOf('<!-- PANEL 3: SEQUENCER -->');
  const masterBusSection = html.slice(masterBusIdx, seqTabIdx > masterBusIdx ? seqTabIdx : undefined);
  assert.ok(!masterBusSection.includes('device-knobs'));

  for (const requiredId of [
    'mb-led-strip',
    'mb-meter-bay',
    'mb-meter-low',
    'mb-meter-mid',
    'mb-meter-high',
    'mb-xover-1',
    'mb-xover-2',
    'multibandCompressor.lowAttack',
    'multibandCompressor.midRatio',
    'multibandCompressor.highKnee',
    'compressor-knobs',
    'limiter-knobs',
    'comp-reductionmeter-canvas',
    'limiter-reductionmeter-canvas',
  ]) {
    assert.ok(
      masterBusSection.includes(`id="${requiredId}"`),
      `Expected #${requiredId} inside #master-bus-fx`,
    );
  }
});

test('Jam909 defaults distortion oversample to none, classifies synth vs mixer params, and sizes offline durations tightly', () => {
  assert.equal(parameters.distortion.oversample.value, 'none');

  // Only sound-shaping voice parameters should trigger live mode & offline re-render
  assert.equal(isDrumSynthParameter('BD.decay'), true);
  assert.equal(isDrumSynthParameter('BD.tune'), true);
  assert.equal(isDrumSynthParameter('BD.pitchDecay'), true);
  assert.equal(isDrumSynthParameter('RC.decay'), true);
  assert.equal(isDrumSynthParameter('BD.level'), false);
  assert.equal(isDrumSynthParameter('BD.drive'), false);
  assert.equal(isDrumSynthParameter('BD.reverb'), false);
  assert.equal(isDrumSynthParameter('reverb.decay'), false);
  assert.equal(isDrumSynthParameter('distortion.distortion'), false);

  // Tight offline render duration scales with current decay
  const prevRcDecay = parameters.RC.decay.value;
  try {
    parameters.RC.decay.value = 0.5;
    assert.ok(computeDrumRenderDuration('RC', parameters) <= 0.85);
    parameters.RC.decay.value = 4.0;
    assert.equal(computeDrumRenderDuration('RC', parameters), 4.0);
  } finally {
    parameters.RC.decay.value = prevRcDecay;
  }

  // 6-bit staircase transfer curve matches quantization step 2^-(6-1) = 1/32
  const curve = createBitCrushCurve(6, 2048);
  assert.equal(curve.length, 2048);
  assert.equal(curve[0], -1);
  assert.equal(curve[curve.length - 1], 1);
  const step = Math.pow(0.5, 5);
  for (let i = 0; i < curve.length; i += 64) {
    assert.ok(curve[i] >= -1 && curve[i] <= 1);
    const steps = curve[i] / step;
    assert.ok(Math.abs(steps - Math.round(steps)) < 1e-5);
  }
});

test('Jam909AudioGraph mounts zero idle live synths, avoids BitCrusher worklet, serializes mono offline bakes, and plays native AudioBufferSourceNode hits', async () => {
  const prevTone = (globalThis as { Tone?: unknown }).Tone;

  let synthConstructCount = 0;
  let synthDisposeCount = 0;
  let bitCrusherConstructCount = 0;
  let waveShaperConstructCount = 0;
  let reverbDecaySets = 0;
  let reverbPreDelaySets = 0;
  let activeOfflineCount = 0;
  let maxConcurrentOffline = 0;
  const offlineChannels: number[] = [];
  let disposedBuffers = 0;
  const startedNativeHits: Array<{ gain: number; time: number; stopped: boolean }> = [];

  class MockNode {
    gain = { value: 1 };
    frequency = { value: 0 };
    Q = { value: 1 };
    detune = { value: 0 };
    volume = { value: 0 };
    pan = { value: 0 };
    envelope = { attack: 0.001, decay: 0.1, sustain: 0, release: 0.1 };
    modulationEnvelope = { attack: 0.001, decay: 0.1, sustain: 0, release: 0.1 };
    noise = { type: 'white' as const };
    oversample: 'none' | '2x' | '4x' = 'none';
    connect() {
      return this;
    }
    disconnect() {
      return this;
    }
    chain(..._nodes: unknown[]) {
      return this;
    }
    toDestination() {
      return this;
    }
    triggerAttack() {}
    triggerAttackRelease() {}
    triggerRelease() {}
    dispose() {}
  }

  class MockVoiceNode extends MockNode {
    constructor() {
      super();
      synthConstructCount += 1;
    }
    override dispose() {
      synthDisposeCount += 1;
    }
  }

  const mockRawCtx = {
    currentTime: 10,
    createGain() {
      let gainValue = 1;
      return {
        gain: {
          get value() {
            return gainValue;
          },
          set value(v: number) {
            gainValue = v;
          },
          setValueAtTime(v: number) {
            gainValue = v;
          },
          cancelScheduledValues() {},
          linearRampToValueAtTime(v: number) {
            gainValue = v;
          },
        },
        connect() {
          return this;
        },
        disconnect() {},
      };
    },
    createBufferSource() {
      let hitRecord: { gain: number; time: number; stopped: boolean } | null = null;
      let targetGain: { gain: { value: number } } | null = null;
      return {
        buffer: null as unknown,
        onended: null as (() => void) | null,
        connect(dest: { gain: { value: number } }) {
          targetGain = dest;
          return dest;
        },
        disconnect() {},
        start(time = 0) {
          hitRecord = { gain: targetGain?.gain.value ?? 1, time, stopped: false };
          startedNativeHits.push(hitRecord);
        },
        stop() {
          if (hitRecord) hitRecord.stopped = true;
        },
      };
    },
  };

  (globalThis as { Tone?: unknown }).Tone = {
    now: () => 10.12,
    immediate: () => 10,
    connect: () => {},
    getContext: () => ({ rawContext: mockRawCtx }),
    Split: MockNode,
    Merge: MockNode,
    MultibandCompressor: class extends MockNode {
      lowFrequency = { value: 200 };
      highFrequency = { value: 2000 };
      low = { threshold: { value: 0 }, attack: { value: 0.01 }, release: { value: 0.1 }, ratio: { value: 4 }, knee: { value: 6 } };
      mid = { threshold: { value: 0 }, attack: { value: 0.01 }, release: { value: 0.1 }, ratio: { value: 3 }, knee: { value: 4 } };
      high = { threshold: { value: -12 }, attack: { value: 0.01 }, release: { value: 0.1 }, ratio: { value: 2.5 }, knee: { value: 3 } };
    },
    Compressor: class extends MockNode {
      threshold = { value: -30 };
      knee = { value: 20 };
      ratio = { value: 3 };
      attack = { value: 0.03 };
      release = { value: 0.1 };
    },
    Limiter: class extends MockNode {
      threshold = { value: -1 };
    },
    Gain: class extends MockNode {
      constructor(val = 1) {
        super();
        this.gain = { value: val };
      }
    },
    Reverb: class extends MockNode {
      private _decay: number;
      private _preDelay: number;
      constructor(opts?: { decay?: number; preDelay?: number }) {
        super();
        this._decay = opts?.decay ?? 1.5;
        this._preDelay = opts?.preDelay ?? 0.01;
      }
      get decay() {
        return this._decay;
      }
      set decay(v: number) {
        reverbDecaySets += 1;
        this._decay = v;
      }
      get preDelay() {
        return this._preDelay;
      }
      set preDelay(v: number) {
        reverbPreDelaySets += 1;
        this._preDelay = v;
      }
    },
    Distortion: class extends MockNode {
      distortion: number;
      constructor(opts?: number | { distortion?: number; oversample?: 'none' | '2x' | '4x' }) {
        super();
        this.distortion = typeof opts === 'number' ? opts : (opts?.distortion ?? 0.4);
        this.oversample = typeof opts === 'object' && opts?.oversample ? opts.oversample : 'none';
      }
    },
    WaveShaper: class extends MockNode {
      constructor() {
        super();
        waveShaperConstructCount += 1;
      }
    },
    BitCrusher: class extends MockNode {
      constructor() {
        super();
        bitCrusherConstructCount += 1;
      }
    },
    Synth: MockVoiceNode,
    FMSynth: MockVoiceNode,
    MembraneSynth: MockVoiceNode,
    MetalSynth: MockVoiceNode,
    NoiseSynth: MockVoiceNode,
    Filter: MockNode,
    Channel: MockNode,
    Offline: async (cb: () => void | Promise<void>, duration: number, channels = 2) => {
      activeOfflineCount += 1;
      maxConcurrentOffline = Math.max(maxConcurrentOffline, activeOfflineCount);
      offlineChannels.push(channels);
      try {
        await cb();
        await new Promise((resolve) => setTimeout(resolve, 2));
        const fakeAudioBuf = { duration, numberOfChannels: channels } as unknown as AudioBuffer;
        return {
          duration,
          loaded: true,
          get: () => fakeAudioBuf,
          dispose: () => {
            disposedBuffers += 1;
          },
        };
      } finally {
        activeOfflineCount -= 1;
      }
    },
  };

  try {
    const graph = new Jam909AudioGraph();

    // 1. Zero live drum synths mounted on startup (all 10 channel proxies stay lightweight)
    assert.equal(synthConstructCount, 0, 'No live drum synth voices should be created on startup');
    assert.equal(bitCrusherConstructCount, 0, 'BitCrusher AudioWorklet must not be created');
    assert.equal(Object.keys(graph.devices.instruments).length, 10);

    // 2. Duplicate startup reverb values do not trigger redundant Reverb.generate() calls
    const origDecay = parameters.reverb.decay.value;
    const origPreDelay = parameters.reverb.preDelay.value;
    graph.updateDeviceParameterValue('reverb', 'decay', origDecay);
    graph.updateDeviceParameterValue('reverb', 'preDelay', origPreDelay);
    graph.flushPendingReverbUpdates();
    assert.equal(reverbDecaySets, 0);
    assert.equal(reverbPreDelaySets, 0);

    // Rapid reverb changes coalesce into a single update when flushed
    graph.updateDeviceParameterValue('reverb', 'decay', 0.3);
    graph.updateDeviceParameterValue('reverb', 'decay', 0.5);
    graph.updateDeviceParameterValue('reverb', 'decay', 0.7);
    assert.equal(reverbDecaySets, 0, 'Reverb decay should be debounced');
    graph.flushPendingReverbUpdates();
    assert.equal(reverbDecaySets, 1);
    graph.updateDeviceParameterValue('reverb', 'decay', origDecay);
    graph.flushPendingReverbUpdates();

    // 3. TR909Ride uses native WaveShaper instead of BitCrusher AudioWorklet
    const ride = new TR909Ride();
    assert.equal(bitCrusherConstructCount, 0);
    assert.ok(waveShaperConstructCount >= 1);
    assert.equal(ride.bitCrusher.oversample, 'none');
    ride.dispose();

    // 4. prerenderAllDrums serializes Tone.Offline calls in mono and disposes temporary voices
    await graph.prerenderAllDrums();
    assert.equal(maxConcurrentOffline, 1, 'Tone.Offline renders must never run concurrently');
    assert.equal(offlineChannels.length, 10);
    assert.ok(
      offlineChannels.every((ch) => ch === 1),
      'All drum offline renders must be mono (1 channel)',
    );
    assert.equal(bitCrusherConstructCount, 0);
    assert.equal(synthConstructCount, synthDisposeCount, 'Every offline voice must be disposed');

    // Re-rendering a drum disposes its previous ToneAudioBuffer
    await graph.enqueueDrumRender('BD');
    assert.equal(disposedBuffers, 1);

    // 5. Baked hits play via native AudioBufferSourceNode with velocity & OH choke
    // Immediate pad triggers start at rawCtx.currentTime (10) rather than Tone.now() (10.12)
    graph.triggerDrumHit('OH', getImmediateAudioTime(graph.getAudioContext()), true);
    graph.triggerDrumHit('BD', 10.2, false);
    assert.equal(startedNativeHits.length, 2);
    assert.equal(startedNativeHits[0].time, 10);
    assert.equal(startedNativeHits[0].gain, 1);
    assert.equal(startedNativeHits[1].time, 10.2);
    assert.equal(startedNativeHits[1].gain, 0.7);
    assert.equal(startedNativeHits[0].stopped, false);

    // CH chokes active OH hit
    graph.triggerDrumHit('CH', 10.3, false);
    assert.equal(startedNativeHits[0].stopped, true);

    graph.dispose();
  } finally {
    if (prevTone === undefined) delete (globalThis as { Tone?: unknown }).Tone;
    else (globalThis as { Tone?: unknown }).Tone = prevTone;
  }
});

test('getImmediateAudioTime bypasses Tone.now() lookAhead and falls back cleanly', () => {
  const prevTone = (globalThis as { Tone?: unknown }).Tone;
  try {
    // 1. Prefers Tone.immediate() over Tone.now()
    (globalThis as { Tone?: unknown }).Tone = {
      now: () => 25.12,
      immediate: () => 25.0,
      getContext: () => ({ rawContext: { currentTime: 24.5 } }),
    };
    assert.equal(getImmediateAudioTime({ currentTime: 24.0 }), 25.0);

    // 2. Falls back to explicit rawCtx.currentTime when Tone.immediate is absent
    (globalThis as { Tone?: unknown }).Tone = {
      now: () => 25.12,
      getContext: () => ({ rawContext: { currentTime: 24.5 } }),
    };
    assert.equal(getImmediateAudioTime({ currentTime: 24.0 }), 24.0);

    // 3. Falls back to Tone.getContext().rawContext.currentTime when rawCtx is omitted
    assert.equal(getImmediateAudioTime(null), 24.5);

    // 4. Falls back to Tone.now() if no raw context time is available
    (globalThis as { Tone?: unknown }).Tone = {
      now: () => 25.12,
    };
    assert.equal(getImmediateAudioTime(null), 25.12);

    // 5. Returns 0 when Tone and rawCtx are unavailable
    delete (globalThis as { Tone?: unknown }).Tone;
    assert.equal(getImmediateAudioTime(null), 0);
  } finally {
    if (prevTone === undefined) delete (globalThis as { Tone?: unknown }).Tone;
    else (globalThis as { Tone?: unknown }).Tone = prevTone;
  }
});

test('Jam909App pad pointerdown uses synchronous started fast path and getImmediateAudioTime', () => {
  const src = readFileSync(
    fileURLToPath(new URL('../apps/jam909/jam909-app.ts', import.meta.url)),
    'utf8',
  );
  const triggerIdx = src.indexOf('private _triggerPadNow(');
  const initIdx = src.indexOf('override init(): void');
  assert.ok(triggerIdx >= 0 && initIdx > triggerIdx);

  const triggerBlock = src.slice(triggerIdx, initIdx);
  assert.ok(triggerBlock.includes('getImmediateAudioTime('));
  assert.ok(!triggerBlock.includes('Tone.now()'));
  assert.match(
    triggerBlock,
    /hardwareMidi\.sendNoteTrigger\(\s*DRUM_TO_MIDI_NOTE\[inst\],\s*PAD_TRIGGER_VELOCITY,\s*0\.05,\s*0,\s*now,?\s*\)/,
  );

  const initBlock = src.slice(initIdx);
  assert.ok(initBlock.includes('if (this.audioGraph.isAudioStarted)'));
  assert.ok(initBlock.includes('this._triggerPadNow(inst);'));
  assert.ok(!initBlock.includes('Tone.now()'));
});


