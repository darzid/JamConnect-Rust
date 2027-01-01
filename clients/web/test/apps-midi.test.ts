import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ClockLookaheadScheduler,
  MIDI_PPQN,
  beatToClockPulseIndex,
} from '../apps/shared/clock-scheduler.ts';
import {
  HardwareMidiManager,
  MIDI_STATUS_CC,
  MIDI_STATUS_CLOCK,
  MIDI_STATUS_CONTINUE,
  MIDI_STATUS_NOTE_OFF,
  MIDI_STATUS_NOTE_ON,
  MIDI_STATUS_SPP,
  MIDI_STATUS_START,
  MIDI_STATUS_STOP,
  resolveNoteDurationSeconds,
  type MidiAccessLike,
  type MidiInputLike,
  type MidiOutputLike,
} from '../apps/shared/hardware-midi.ts';
import { JamSessionBridge } from '../apps/shared/jam-session-bridge.ts';
import type { AudioGraphParameters, PatternCodec } from '../apps/shared/types.ts';
import { midiNoteToName, noteNameToMidi } from '../apps/jam303/jam303-codec.ts';

interface SentMidiPacket {
  data: number[];
  timestamp?: number;
}

class FakeMidiInput implements MidiInputLike {
  readonly id: string;
  readonly name: string;
  state: string;
  onmidimessage: ((event: MIDIMessageEvent) => void) | null = null;

  constructor(id: string, name: string, state = 'connected') {
    this.id = id;
    this.name = name;
    this.state = state;
  }

  emit(bytes: number[], timeStamp = 0): void {
    this.onmidimessage?.({
      data: Uint8Array.from(bytes),
      timeStamp,
    } as unknown as MIDIMessageEvent);
  }
}

class FakeMidiOutput implements MidiOutputLike {
  readonly id: string;
  readonly name: string;
  state: string;
  readonly sent: SentMidiPacket[] = [];

  constructor(id: string, name: string, state = 'connected') {
    this.id = id;
    this.name = name;
    this.state = state;
  }

  send(data: number[] | Uint8Array, timestamp?: number): void {
    this.sent.push({ data: Array.from(data), timestamp });
  }
}

interface FakeDomElement {
  tag: string;
  value: string;
  textContent: string;
  className: string;
  children: FakeDomElement[];
  listeners: Map<string, Set<() => void>>;
  innerHTMLCalls: number;
  appendChild(child: FakeDomElement): FakeDomElement;
  replaceChildren(...nodes: FakeDomElement[]): void;
  addEventListener(type: string, cb: () => void): void;
  removeEventListener(type: string, cb: () => void): void;
  dispatch(type: string): void;
}

function createFakeElement(tag: string, initialValue = ''): FakeDomElement {
  const el: FakeDomElement = {
    tag,
    value: initialValue,
    textContent: '',
    className: '',
    children: [],
    listeners: new Map(),
    innerHTMLCalls: 0,
    appendChild(child: FakeDomElement) {
      this.children.push(child);
      return child;
    },
    replaceChildren(...nodes: FakeDomElement[]) {
      this.children = [...nodes];
    },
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
    dispatch(type: string) {
      for (const cb of this.listeners.get(type) ?? []) {
        cb();
      }
    },
  };
  Object.defineProperty(el, 'innerHTML', {
    get() {
      return '';
    },
    set() {
      el.innerHTMLCalls += 1;
      throw new Error('innerHTML is forbidden in HardwareMidiManager');
    },
  });
  return el;
}

function createFakeMidiDom(initialLatency = '0') {
  const inputSelect = createFakeElement('select');
  const outputSelect = createFakeElement('select');
  const inputDot = createFakeElement('span');
  const outputDot = createFakeElement('span');
  const latencySlider = createFakeElement('input', initialLatency);
  const latencyOutput = createFakeElement('output', initialLatency);
  const createdOptions: FakeDomElement[] = [];

  const doc = {
    getElementById(id: string) {
      switch (id) {
        case 'midi-input-select':
          return inputSelect;
        case 'midi-output-select':
          return outputSelect;
        case 'midi-input-dot':
          return inputDot;
        case 'midi-output-dot':
          return outputDot;
        case 'latency-compensation':
          return latencySlider;
        case 'latency-compensation-value':
          return latencyOutput;
        default:
          return null;
      }
    },
    createElement(tag: string) {
      const node = createFakeElement(tag);
      createdOptions.push(node);
      return node;
    },
  } as unknown as Document;

  return {
    doc,
    inputSelect,
    outputSelect,
    inputDot,
    outputDot,
    latencySlider,
    latencyOutput,
    createdOptions,
  };
}

test('HardwareMidiManager discovers devices, auto-selects matching output, renders XSS-safely, and handles hot-plug', async () => {
  const dom = createFakeMidiDom('0');
  const inputs = new Map<string, FakeMidiInput>();
  const outputs = new Map<string, FakeMidiOutput>();

  const hostileName = '<img src=x onerror=alert(1)>';
  const in1 = new FakeMidiInput('in-1', hostileName);
  const outOther = new FakeMidiOutput('out-0', 'Other Synth');
  const outMatch = new FakeMidiOutput('out-1', hostileName);
  inputs.set(in1.id, in1);
  outputs.set(outOther.id, outOther);
  outputs.set(outMatch.id, outMatch);

  const access: MidiAccessLike = {
    inputs,
    outputs,
    onstatechange: null,
  };

  const deviceEvents: Array<{ inId: string | null; outId: string | null }> = [];
  const midi = new HardwareMidiManager({
    doc: dom.doc,
    requestMIDIAccess: async () => access,
    callbacks: {
      onDevicesChanged: (inp, outp) =>
        deviceEvents.push({ inId: inp?.id ?? null, outId: outp?.id ?? null }),
    },
  });

  const ok = await midi.init();
  assert.equal(ok, true);
  assert.equal(midi.activeInput?.id, 'in-1');
  assert.equal(midi.activeOutput?.id, 'out-1', 'must prefer output matching active input name');
  assert.equal(dom.inputSelect.value, 'in-1');
  assert.equal(dom.outputSelect.value, 'out-1');
  assert.ok(dom.inputDot.className.includes('bg-emerald-400'));
  assert.ok(dom.outputDot.className.includes('bg-emerald-400'));

  // Verify hostile port name is rendered strictly via textContent, zero innerHTML calls
  assert.equal(dom.inputSelect.children[1].textContent, hostileName);
  assert.ok(dom.createdOptions.every((opt) => opt.innerHTMLCalls === 0));

  // Explicit user clear must persist across hot-plug statechange events
  dom.outputSelect.value = '';
  dom.outputSelect.dispatch('change');
  assert.equal(midi.activeOutput, null);
  assert.ok(dom.outputDot.className.includes('bg-slate-500'));

  const outNew = new FakeMidiOutput('out-2', 'New Drum Machine');
  outputs.set(outNew.id, outNew);
  access.onstatechange?.(new Event('statechange'));
  assert.equal(midi.activeOutput, null, 'explicit No Output choice must not be overridden');

  // Re-selecting an output works and survives hot-unplug of a different port
  dom.outputSelect.value = 'out-2';
  dom.outputSelect.dispatch('change');
  assert.equal((midi.activeOutput as MidiOutputLike | null)?.id, 'out-2');

  // Disconnecting active input detaches listener and updates dot
  in1.state = 'disconnected';
  access.onstatechange?.(new Event('statechange'));
  assert.equal(midi.activeInput, null);
  assert.equal(in1.onmidimessage, null);
  assert.ok(dom.inputDot.className.includes('bg-slate-500'));
  assert.ok(deviceEvents.length >= 3);

  midi.dispose();
});

test('ClockLookaheadScheduler + HardwareMidiManager emit 0xFA Start, 24 PPQN 0xF8 Clock, SPP+0xFB Continue, and 0xFC Stop', async () => {
  const dom = createFakeMidiDom('-10');
  const out = new FakeMidiOutput('out-clock', 'TB-303 Hardware');
  const access: MidiAccessLike = {
    inputs: new Map(),
    outputs: new Map([[out.id, out]]),
    onstatechange: null,
  };

  let perfMs = 1000;
  let audioNowSec = 10.0;
  let connected = false;
  let connectedBeat = 0;
  let connectedPlaying = false;
  let offlinePlaying = false;
  let offlineBpm = 120;

  const midi = new HardwareMidiManager({
    doc: dom.doc,
    requestMIDIAccess: async () => access,
    getNowPerfMs: () => perfMs,
    getAudioNowSec: () => audioNowSec,
  });
  await midi.init();
  assert.equal(midi.latencyCompensationMs, -10);

  const scheduler = new ClockLookaheadScheduler({
    getClockSource: () =>
      connected
        ? {
            getClockReading: () => ({
              effectiveHostTimeUs: 0,
              isPlaying: connectedPlaying,
              beat: connectedBeat,
              phase: connectedBeat % 4,
              bpm: 120,
              quantum: 4,
            }),
            getAudioLatencyCompUs: () => 0,
          }
        : null,
    getOfflineState: () => ({ isPlaying: offlinePlaying, bpm: offlineBpm }),
    getSwingPct: () => 0,
    getAudioNowSec: () => audioNowSec,
    getNowPerfMs: () => perfMs,
    onStep: () => {},
    onClockStart: (t, sixteenth) => midi.sendClockStart(t, sixteenth),
    onClockPulse: (t) => midi.sendClockPulse(t),
    onClockStop: (t) => midi.sendClockStop(t),
    lookaheadSec: 0.1,
  });

  // Start offline at 120 BPM (24 pulses per 500 ms -> 20.8333 ms/pulse)
  offlinePlaying = true;
  scheduler.tick();

  // First packet MUST be MIDI Start (0xFA), strictly earlier than pulse 0 (0xF8)
  assert.ok(out.sent.length >= 2);
  assert.deepEqual(out.sent[0].data, [MIDI_STATUS_START]);
  assert.deepEqual(out.sent[1].data, [MIDI_STATUS_CLOCK]);
  assert.ok(
    (out.sent[0].timestamp ?? 0) < (out.sent[1].timestamp ?? 0),
    '0xFA Start timestamp must precede first 0xF8 clock pulse',
  );
  // Pulse 0 timestamp includes -10 ms latency compensation: 1000 - 10 = 990
  assert.ok(Math.abs((out.sent[1].timestamp ?? 0) - 990) < 0.01);

  // Advance exactly 1 full beat (500 ms at 120 BPM) in 25 ms ticks
  for (let i = 0; i < 20; i += 1) {
    perfMs += 25;
    audioNowSec += 0.025;
    scheduler.tick();
  }
  const clockPulsesAfterOneBeat = out.sent.filter((p) => p.data[0] === MIDI_STATUS_CLOCK);
  // At beat 1.0 + 0.1s lookahead (0.2 beats) => beat 1.2 => floor(1.2 * 24) + 1 = 29 pulses (0..28)
  assert.equal(beatToClockPulseIndex(1.0), MIDI_PPQN);
  assert.equal(clockPulsesAfterOneBeat.length, 29);

  // Live BPM change to 150 BPM increases pulse spacing rate smoothly
  const beforeBpmChange = clockPulsesAfterOneBeat.length;
  offlineBpm = 150;
  perfMs += 100; // 100 ms at 150 BPM = 0.25 beats = 6 pulses
  audioNowSec += 0.1;
  scheduler.tick();
  const afterBpmChange = out.sent.filter((p) => p.data[0] === MIDI_STATUS_CLOCK).length;
  assert.equal(afterBpmChange - beforeBpmChange, 6);

  // Also test sending a held note then stopping -> Note Off must flush before 0xFC Stop
  midi.sendNoteOn(48, 110, 0, audioNowSec);
  offlinePlaying = false;
  scheduler.tick();
  const lastTwo = out.sent.slice(-2);
  assert.deepEqual(lastTwo[0].data, [MIDI_STATUS_NOTE_OFF, 48, 0]);
  assert.deepEqual(lastTwo[1].data, [MIDI_STATUS_STOP]);

  // Mid-song connected resume at beat 2.0 (sixteenth 8) sends SPP + Continue (0xFB) + Clock
  out.sent.length = 0;
  connected = true;
  connectedPlaying = true;
  connectedBeat = 2.0;
  scheduler.tick();
  assert.deepEqual(out.sent[0].data, [MIDI_STATUS_SPP, 8, 0]);
  assert.deepEqual(out.sent[1].data, [MIDI_STATUS_CONTINUE]);
  assert.deepEqual(out.sent[2].data, [MIDI_STATUS_CLOCK]);

  // Hot-switching output while playing sends Stop to old output and Continue to new output
  const out2 = new FakeMidiOutput('out-clock-2', 'TR-909 Hardware');
  (access.outputs as Map<string, FakeMidiOutput>).set(out2.id, out2);
  midi.selectOutput(out2.id);
  assert.deepEqual(out.sent.at(-1)?.data, [MIDI_STATUS_STOP]);
  assert.deepEqual(out2.sent[0]?.data, [MIDI_STATUS_CONTINUE]);

  midi.dispose();
  assert.deepEqual(out2.sent.at(-1)?.data, [MIDI_STATUS_STOP]);
});

test('HardwareMidiManager receives 1-byte real-time start/stop/clock BPM, notes, and CC with loopback protection', async () => {
  const input = new FakeMidiInput('in-ctrl', 'KeyStep');
  const outputSame = new FakeMidiOutput('out-same', 'KeyStep');
  const outputOther = new FakeMidiOutput('out-other', 'Volca Bass');

  const access: MidiAccessLike = {
    inputs: new Map([[input.id, input]]),
    outputs: new Map([
      [outputSame.id, outputSame],
      [outputOther.id, outputOther],
    ]),
    onstatechange: null,
  };

  let starts = 0;
  let continues = 0;
  let stops = 0;
  const rxBpms: number[] = [];
  const rxNotes: Array<{ ch: number; note: number; vel: number; on: boolean }> = [];
  const rxCcs: Array<{ ch: number; cc: number; val: number; guarded: boolean }> = [];

  const midi = new HardwareMidiManager({
    requestMIDIAccess: async () => access,
    callbacks: {
      onMidiStart: () => {
        starts += 1;
      },
      onMidiContinue: () => {
        continues += 1;
      },
      onMidiStop: () => {
        stops += 1;
      },
      onMidiClockBpm: (bpm) => rxBpms.push(bpm),
      onMidiNoteOn: (ch, note, vel) => rxNotes.push({ ch, note, vel, on: true }),
      onMidiNoteOff: (ch, note) => rxNotes.push({ ch, note, vel: 0, on: false }),
      onMidiCC: (ch, cc, val) => {
        rxCcs.push({ ch, cc, val, guarded: midi.isApplyingHardwareMidiInput });
        // Attempt to echo back during incoming CC -> must be suppressed!
        midi.sendControlChange(cc, val, ch);
      },
    },
  });
  await midi.init();

  // 1-byte System Real-Time messages MUST be handled (not dropped by length < 3)
  input.emit([MIDI_STATUS_START], 100);
  assert.equal(starts, 1);

  // Because active input & output share the same name ("KeyStep"), outgoing clock must not echo back
  midi.sendClockStart(100, 0);
  midi.sendClockPulse(120);
  assert.equal(outputSame.sent.length, 0);

  // Incoming 24-PPQN clock at 120 BPM (20.83333 ms per pulse)
  let t = 100;
  const pulse120Ms = 60_000 / (120 * MIDI_PPQN);
  for (let i = 0; i < 12; i += 1) {
    t += pulse120Ms;
    input.emit([MIDI_STATUS_CLOCK], t);
  }
  assert.equal(rxBpms.at(-1), 120);

  // Switch to a DIFFERENT output -> daisy-chain clock forwarding is allowed!
  midi.selectOutput(outputOther.id);
  midi.sendClockPulse(t + 20);
  assert.deepEqual(outputOther.sent.at(-1)?.data, [MIDI_STATUS_CLOCK]);

  // Continue & Stop
  input.emit([MIDI_STATUS_CONTINUE], t + 30);
  assert.equal(continues, 1);
  input.emit([MIDI_STATUS_STOP], t + 40);
  assert.equal(stops, 1);

  // Note On, Note Off (0x80), and running-status Note Off (0x90 velocity 0)
  input.emit([MIDI_STATUS_NOTE_ON | 2, 60, 105], t + 50);
  input.emit([MIDI_STATUS_NOTE_ON | 2, 60, 0], t + 80);
  input.emit([MIDI_STATUS_NOTE_ON | 0, 48, 90], t + 90);
  input.emit([MIDI_STATUS_NOTE_OFF | 0, 48, 0], t + 120);
  assert.deepEqual(rxNotes, [
    { ch: 2, note: 60, vel: 105, on: true },
    { ch: 2, note: 60, vel: 0, on: false },
    { ch: 0, note: 48, vel: 90, on: true },
    { ch: 0, note: 48, vel: 0, on: false },
  ]);

  // Incoming CC sets hardware input guard so it never echoes back to output
  const sentBeforeCc = outputOther.sent.length;
  input.emit([MIDI_STATUS_CC | 1, 74, 96], t + 130);
  assert.deepEqual(rxCcs, [{ ch: 1, cc: 74, val: 96, guarded: true }]);
  assert.equal(outputOther.sent.length, sentBeforeCc);

  // Outgoing CC outside hardware input guard sends cleanly
  midi.sendControlChange(74, 100, 0);
  assert.deepEqual(outputOther.sent.at(-1)?.data, [MIDI_STATUS_CC, 74, 100]);

  midi.dispose();
});

test('HardwareMidiManager schedules Note On + Note Off via AudioContext output timestamps', async () => {
  const out = new FakeMidiOutput('out-1', 'External Synth');
  const access: MidiAccessLike = {
    inputs: new Map(),
    outputs: new Map([[out.id, out]]),
    onstatechange: null,
  };

  const fakeCtx = {
    getOutputTimestamp: () => ({ contextTime: 5.0, performanceTime: 2000 }),
  } as unknown as AudioContext;

  const midi = new HardwareMidiManager({
    requestMIDIAccess: async () => access,
    getAudioContext: () => fakeCtx,
    getAudioNowSec: () => 5.0,
    getNowPerfMs: () => 2000,
  });
  await midi.init();
  midi.latencyCompensationMs = 15;

  // Audio time 5.2s -> 2000 + 200 + 15 = 2215 ms; duration 0.125s -> Note Off at 2340 ms
  midi.sendNoteTrigger(36, 127, resolveNoteDurationSeconds('16n', 120), 0, 5.2);
  assert.equal(out.sent.length, 2);
  assert.deepEqual(out.sent[0].data, [MIDI_STATUS_NOTE_ON, 36, 127]);
  assert.ok(Math.abs((out.sent[0].timestamp ?? 0) - 2215) < 0.01);
  assert.deepEqual(out.sent[1].data, [MIDI_STATUS_NOTE_OFF, 36, 0]);
  assert.ok(Math.abs((out.sent[1].timestamp ?? 0) - 2340) < 0.01);

  midi.dispose();
});

test('JamSessionBridge integrates hardware MIDI transport, clock, notes, and CC bidirectionally', async () => {
  const input = new FakeMidiInput('in-1', 'Controller');
  const output = new FakeMidiOutput('out-1', 'Hardware Synth');
  const access: MidiAccessLike = {
    inputs: new Map([[input.id, input]]),
    outputs: new Map([[output.id, output]]),
    onstatechange: null,
  };

  const params: AudioGraphParameters = {
    synth: {
      cutoff: {
        value: 500,
        deviceParameter: 'filter.frequency',
        midiControlMapping: 74,
        range: { min: 100, max: 8100 },
      },
    },
  };
  const codec: PatternCodec = {
    schemaVersion: 'jam-midi-test.v1',
    encode: () => new Uint8Array([0]),
    decode: () => ({ patterns: {}, swingPct: 0 }),
  };

  let perfMs = 500;
  const appliedParams: Array<{ id: string; value: unknown }> = [];
  const hwNotes: Array<{ note: number; vel: number; isOn: boolean }> = [];
  const bpms: number[] = [];

  const bridge = new JamSessionBridge({
    appType: 'jam-midi-test',
    defaultDisplayName: 'MidiTest',
    defaultBpm: 120,
    jamTabContainer: null,
    params,
    patternCodec: codec,
    requestMIDIAccess: async () => access,
    getNowPerfMs: () => perfMs,
    getAudioNowSec: () => perfMs / 1000,
    callbacks: {
      ensureAudioReady: () => {},
      getMasterAudioTap: () => null,
      getSwingPct: () => 0,
      onStep: () => {},
      onBpmChanged: (bpm) => bpms.push(bpm),
      onPlayingChanged: () => {},
      getCurrentPatternState: () => ({ patterns: {}, swingPct: 0 }),
      applyRemotePatternState: () => {},
      applyRemoteParameter: (id, value) => appliedParams.push({ id, value }),
      onHardwareMidiNote: (ev) => hwNotes.push({ note: ev.note, vel: ev.velocity, isOn: ev.isOn }),
    },
  });

  await bridge.hardwareMidi.init();

  // Offline play emits MIDI Start (0xFA) + initial 24 PPQN Clock (0xF8) immediately
  await bridge.play();
  assert.equal(output.sent[0]?.data[0], MIDI_STATUS_START);
  assert.ok(output.sent.some((p) => p.data[0] === MIDI_STATUS_CLOCK));

  // Offline stop emits MIDI Stop (0xFC) immediately
  bridge.stop();
  assert.equal(output.sent.at(-1)?.data[0], MIDI_STATUS_STOP);

  // Local parameter change sends 7-bit CC to hardware MIDI output even when offline
  bridge.notifyParameterChanged('synth.cutoff', 4100);
  const lastCc = output.sent.at(-1);
  assert.equal(lastCc?.data[0], MIDI_STATUS_CC);
  assert.equal(lastCc?.data[1], 74);
  assert.ok(Math.abs((lastCc?.data[2] ?? 0) - 64) <= 1);

  // Incoming hardware CC mutates local param without echoing back to hardware MIDI output
  const countBeforeRxCc = output.sent.length;
  input.emit([MIDI_STATUS_CC, 74, 127], perfMs + 10);
  assert.equal(appliedParams.at(-1)?.id, 'synth.cutoff');
  assert.equal(appliedParams.at(-1)?.value, 8100);
  assert.equal(output.sent.length, countBeforeRxCc);

  // Incoming hardware Note On & Off dispatch cleanly
  input.emit([MIDI_STATUS_NOTE_ON, 36, 120], perfMs + 20);
  await Promise.resolve();
  input.emit([MIDI_STATUS_NOTE_OFF, 36, 0], perfMs + 30);
  await Promise.resolve();
  assert.deepEqual(hwNotes, [
    { note: 36, vel: 120, isOn: true },
    { note: 36, vel: 0, isOn: false },
  ]);

  // Incoming hardware MIDI Start starts bridge; Stop stops bridge
  input.emit([MIDI_STATUS_START], perfMs + 40);
  await Promise.resolve();
  assert.equal(bridge.isPlaying, true);
  input.emit([MIDI_STATUS_STOP], perfMs + 50);
  assert.equal(bridge.isPlaying, false);

  bridge.dispose();
});

test('HardwareMidiManager latency -/+ buttons step by 1 ms, clamp to slider bounds, and detach on dispose', () => {
  const slider = createFakeElement('input', '0') as FakeDomElement & { min?: string; max?: string };
  slider.min = '-100';
  slider.max = '100';
  const output = createFakeElement('output', '0');
  const decBtn = createFakeElement('button');
  const incBtn = createFakeElement('button');

  const doc = {
    getElementById(id: string) {
      switch (id) {
        case 'latency-compensation':
          return slider;
        case 'latency-compensation-value':
          return output;
        case 'latency-compensation-dec':
          return decBtn;
        case 'latency-compensation-inc':
          return incBtn;
        default:
          return null;
      }
    },
  } as unknown as Document;

  const midi = new HardwareMidiManager({ doc });
  assert.equal(midi.latencyCompensationMs, 0);

  incBtn.dispatch('click');
  assert.equal(midi.latencyCompensationMs, 1);
  assert.equal(slider.value, '1');
  assert.equal(output.textContent, '1');

  decBtn.dispatch('click');
  decBtn.dispatch('click');
  assert.equal(midi.latencyCompensationMs, -1);
  assert.equal(slider.value, '-1');
  assert.equal(output.textContent, '-1');

  // Clamps to slider min (-100) and max (+100)
  midi.latencyCompensationMs = 100;
  incBtn.dispatch('click');
  assert.equal(midi.latencyCompensationMs, 100);
  assert.equal(slider.value, '100');

  midi.latencyCompensationMs = -100;
  decBtn.dispatch('click');
  assert.equal(midi.latencyCompensationMs, -100);
  assert.equal(slider.value, '-100');

  // Listeners detach cleanly on dispose
  midi.dispose();
  incBtn.dispatch('click');
  assert.equal(midi.latencyCompensationMs, -100);
});

test('All five migrated demo apps expose MIDI input, output, and latency controls with -/+ buttons and zero innerHTML in hardware-midi.ts', () => {
  const apps = ['jam303', 'jam909', 'jamFM', 'jamBREAKZ', 'jamBASS'];
  for (const app of apps) {
    const html = readFileSync(
      fileURLToPath(new URL(`../apps/${app}/index.html`, import.meta.url)),
      'utf8',
    );
    assert.ok(html.includes('id="midi-input-select"'), `${app} must include #midi-input-select`);
    assert.ok(html.includes('id="midi-output-select"'), `${app} must include #midi-output-select`);
    assert.ok(
      html.includes('id="latency-compensation"'),
      `${app} must include #latency-compensation`,
    );
    assert.ok(
      html.includes('id="latency-compensation-value"'),
      `${app} must include #latency-compensation-value`,
    );
    assert.ok(
      html.includes('id="latency-compensation-dec"'),
      `${app} must include #latency-compensation-dec`,
    );
    assert.ok(
      html.includes('id="latency-compensation-inc"'),
      `${app} must include #latency-compensation-inc`,
    );
  }

  const hwMidiSrc = readFileSync(
    fileURLToPath(new URL('../apps/shared/hardware-midi.ts', import.meta.url)),
    'utf8',
  );
  assert.ok(!hwMidiSrc.includes('innerHTML'), 'hardware-midi.ts must never use innerHTML');

  // Verify Jam303 noteNameToMidi <-> midiNoteToName round-trip
  for (const midi of [24, 36, 48, 54, 60, 69, 96]) {
    assert.equal(noteNameToMidi(midiNoteToName(midi)), midi);
  }
  assert.equal(noteNameToMidi('invalid'), null);
});
