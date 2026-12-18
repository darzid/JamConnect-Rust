import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AudioMixerEngine,
  PEAK_HOLD_MS,
  VU_SEGMENT_COUNT,
  computeRmsAndPeak,
  faderToGain,
  formatDb,
  gainToDb,
  levelToVuNorm,
  vuSegmentState,
} from '../demo/mixer.mjs';
import { DemoSynthEngine } from '../demo/synth.mjs';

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

  return { mockCtx, mockDocument, createdElements, gains, analysers };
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
