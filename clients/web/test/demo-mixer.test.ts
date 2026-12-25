import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as demoMixer from '../demo/mixer.mjs';
import {
  AudioMixerEngine,
  MAX_CHANNEL_DELAY_MS,
  MIN_CHANNEL_DELAY_MS,
  PEAK_HOLD_MS,
  clampChannelDelayMs,
  formatDelayMs,
  VU_SEGMENT_COUNT,
  computeRmsAndPeak,
  faderToGain,
  formatDb,
  gainToDb,
  levelToVuNorm,
  vuSegmentState,
} from '../demo/mixer.mjs';
import { DemoSynthEngine } from '../demo/synth.mjs';
import {
  AudioMixerEngine as IndexAudioMixerEngine,
  MAX_CHANNEL_DELAY_MS as INDEX_MAX_CHANNEL_DELAY_MS,
  MIN_CHANNEL_DELAY_MS as INDEX_MIN_CHANNEL_DELAY_MS,
  clampChannelDelayMs as indexClampChannelDelayMs,
  formatDelayMs as indexFormatDelayMs,
} from '../src/index.ts';
import * as sdkMixer from '../src/mixer.ts';

function makeAudioParam(initial = 0) {
  const param = {
    value: initial,
    targets: [] as Array<{ v: number; t: number }>,
    setValueAtTime(v: number) {
      this.value = v;
    },
    linearRampToValueAtTime(v: number) {
      this.value = v;
    },
    exponentialRampToValueAtTime(v: number) {
      this.value = v;
    },
    setTargetAtTime(v: number, t: number) {
      this.value = v;
      this.targets.push({ v, t });
    },
  };
  return param;
}

function makeAudioEnv() {
  const createdElements: Array<Record<string, unknown>> = [];
  const sinksContainerChildren: unknown[] = [];

  const mockDocument = {
    body: {
      children: [] as unknown[],
      appendChild(node: unknown) {
        this.children.push(node);
        return node;
      },
    },
    createElement(tag: string) {
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        muted: false,
        autoplay: false,
        playsInline: false,
        srcObject: null,
        hidden: false,
        paused: false,
        removed: false,
        children: sinksContainerChildren,
        setAttribute() {},
        appendChild(child: unknown) {
          sinksContainerChildren.push(child);
          return child;
        },
        play() {
          return Promise.resolve();
        },
        pause() {
          el.paused = true;
        },
        remove() {
          el.removed = true;
        },
      };
      createdElements.push(el);
      return el;
    },
  };

  const gains: Array<{ gain: ReturnType<typeof makeAudioParam>; outgoing: unknown[] }> = [];
  const delays: Array<{ maxDelayTime: number; delayTime: ReturnType<typeof makeAudioParam>; outgoing: unknown[]; disconnected: boolean }> = [];
  const analysers: Array<{
    fftSize: number;
    frequencyBinCount: number;
    nextSamples: Float32Array;
    nextSpectrum: Uint8Array;
    outgoing: unknown[];
    connect(dest: unknown): void;
    disconnect(): void;
    getFloatTimeDomainData(out: Float32Array): void;
    getByteFrequencyData(out: Uint8Array): void;
  }> = [];

  const mockCtx = {
    currentTime: 0.5,
    state: 'running',
    destination: { kind: 'destination' },
    createGain() {
      const node = {
        gain: makeAudioParam(1),
        outgoing: [] as unknown[],
        connect(dest: unknown) {
          this.outgoing.push(dest);
          return dest;
        },
        disconnect(target?: unknown) {
          if (target) {
            this.outgoing = this.outgoing.filter((d) => d !== target);
          } else {
            this.outgoing = [];
          }
        },
      };
      gains.push(node);
      return node;
    },
    createDelay(maxDelayTime = 1) {
      const node = {
        maxDelayTime,
        delayTime: makeAudioParam(0),
        outgoing: [] as unknown[],
        disconnected: false,
        connect(dest: unknown) {
          this.outgoing.push(dest);
          return dest;
        },
        disconnect() {
          this.disconnected = true;
          this.outgoing = [];
        },
      };
      delays.push(node);
      return node;
    },
    createAnalyser() {
      const node = {
        fftSize: 256,
        frequencyBinCount: 128,
        nextSamples: new Float32Array(256),
        nextSpectrum: new Uint8Array(128),
        outgoing: [] as unknown[],
        connect(dest: unknown) {
          this.outgoing.push(dest);
          return dest;
        },
        disconnect() {
          this.outgoing = [];
        },
        getFloatTimeDomainData(out: Float32Array) {
          out.set(this.nextSamples.subarray(0, out.length));
        },
        getByteFrequencyData(out: Uint8Array) {
          out.set(this.nextSpectrum.subarray(0, out.length));
        },
      };
      analysers.push(node);
      return node;
    },
    createMediaStreamSource(stream: unknown) {
      return {
        stream,
        outgoing: [] as unknown[],
        connect(dest: unknown) {
          this.outgoing.push(dest);
          return dest;
        },
        disconnect() {
          this.outgoing = [];
        },
      };
    },
    createMediaStreamDestination() {
      return {
        stream: { id: 'synth-stream', getAudioTracks: () => [{ kind: 'audio' }] },
      };
    },
    createOscillator() {
      return {
        type: 'sawtooth',
        frequency: makeAudioParam(440),
        detune: makeAudioParam(0),
        connect() {},
        start() {},
        stop() {},
      };
    },
    createBiquadFilter() {
      return {
        type: 'lowpass',
        Q: makeAudioParam(1),
        frequency: makeAudioParam(800),
        connect() {},
      };
    },
  };

  return { mockCtx, mockDocument, createdElements, gains, delays, analysers };
}

test('fader math, dB formatting, RMS/peak, and 16-segment VU zones compute accurately', () => {
  assert.equal(faderToGain(0), 0);
  assert.ok(Math.abs(faderToGain(0.75) - 1) < 1e-6);
  assert.ok(Math.abs(faderToGain(1) - 10 ** (6 / 20)) < 1e-4);
  assert.ok(faderToGain(0.5) < faderToGain(0.75));

  assert.equal(gainToDb(0), Number.NEGATIVE_INFINITY);
  assert.ok(Math.abs(gainToDb(1) - 0) < 1e-6);
  assert.equal(formatDb(Number.NEGATIVE_INFINITY), '-∞ dB');
  assert.equal(formatDb(0), '+0.0 dB');
  assert.equal(formatDb(-6.24), '-6.2 dB');

  const { rms, peak } = computeRmsAndPeak(new Float32Array([0.5, -0.5, 0.5, -0.5]));
  assert.ok(Math.abs(rms - 0.5) < 1e-6);
  assert.ok(Math.abs(peak - 0.5) < 1e-6);

  assert.equal(levelToVuNorm(0), 0);
  assert.ok(levelToVuNorm(0.25) > 0.5 && levelToVuNorm(0.25) < 0.8);
  assert.equal(levelToVuNorm(2.0), 1);

  const segments = vuSegmentState(0.5, 0.9, VU_SEGMENT_COUNT) as Array<{
    index: number;
    lit: boolean;
    peakHold: boolean;
    zone: string;
  }>;
  assert.equal(segments.length, 16);
  assert.equal(segments[0].zone, 'green');
  assert.equal(segments[11].zone, 'amber');
  assert.equal(segments[14].zone, 'red');
  assert.equal(segments[15].zone, 'red');
  assert.equal(segments.filter((s) => s.lit).length, 8);
  assert.equal(segments.filter((s) => s.peakHold).length, 1);
  assert.equal(segments.find((s) => s.peakHold)?.index, 14);
});

test('AudioMixerEngine enforces Mute, Solo, Master bus, Chromium sink, and VU peak-hold', () => {
  const { mockCtx, mockDocument, createdElements } = makeAudioEnv();
  const mixer = new AudioMixerEngine({
    audioContext: mockCtx,
    documentRef: mockDocument,
  });

  const stream1 = { id: 'remote-1' };
  const stream2 = { id: 'remote-2' };
  const ch1 = mixer.addRemoteStream(1, stream1, { label: 'Drum909', appType: 'jam909' });
  const ch2 = mixer.addRemoteStream(2, stream2, { label: 'FmSynth', appType: 'jam-fm' });
  assert.ok(ch1 && ch2);

  // Chromium crbug.com/933677 muted <audio> sink attached per remote stream
  const audioSinks = createdElements.filter((el: Record<string, unknown>) => el.tagName === 'AUDIO');
  assert.equal(audioSinks.length, 2);
  assert.equal(audioSinks[0].muted, true);
  assert.equal(audioSinks[0].autoplay, true);
  assert.equal(audioSinks[0].playsInline, true);
  assert.equal(audioSinks[0].srcObject, stream1);

  // Fader adjustment updates linear gain cleanly
  mixer.setChannelFader('peer:1', 0.5);
  assert.ok(Math.abs(ch1.channelGain.gain.value - faderToGain(0.5)) < 1e-6);

  // Solo isolates channel 2 and mutes non-soloed channel 1
  mixer.setChannelSolo('peer:2', true);
  assert.equal(ch1.channelGain.gain.value, 0);
  assert.ok(Math.abs(ch2.channelGain.gain.value - 1) < 1e-6);

  // Mute overrides Solo on channel 2
  mixer.setChannelMute('peer:2', true);
  assert.equal(ch2.channelGain.gain.value, 0);
  mixer.setChannelMute('peer:2', false);
  mixer.setChannelSolo('peer:2', false);
  assert.ok(Math.abs(ch1.channelGain.gain.value - faderToGain(0.5)) < 1e-6);
  assert.ok(Math.abs(ch2.channelGain.gain.value - 1) < 1e-6);

  // Master fader & Mute
  mixer.setMasterFader(1.0);
  assert.ok(Math.abs(mixer.getMasterState().gain - faderToGain(1.0)) < 1e-6);
  mixer.setMasterMute(true);
  assert.equal(mixer.getMasterState().gain, 0);
  mixer.setMasterMute(false);

  // Meter sampling & peak-hold behavior
  ch1.analyser.nextSamples.fill(0.4);
  mixer.masterAnalyser!.nextSamples.fill(0.6);
  const s1 = mixer.sampleMeters(100) as {
    channels: Array<{ id: string; rmsNorm: number; peakHoldNorm: number }>;
    master: { rmsNorm: number; peakHoldNorm: number };
  };
  const s1Ch1 = s1.channels.find((c) => c.id === 'peer:1');
  assert.ok(s1Ch1 && s1Ch1.rmsNorm > 0.6);
  assert.ok(s1.master.rmsNorm > s1Ch1.rmsNorm);

  // Peak hold stays elevated for PEAK_HOLD_MS after signal drops to silence
  ch1.analyser.nextSamples.fill(0);
  mixer.masterAnalyser!.nextSamples.fill(0);
  const held = mixer.sampleMeters(100 + PEAK_HOLD_MS - 100) as {
    channels: Array<{ id: string; rmsNorm: number; peakHoldNorm: number }>;
    master: { rmsNorm: number; peakHoldNorm: number };
  };
  const heldCh1 = held.channels.find((c) => c.id === 'peer:1');
  assert.ok(heldCh1 && heldCh1.peakHoldNorm > 0.6);

  // Removing remote stream pauses and detaches its Chromium <audio> sink
  assert.equal(mixer.removeRemoteStream(1), true);
  assert.equal(audioSinks[0].paused, true);
  assert.equal(audioSinks[0].srcObject, null);
  assert.equal(audioSinks[0].removed, true);

  mixer.destroy();
  assert.equal(mixer.getChannelStates().length, 0);
});

test('DemoSynthEngine keeps outbound streaming and mixer bus alive when local speaker is muted', () => {
  const { mockCtx } = makeAudioEnv();
  const prevAudioCtx = (globalThis as Record<string, unknown>).AudioContext;
  (globalThis as Record<string, unknown>).AudioContext = function MockAudioContext() {
    return mockCtx;
  };

  try {
    const synth = new DemoSynthEngine();
    synth.ensureContext();
    assert.equal(synth.localGain!.gain.value, 1);

    // Muting locally silences local speakers
    synth.setMuted(true);
    assert.equal(synth.localGain!.gain.value, 0);

    // Streaming active lets triggerNote keep synthesizing into streamDestination despite local mute
    synth.setStreamingActive(true);
    const stream = synth.getOutputMediaStream();
    assert.ok(stream);

    const oscCallsBefore = mockCtx.createOscillator;
    let oscCreated = 0;
    mockCtx.createOscillator = () => {
      oscCreated += 1;
      return oscCallsBefore();
    };
    synth.triggerNote('jam303', 48, 110, 0);
    assert.equal(oscCreated, 1, 'notes must still synthesize into WebRTC stream while locally muted');
    assert.equal(synth.localGain!.gain.value, 0, 'local speaker gain stays muted');

    // Routing local synth through Mixer mutes direct localGain so Mixer strip controls volume
    synth.setStreamingActive(false);
    synth.setMuted(false);
    synth.setRoutedThroughMixer(true);
    assert.equal(synth.localGain!.gain.value, 0);
    synth.triggerNote('jam303', 48, 110, 0);
    assert.equal(oscCreated, 2, 'notes still feed local synthBus into AudioMixerEngine');
  } finally {
    if (prevAudioCtx === undefined) {
      delete (globalThis as Record<string, unknown>).AudioContext;
    } else {
      (globalThis as Record<string, unknown>).AudioContext = prevAudioCtx;
    }
  }
});

test('src/mixer.ts and src/index.ts maintain exact API, math, and engine parity with demo/mixer.mjs', () => {
  assert.equal(IndexAudioMixerEngine, sdkMixer.AudioMixerEngine);

  assert.deepEqual(Object.keys(sdkMixer).sort(), Object.keys(demoMixer).sort());

  assert.equal(sdkMixer.VU_SEGMENT_COUNT, demoMixer.VU_SEGMENT_COUNT);
  assert.equal(sdkMixer.PEAK_HOLD_MS, demoMixer.PEAK_HOLD_MS);
  assert.equal(sdkMixer.UNITY_FADER_NORM, demoMixer.UNITY_FADER_NORM);
  assert.equal(sdkMixer.MAX_BOOST_DB, demoMixer.MAX_BOOST_DB);
  assert.equal(sdkMixer.VU_FLOOR_DB, demoMixer.VU_FLOOR_DB);
  assert.equal(sdkMixer.VU_CEIL_DB, demoMixer.VU_CEIL_DB);

  for (const n of [Number.NaN, -1, 0, 0.0001, 0.25, 0.5, 0.75, 0.9, 1, 2]) {
    assert.equal(sdkMixer.faderToGain(n), demoMixer.faderToGain(n));
  }
  for (const g of [Number.NaN, -0.5, 0, 0.0001, 0.25, 0.5, 1, 1.995]) {
    assert.equal(sdkMixer.gainToDb(g), demoMixer.gainToDb(g));
  }
  for (const db of [Number.NEGATIVE_INFINITY, Number.NaN, -80, -72, -12.34, -0.02, 0, 0.02, 5.99]) {
    assert.equal(sdkMixer.formatDb(db), demoMixer.formatDb(db));
  }

  const samples = new Float32Array([0.2, -0.4, 0.8, Number.NaN, 0.1]);
  assert.deepEqual(sdkMixer.computeRmsAndPeak(samples), demoMixer.computeRmsAndPeak(samples));
  assert.deepEqual(sdkMixer.computeRmsAndPeak([]), demoMixer.computeRmsAndPeak([]));

  for (const lvl of [Number.NaN, -1, 0, 0.00001, 0.01, 0.25, 1, 3]) {
    assert.equal(sdkMixer.levelToVuNorm(lvl), demoMixer.levelToVuNorm(lvl));
  }
  assert.deepEqual(sdkMixer.vuSegmentState(0.45, 0.92, 16), demoMixer.vuSegmentState(0.45, 0.92, 16));
  assert.deepEqual(sdkMixer.vuSegmentState(0, 0, 8), demoMixer.vuSegmentState(0, 0, 8));

  // Verify identical engine behavior across both implementations (Mute/Solo/Master/sink/peak-hold/destroy).
  const envDemo = makeAudioEnv();
  const envSdk = makeAudioEnv();
  const engDemo = new demoMixer.AudioMixerEngine({
    audioContext: envDemo.mockCtx,
    documentRef: envDemo.mockDocument,
  });
  const engSdk = new sdkMixer.AudioMixerEngine({
    audioContext: envSdk.mockCtx,
    documentRef: envSdk.mockDocument,
  });

  const s1 = { id: 'r1' } as unknown as MediaStream;
  const s2 = { id: 'r2' } as unknown as MediaStream;
  engDemo.addRemoteStream(1, s1, { label: 'Drum909', appType: 'jam909' });
  engDemo.addRemoteStream(2, s2, { label: 'FmSynth', appType: 'jam-fm' });
  engSdk.addRemoteStream(1, s1, { label: 'Drum909', appType: 'jam909' });
  engSdk.addRemoteStream(2, s2, { label: 'FmSynth', appType: 'jam-fm' });

  engDemo.setChannelFader('peer:1', 0.5);
  engSdk.setChannelFader('peer:1', 0.5);
  engDemo.setChannelSolo('peer:2', true);
  engSdk.setChannelSolo('peer:2', true);
  engDemo.setChannelMute('peer:2', true);
  engSdk.setChannelMute('peer:2', true);
  engDemo.setMasterFader(0.9);
  engSdk.setMasterFader(0.9);

  assert.deepEqual(engSdk.getChannelStates(), engDemo.getChannelStates());
  assert.deepEqual(engSdk.getMasterState(), engDemo.getMasterState());

  const sdkCh1Analyser = engSdk.channels.get('peer:1')!.analyser as unknown as {
    nextSamples: Float32Array;
  };
  const sdkMasterAnalyser = engSdk.masterAnalyser as unknown as {
    nextSamples: Float32Array;
  };
  engDemo.channels.get('peer:1')!.analyser.nextSamples.fill(0.4);
  sdkCh1Analyser.nextSamples.fill(0.4);
  engDemo.masterAnalyser!.nextSamples.fill(0.6);
  sdkMasterAnalyser.nextSamples.fill(0.6);
  assert.deepEqual(engSdk.sampleMeters(100), engDemo.sampleMeters(100));

  engDemo.channels.get('peer:1')!.analyser.nextSamples.fill(0);
  sdkCh1Analyser.nextSamples.fill(0);
  engDemo.masterAnalyser!.nextSamples.fill(0);
  sdkMasterAnalyser.nextSamples.fill(0);
  assert.deepEqual(engSdk.sampleMeters(100 + PEAK_HOLD_MS - 50), engDemo.sampleMeters(100 + PEAK_HOLD_MS - 50));

  assert.equal(engSdk.removeRemoteStream(1), engDemo.removeRemoteStream(1));
  engDemo.destroy();
  engSdk.destroy();
  assert.equal(engSdk.getChannelStates().length, 0);
  assert.equal(engDemo.getChannelStates().length, 0);
});

test('AudioMixerEngine preserves remote channel strips across local appType switches', () => {
  const { mockCtx, mockDocument } = makeAudioEnv();
  const mixer = new sdkMixer.AudioMixerEngine({
    audioContext: mockCtx,
    documentRef: mockDocument,
  });

  const remote1 = { id: 'remote-909' } as unknown as MediaStream;
  const remote2 = { id: 'remote-fm' } as unknown as MediaStream;
  mixer.addRemoteStream(1, remote1, { label: 'Drummer', appType: 'jam909' });
  mixer.addRemoteStream(2, remote2, { label: 'Keys', appType: 'jam-fm' });
  mixer.setChannelFader('peer:1', 0.45);
  mixer.setChannelSolo('peer:2', true);

  const localBus = mockCtx.createGain();
  // Start as jam303 instrument
  mixer.setLocalSource(localBus, { peerId: 0, label: 'Host (You)', appType: 'jam303' });
  assert.equal(mixer.getChannelStates().length, 3);

  // Switch to controller (no local synth bus) -> remote strips remain intact with fader/solo state
  mixer.removeLocalSource();
  let states = mixer.getChannelStates();
  assert.deepEqual(states.map((c) => c.id), ['peer:1', 'peer:2']);
  assert.equal(states[0].faderNorm, 0.45);
  assert.equal(states[1].solo, true);

  // Switch to visualizer -> remote strips intact and master spectrum remains optional & readable
  const bins = mixer.sampleMasterSpectrum();
  assert.ok(bins && bins.length === 128);
  assert.equal(mixer.getChannelStates().length, 2);

  // Switch to jam909 instrument -> local strip re-attaches with updated appType, remotes untouched
  mixer.setLocalSource(localBus, { peerId: 0, label: 'Host (You)', appType: 'jam909' });
  states = mixer.getChannelStates();
  assert.deepEqual(states.map((c) => c.id), ['local', 'peer:1', 'peer:2']);
  assert.equal(states[0].appType, 'jam909');
  assert.equal(states[1].faderNorm, 0.45);
  assert.equal(states[2].solo, true);

  mixer.destroy();
});

test('AudioMixerEngine per-channel DelayNode clamps, wires, updates smoothly, falls back cleanly, and disconnects', () => {
  assert.equal(MIN_CHANNEL_DELAY_MS, 0);
  assert.equal(MAX_CHANNEL_DELAY_MS, 500);
  assert.equal(INDEX_MIN_CHANNEL_DELAY_MS, 0);
  assert.equal(INDEX_MAX_CHANNEL_DELAY_MS, 500);
  assert.equal(sdkMixer.MIN_CHANNEL_DELAY_MS, 0);
  assert.equal(sdkMixer.MAX_CHANNEL_DELAY_MS, 500);

  for (const [input, expected] of [
    [-25, 0],
    [-0, 0],
    [0, 0],
    [12.4, 12],
    [12.6, 13],
    [500, 500],
    [750, 500],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
    [Number.NEGATIVE_INFINITY, 0],
  ] as const) {
    assert.equal(clampChannelDelayMs(input), expected);
    assert.equal(sdkMixer.clampChannelDelayMs(input), expected);
    assert.equal(indexClampChannelDelayMs(input), expected);
    assert.equal(formatDelayMs(input), `${expected} ms`);
    assert.equal(sdkMixer.formatDelayMs(input), `${expected} ms`);
    assert.equal(indexFormatDelayMs(input), `${expected} ms`);
  }

  for (const Engine of [AudioMixerEngine, sdkMixer.AudioMixerEngine]) {
    const env = makeAudioEnv();
    const mixer = new Engine({ audioContext: env.mockCtx, documentRef: env.mockDocument });

    const remoteStream = { id: 'delay-stream' } as unknown as MediaStream;
    const remoteEntry = mixer.addRemoteStream(1, remoteStream, {
      label: 'Guest909',
      appType: 'jam909',
      delayMs: 25.4,
    })!;
    assert.equal(remoteEntry.delayMs, 25);
    assert.equal(remoteEntry.delayNode?.maxDelayTime, 0.5);
    assert.equal(remoteEntry.delayNode?.delayTime.value, 0.025);
    assert.deepEqual(remoteEntry.sourceNode.outgoing, [remoteEntry.delayNode]);
    assert.deepEqual(remoteEntry.delayNode?.outgoing, [remoteEntry.channelGain]);

    const localBus = env.mockCtx.createGain();
    const localEntry = mixer.setLocalSource(localBus, {
      peerId: 0,
      label: 'Host303',
      appType: 'jam303',
      delayMs: 80,
    })!;
    assert.equal(localEntry.delayMs, 80);
    assert.equal(localEntry.delayNode?.delayTime.value, 0.08);
    assert.deepEqual(localEntry.sourceNode.outgoing, [localEntry.delayNode]);
    assert.deepEqual(localEntry.delayNode?.outgoing, [localEntry.channelGain]);

    assert.equal(mixer.setChannelDelayMs('local', 120.6), 121);
    assert.equal(localEntry.delayNode?.delayTime.value, 0.121);
    assert.deepEqual(localEntry.delayNode?.delayTime.targets.at(-1), { v: 0.121, t: 0.5 });
    assert.equal(mixer.setChannelDelayMs('peer:1', 999), 500);
    assert.equal(mixer.setChannelDelayMs('missing', 42), 0);

    const states = mixer.getChannelStates() as Array<{ id: string; delayMs: number }>;
    assert.equal(states.find((s) => s.id === 'local')?.delayMs, 121);
    assert.equal(states.find((s) => s.id === 'peer:1')?.delayMs, 500);

    assert.equal(mixer.removeRemoteStream(1), true);
    assert.equal(env.delays[0].disconnected, true);

    mixer.destroy();
    assert.equal(env.delays[1].disconnected, true);
  }

  // Fallback when createDelay is absent
  const envNoDelay = makeAudioEnv();
  const ctxNoDelay = {
    ...envNoDelay.mockCtx,
    createDelay: undefined,
  };
  const mixerNoDelay = new sdkMixer.AudioMixerEngine({
    audioContext: ctxNoDelay,
    documentRef: envNoDelay.mockDocument,
  });
  const entryNoDelay = mixerNoDelay.addRemoteStream(
    3,
    { id: 'r3' } as unknown as MediaStream,
    { delayMs: 40 },
  )!;
  assert.equal(entryNoDelay.delayNode, null);
  assert.equal(entryNoDelay.delayMs, 40);
  assert.deepEqual(
    (entryNoDelay.sourceNode as unknown as { outgoing: unknown[] }).outgoing,
    [entryNoDelay.channelGain],
  );
  assert.equal(mixerNoDelay.setChannelDelayMs('peer:3', -10), 0);
  assert.equal(mixerNoDelay.getChannelStates()[0].delayMs, 0);
  mixerNoDelay.destroy();

  // Fallback when setTargetAtTime is absent
  const envNoSmooth = makeAudioEnv();
  const rawCtxNoSmooth = {
    ...envNoSmooth.mockCtx,
    createDelay(maxDelayTime = 1) {
      return {
        maxDelayTime,
        delayTime: { value: 0 },
        outgoing: [] as unknown[],
        connect(dest: unknown) {
          this.outgoing.push(dest);
          return dest;
        },
        disconnect() {
          this.outgoing = [];
        },
      };
    },
  };
  const mixerNoSmooth = new AudioMixerEngine({
    audioContext: rawCtxNoSmooth,
    documentRef: envNoSmooth.mockDocument,
  });
  const entryNoSmooth = mixerNoSmooth.addRemoteStream(
    4,
    { id: 'r4' } as unknown as MediaStream,
    {},
  )!;
  assert.equal(mixerNoSmooth.setChannelDelayMs('peer:4', 64), 64);
  assert.equal(entryNoSmooth.delayNode?.delayTime.value, 0.064);
  mixerNoSmooth.destroy();
});
