import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AudioGraph,
  MAX_ACTIVE_VOICES_PER_TRACK,
  ROLL_ACTIVE_VOICES_PER_TRACK,
  configureJamBreakzAudioContext,
} from '../apps/jamBREAKZ/AudioGraph.ts';
import {
  TRACK_SHORTS,
  VOICE_RECIPE_NAMES,
  createInitialAppState,
  createInitialTracks,
} from '../apps/jamBREAKZ/constants.ts';
import { FillsModule } from '../apps/jamBREAKZ/modules/FillsModule.ts';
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

  // Ensure unused lucide script is removed and Tone.js is deferred.
  assert.ok(!html.includes('unpkg.com/lucide'), 'index.html must not load unused lucide CDN script');
  assert.ok(
    html.includes('<script defer src="https://cdnjs.cloudflare.com/ajax/libs/tone/15.1.22/Tone.js"></script>'),
    'Tone.js script should use defer to avoid render-blocking parse',
  );

  // Ensure hot-path CSS removes continuous box-shadow transitions and defines static OLED classes.
  const css = readFileSync(
    fileURLToPath(new URL('../apps/jamBREAKZ/css/jam-breakz.css', import.meta.url)),
    'utf8',
  );
  assert.ok(!css.includes('transition: all 0.08s ease'), 'step-pad must not animate all/box-shadow');
  assert.ok(
    !css.includes('transition: background 0.06s ease, box-shadow 0.06s ease'),
    'led must not animate box-shadow on every trigger pulse',
  );
  assert.ok(css.includes('.oled-seg.oled-seg-playing'), 'static OLED segment classes must exist');
  assert.ok(
    css.includes('.track-card.track-card-selected .track-card-title'),
    'selected track title amber highlight must be defined in jam-breakz.css',
  );
  assert.ok(css.includes('.track-card-mute.is-muted'), 'muted track button style must be defined');
  assert.ok(css.includes('.track-card-solo.is-solo'), 'solo track button style must be defined');
});

test('JamBREAKZ AudioGraph pre-configures context with disposeOld, lazy-builds fill reverbs, serializes bakes, caps voices, and coalesces hit draws', async () => {
  const prevTone = (globalThis as { Tone?: unknown }).Tone;
  const prevOffline = (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext;

  const setContextCalls: Array<{ opts: Record<string, unknown>; disposeOld?: boolean }> = [];
  let reverbConstructCount = 0;
  let activeReverbRenders = 0;
  let maxConcurrentReverbRenders = 0;
  let delayConstructCount = 0;
  let activeOfflineCount = 0;
  let maxConcurrentOffline = 0;
  let totalOfflineRenders = 0;
  let reverseBufferCalls = 0;
  const drawSchedules: Array<{ time: number; fn: () => void }> = [];
  const startedHits: Array<{ track: number; stopped: boolean; stopTime: number | null; reversed: boolean }> = [];
  const nodeConnections = new Map<object, Set<object>>();
  let filterTypeSets = 0;
  let fillDelayRampCalls = 0;

  function recordConnect(src: object, dst: object): void {
    let set = nodeConnections.get(src);
    if (!set) {
      set = new Set();
      nodeConnections.set(src, set);
    }
    set.add(dst);
  }

  function recordDisconnect(src: object, dst?: object): void {
    if (!dst) {
      nodeConnections.delete(src);
      return;
    }
    nodeConnections.get(src)?.delete(dst);
  }

  class MockParam {
    value: number | string;
    rampCount = 0;
    constructor(v: number | string = 0) {
      this.value = v;
    }
    rampTo(target: number, _time?: number | string) {
      this.value = target;
      this.rampCount += 1;
    }
  }

  class MockToneNode {
    connect(dst: object) {
      recordConnect(this, dst);
      return dst;
    }
    disconnect(dst?: object) {
      recordDisconnect(this, dst);
      return this;
    }
    chain(...nodes: object[]) {
      let prev: object = this;
      for (const next of nodes) {
        recordConnect(prev, next);
        prev = next;
      }
      return this;
    }
    toDestination() {
      return this;
    }
  }

  class MockGain extends MockToneNode {
    gain: MockParam;
    constructor(val = 1) {
      super();
      this.gain = new MockParam(val);
    }
  }

  class MockFilter extends MockToneNode {
    private _type: string;
    frequency: MockParam;
    Q: MockParam;
    constructor(opts: { type?: string; frequency?: number; Q?: number }) {
      super();
      this._type = opts.type ?? 'lowpass';
      this.frequency = new MockParam(opts.frequency ?? 1000);
      this.Q = new MockParam(opts.Q ?? 1);
    }
    get type() {
      return this._type;
    }
    set type(next: string) {
      filterTypeSets += 1;
      this._type = next;
    }
  }

  class MockReverb extends MockToneNode {
    decay: number;
    preDelay: number;
    wet: MockParam;
    ready: Promise<void>;
    constructor(opts: { decay?: number; preDelay?: number; wet?: number }) {
      super();
      reverbConstructCount += 1;
      this.decay = opts.decay ?? 1.5;
      this.preDelay = opts.preDelay ?? 0.01;
      this.wet = new MockParam(opts.wet ?? 1);
      activeReverbRenders += 1;
      maxConcurrentReverbRenders = Math.max(maxConcurrentReverbRenders, activeReverbRenders);
      this.ready = new Promise<void>((resolve) => {
        setTimeout(() => {
          activeReverbRenders -= 1;
          resolve();
        }, 2);
      });
    }
  }

  class MockDelay extends MockToneNode {
    delayTime: MockParam;
    feedback: MockParam;
    wet: MockParam;
    constructor(opts: { delayTime?: number | string; feedback?: number; wet?: number }) {
      super();
      delayConstructCount += 1;
      this.delayTime = new MockParam(opts.delayTime ?? 0.25);
      this.feedback = new MockParam(opts.feedback ?? 0.3);
      this.wet = new MockParam(opts.wet ?? 1);
    }
  }

  class MockWaveShaper extends MockToneNode {
    curve: Float32Array;
    oversample: OverSampleType = '2x';
    curveSetCount = 0;
    private _curve: Float32Array;
    constructor(curve: Float32Array) {
      super();
      this._curve = curve;
      this.curve = curve;
      Object.defineProperty(this, 'curve', {
        get: () => this._curve,
        set: (next: Float32Array) => {
          this.curveSetCount += 1;
          this._curve = next;
        },
      });
    }
  }

  class MockCompressor extends MockToneNode {
    threshold = new MockParam(-16);
    knee = new MockParam(4);
    ratio = new MockParam(4);
    attack = new MockParam(0.004);
    release = new MockParam(0.14);
  }

  class MockLimiter extends MockToneNode {
    threshold = new MockParam(-2);
  }

  class MockWaveform extends MockToneNode {
    getValue() {
      return new Float32Array(128);
    }
  }

  const nativeInputToTrack = new Map<object, number>();
  let nextNativeTrackIdx = 0;

  const mockRawCtx = {
    sampleRate: 44100,
    currentTime: 10.0,
    createGain() {
      let gainValue = 1;
      const gainNode = {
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
          linearRampToValueAtTime(v: number) {
            gainValue = v;
          },
          exponentialRampToValueAtTime(v: number) {
            gainValue = v;
          },
          cancelScheduledValues() {},
          setTargetAtTime(v: number) {
            gainValue = v;
          },
        },
        connect(dst: object) {
          recordConnect(gainNode, dst);
          return dst;
        },
        disconnect() {},
      };
      return gainNode;
    },
    createBuffer(channels: number, length: number, sampleRate: number) {
      reverseBufferCalls += 1;
      const data = new Float32Array(length);
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        isReversed: true,
        getChannelData: () => data,
      };
    },
    createBufferSource() {
      let record: { track: number; stopped: boolean; stopTime: number | null; reversed: boolean } | null = null;
      let envGainNode: object | null = null;
      const src = {
        buffer: null as { duration: number; isReversed?: boolean } | null,
        playbackRate: { setValueAtTime() {} },
        onended: null as (() => void) | null,
        connect(dst: object) {
          envGainNode = dst;
          return dst;
        },
        disconnect() {},
        start() {
          let trackIdx = -1;
          if (envGainNode) {
            const dsts = nodeConnections.get(envGainNode);
            if (dsts) {
              for (const d of dsts) {
                if (nativeInputToTrack.has(d)) {
                  trackIdx = nativeInputToTrack.get(d)!;
                  break;
                }
              }
            }
          }
          record = {
            track: trackIdx,
            stopped: false,
            stopTime: null,
            reversed: Boolean(src.buffer?.isReversed),
          };
          startedHits.push(record);
        },
        stop(when?: number) {
          if (record) {
            // Distinguish scheduled natural end (> 0.05s past t) vs early choke stop (<= 0.05s)
            if (record.stopTime !== null) {
              record.stopped = true;
            }
            record.stopTime = when ?? 0;
          }
        },
      };
      return src;
    },
  };

  class MockOfflineAudioContext {
    sampleRate: number;
    length: number;
    destination = {};
    constructor(_channels: number, length: number, sampleRate: number) {
      this.length = length;
      this.sampleRate = sampleRate;
    }
    createBiquadFilter() {
      return {
        type: 'lowpass',
        frequency: { setValueAtTime() {} },
        Q: { setValueAtTime() {} },
        connect() {},
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
    createOscillator() {
      return {
        type: 'sine',
        frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        start() {},
        stop() {},
      };
    }
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = new Float32Array(length);
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: () => data,
      };
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {}, stop() {} };
    }
    async startRendering() {
      activeOfflineCount += 1;
      totalOfflineRenders += 1;
      maxConcurrentOffline = Math.max(maxConcurrentOffline, activeOfflineCount);
      await new Promise((resolve) => setTimeout(resolve, 2));
      activeOfflineCount -= 1;
      const data = new Float32Array(this.length);
      data[0] = 0.5;
      return {
        numberOfChannels: 1,
        length: this.length,
        sampleRate: this.sampleRate,
        duration: this.length / this.sampleRate,
        getChannelData: () => data,
      };
    }
  }

  const mockDestination = new MockToneNode();
  const mockTone = {
    Context: class {
      opts: Record<string, unknown>;
      constructor(opts: Record<string, unknown>) {
        this.opts = opts;
      }
    },
    setContext(ctx: { opts: Record<string, unknown> }, disposeOld?: boolean) {
      setContextCalls.push({ opts: ctx.opts, disposeOld });
    },
    getContext: () => ({ rawContext: mockRawCtx, sampleRate: 44100, state: 'running' }),
    getDestination: () => mockDestination,
    getTransport: () => ({ bpm: { value: 136 }, swing: 0, swingSubdivision: '16n' }),
    getDraw: () => ({
      schedule(fn: () => void, time: number) {
        drawSchedules.push({ fn, time });
      },
      cancel() {},
    }),
    start: async () => {},
    connect: (src: object, dst: object) => {
      recordConnect(src, dst);
      if (nextNativeTrackIdx < 6) {
        nativeInputToTrack.set(src, nextNativeTrackIdx++);
      }
    },
    Gain: MockGain,
    Filter: MockFilter,
    Reverb: MockReverb,
    PingPongDelay: MockDelay,
    WaveShaper: MockWaveShaper,
    Compressor: MockCompressor,
    Limiter: MockLimiter,
    Waveform: MockWaveform,
  };

  (globalThis as { Tone?: unknown }).Tone = mockTone;
  (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = MockOfflineAudioContext;

  try {
    // 1. Pre-configuring context passes playback/0.12 and disposeOld = true, and is idempotent
    assert.equal(configureJamBreakzAudioContext(), true);
    assert.equal(configureJamBreakzAudioContext(), false);
    assert.equal(setContextCalls.length, 1);
    assert.deepEqual(setContextCalls[0], {
      opts: { latencyHint: 'playback', lookAhead: 0.12 },
      disposeOld: true,
    });

    const state = createInitialAppState();
    const tracks = createInitialTracks();
    let activityCount = 0;
    const graph = new AudioGraph({
      state,
      tracks,
      callbacks: {
        onTrackHit: () => {},
        onStep: () => {},
        onActivity: () => {
          activityCount += 1;
        },
      },
    });

    // 2. ensureReady only creates roomReverb (1 Reverb) + dubDelay (1 Delay), NOT fill reverbs/delay
    await graph.ensureReady();
    assert.equal(reverbConstructCount, 1, 'Only roomReverb should be instantiated on startup');
    assert.equal(delayConstructCount, 1, 'Only dubDelay should be instantiated on startup');
    assert.equal(maxConcurrentOffline, 1, 'Track offline renders must be strictly serialized');
    assert.equal(totalOfflineRenders, 6);
    assert.equal(reverseBufferCalls, 0, 'Reversed buffers must be created lazily on first reversed hit');
    for (const tr of tracks) {
      assert.ok(tr.audioNodes);
      assert.equal(tr.audioNodes.shaper.oversample, 'none');
      assert.equal(tr.reversedBuffer, null);
    }

    // 3. masterFilter is disconnected when bypassed, connects on enable, and setFillFilterCutoff skips type reassignment
    const masterBus = (graph as unknown as { masterBus: object }).masterBus;
    const masterFilter = (graph as unknown as { masterFilter: object }).masterFilter;
    assert.equal(nodeConnections.get(masterBus)?.has(masterFilter) ?? false, false);
    state.fillFilterOn = true;
    graph.applyFillFilter();
    assert.equal(nodeConnections.get(masterBus)?.has(masterFilter), true);
    const typeSetsBefore = filterTypeSets;
    graph.setFillFilterCutoff(900);
    graph.setFillFilterCutoff(1800);
    assert.equal(filterTypeSets, typeSetsBefore, 'setFillFilterCutoff must not reassign filter.type');

    // 4. Shaper curve cache & deduplication skip redundant curve writes without dropping small drive changes
    const track0Shaper = tracks[0].audioNodes!.shaper as unknown as MockWaveShaper;
    const setsBefore = track0Shaper.curveSetCount;
    graph.updateTrackShaper(0);
    assert.equal(track0Shaper.curveSetCount, setsBefore, 'Unchanged drive/crush must not rewrite curve');
    const c250 = graph.makeShaperCurve(0.25, 0);
    const c251 = graph.makeShaperCurve(0.251, 0);
    assert.equal(graph.makeShaperCurve(0.25, 0), c250, 'Identical drive/crush should hit cache');
    assert.notEqual(c250, c251, 'Distinct drive values within 0.005 must not collide in cache');
    assert.notEqual(c250[256], c251[256], 'Distinct drive values must produce distinct curve samples');

    tracks[0].drive = 0.25;
    tracks[0].crush = 0;
    graph.updateTrackShaper(0);
    const after250 = track0Shaper.curveSetCount;
    tracks[0].drive = 0.251;
    graph.updateTrackShaper(0);
    assert.equal(
      track0Shaper.curveSetCount,
      after250 + 1,
      'Small drive change (0.250 -> 0.251) must apply the updated shaper curve',
    );
    graph.updateTrackShaper(0);
    assert.equal(
      track0Shaper.curveSetCount,
      after250 + 1,
      'Repeating identical drive (0.251) must still skip redundant write',
    );

    // 4b. setMasterReverbMix(0) disconnects send even when state.masterReverbMix still holds the old value,
    // and re-enabling within 40ms cancels the pending disconnect timer.
    const roomReverbSendBus = (graph as unknown as { roomReverbSendBus: object }).roomReverbSendBus;
    const roomReverb = (graph as unknown as { roomReverb: object }).roomReverb;
    assert.equal(nodeConnections.get(roomReverbSendBus)?.has(roomReverb), true);
    state.masterReverbMix = 0.3; // deliberately stale vs incoming 0
    graph.setMasterReverbMix(0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      nodeConnections.get(roomReverbSendBus)?.has(roomReverb) ?? false,
      false,
      'Room reverb send must disconnect when setMasterReverbMix(0) is called even if state is stale',
    );

    // Re-enable, then toggle 0 -> 0.5 within the 40ms grace window: timer must be cancelled
    graph.setMasterReverbMix(0.4);
    assert.equal(nodeConnections.get(roomReverbSendBus)?.has(roomReverb), true);
    graph.setMasterReverbMix(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    graph.setMasterReverbMix(0.5);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      nodeConnections.get(roomReverbSendBus)?.has(roomReverb),
      true,
      'Re-enabling reverb before disconnect timer fires must cancel disconnect',
    );

    // 5. Lazy reversed buffer builds only when a reversed hit is triggered
    graph.triggerTrackSample(0, 10.1, { reverse: true });
    assert.equal(reverseBufferCalls, 1);
    assert.ok(tracks[0].reversedBuffer);
    graph.triggerTrackSample(0, 10.2, { reverse: true });
    assert.equal(reverseBufferCalls, 1, 'Reversed buffer should be reused after lazy creation');

    // 6. CH (track 3) chokes ALL active OH (track 4) hits, not just the latest one
    startedHits.length = 0;
    graph.triggerTrackSample(4, 10.3);
    graph.triggerTrackSample(4, 10.32);
    assert.equal(startedHits.length, 2);
    graph.triggerTrackSample(3, 10.35);
    assert.equal(startedHits[0].stopped, true, 'First active OH hit must be choked');
    assert.equal(startedHits[1].stopped, true, 'Second active OH hit must also be choked');

    // 7. 1/64 All-Channel Roll enforces voice cap, coalesces onTrackHit draws, and coalesces onActivity
    drawSchedules.length = 0;
    startedHits.length = 0;
    activityCount = 0;
    state.allRollHold = true;
    state.allRollRate = 4;
    graph.onSequencerStep(0, 10.5, 160);
    assert.equal(startedHits.length, 24, '6 tracks x 4 sub-hits');
    assert.equal(activityCount, 1, 'onActivity must coalesce to once per step during rolls');
    const activeSets = (graph as unknown as { trackActiveSources: Array<Set<unknown>> }).trackActiveSources;
    for (const set of activeSets) {
      assert.ok(
        set.size <= ROLL_ACTIVE_VOICES_PER_TRACK,
        `Track active voices (${set.size}) must stay within ROLL_ACTIVE_VOICES_PER_TRACK (${ROLL_ACTIVE_VOICES_PER_TRACK})`,
      );
    }
    // 1/64 roll step at 160 BPM is 93.75ms -> <= 2..3 coalesced hit draws per track + 1 step draw (< 24 raw)
    assert.ok(drawSchedules.length <= 19, `Expected coalesced draw schedules, got ${drawSchedules.length}`);
    state.allRollHold = false;

    // Also verify default MAX_ACTIVE_VOICES_PER_TRACK cap
    for (let i = 0; i < MAX_ACTIVE_VOICES_PER_TRACK + 3; i++) {
      graph.triggerTrackSample(5, 11.0 + i * 0.01);
    }
    assert.ok(activeSets[5].size <= MAX_ACTIVE_VOICES_PER_TRACK);

    // 8. Lazy fill reverb initializes 3 reverbs sequentially and triggers beat 7/8 delay ramps once per phase
    await graph.ensureFillReverbReady();
    assert.equal(reverbConstructCount, 4, '3 fill reverbs created lazily on demand');
    assert.equal(delayConstructCount, 2, 'fillVerbDelay created lazily on demand');
    assert.equal(maxConcurrentReverbRenders, 1, 'Fill reverb IRs must generate sequentially');

    const fillVerbDelayReturn = (graph as unknown as { fillVerbDelayReturn: MockGain }).fillVerbDelayReturn;
    const masterFilterOut = (graph as unknown as { masterFilterOut: object }).masterFilterOut;
    const fillVerbSmall = (graph as unknown as { fillVerbSmall: object }).fillVerbSmall;

    state.fillVerbRunning = true;
    graph.applyFillReverbProgress(0.1, 1);
    assert.equal(nodeConnections.get(masterFilterOut)?.has(fillVerbSmall), true);

    // Past p >= 0.48, gSmall == 0 -> fillVerbSmall input disconnects automatically
    graph.applyFillReverbProgress(0.6, 5);
    assert.equal(nodeConnections.get(masterFilterOut)?.has(fillVerbSmall), false);

    // Repeated frames on beat 7 and beat 8 only schedule delay ramp once per beat transition
    fillDelayRampCalls = fillVerbDelayReturn.gain.rampCount;
    graph.applyFillReverbProgress(0.82, 7);
    graph.applyFillReverbProgress(0.85, 7);
    graph.applyFillReverbProgress(0.87, 7);
    assert.equal(fillVerbDelayReturn.gain.rampCount - fillDelayRampCalls, 1, 'Beat 7 delay ramp runs once');
    graph.applyFillReverbProgress(0.92, 8);
    graph.applyFillReverbProgress(0.95, 8);
    graph.applyFillReverbProgress(0.98, 8);
    assert.equal(fillVerbDelayReturn.gain.rampCount - fillDelayRampCalls, 2, 'Beat 8 delay fade runs once');

    state.fillVerbRunning = false;
    graph.resetFillReverbAudio();

    // 9. Rapid concurrent bakeAllTrackBuffers coalesces superseded versions
    const beforeCoalesce = totalOfflineRenders;
    const p1 = graph.bakeAllTrackBuffers();
    const p2 = graph.bakeAllTrackBuffers();
    await Promise.all([p1, p2]);
    assert.equal(maxConcurrentOffline, 1, 'Re-bakes remain strictly serialized');
    assert.ok(
      totalOfflineRenders - beforeCoalesce < 12,
      `Superseded bakes should be skipped (ran ${totalOfflineRenders - beforeCoalesce} of 12)`,
    );
  } finally {
    if (prevTone === undefined) delete (globalThis as { Tone?: unknown }).Tone;
    else (globalThis as { Tone?: unknown }).Tone = prevTone;
    if (prevOffline === undefined) delete (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext;
    else (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = prevOffline;
  }
});

test('FillsModule guards concurrent double-clicks on Auto Filter and 8-Beat Reverb Build against orphan animation loops', async () => {
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;

  let nextRafId = 1;
  const activeRafs = new Map<number, (ts: number) => void>();

  (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (
    cb: (ts: number) => void,
  ) => {
    const id = nextRafId++;
    activeRafs.set(id, cb);
    return id;
  };
  (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: number) => {
    activeRafs.delete(id);
  };

  try {
    let resolveReady!: (v: boolean) => void;
    let resolveFillVerb!: () => void;
    const state = createInitialAppState();
    const mockAudio = {
      ensureReady: () =>
        new Promise<boolean>((resolve) => {
          resolveReady = resolve;
        }),
      ensureFillReverbReady: () =>
        new Promise<void>((resolve) => {
          resolveFillVerb = resolve;
        }),
      applyFillFilter: () => {},
      setFillFilterCutoff: () => {},
      setFillFilterQ: () => {},
      applyFillReverbProgress: () => {},
      resetFillReverbAudio: () => {},
    } as unknown as AudioGraph;

    const fills = new FillsModule(
      {
        state,
        showToast: () => {},
        notifyParameterChanged: () => {},
      },
      mockAudio,
    );

    // Double-click Auto Filter while ensureReady() is still pending
    const auto1 = fills.toggleFillFilterAuto(4);
    const auto2 = fills.toggleFillFilterAuto(4);
    resolveReady(true);
    await Promise.all([auto1, auto2]);

    assert.equal(activeRafs.size, 1, 'Double-click must schedule at most one Auto Filter animation loop');
    fills.stopFillFilterAuto(true);
    assert.equal(activeRafs.size, 0, 'A single stopFillFilterAuto must cancel the active loop');

    // Double-click 8-Beat Reverb Build while ensureFillReverbReady() is still pending
    const verb1 = fills.startFillReverbBuild();
    const verb2 = fills.startFillReverbBuild();
    resolveFillVerb();
    await Promise.all([verb1, verb2]);

    assert.equal(activeRafs.size, 1, 'Double-click must schedule at most one Reverb Build animation loop');
    fills.resetFillReverb(true);
    assert.equal(activeRafs.size, 0, 'A single resetFillReverb must cancel the active loop');
  } finally {
    if (prevRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    else (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf;
    if (prevCancelRaf === undefined) delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
    else (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = prevCancelRaf;
  }
});
