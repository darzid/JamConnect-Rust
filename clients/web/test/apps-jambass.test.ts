import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  JAMBASS_MAX_GATE_PCT,
  JAMBASS_MAX_OCTAVE,
  JAMBASS_MAX_SEMITONE,
  JAMBASS_MIN_GATE_PCT,
  JAMBASS_MIN_OCTAVE,
  JAMBASS_MIN_SEMITONE,
  JAMBASS_NOTES,
  JAMBASS_PAYLOAD_BYTES,
  JAMBASS_SCHEMA_VERSION,
  JAMBASS_STEP_COUNT,
  createJamBassPatternPayload,
  decodeJamBassPattern,
  encodeJamBassPattern,
  extractJamBassPatternState,
  jamBassPatternCodec,
  type JamBassStep,
} from '../apps/jamBASS/jambass-codec.ts';
import { jamBassParameters } from '../apps/jamBASS/jambass-params.ts';
import { MAX_CC_SLOTS, ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';

const JAMBASS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/jamBASS');

test('jam-bass.full.v1 codec round-trips rootKey, octave, kickEnabled, swingPct, and 16 steps', () => {
  assert.equal(jamBassPatternCodec.schemaVersion, JAMBASS_SCHEMA_VERSION);
  assert.equal(JAMBASS_SCHEMA_VERSION, 'jam-bass.full.v1');
  assert.equal(JAMBASS_PAYLOAD_BYTES, 36);

  const steps: JamBassStep[] = Array.from({ length: JAMBASS_STEP_COUNT }, (_, i) => ({
    active: i % 4 !== 0,
    accent: i % 4 === 2,
    semitone: i % 13, // 0..12
    gate: (10 + ((i * 5) % 91)) / 100, // 0.10..1.00
  }));

  const inputPayload = createJamBassPatternPayload({
    rootKey: 'F#',
    octave: 2,
    kickEnabled: false,
    swingPct: 43,
    steps,
  });

  const encoded = jamBassPatternCodec.encode(inputPayload);
  assert.equal(encoded.byteLength, JAMBASS_PAYLOAD_BYTES);

  const decoded = jamBassPatternCodec.decode(encoded, JAMBASS_SCHEMA_VERSION);
  assert.ok(decoded !== null);

  const extracted = extractJamBassPatternState(decoded);
  assert.equal(extracted.rootKey, 'F#');
  assert.equal(extracted.octave, 2);
  assert.equal(extracted.kickEnabled, false);
  assert.equal(extracted.swingPct, 43);
  assert.equal(extracted.steps.length, JAMBASS_STEP_COUNT);

  for (let i = 0; i < JAMBASS_STEP_COUNT; i += 1) {
    assert.equal(extracted.steps[i].active, steps[i].active, `step ${i} active`);
    assert.equal(extracted.steps[i].accent, steps[i].accent, `step ${i} accent`);
    assert.equal(extracted.steps[i].semitone, steps[i].semitone, `step ${i} semitone`);
    assert.equal(extracted.steps[i].gate, steps[i].gate, `step ${i} gate`);
  }

  // Verify every root key and octave (1..3) with kickEnabled=true round-trips cleanly.
  for (let k = 0; k < JAMBASS_NOTES.length; k += 1) {
    const oct = (k % 3) + 1;
    const p = createJamBassPatternPayload({
      rootKey: JAMBASS_NOTES[k],
      octave: oct,
      kickEnabled: k % 2 === 0,
      swingPct: k * 7,
      steps,
    });
    const roundTripped = extractJamBassPatternState(
      decodeJamBassPattern(encodeJamBassPattern(p), 'jam-bass.full.v1')!,
    );
    assert.equal(roundTripped.rootKey, JAMBASS_NOTES[k]);
    assert.equal(roundTripped.octave, oct);
    assert.equal(roundTripped.kickEnabled, k % 2 === 0);
    assert.equal(roundTripped.swingPct, k * 7);
  }
});

test('jam-bass.full.v1 codec clamps out-of-bounds values on encode', () => {
  const payload = {
    swingPct: 250,
    patterns: {
      meta: [{ rootKey: 'INVALID', octave: 99, kickEnabled: true }],
      bass: [
        { gate: true, active: true, accent: true, semitone: 42, gateLen: 5.0 },
        { gate: true, active: true, accent: false, semitone: -7, gateLen: 0.01 },
        { gate: false, active: false, accent: false, semitone: Number.NaN, gateLen: Number.NaN },
      ],
    },
  };

  const encoded = encodeJamBassPattern(payload);
  const decoded = decodeJamBassPattern(encoded, JAMBASS_SCHEMA_VERSION);
  assert.ok(decoded !== null);

  const state = extractJamBassPatternState(decoded);
  assert.equal(state.swingPct, 100);
  assert.equal(state.rootKey, 'F');
  assert.equal(state.octave, JAMBASS_MAX_OCTAVE);
  assert.equal(state.kickEnabled, true);

  assert.equal(state.steps[0].semitone, JAMBASS_MAX_SEMITONE);
  assert.equal(state.steps[0].gate, JAMBASS_MAX_GATE_PCT / 100);

  assert.equal(state.steps[1].semitone, JAMBASS_MIN_SEMITONE);
  assert.equal(state.steps[1].gate, JAMBASS_MIN_GATE_PCT / 100);

  assert.equal(state.steps[2].semitone, JAMBASS_MIN_SEMITONE);
  assert.equal(state.steps[2].gate, 0.72);

  // Lower-bound octave and negative/NaN swing
  const lowEnc = encodeJamBassPattern({
    swingPct: -15,
    patterns: { meta: [{ rootKey: 'C', octave: -2, kickEnabled: false }], bass: [] },
  });
  const lowState = extractJamBassPatternState(decodeJamBassPattern(lowEnc)!);
  assert.equal(lowState.swingPct, 0);
  assert.equal(lowState.octave, JAMBASS_MIN_OCTAVE);
  assert.equal(lowState.kickEnabled, false);
});

test('jam-bass.full.v1 codec rejects malformed, truncated, wrong-version, and unknown-schema buffers', () => {
  const valid = encodeJamBassPattern(
    createJamBassPatternPayload({
      rootKey: 'F',
      octave: 1,
      kickEnabled: true,
      swingPct: 0,
      steps: Array.from({ length: JAMBASS_STEP_COUNT }, () => ({
        active: true,
        accent: false,
        semitone: 0,
        gate: 0.72,
      })),
    }),
  );

  // Unknown schema
  assert.equal(decodeJamBassPattern(valid, 'jam-bass.pattern.v1'), null);
  assert.equal(decodeJamBassPattern(valid, 'jam303.full.v1'), null);

  // Empty, truncated, too long
  assert.equal(decodeJamBassPattern(new Uint8Array(0), JAMBASS_SCHEMA_VERSION), null);
  assert.equal(
    decodeJamBassPattern(valid.subarray(0, JAMBASS_PAYLOAD_BYTES - 1), JAMBASS_SCHEMA_VERSION),
    null,
  );
  const tooLong = new Uint8Array(JAMBASS_PAYLOAD_BYTES + 1);
  tooLong.set(valid);
  assert.equal(decodeJamBassPattern(tooLong, JAMBASS_SCHEMA_VERSION), null);

  // Bad magic & bad version
  const badMagic = valid.slice();
  badMagic[0] = 0x00;
  assert.equal(decodeJamBassPattern(badMagic, JAMBASS_SCHEMA_VERSION), null);

  const badVersion = valid.slice();
  badVersion[1] = 0x02;
  assert.equal(decodeJamBassPattern(badVersion, JAMBASS_SCHEMA_VERSION), null);

  // Swing out of bounds (> 100)
  const badSwing = valid.slice();
  badSwing[2] = 101;
  assert.equal(decodeJamBassPattern(badSwing, JAMBASS_SCHEMA_VERSION), null);

  // Meta reserved bit 0x80 set
  const badMetaReserved = valid.slice();
  badMetaReserved[3] |= 0x80;
  assert.equal(decodeJamBassPattern(badMetaReserved, JAMBASS_SCHEMA_VERSION), null);

  // Invalid root key index (>= 12)
  const badKey = valid.slice();
  badKey[3] = 12;
  assert.equal(decodeJamBassPattern(badKey, JAMBASS_SCHEMA_VERSION), null);

  // Invalid octave offset (3 -> octave 4)
  const badOct = valid.slice();
  badOct[3] = (3 << 4) | 5;
  assert.equal(decodeJamBassPattern(badOct, JAMBASS_SCHEMA_VERSION), null);

  // Step reserved bits (0xC0) set
  const badStepReserved = valid.slice();
  badStepReserved[4] |= 0x40;
  assert.equal(decodeJamBassPattern(badStepReserved, JAMBASS_SCHEMA_VERSION), null);

  // Step semitone > 12
  const badSemitone = valid.slice();
  badSemitone[4] = 13;
  assert.equal(decodeJamBassPattern(badSemitone, JAMBASS_SCHEMA_VERSION), null);

  // Step gatePct < 10 or > 100
  const lowGate = valid.slice();
  lowGate[5] = 9;
  assert.equal(decodeJamBassPattern(lowGate, JAMBASS_SCHEMA_VERSION), null);

  const highGate = valid.slice();
  highGate[5] = 101;
  assert.equal(decodeJamBassPattern(highGate, JAMBASS_SCHEMA_VERSION), null);
});

test('ParameterCcBridge builds cleanly for JamBASS params (<= 128, unique CCs)', () => {
  const bridge = new ParameterCcBridge(jamBassParameters);
  assert.equal(bridge.specs.length, 29);
  assert.ok(bridge.specs.length <= MAX_CC_SLOTS);

  const seenCcs = new Set<number>();
  for (const spec of bridge.specs) {
    assert.ok(spec.cc >= 0 && spec.cc < MAX_CC_SLOTS, `CC out of range: ${spec.cc}`);
    assert.ok(!seenCcs.has(spec.cc), `Duplicate CC assigned: ${spec.cc}`);
    seenCcs.add(spec.cc);
  }

  // Standard CCs preserved
  assert.equal(bridge.getEntryByParamId('synth.cutoff')?.spec.cc, 74);
  assert.equal(bridge.getEntryByParamId('synth.resonance')?.spec.cc, 71);
  assert.equal(bridge.getEntryByParamId('synth.bassVol')?.spec.cc, 7);

  // Range round-trip (synth.cutoff)
  const encCut = bridge.encodeParamToCc('synth.cutoff', 520);
  assert.ok(encCut && encCut.cc === 74 && encCut.is14bit);
  const decCut = bridge.decodeCcToParam(encCut.cc, encCut.value, encCut.is14bit);
  assert.ok(decCut && typeof decCut.value === 'number');
  assert.ok(Math.abs(decCut.value - 520) <= 1);

  // Options round-trip (synth.waveform)
  const encWave = bridge.encodeParamToCc('synth.waveform', 'fatsawtooth');
  assert.ok(encWave && encWave.value === 2 && !encWave.is14bit);
  assert.deepEqual(bridge.decodeCcToParam(encWave.cc, encWave.value, false), {
    parameterId: 'synth.waveform',
    value: 'fatsawtooth',
  });

  // Boolean round-trip (synth.phaseInvert)
  const encInv = bridge.encodeParamToCc('synth.phaseInvert', true);
  assert.ok(encInv && encInv.value === 1 && !encInv.is14bit);
  assert.deepEqual(bridge.decodeCcToParam(encInv.cc, 1, false), {
    parameterId: 'synth.phaseInvert',
    value: true,
  });

  // Kick params present
  assert.ok(bridge.getEntryByParamId('kick.kickVol'));
  assert.ok(bridge.getEntryByParamId('kick.kickPunch'));
  assert.ok(bridge.getEntryByParamId('kick.kickDecay'));
});

test('JamBASS index.html passes static migration audit and BPM slider contract', () => {
  const html = fs.readFileSync(path.join(JAMBASS_DIR, 'index.html'), 'utf8');

  const forbidden = [
    'peerjs',
    'systemjs',
    'eruda',
    'qrcodejs',
    'qrcode.min.js',
    'html5-qrcode',
    'initJamConnect',
    'loadJamConnectModule',
    'serviceWorker',
    'service-worker',
  ];
  for (const token of forbidden) {
    assert.ok(
      !html.toLowerCase().includes(token.toLowerCase()),
      `index.html must not contain legacy token "${token}"`,
    );
  }

  assert.ok(html.includes('href="../shared/styles.css"'), 'must link ../shared/styles.css');
  assert.ok(html.includes('href="../"'), 'must include back link to ../');
  assert.ok(html.includes('id="jam-tab-root"'), 'must mount #jam-tab-root');
  assert.ok(
    html.includes('src="../dist/apps/jamBASS/jambass-app.js"'),
    'must load ../dist/apps/jamBASS/jambass-app.js',
  );

  // Verify #input-bpm attributes: min="60" max="180" value="142"
  const bpmTagMatch = html.match(/<input[^>]*id="input-bpm"[^>]*>/);
  assert.ok(bpmTagMatch, '#input-bpm input element must exist');
  const bpmTag = bpmTagMatch[0];
  assert.ok(/min="60"/.test(bpmTag), '#input-bpm must have min="60"');
  assert.ok(/max="180"/.test(bpmTag), '#input-bpm must have max="180"');
  assert.ok(/value="142"/.test(bpmTag), '#input-bpm must have value="142"');

  // Verify preset JSON files copied
  const seqFiles = (fs.readdirSync(path.join(JAMBASS_DIR, 'presets/sequence')) as string[]).filter(
    (f) => f.endsWith('.json'),
  );
  const voiceFiles = (fs.readdirSync(path.join(JAMBASS_DIR, 'presets/voice')) as string[]).filter(
    (f) => f.endsWith('.json'),
  );
  assert.equal(seqFiles.length, 15);
  assert.equal(voiceFiles.length, 6);
});

test('JamBASS app source uses JamSessionBridge, createMasterAudioTap, and zero innerHTML', () => {
  const appSrc = fs.readFileSync(path.join(JAMBASS_DIR, 'jambass-app.ts'), 'utf8');
  assert.ok(appSrc.includes("appType: 'jam-bass'"));
  assert.ok(appSrc.includes("defaultDisplayName: 'JamBASS'"));
  assert.ok(appSrc.includes('audio.masterLimiter = new Tone.Limiter(-1.0);'));
  assert.ok(appSrc.includes('createMasterAudioTap(audio.masterLimiter)'));
  assert.ok(!appSrc.includes('masterLimiter = new Tone.Limiter(-1.0).toDestination()'));
  assert.ok(!appSrc.includes('scheduleRepeat('));
  assert.ok(!appSrc.includes('.innerHTML'));
});
