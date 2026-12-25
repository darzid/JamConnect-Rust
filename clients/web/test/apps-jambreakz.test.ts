import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TRACK_SHORTS,
  VOICE_RECIPE_NAMES,
  createInitialTracks,
} from '../apps/jamBREAKZ/constants.ts';
import {
  DRUM_TO_MIDI_NOTE,
  JAMBREAKZ_FORMAT_VERSION,
  JAMBREAKZ_PAYLOAD_BYTE_LENGTH,
  JAMBREAKZ_SCHEMA_VERSION,
  JAMBREAKZ_STEPS,
  JAMBREAKZ_TRACK_COUNT,
  MIDI_NOTE_TO_DRUM,
  buildJamBreakzPatternState,
  decodeJamBreakzPattern,
  encodeJamBreakzPattern,
  jambreakzPatternCodec,
  midiNoteToTrackIndex,
  trackIndexToMidiNote,
} from '../apps/jamBREAKZ/jambreakz-codec.ts';
import { jambreakzParameters } from '../apps/jamBREAKZ/jambreakz-params.ts';
import { MAX_CC_SLOTS, ParameterCcBridge } from '../apps/shared/param-cc-bridge.ts';

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const name = typeof entry === 'string' ? entry : entry.name;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

test('jam-breakz.full.v1 codec round-trips all 6 tracks, metadata, P-Locks, and swingPct', () => {
  assert.equal(jambreakzPatternCodec.schemaVersion, 'jam-breakz.full.v1');
  assert.equal(JAMBREAKZ_SCHEMA_VERSION, 'jam-breakz.full.v1');
  assert.equal(JAMBREAKZ_TRACK_COUNT, 6);
  // 2-byte header + 6 tracks * (2-byte meta + 16 * 5-byte P-Lock step) = 494 bytes
  assert.equal(JAMBREAKZ_PAYLOAD_BYTE_LENGTH, 494);

  const tracks = createInitialTracks();
  const sampleRecipes = [
    'sub808',
    'junglesnare',
    'clap',
    'clang',
    'ride',
    'zap',
  ] as const;

  tracks.forEach((tr, tIdx) => {
    tr.length = 11 + tIdx; // 11..16 polymetric lengths
    tr.muted = tIdx % 2 === 1;
    tr.solo = tIdx === 2 || tIdx === 5;
    tr.recipe = sampleRecipes[tIdx];

    tr.steps.forEach((st, sIdx) => {
      st.active = (sIdx + tIdx) % 2 === 0;
      st.velocity = Number(((15 + ((sIdx * 7 + tIdx * 13) % 86)) / 100).toFixed(2));
      st.ratchet = ((sIdx + tIdx) % 4) + 1; // 1..4
      st.pitch = ((sIdx * 3 + tIdx * 5) % 25) - 12; // -12..12
      st.prob = 10 + ((sIdx * 5 + tIdx * 10) % 91); // 10..100
      st.micro = ((sIdx * 11 + tIdx * 7) % 71) - 35; // -35..35
      st.reverse = (sIdx + tIdx) % 5 === 0;
    });
  });

  const payload = buildJamBreakzPatternState(tracks, 33);
  const encoded = encodeJamBreakzPattern(payload);
  assert.equal(encoded.byteLength, JAMBREAKZ_PAYLOAD_BYTE_LENGTH);
  assert.equal(encoded[0], JAMBREAKZ_FORMAT_VERSION);
  assert.equal(encoded[1], 33);

  const decoded = decodeJamBreakzPattern(encoded, 'jam-breakz.full.v1');
  assert.ok(decoded, 'valid buffer should decode');
  assert.equal(decoded.swingPct, 33);
  assert.deepEqual(Object.keys(decoded.patterns), [...TRACK_SHORTS]);

  tracks.forEach((tr, tIdx) => {
    const short = TRACK_SHORTS[tIdx];
    const meta = decoded.trackMeta[short];
    assert.deepEqual(meta, {
      length: tr.length,
      muted: tr.muted,
      solo: tr.solo,
      recipe: tr.recipe,
    });

    const decodedSteps = decoded.patterns[short];
    assert.equal(decodedSteps.length, JAMBREAKZ_STEPS);
    tr.steps.forEach((expected, sIdx) => {
      const actual = decodedSteps[sIdx];
      assert.equal(actual.active, expected.active);
      assert.equal(actual.gate, expected.active);
      assert.equal(Math.round(actual.velocity * 100), Math.round(expected.velocity * 100));
      assert.equal(actual.ratchet, expected.ratchet);
      assert.equal(actual.pitch, expected.pitch);
      assert.equal(actual.prob, expected.prob);
      assert.equal(actual.micro, expected.micro);
      assert.equal(actual.reverse, expected.reverse);
    });
  });

  // Decode without explicit schema argument also succeeds.
  assert.ok(jambreakzPatternCodec.decode(encoded));
});

test('jam-breakz.full.v1 codec clamps out-of-bounds values on encode', () => {
  const encoded = encodeJamBreakzPattern({
    swingPct: 145,
    patterns: {
      BD: [
        {
          active: true,
          velocity: 9.5,
          ratchet: 99,
          pitch: 100,
          prob: 999,
          micro: 500,
          reverse: true,
        },
        {
          active: false,
          velocity: -4,
          ratchet: -3,
          pitch: -99,
          prob: -50,
          micro: -500,
          reverse: false,
        },
      ],
    },
    trackMeta: {
      BD: { length: 99, muted: true, solo: false, recipe: 'nonexistent' as never },
      SD: { length: -5, muted: false, solo: true, recipe: 'clap' },
    },
  } as Parameters<typeof encodeJamBreakzPattern>[0]);

  const decoded = decodeJamBreakzPattern(encoded);
  assert.ok(decoded);
  assert.equal(decoded.swingPct, 100);
  assert.equal(decoded.trackMeta.BD.length, 16);
  assert.equal(decoded.trackMeta.BD.recipe, 'kick');
  assert.equal(decoded.trackMeta.SD.length, 1);
  assert.equal(decoded.trackMeta.SD.recipe, 'clap');

  assert.equal(decoded.patterns.BD[0].velocity, 1);
  assert.equal(decoded.patterns.BD[0].ratchet, 4);
  assert.equal(decoded.patterns.BD[0].pitch, 12);
  assert.equal(decoded.patterns.BD[0].prob, 100);
  assert.equal(decoded.patterns.BD[0].micro, 35);

  assert.equal(decoded.patterns.BD[1].velocity, 0);
  assert.equal(decoded.patterns.BD[1].ratchet, 1);
  assert.equal(decoded.patterns.BD[1].pitch, -12);
  assert.equal(decoded.patterns.BD[1].prob, 10);
  assert.equal(decoded.patterns.BD[1].micro, -35);

  // NaN swing clamps to 0
  const nanSwing = encodeJamBreakzPattern({ swingPct: Number.NaN, patterns: {} });
  assert.equal(decodeJamBreakzPattern(nanSwing)?.swingPct, 0);
});

test('jam-breakz.full.v1 codec rejects malformed, truncated, wrong-version, and out-of-range buffers', () => {
  const valid = encodeJamBreakzPattern(buildJamBreakzPatternState(createInitialTracks(), 14));

  // Truncated / extended
  assert.equal(decodeJamBreakzPattern(new Uint8Array(0)), null);
  assert.equal(decodeJamBreakzPattern(valid.slice(0, JAMBREAKZ_PAYLOAD_BYTE_LENGTH - 1)), null);
  assert.equal(decodeJamBreakzPattern(new Uint8Array(JAMBREAKZ_PAYLOAD_BYTE_LENGTH + 1)), null);

  // Wrong schemaVersion
  assert.equal(decodeJamBreakzPattern(valid, 'jam909.full.v1'), null);
  assert.equal(decodeJamBreakzPattern(valid, 'jam-breakz.full.v2'), null);

  // Wrong format version byte
  const badVersion = valid.slice();
  badVersion[0] = 0x02;
  assert.equal(decodeJamBreakzPattern(badVersion), null);

  // Out-of-range swing (> 100)
  const badSwing = valid.slice();
  badSwing[1] = 101;
  assert.equal(decodeJamBreakzPattern(badSwing), null);

  // Reserved track flag bits set
  const badTrackFlags = valid.slice();
  badTrackFlags[2] |= 0x40;
  assert.equal(decodeJamBreakzPattern(badTrackFlags), null);

  // Invalid recipe index
  const badRecipe = valid.slice();
  badRecipe[3] = VOICE_RECIPE_NAMES.length;
  assert.equal(decodeJamBreakzPattern(badRecipe), null);

  // Reserved step flag bits set (offset 4 = header 2 + track header 2)
  const badStepFlags = valid.slice();
  badStepFlags[4] |= 0x10;
  assert.equal(decodeJamBreakzPattern(badStepFlags), null);

  // Velocity > 100
  const badVel = valid.slice();
  badVel[5] = 101;
  assert.equal(decodeJamBreakzPattern(badVel), null);

  // Pitch biased > 24
  const badPitch = valid.slice();
  badPitch[6] = 25;
  assert.equal(decodeJamBreakzPattern(badPitch), null);

  // Prob < 10 or > 100
  const badProbLow = valid.slice();
  badProbLow[7] = 9;
  assert.equal(decodeJamBreakzPattern(badProbLow), null);
  const badProbHigh = valid.slice();
  badProbHigh[7] = 101;
  assert.equal(decodeJamBreakzPattern(badProbHigh), null);

  // Micro biased > 70
  const badMicro = valid.slice();
  badMicro[8] = 71;
  assert.equal(decodeJamBreakzPattern(badMicro), null);
});

test('JamBREAKZ drum MIDI note mapping matches specification and round-trips bijectively', () => {
  assert.deepEqual(DRUM_TO_MIDI_NOTE, {
    BD: 36,
    SD: 38,
    GH: 40,
    CH: 42,
    OH: 46,
    PC: 48,
  });

  TRACK_SHORTS.forEach((short, idx) => {
    const midi = trackIndexToMidiNote(idx);
    assert.equal(midi, DRUM_TO_MIDI_NOTE[short]);
    assert.equal(MIDI_NOTE_TO_DRUM[midi!], short);
    assert.equal(midiNoteToTrackIndex(midi!), idx);
  });

  assert.equal(trackIndexToMidiNote(-1), null);
  assert.equal(trackIndexToMidiNote(6), null);
  assert.equal(midiNoteToTrackIndex(99), null);
  assert.equal(midiNoteToTrackIndex(36.5), null);
});

test('ParameterCcBridge maps all JamBREAKZ parameters to <= 128 unique CCs', () => {
  const bridge = new ParameterCcBridge(jambreakzParameters);

  let totalParams = 0;
  for (const dev of Object.keys(jambreakzParameters)) {
    totalParams += Object.keys(jambreakzParameters[dev]).length;
  }

  assert.ok(totalParams > 0 && totalParams <= MAX_CC_SLOTS);
  assert.equal(bridge.specs.length, totalParams);

  const usedCcs = new Set<number>();
  for (const spec of bridge.specs) {
    assert.ok(Number.isInteger(spec.cc) && spec.cc >= 0 && spec.cc < MAX_CC_SLOTS);
    assert.ok(!usedCcs.has(spec.cc), `duplicate CC ${spec.cc} for ${spec.name}`);
    usedCcs.add(spec.cc);
  }

  // Round-trip continuous, option, and boolean parameters
  const drive = bridge.encodeParamToCc('BD.drive', 0.72);
  assert.ok(drive && drive.is14bit);
  const driveDec = bridge.decodeCcToParam(drive.cc, drive.value, drive.is14bit);
  assert.ok(driveDec && typeof driveDec.value === 'number' && Math.abs(driveDec.value - 0.72) < 0.002);

  const mode = bridge.encodeParamToCc('master.fillFilterMode', 'bandpass');
  assert.ok(mode && !mode.is14bit);
  assert.deepEqual(bridge.decodeCcToParam(mode.cc, mode.value, false), {
    parameterId: 'master.fillFilterMode',
    value: 'bandpass',
  });

  const rev = bridge.encodeParamToCc('OH.reverse', true);
  assert.ok(rev && !rev.is14bit);
  assert.deepEqual(bridge.decodeCcToParam(rev.cc, rev.value, false), {
    parameterId: 'OH.reverse',
    value: true,
  });
});

test('JamBREAKZ index.html removes legacy deps and mounts unified JamSessionBridge shell', () => {
  const html = readFileSync(
    fileURLToPath(new URL('../apps/jamBREAKZ/index.html', import.meta.url)),
    'utf8',
  );

  for (const forbidden of [
    'peerjs',
    'PeerJS',
    'system.js',
    'SystemJS',
    'qrcodejs',
    'html5-qrcode',
    'jamconnect.js',
    'eruda',
    'serviceWorker',
    'service-worker',
    'jamConnectButtons',
    'id="jamconnect"',
    'JamClientUI',
  ]) {
    assert.ok(!html.includes(forbidden), `index.html must not contain ${forbidden}`);
  }

  for (const required of [
    'href="../shared/styles.css"',
    'href="./css/jam-breakz.css"',
    'href="../"',
    'id="jam-tab-root"',
    'src="../dist/apps/jamBREAKZ/main.js"',
    'type="module"',
    'id="btn-play"',
    'id="bpm-input"',
    'id="bpm-dec"',
    'id="bpm-inc"',
  ]) {
    assert.ok(html.includes(required), `index.html must contain ${required}`);
  }

  // Ensure zero innerHTML usage in migrated JamBREAKZ TypeScript sources.
  const appDir = fileURLToPath(new URL('../apps/jamBREAKZ', import.meta.url));
  for (const file of collectTsFiles(appDir)) {
    const src = readFileSync(file, 'utf8');
    assert.ok(!src.includes('innerHTML'), `${file} must not use innerHTML`);
  }
});
