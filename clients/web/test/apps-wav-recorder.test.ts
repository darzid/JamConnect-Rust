import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  JamSessionBridge,
  type MasterAudioTap,
} from '../apps/shared/jam-session-bridge.ts';
import type { AudioGraphParameters, PatternCodec } from '../apps/shared/types.ts';
import {
  LiveWavRecorder,
  buildRecordingFilename,
  createWebAudioCaptureBackend,
  encodePcmToWav,
  encodePcmToWavBlob,
  formatFileSize,
  formatRecordingDuration,
  sanitizeWavFilename,
  saveWavToDisk,
  showSaveRecordingDialog,
  type PcmCaptureBackend,
  type PcmCaptureChunk,
  type RecordedWavResult,
  type RecorderState,
} from '../apps/shared/wav-recorder.ts';

interface FakeBackendController {
  backend: PcmCaptureBackend;
  startedAt: Array<number | null>;
  stopCount: number;
  cancelCount: number;
  disposed: boolean;
  setChunks(chunks: PcmCaptureChunk[]): void;
}

function createFakeCaptureBackend(sampleRate = 48000): FakeBackendController {
  const startedAt: Array<number | null> = [];
  let queuedChunks: PcmCaptureChunk[] = [
    {
      left: new Float32Array([0.25, -0.25, 0.5, -0.5]),
      right: new Float32Array([-0.25, 0.25, -0.5, 0.5]),
    },
  ];
  const controller: FakeBackendController = {
    startedAt,
    stopCount: 0,
    cancelCount: 0,
    disposed: false,
    setChunks(chunks: PcmCaptureChunk[]) {
      queuedChunks = chunks;
    },
    backend: {
      sampleRate,
      start(startTimeSec: number | null) {
        startedAt.push(startTimeSec);
      },
      async stop() {
        controller.stopCount += 1;
        return queuedChunks;
      },
      cancel() {
        controller.cancelCount += 1;
      },
      dispose() {
        controller.disposed = true;
      },
    },
  };
  return controller;
}

interface FakeButtonElement {
  dataset: Record<string, string>;
  title: string;
  textContent: string;
  attributes: Record<string, string>;
  labelEl: { textContent: string };
  listeners: Map<string, Set<() => void>>;
  addEventListener(type: string, cb: () => void): void;
  removeEventListener(type: string, cb: () => void): void;
  setAttribute(name: string, value: string): void;
  querySelector(selector: string): { textContent: string } | null;
  click(): void;
}

function createFakeRecordButton(): FakeButtonElement {
  const labelEl = { textContent: 'REC' };
  const btn: FakeButtonElement = {
    dataset: { recordState: 'idle' },
    title: '',
    textContent: '',
    attributes: {},
    labelEl,
    listeners: new Map(),
    addEventListener(type: string, cb: () => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      this.listeners.get(type)?.delete(cb);
    },
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    },
    querySelector(selector: string) {
      return selector === '.jc-record-label' ? labelEl : null;
    },
    click() {
      for (const cb of this.listeners.get('click') ?? []) {
        cb();
      }
    },
  };
  return btn;
}

test('encodePcmToWav writes a valid 16-bit stereo RIFF/WAVE buffer with clamping and interleaving', () => {
  const left1 = new Float32Array([0, 1.0, -1.0]);
  const right1 = new Float32Array([0.5, -0.5, 2.5]); // 2.5 clamps to 1.0
  const left2 = new Float32Array([-2.0, Number.NaN]); // -2.0 clamps to -1.0, NaN -> 0
  const right2 = new Float32Array([Number.POSITIVE_INFINITY, -0.25]); // Infinity -> 0

  const wavBuffer = encodePcmToWav([left1, left2], [right1, right2], 48000);
  assert.equal(wavBuffer.byteLength, 44 + 5 * 4);

  const view = new DataView(wavBuffer);
  const ascii = (offset: number, len: number): string =>
    Array.from({ length: len }, (_, i) => String.fromCharCode(view.getUint8(offset + i))).join('');

  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), 36 + 5 * 4);
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(ascii(12, 4), 'fmt ');
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 2); // Stereo
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint32(28, true), 48000 * 4);
  assert.equal(view.getUint16(32, true), 4);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), 'data');
  assert.equal(view.getUint32(40, true), 5 * 4);

  // Frame 0: L=0, R=0.5
  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(46, true), Math.round(0.5 * 0x7fff));
  // Frame 1: L=1.0, R=-0.5
  assert.equal(view.getInt16(48, true), 0x7fff);
  assert.equal(view.getInt16(50, true), Math.round(-0.5 * 0x8000));
  // Frame 2: L=-1.0, R=clamped 1.0
  assert.equal(view.getInt16(52, true), -0x8000);
  assert.equal(view.getInt16(54, true), 0x7fff);
  // Frame 3: L=clamped -1.0, R=sanitized 0
  assert.equal(view.getInt16(56, true), -0x8000);
  assert.equal(view.getInt16(58, true), 0);
  // Frame 4: L=sanitized 0, R=-0.25
  assert.equal(view.getInt16(60, true), 0);
  assert.equal(view.getInt16(62, true), Math.round(-0.25 * 0x8000));

  const blob = encodePcmToWavBlob([left1], [right1], 44100);
  assert.equal(blob.type, 'audio/wav');
  assert.equal(blob.size, 44 + 3 * 4);
});

test('buildRecordingFilename and formatRecordingDuration produce clean deterministic strings', () => {
  const fixedDate = new Date(2026, 11, 31, 9, 5, 7);
  assert.equal(buildRecordingFilename('Jam303', 124.4, fixedDate), 'jam303-124bpm-20261231-090507.wav');
  assert.equal(
    buildRecordingFilename('Jam BREAKZ!', 136, fixedDate),
    'jam-breakz-136bpm-20261231-090507.wav',
  );
  assert.equal(buildRecordingFilename('!!!', Number.NaN, fixedDate), 'jamconnect-120bpm-20261231-090507.wav');

  assert.equal(formatRecordingDuration(0), '00:00');
  assert.equal(formatRecordingDuration(-5), '00:00');
  assert.equal(formatRecordingDuration(Number.NaN), '00:00');
  assert.equal(formatRecordingDuration(59.9), '00:59');
  assert.equal(formatRecordingDuration(65), '01:05');
  assert.equal(formatRecordingDuration(754), '12:34');
});

test('LiveWavRecorder arm-before-play starts immediately when Play starts and saves WAV on Stop', async () => {
  let playing = false;
  let audioTimeSec = 1.0;
  let ensureAudioCalls = 0;
  const fakeBackend = createFakeCaptureBackend(48000);
  const downloads: Array<{ blob: Blob; filename: string }> = [];
  const savedResults: RecordedWavResult[] = [];
  const states: RecorderState[] = [];

  const fakeCtx = { currentTime: 1.0, sampleRate: 48000 } as unknown as AudioContext;
  const fakeNode = {} as unknown as AudioNode;

  const recorder = new LiveWavRecorder({
    appName: 'jam303',
    ensureAudioReady: async () => {
      ensureAudioCalls += 1;
    },
    getAudioSource: () => ({ ctx: fakeCtx, sourceNode: fakeNode }),
    isPlaying: () => playing,
    getBpm: () => 124,
    getCurrentAudioTimeSec: () => audioTimeSec,
    createCaptureBackend: async () => fakeBackend.backend,
    downloadWav: (blob, filename) => downloads.push({ blob, filename }),
    onSaved: (res) => savedResults.push(res),
  });

  const btn = createFakeRecordButton();
  recorder.bindButton(btn as unknown as HTMLButtonElement);
  recorder.subscribe((s) => states.push(s));

  assert.equal(recorder.state, 'idle');
  assert.equal(btn.labelEl.textContent, 'REC');
  assert.equal(btn.dataset.recordState, 'idle');

  // 1. Arm while stopped -> 'armed'
  await recorder.toggle();
  await recorder.ensureReady();
  assert.equal(recorder.state, 'armed');
  assert.equal(ensureAudioCalls, 1);
  assert.equal(btn.dataset.recordState, 'armed');
  assert.equal(btn.labelEl.textContent, 'ARMED');
  assert.equal(btn.attributes['aria-pressed'], 'true');

  // 2. Disarm before Play -> back to 'idle'
  await recorder.toggle();
  assert.equal(recorder.state, 'idle');
  assert.equal(btn.labelEl.textContent, 'REC');
  assert.equal(downloads.length, 0);

  // 3. Re-arm, then start Play
  await recorder.toggle();
  assert.equal(recorder.state, 'armed');

  playing = true;
  audioTimeSec = 2.0;
  recorder.onTransportPlayingChanged(true);
  recorder.onStepScheduled(0, 2.1); // scheduled Play step 0 at 2.1s

  assert.equal(recorder.state, 'recording');
  assert.deepEqual(fakeBackend.startedAt, [2.1]);
  assert.equal(btn.dataset.recordState, 'recording');
  assert.equal(btn.labelEl.textContent, '00:00');

  // 4. Stop transport -> saves WAV and returns to 'idle'
  playing = false;
  audioTimeSec = 5.1;
  recorder.onTransportPlayingChanged(false);
  // Let async stopAndSave finish
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(recorder.state, 'idle');
  assert.equal(fakeBackend.stopCount, 1);
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].filename, /^jam303-124bpm-\d{8}-\d{6}\.wav$/);
  assert.equal(downloads[0].blob.type, 'audio/wav');
  assert.equal(savedResults.length, 1);
  assert.equal(savedResults[0].frameCount, 4);
  assert.equal(savedResults[0].sampleRate, 48000);
  assert.equal(btn.dataset.recordState, 'idle');
  assert.equal(btn.labelEl.textContent, 'REC');

  recorder.dispose();
  assert.equal(fakeBackend.disposed, true);
  assert.ok(states.includes('armed') && states.includes('recording'));
});

test('LiveWavRecorder pressed while playing waits for next Step 1, starts sample-accurately, and stops via Record button', async () => {
  const playing = true;
  let audioTimeSec = 1.5;
  const fakeBackend = createFakeCaptureBackend(44100);
  const downloads: Array<{ blob: Blob; filename: string }> = [];
  const pendingUiCallbacks: Array<{ atSec: number; cb: () => void; cancelled: boolean }> = [];

  const fakeCtx = { currentTime: 1.5, sampleRate: 44100 } as unknown as AudioContext;
  const fakeNode = {} as unknown as AudioNode;

  const recorder = new LiveWavRecorder({
    appName: 'jam909',
    ensureAudioReady: () => {},
    getAudioSource: () => ({ ctx: fakeCtx, sourceNode: fakeNode }),
    isPlaying: () => playing,
    getBpm: () => 130,
    getCurrentAudioTimeSec: () => audioTimeSec,
    scheduleUiAt: (atSec, cb) => {
      const entry = { atSec, cb, cancelled: false };
      pendingUiCallbacks.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    createCaptureBackend: async () => fakeBackend.backend,
    downloadWav: (blob, filename) => downloads.push({ blob, filename }),
  });

  const btn = createFakeRecordButton();
  recorder.bindButton(btn as unknown as HTMLButtonElement);

  // Already playing at Step 4 (step 0 was way back at 1.0s)
  recorder.onStepScheduled(0, 1.0);
  recorder.onStepScheduled(4, 1.5);

  // Press Record while playing -> enters 'waiting' (BAR 1)
  await recorder.toggle();
  await recorder.ensureReady();
  assert.equal(recorder.state, 'waiting');
  assert.equal(btn.dataset.recordState, 'waiting');
  assert.equal(btn.labelEl.textContent, 'BAR 1');
  assert.equal(fakeBackend.startedAt.length, 0);

  // Steps 5..15 do NOT start recording
  for (let step = 5; step < 16; step += 1) {
    recorder.onStepScheduled(step, 1.5 + (step - 4) * 0.1);
  }
  assert.equal(recorder.state, 'waiting');
  assert.equal(fakeBackend.startedAt.length, 0);

  // Next bar Step 1 (`stepIdx === 0`) scheduled in lookahead at 3.0s while current audio time is 2.9s
  audioTimeSec = 2.9;
  recorder.onStepScheduled(0, 3.0);
  assert.deepEqual(fakeBackend.startedAt, [3.0]);
  // Visual state stays 'waiting' until audio time reaches 3.0s
  assert.equal(recorder.state, 'waiting');
  assert.equal(pendingUiCallbacks.length, 1);
  assert.equal(pendingUiCallbacks[0].atSec, 3.0);

  // Audio time reaches 3.0s and UI draw fires -> flips to 'recording'
  audioTimeSec = 3.0;
  pendingUiCallbacks[0].cb();
  assert.equal(recorder.state, 'recording');
  assert.equal(btn.dataset.recordState, 'recording');

  // Press Record button again while still playing -> saves WAV, playback keeps going
  audioTimeSec = 7.0;
  await recorder.toggle();
  assert.equal(recorder.state, 'idle');
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].filename, /^jam909-130bpm-/);

  recorder.dispose();
});

test('LiveWavRecorder catches an already-scheduled upcoming Step 1 in lookahead window and supports cancel before Step 1', async () => {
  let playing = true;
  let audioTimeSec = 1.94;
  const fakeBackend = createFakeCaptureBackend(48000);
  const downloads: Array<{ blob: Blob; filename: string }> = [];
  const pendingUi: Array<{ atSec: number; cb: () => void; cancelled: boolean }> = [];

  const fakeCtx = { currentTime: 1.94, sampleRate: 48000 } as unknown as AudioContext;
  const fakeNode = {} as unknown as AudioNode;

  const recorder = new LiveWavRecorder({
    appName: 'jam-fm',
    ensureAudioReady: () => {},
    getAudioSource: () => ({ ctx: fakeCtx, sourceNode: fakeNode }),
    isPlaying: () => playing,
    getBpm: () => 120,
    getCurrentAudioTimeSec: () => audioTimeSec,
    scheduleUiAt: (atSec, cb) => {
      const entry = { atSec, cb, cancelled: false };
      pendingUi.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    createCaptureBackend: async () => fakeBackend.backend,
    downloadWav: (blob, filename) => downloads.push({ blob, filename }),
  });

  await recorder.ensureReady();

  // Lookahead already scheduled upcoming Step 0 at 2.00s (60ms ahead of 1.94s)
  recorder.onStepScheduled(0, 2.0);

  // User clicks Record at 1.94s -> immediately latches onto 2.00s!
  await recorder.toggle();
  assert.equal(recorder.state, 'waiting');
  assert.deepEqual(fakeBackend.startedAt, [2.0]);

  // User cancels before 2.00s arrives -> cancels cleanly, no WAV downloaded
  audioTimeSec = 1.96;
  await recorder.toggle();
  assert.equal(recorder.state, 'idle');
  assert.equal(fakeBackend.cancelCount, 1);
  assert.equal(pendingUi[0].cancelled, true);
  assert.equal(downloads.length, 0);

  // Now test background-tab throttled rAF: scheduled at 4.00s, UI callback never fires,
  // audio time advances past 4.00s to 5.50s, then user hits Stop -> STILL saves WAV!
  audioTimeSec = 3.92;
  recorder.onStepScheduled(0, 4.0);
  await recorder.toggle();
  assert.deepEqual(fakeBackend.startedAt, [2.0, 4.0]);

  audioTimeSec = 5.5;
  playing = false;
  recorder.onTransportPlayingChanged(false);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(recorder.state, 'idle');
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].filename, /^jam-fm-120bpm-/);

  recorder.dispose();
});

test('createWebAudioCaptureBackend ScriptProcessorNode fallback slices startTimeSec accurately and routes via silent gain', async () => {
  interface FakeGainNode {
    gain: { value: number };
    connectedTo: unknown[];
    disconnected: boolean;
    connect(dest: unknown): void;
    disconnect(): void;
  }
  interface FakeScriptProcessorNode {
    onaudioprocess: ((ev: AudioProcessingEvent) => void) | null;
    connectedTo: unknown[];
    disconnected: boolean;
    connect(dest: unknown): void;
    disconnect(): void;
  }

  let currentTime = 0.0;
  let capturedGainNode: FakeGainNode | null = null;
  let capturedProcessor: FakeScriptProcessorNode | null = null;
  const sourceConnections: unknown[] = [];
  const sourceDisconnections: unknown[] = [];

  const fakeDestination = { id: 'destination' };
  const fakeCtx = {
    get currentTime() {
      return currentTime;
    },
    sampleRate: 1000, // 1 sample per ms for simple exact math
    destination: fakeDestination,
    createGain(): FakeGainNode {
      const node: FakeGainNode = {
        gain: { value: 1 },
        connectedTo: [],
        disconnected: false,
        connect(dest: unknown) {
          node.connectedTo.push(dest);
        },
        disconnect() {
          node.disconnected = true;
        },
      };
      capturedGainNode = node;
      return node;
    },
    createScriptProcessor(): FakeScriptProcessorNode {
      const node: FakeScriptProcessorNode = {
        onaudioprocess: null,
        connectedTo: [],
        disconnected: false,
        connect(dest: unknown) {
          node.connectedTo.push(dest);
        },
        disconnect() {
          node.disconnected = true;
        },
      };
      capturedProcessor = node;
      return node;
    },
  } as unknown as AudioContext;

  const fakeSource = {
    connect(dest: unknown) {
      sourceConnections.push(dest);
    },
    disconnect(dest: unknown) {
      sourceDisconnections.push(dest);
    },
  } as unknown as AudioNode;

  const backend = await createWebAudioCaptureBackend(fakeCtx, fakeSource);
  assert.ok(capturedGainNode);
  assert.ok(capturedProcessor);
  const gainNode: FakeGainNode = capturedGainNode;
  const processorNode: FakeScriptProcessorNode = capturedProcessor;
  assert.equal(gainNode.gain.value, 0, 'capture sink must stay silent');
  assert.equal(sourceConnections[0], processorNode);
  assert.equal(processorNode.connectedTo[0], gainNode);
  assert.equal(gainNode.connectedTo[0], fakeDestination);

  // Schedule start at 0.006s (sample index 6 of a 10-sample block covering 0.000..0.010s)
  backend.start(0.006);

  const emitBlock = (endTimeSec: number, leftVals: number[], rightVals: number[]) => {
    currentTime = endTimeSec;
    const left = Float32Array.from(leftVals);
    const right = Float32Array.from(rightVals);
    processorNode.onaudioprocess?.({
      inputBuffer: {
        numberOfChannels: 2,
        getChannelData(ch: number) {
          return ch === 0 ? left : right;
        },
      },
    } as unknown as AudioProcessingEvent);
  };

  // Block 1 ends before startTimeSec (0.005 <= 0.006) -> ignored
  emitBlock(0.005, [1, 1, 1, 1, 1], [1, 1, 1, 1, 1]);
  // Block 2 covers 0.000..0.010s -> slices from index 6..9 (4 samples)
  emitBlock(
    0.01,
    [0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
    [-0.0, -0.1, -0.2, -0.3, -0.4, -0.5, -0.6, -0.7, -0.8, -0.9],
  );
  // Block 3 covers full next block
  emitBlock(0.014, [0.25, 0.5, 0.75, 1.0], [-0.25, -0.5, -0.75, -1.0]);

  const chunks = await backend.stop();
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].left.length, 4);
  assert.ok(Math.abs(chunks[0].left[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(chunks[0].right[0] - -0.6) < 1e-6);
  assert.equal(chunks[1].left.length, 4);
  assert.ok(Math.abs(chunks[1].left[3] - 1.0) < 1e-6);

  backend.dispose();
  assert.equal(sourceDisconnections[0], processorNode);
  assert.equal(processorNode.disconnected, true);
  assert.equal(gainNode.disconnected, true);
});

test('JamSessionBridge integrates LiveWavRecorder for both armed-before-play and bar-quantized recording', async () => {
  let perfMs = 0;
  let audioNowSec = 1.0;
  const fakeBackend = createFakeCaptureBackend(48000);
  const downloads: Array<{ blob: Blob; filename: string }> = [];
  const saved: RecordedWavResult[] = [];

  const fakeCtx = {
    get currentTime() {
      return audioNowSec;
    },
    sampleRate: 48000,
  } as unknown as AudioContext;
  const fakeTap: MasterAudioTap = {
    getAudioContext: () => fakeCtx,
    getAudioStream: () => null,
    getMixerSourceNode: () => ({} as unknown as AudioNode),
    setLocalSpeakerMuted: () => {},
    isLocalSpeakerMuted: () => false,
    dispose: () => {},
  };

  const emptyParams: AudioGraphParameters = {};
  const noopCodec: PatternCodec = {
    schemaVersion: 'test.v1',
    encode: () => new Uint8Array(0),
    decode: () => null,
  };
  const btn = createFakeRecordButton();

  const bridge = new JamSessionBridge({
    appType: 'jam-bass',
    defaultDisplayName: 'JamBASS',
    defaultBpm: 120,
    jamTabContainer: null,
    recordButton: btn as unknown as HTMLButtonElement,
    params: emptyParams,
    patternCodec: noopCodec,
    getAudioNowSec: () => audioNowSec,
    getNowPerfMs: () => perfMs,
    createCaptureBackend: async () => fakeBackend.backend,
    downloadWav: (blob, filename) => downloads.push({ blob, filename }),
    onRecordingSaved: (r) => saved.push(r),
    callbacks: {
      ensureAudioReady: () => {},
      getMasterAudioTap: () => fakeTap,
      getSwingPct: () => 0,
      onStep: () => {},
      onBpmChanged: () => {},
      onPlayingChanged: () => {},
      getCurrentPatternState: () => ({ patterns: {}, swingPct: 0 }),
      applyRemotePatternState: () => {},
      applyRemoteParameter: () => {},
    },
  });

  // --- Workflow 1: Arm before Play ---
  btn.click();
  assert.equal(bridge.recorder.state, 'armed');
  assert.equal(btn.labelEl.textContent, 'ARMED');

  await bridge.play();
  assert.equal(bridge.recorder.state, 'recording');
  assert.equal(fakeBackend.startedAt.length, 1);

  bridge.stop();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bridge.recorder.state, 'idle');
  assert.equal(downloads.length, 1);
  assert.equal(saved.length, 1);
  assert.match(downloads[0].filename, /^jam-bass-120bpm-/);

  // --- Workflow 2: Press Record while playing -> starts on next bar (Step 1) ---
  perfMs = 0;
  audioNowSec = 10.0;
  await bridge.play();
  // Advance to beat 1.0 (Step 4) at 120 BPM (500 ms)
  perfMs = 500;
  audioNowSec = 10.5;
  bridge.scheduler.tick();

  // Click Record mid-bar -> enters 'waiting'
  btn.click();
  assert.equal(bridge.recorder.state, 'waiting');
  assert.equal(btn.labelEl.textContent, 'BAR 1');
  assert.equal(fakeBackend.startedAt.length, 1); // Not started yet

  // Advance to beat 3.0 (Step 12) -> still waiting
  perfMs = 1500;
  audioNowSec = 11.5;
  bridge.scheduler.tick();
  assert.equal(bridge.recorder.state, 'waiting');
  assert.equal(fakeBackend.startedAt.length, 1);

  // Advance to beat 4.0 (next bar Step 1 / sixteenth 16) -> starts capture!
  perfMs = 2000;
  audioNowSec = 12.0;
  bridge.scheduler.tick();
  assert.equal(fakeBackend.startedAt.length, 2);
  assert.equal(bridge.recorder.state, 'recording');

  // Stop recording via Record button while playback keeps running
  btn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bridge.recorder.state, 'idle');
  assert.equal(bridge.isPlaying, true);
  assert.equal(downloads.length, 2);

  bridge.stop();
  bridge.dispose();
  assert.equal(fakeBackend.disposed, true);
});

test('sanitizeWavFilename and formatFileSize format and sanitize values safely', () => {
  assert.equal(sanitizeWavFilename('my-acid-jam', 'fallback.wav'), 'my-acid-jam.wav');
  assert.equal(sanitizeWavFilename('acid.WAV', 'fallback.wav'), 'acid.WAV');
  assert.equal(sanitizeWavFilename(' ../evil:name*? ', 'fallback.wav'), 'evilname.wav');
  assert.equal(sanitizeWavFilename('   ', 'jam303-124bpm.wav'), 'jam303-124bpm.wav');

  assert.equal(formatFileSize(0), '0 B');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(1024 * 420), '420 KB');
  assert.equal(formatFileSize(1024 * 1024 * 2.5), '2.5 MB');
});

test('saveWavToDisk uses File System Access showSaveFilePicker when available and handles cancel/fallback', async () => {
  const wavBlob = encodePcmToWavBlob([new Float32Array([0.5])], [new Float32Array([-0.5])], 48000);

  // 1. Native picker writes blob cleanly
  const writtenBlobs: Blob[] = [];
  let closed = false;
  let capturedSuggestedName = '';
  const pickerWin = {
    async showSaveFilePicker(opts: { suggestedName?: string }) {
      capturedSuggestedName = opts.suggestedName ?? '';
      return {
        async createWritable() {
          return {
            async write(data: Blob) {
              writtenBlobs.push(data);
            },
            async close() {
              closed = true;
            },
          };
        },
      };
    },
  } as unknown as Window;

  const pickerOutcome = await saveWavToDisk(wavBlob, 'my-live-take', { win: pickerWin });
  assert.equal(pickerOutcome, 'picker');
  assert.equal(capturedSuggestedName, 'my-live-take.wav');
  assert.equal(writtenBlobs.length, 1);
  assert.equal(closed, true);

  // 2. User cancels OS picker -> returns 'cancelled' without fallback download
  let anchorClicks = 0;
  const fakeDoc = {
    body: {
      appendChild() {},
    },
    createElement() {
      return {
        href: '',
        download: '',
        style: {},
        click() {
          anchorClicks += 1;
        },
        remove() {},
      };
    },
  } as unknown as Document;

  const cancelWin = {
    async showSaveFilePicker() {
      const err = new Error('User cancelled');
      err.name = 'AbortError';
      throw err;
    },
  } as unknown as Window;

  const cancelOutcome = await saveWavToDisk(wavBlob, 'take.wav', { win: cancelWin, doc: fakeDoc });
  assert.equal(cancelOutcome, 'cancelled');
  assert.equal(anchorClicks, 0);

  // 3. No showSaveFilePicker (e.g. Edge Android / Firefox / Safari) -> triggers <a download> synchronously
  const noPickerWin = {} as unknown as Window;
  const fallbackOutcome = await saveWavToDisk(wavBlob, 'mobile-take', {
    win: noPickerWin,
    doc: fakeDoc,
  });
  assert.equal(fallbackOutcome, 'download');
  assert.equal(anchorClicks, 1);
});

test('showSaveRecordingDialog renders preview, editable filename, Save to Disk action, and cleans up on close', async () => {
  interface MiniNode {
    tag: string;
    className: string;
    textContent: string;
    value: string;
    type: string;
    src: string;
    controls: boolean;
    dataset: Record<string, string>;
    attributes: Record<string, string>;
    children: MiniNode[];
    removed: boolean;
    paused: boolean;
    listeners: Map<string, Set<(ev?: unknown) => void>>;
    appendChild(child: MiniNode): MiniNode;
    remove(): void;
    pause(): void;
    setAttribute(k: string, v: string): void;
    addEventListener(type: string, cb: (ev?: unknown) => void): void;
    dispatch(type: string, ev?: unknown): void;
  }

  const makeNode = (tag: string): MiniNode => {
    const node: MiniNode = {
      tag,
      className: '',
      textContent: '',
      value: '',
      type: '',
      src: '',
      controls: false,
      dataset: {},
      attributes: {},
      children: [],
      removed: false,
      paused: false,
      listeners: new Map(),
      appendChild(child: MiniNode) {
        node.children.push(child);
        return child;
      },
      remove() {
        node.removed = true;
      },
      pause() {
        node.paused = true;
      },
      setAttribute(k: string, v: string) {
        node.attributes[k] = v;
      },
      addEventListener(type: string, cb: (ev?: unknown) => void) {
        let set = node.listeners.get(type);
        if (!set) {
          set = new Set();
          node.listeners.set(type, set);
        }
        set.add(cb);
      },
      dispatch(type: string, ev?: unknown) {
        for (const cb of node.listeners.get(type) ?? []) {
          cb(ev);
        }
      },
    };
    return node;
  };

  const body = makeNode('body');
  const created: MiniNode[] = [];
  const docListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const fakeDoc = {
    body,
    createElement(tag: string) {
      const n = makeNode(tag);
      created.push(n);
      return n;
    },
    addEventListener(type: string, cb: (ev?: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (ev?: unknown) => void) {
      docListeners.get(type)?.delete(cb);
    },
  } as unknown as Document;

  const wavBlob = encodePcmToWavBlob([new Float32Array(4800)], [new Float32Array(4800)], 48000);
  const result: RecordedWavResult = {
    blob: wavBlob,
    filename: 'jam303-124bpm-20261231-233417.wav',
    durationSec: 0.1,
    sampleRate: 48000,
    frameCount: 4800,
  };

  const savedCalls: Array<{ blob: Blob; filename: string }> = [];
  let closedCallbackFired = false;

  const handle = showSaveRecordingDialog(result, {
    doc: fakeDoc,
    onSave: async (blob, filename) => {
      savedCalls.push({ blob, filename });
      return 'download' as const;
    },
    onClose: () => {
      closedCallbackFired = true;
    },
  });

  assert.equal(body.children.length, 1);
  const audioEl = created.find((n) => n.tag === 'audio');
  assert.ok(audioEl && audioEl.controls === true, 'dialog should render <audio controls> preview');

  const inputEl = created.find((n) => n.tag === 'input');
  assert.ok(inputEl);
  assert.equal(inputEl.value, result.filename);
  inputEl.value = 'acid-live-take';

  const saveBtn = created.find((n) => n.dataset.jcSaveAction === 'save');
  const discardBtn = created.find((n) => n.dataset.jcSaveAction === 'discard');
  const statusEl = created.find((n) => n.className === 'jc-save-modal-status');
  assert.ok(saveBtn && discardBtn && statusEl);

  saveBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].filename, 'acid-live-take.wav');
  assert.equal(inputEl.value, 'acid-live-take.wav');
  assert.match(statusEl.textContent, /Saved acid-live-take\.wav/);
  assert.equal(discardBtn.textContent, 'Done');

  handle.close();
  assert.equal(body.children[0].removed, true);
  assert.equal(audioEl.paused, true);
  assert.equal(closedCallbackFired, true);
});

test('createWebAudioCaptureBackend uses Tone.getContext() AudioWorklet helpers under Tone.js 15', async () => {
  const globalObj = globalThis as unknown as { Tone?: unknown };
  const prevTone = globalObj.Tone;

  const addedModules: string[] = [];
  const createdWorklets: Array<{ name: string; options?: AudioWorkletNodeOptions }> = [];
  const postedMessages: unknown[] = [];

  const fakeWorkletNode = {
    port: {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      postMessage(msg: unknown) {
        postedMessages.push(msg);
        const typed = msg as { type?: string };
        if (typed.type === 'stop') {
          fakeWorkletNode.port.onmessage?.({
            data: {
              type: 'chunk',
              left: new Float32Array([0.4, -0.4]),
              right: new Float32Array([-0.4, 0.4]),
            },
          } as MessageEvent);
          fakeWorkletNode.port.onmessage?.({ data: { type: 'stopped' } } as MessageEvent);
        }
      },
    },
    connect() {},
    disconnect() {},
  };

  const fakeRawCtx = {
    sampleRate: 48000,
    destination: { id: 'dest' },
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    },
  } as unknown as AudioContext;

  const fakeSource = {
    connect() {},
    disconnect() {},
  } as unknown as AudioNode;

  globalObj.Tone = {
    getContext() {
      return {
        rawContext: fakeRawCtx,
        async addAudioWorkletModule(url: string) {
          addedModules.push(url);
        },
        createAudioWorkletNode(name: string, options?: AudioWorkletNodeOptions) {
          createdWorklets.push({ name, options });
          return fakeWorkletNode;
        },
      };
    },
  };

  try {
    const backend = await createWebAudioCaptureBackend(fakeRawCtx, fakeSource);
    assert.equal(addedModules.length, 1);
    assert.equal(createdWorklets.length, 1);
    assert.equal(createdWorklets[0].name, 'jamconnect-wav-recorder-processor');

    backend.start(1.5);
    const chunks = await backend.stop();
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].left.length, 2);
    assert.deepEqual(postedMessages[0], { type: 'start', startTimeSec: 1.5 });

    backend.dispose();
  } finally {
    globalObj.Tone = prevTone;
  }
});

test('all five JamConnect demo apps link compact stacked PLAY/REC buttons cleanly in markup and wiring', () => {
  const jamConnectApps = [
    { name: 'jam303', path: '../apps/jam303/index.html', id: 'record-btn', playId: 'play-btn' },
    { name: 'jam909', path: '../apps/jam909/index.html', id: 'record-btn', playId: 'play-btn' },
    { name: 'jamFM', path: '../apps/jamFM/index.html', id: 'record-btn', playId: 'play-btn' },
    { name: 'jamBREAKZ', path: '../apps/jamBREAKZ/index.html', id: 'btn-record', playId: 'btn-play' },
    { name: 'jamBASS', path: '../apps/jamBASS/index.html', id: 'btn-record', playId: 'btn-play' },
  ];

  for (const app of jamConnectApps) {
    const html = readFileSync(fileURLToPath(new URL(app.path, import.meta.url)), 'utf8');
    assert.ok(html.includes(`id="${app.id}"`), `${app.name} should declare #${app.id}`);
    assert.ok(html.includes('jc-record-btn'), `${app.name} should apply shared jc-record-btn class`);
    assert.ok(html.includes('jc-record-dot'), `${app.name} should include shared jc-record-dot`);
    assert.ok(html.includes('jc-record-label'), `${app.name} should include shared jc-record-label`);

    // Verify PLAY and REC are stacked in a vertical flex-col column (REC directly under PLAY)
    const playIdx = html.indexOf(`id="${app.playId}"`);
    const recIdx = html.indexOf(`id="${app.id}"`);
    assert.ok(playIdx > 0 && recIdx > playIdx, `${app.name} should place REC after PLAY`);
    const precedingChunk = html.slice(Math.max(0, playIdx - 160), playIdx);
    assert.ok(
      precedingChunk.includes('flex-col'),
      `${app.name} should stack PLAY and REC inside a flex-col container`,
    );
  }

  const breakzApp = readFileSync(
    fileURLToPath(new URL('../apps/jamBREAKZ/App.ts', import.meta.url)),
    'utf8',
  );
  assert.ok(breakzApp.includes("recordButtonId: 'btn-record'"));

  const bassApp = readFileSync(
    fileURLToPath(new URL('../apps/jamBASS/jambass-app.ts', import.meta.url)),
    'utf8',
  );
  assert.ok(bassApp.includes("recordButtonId: 'btn-record'"));
});
