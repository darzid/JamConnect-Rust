import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parameters } from '../apps/jam303/jam303-audiograph-params.ts';
import {
  JAM303_NOTES,
  JAM303_PAYLOAD_BYTE_LENGTH,
  JAM303_SCHEMA_VERSION,
  jam303PatternCodec,
  midiNoteToName,
  type Jam303Step,
} from '../apps/jam303/jam303-codec.ts';
import { MAX_CC_SLOTS, ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';

test('jam303.full.v1 codec round-trips all 16 steps, notes, octaves, flags, and swing', () => {
  assert.equal(jam303PatternCodec.schemaVersion, 'jam303.full.v1');
  assert.equal(JAM303_SCHEMA_VERSION, 'jam303.full.v1');

  const steps: Jam303Step[] = Array.from({ length: 16 }, (_, i) => ({
    note: JAM303_NOTES[i % JAM303_NOTES.length],
    octave: i % 5,
    gate: i % 2 === 0,
    accent: i % 3 === 0,
    slide: i % 5 === 0,
  }));

  const bytes = jam303PatternCodec.encode({ patterns: { tb303: steps }, swingPct: 37 });
  assert.equal(bytes.length, JAM303_PAYLOAD_BYTE_LENGTH);
  assert.equal(bytes.length, 35);

  const decoded = jam303PatternCodec.decode(bytes, JAM303_SCHEMA_VERSION);
  assert.ok(decoded, 'decode should succeed for valid payload');
  assert.equal(decoded.swingPct, 37);
  assert.deepEqual(decoded.patterns.tb303, steps);
});

test('jam303.full.v1 codec clamps swing and octaves on encode', () => {
  const steps: Jam303Step[] = Array.from({ length: 16 }, (_, i) => ({
    note: i === 0 ? 'F#' : i === 1 ? 'INVALID' : 'C',
    octave: i === 0 ? 99 : i === 1 ? -4 : 2,
    gate: i === 0,
    accent: i === 1,
    slide: false,
  }));

  const highSwing = jam303PatternCodec.encode({ patterns: { tb303: steps }, swingPct: 185 });
  const decHigh = jam303PatternCodec.decode(highSwing);
  assert.ok(decHigh);
  assert.equal(decHigh.swingPct, 100);
  assert.equal(decHigh.patterns.tb303[0].note, 'F#');
  assert.equal(decHigh.patterns.tb303[0].octave, 7);
  assert.equal(decHigh.patterns.tb303[1].note, 'C');
  assert.equal(decHigh.patterns.tb303[1].octave, 0);

  const lowSwing = jam303PatternCodec.encode({ patterns: { tb303: [] }, swingPct: -42 });
  const decLow = jam303PatternCodec.decode(lowSwing);
  assert.ok(decLow);
  assert.equal(decLow.swingPct, 0);
  assert.equal(decLow.patterns.tb303.length, 16);
  assert.deepEqual(decLow.patterns.tb303[0], {
    note: 'C',
    octave: 2,
    gate: false,
    accent: false,
    slide: false,
  });
});

test('jam303.full.v1 codec rejects malformed and wrong-length buffers returning null', () => {
  const valid = jam303PatternCodec.encode({
    patterns: {
      tb303: [{ note: 'C', octave: 2, gate: true, accent: false, slide: false }],
    },
    swingPct: 15,
  });

  // Wrong schema version
  assert.equal(jam303PatternCodec.decode(valid, 'jam909.full.v1'), null);

  // Wrong lengths
  assert.equal(jam303PatternCodec.decode(new Uint8Array(0)), null);
  assert.equal(jam303PatternCodec.decode(valid.slice(0, valid.length - 1)), null);
  const tooLong = new Uint8Array(valid.length + 1);
  tooLong.set(valid);
  assert.equal(jam303PatternCodec.decode(tooLong), null);

  // Bad magic byte
  const badMagic = valid.slice();
  badMagic[0] = 0x99;
  assert.equal(jam303PatternCodec.decode(badMagic), null);

  // Bad version byte
  const badVersion = valid.slice();
  badVersion[1] = 0x02;
  assert.equal(jam303PatternCodec.decode(badVersion), null);

  // Invalid note index (12..15)
  const badNote = valid.slice();
  badNote[3] = 0x0c | (2 << 4);
  assert.equal(jam303PatternCodec.decode(badNote), null);

  // Reserved high bit in pitch byte
  const badPitchHighBit = valid.slice();
  badPitchHighBit[3] |= 0x80;
  assert.equal(jam303PatternCodec.decode(badPitchHighBit), null);

  // Unknown flag bits
  const badFlags = valid.slice();
  badFlags[4] = 0x08;
  assert.equal(jam303PatternCodec.decode(badFlags), null);
});

test('ParameterCcBridge preserves all Jam303 hardware MIDI CCs and fits within 128 slots', () => {
  const bridge = new ParameterCcBridge(parameters);

  assert.ok(bridge.specs.length > 0 && bridge.specs.length <= MAX_CC_SLOTS);
  assert.equal(bridge.specs.length, 43);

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
  assert.equal(parameters.multibandCompressor.lowRelease.deviceParameter, 'low.release.value');
  assert.equal(parameters.multibandCompressor.lowRatio.deviceParameter, 'low.ratio.value');
  assert.equal(parameters.multibandCompressor.lowKnee.deviceParameter, 'low.knee.value');
  assert.equal(parameters.multibandCompressor.midAttack.deviceParameter, 'mid.attack.value');
  assert.equal(parameters.multibandCompressor.midRelease.deviceParameter, 'mid.release.value');
  assert.equal(parameters.multibandCompressor.midRatio.deviceParameter, 'mid.ratio.value');
  assert.equal(parameters.multibandCompressor.midKnee.deviceParameter, 'mid.knee.value');
  assert.equal(parameters.multibandCompressor.highAttack.deviceParameter, 'high.attack.value');
  assert.equal(parameters.multibandCompressor.highRelease.deviceParameter, 'high.release.value');
  assert.equal(parameters.multibandCompressor.highRatio.deviceParameter, 'high.ratio.value');
  assert.equal(parameters.multibandCompressor.highKnee.deviceParameter, 'high.knee.value');

  // Verify compressor.release maps to release.value (regression guard for legacy typo)
  assert.equal(parameters.compressor.release.deviceParameter, 'release.value');

  // Verify all hardware MIDI CCs are preserved
  const expectedHardwareCcs: Record<string, number> = {
    'tb303.tune': 94,
    'tb303.cutoff': 74,
    'tb303.resonance': 71,
    'tb303.envMod': 1,
    'tb303.decay': 80,
    'tb303.accent': 11,
    'distortion.drive': 77,
  };
  for (const [paramId, expectedCc] of Object.entries(expectedHardwareCcs)) {
    const entry = bridge.getEntryByParamId(paramId);
    assert.ok(entry, `Expected parameter ${paramId} in Jam303 CC bridge`);
    assert.equal(entry.spec.cc, expectedCc, `${paramId} must map to CC ${expectedCc}`);
    assert.equal(entry.explicitMidiCc, expectedCc);
  }

  // Every spec must have a unique CC number in 0..127
  const uniqueCcs = new Set(bridge.specs.map((s) => s.cc));
  assert.equal(uniqueCcs.size, bridge.specs.length);
  for (const cc of uniqueCcs) {
    assert.ok(Number.isInteger(cc) && cc >= 0 && cc < MAX_CC_SLOTS);
  }

  // Round-trip & clamping checks across continuous, stepped, and option params
  const encCutoff = bridge.encodeParamToCc('tb303.cutoff', 99_999);
  assert.ok(encCutoff && encCutoff.cc === 74 && encCutoff.is14bit);
  assert.equal(encCutoff.value, 16_383);
  const decCutoff = bridge.decodeCcToParam(74, encCutoff.value, true);
  assert.deepEqual(decCutoff, { parameterId: 'tb303.cutoff', value: 8000 });

  const encCutoffLow = bridge.encodeParamToCc('tb303.cutoff', -500);
  assert.ok(encCutoffLow);
  assert.equal(encCutoffLow.value, 0);
  const decCutoffLow = bridge.decodeCcToParam(74, -50, true);
  assert.deepEqual(decCutoffLow, { parameterId: 'tb303.cutoff', value: 100 });

  const encDrive = bridge.encodeParamToCc('distortion.drive', 0.5);
  assert.ok(encDrive && encDrive.cc === 77 && encDrive.is14bit);
  const decDrive = bridge.decodeCcToParam(77, encDrive.value, true);
  assert.ok(decDrive && typeof decDrive.value === 'number');
  assert.ok(Math.abs(decDrive.value - 0.5) < 0.001);

  const encTune = bridge.encodeParamToCc('tb303.tune', 300);
  assert.ok(encTune && encTune.cc === 94 && encTune.is14bit);
  const decTune = bridge.decodeCcToParam(94, encTune.value, true);
  assert.deepEqual(decTune, { parameterId: 'tb303.tune', value: 300 });

  const waveformEntry = bridge.getEntryByParamId('tb303.waveform');
  assert.ok(waveformEntry);
  const encWave = bridge.encodeParamToCc('tb303.waveform', 'square');
  assert.deepEqual(encWave, { cc: waveformEntry.spec.cc, value: 1, is14bit: false });
  assert.deepEqual(bridge.decodeCcToParam(waveformEntry.spec.cc, 99, false), {
    parameterId: 'tb303.waveform',
    value: 'square',
  });
  assert.deepEqual(bridge.decodeCcToParam(waveformEntry.spec.cc, -5, false), {
    parameterId: 'tb303.waveform',
    value: 'sawtooth',
  });
});

test('midiNoteToName converts MIDI note numbers accurately with clamping', () => {
  assert.equal(midiNoteToName(36), 'C2');
  assert.equal(midiNoteToName(48), 'C3');
  assert.equal(midiNoteToName(60), 'C4');
  assert.equal(midiNoteToName(69), 'A4');
  assert.equal(midiNoteToName(-10), 'C-1');
  assert.equal(midiNoteToName(200), 'G9');
});

test('Jam303 SOUND tab places interactive Multiband Compressor UI with per-band reduction bars and knobs before Compressor', () => {
  const html = fs.readFileSync(
    fileURLToPath(new URL('../apps/jam303/index.html', import.meta.url)),
    'utf8',
  );
  const mbIdx = html.indexOf('id="multibandCompressor"');
  const compIdx = html.indexOf('id="compressor"');

  assert.ok(mbIdx >= 0, 'Expected #multibandCompressor div in jam303/index.html');
  assert.ok(compIdx > mbIdx, 'Expected #multibandCompressor to appear before #compressor');

  const mbSection = html.slice(mbIdx, compIdx);
  for (const requiredId of [
    'mb-led-strip',
    'mb-meter-bay',
    'mb-band-low',
    'mb-band-mid',
    'mb-band-high',
    'mb-meter-low',
    'mb-meter-mid',
    'mb-meter-high',
    'mb-xover-1',
    'mb-xover-2',
    'multibandCompressor.lowAttack',
    'multibandCompressor.lowRelease',
    'multibandCompressor.lowRatio',
    'multibandCompressor.lowKnee',
    'multibandCompressor.midAttack',
    'multibandCompressor.midRelease',
    'multibandCompressor.midRatio',
    'multibandCompressor.midKnee',
    'multibandCompressor.highAttack',
    'multibandCompressor.highRelease',
    'multibandCompressor.highRatio',
    'multibandCompressor.highKnee',
  ]) {
    assert.ok(
      mbSection.includes(`id="${requiredId}"`),
      `Expected #${requiredId} inside #multibandCompressor`,
    );
  }
});

