import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  APP_PROFILES,
  PATTERN_BYTE_LENGTH,
  PATTERN_STEPS,
  beatToTransportPosition,
  decodePatternBytes,
  encodePatternBytes,
  midiNoteName,
  midiNoteToFreq,
} from '../demo/pattern.mjs';
import { DemoSynthEngine } from '../demo/synth.mjs';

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

test('MIDI note helpers and DemoSynthEngine CC normalization behave accurately', () => {
  assert.ok(Math.abs(midiNoteToFreq(69) - 440) < 1e-9);
  assert.equal(midiNoteName(60), 'C4');
  assert.equal(midiNoteName(36), 'C2');

  const synth = new DemoSynthEngine();
  assert.deepEqual(synth.applyMidiCC(74, 127, false), { param: 'cutoff', norm: 1 });
  assert.deepEqual(synth.applyMidiCC(71, 8192, true), {
    param: 'resonance',
    norm: 8192 / 16383,
  });
  assert.deepEqual(synth.applyMidiCC(75, 0, false), { param: 'decay', norm: 0 });
  assert.equal(synth.applyMidiCC(1, 64, false), null);
});
