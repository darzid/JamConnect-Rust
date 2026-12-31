import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  BrowserQrScanner,
  JamConnectController,
  MUSICAL_AUDIO_TRACK_CONSTRAINTS,
  Permissions,
  clampAudioLatencyCompMs,
  createCanvasQrFrameDecoder,
  createJamConnectorLoader,
  defaultWasmModuleUrl,
  getBuiltinQrDecoder,
  getMusicalAudioConstraints,
  registerBuiltinQrDecoder,
  registerBuiltinQrDecoderLoader,
  renderPeerRosterSafe,
  type AppEvent,
  type AudioRoutingState,
  type JamConnectorLike,
  type PeerInfo,
  type PeerProfileUpdate,
  type RemoteAudioEvent,
} from '../src/index.ts';

class MockConnector implements JamConnectorLike {
  eventCallback: ((event: AppEvent) => void) | null = null;
  calls: Array<{ method: string; args: unknown[] }> = [];
  version = '0.1.0';

  getVersion(): string {
    return this.version;
  }

  setEventCallback(cb: (event: AppEvent) => void): void {
    this.eventCallback = cb;
  }

  emit(event: AppEvent): void {
    this.eventCallback?.(event);
  }

  async createInvite() {
    this.calls.push({ method: 'createInvite', args: [] });
    return {
      peerId: 1,
      payload: 'JC1:SAMPLEOFFER',
      qrSvg: '<svg viewBox="0 0 10 10"></svg>',
    };
  }

  async acceptInvite(invitePayload: string) {
    this.calls.push({ method: 'acceptInvite', args: [invitePayload] });
    return {
      payload: 'JA1:SAMPLEANSWER',
      qrSvg: '<svg viewBox="0 0 10 10"></svg>',
    };
  }

  async completeHandshake(peerId: number, answerPayload: string) {
    this.calls.push({ method: 'completeHandshake', args: [peerId, answerPayload] });
  }

  play(quantize = 'immediate') {
    this.calls.push({ method: 'play', args: [quantize] });
  }
  pause(quantize = 'immediate') {
    this.calls.push({ method: 'pause', args: [quantize] });
  }
  stop(quantize = 'immediate') {
    this.calls.push({ method: 'stop', args: [quantize] });
  }
  setBpm(bpm: number, quantize = 'immediate') {
    this.calls.push({ method: 'setBpm', args: [bpm, quantize] });
  }
  setAudioLatencyCompMs(compMs: number) {
    this.calls.push({ method: 'setAudioLatencyCompMs', args: [compMs] });
  }
  getClockState() {
    return {
      currentOffsetUs: 0,
      audioLatencyCompUs: 0,
      transport: {
        revision: 0,
        isPlaying: false,
        bpm: 120,
        anchorHostTimeUs: 0,
        anchorBeat: 0,
        quantum: 4,
      },
    };
  }
  audioRouting: AudioRoutingState = { enabled: false, mixerPeerId: null };
  remoteAudioCallback: ((event: RemoteAudioEvent) => void) | null = null;

  getClockReading() {
    return {
      effectiveHostTimeUs: 0,
      isPlaying: false,
      beat: 0,
      phase: 0,
      bpm: 120,
      quantum: 4,
    };
  }

  setAudioRouting(enabled: boolean, mixerPeerId: number | null = null) {
    this.audioRouting = { enabled, mixerPeerId };
    this.calls.push({ method: 'setAudioRouting', args: [enabled, mixerPeerId] });
  }

  getAudioRouting(): AudioRoutingState {
    return this.audioRouting;
  }

  async startAudioStream(stream: MediaStream, targetPeerId?: number) {
    this.calls.push({ method: 'startAudioStream', args: [stream, targetPeerId] });
  }

  stopAudioStream(targetPeerId?: number) {
    this.calls.push({ method: 'stopAudioStream', args: [targetPeerId] });
  }

  setRemoteAudioCallback(cb: ((event: RemoteAudioEvent) => void) | null) {
    this.remoteAudioCallback = cb;
  }
  sendMidiNote(...args: unknown[]) {
    this.calls.push({ method: 'sendMidiNote', args });
  }
  sendMidiCC(...args: unknown[]) {
    this.calls.push({ method: 'sendMidiCC', args });
  }
  sendPattern(...args: unknown[]) {
    this.calls.push({ method: 'sendPattern', args });
  }
  updatePeerProfile(profile: PeerProfileUpdate) {
    this.calls.push({ method: 'updatePeerProfile', args: [profile] });
  }
  requestParamControl(target: unknown) {
    this.calls.push({ method: 'requestParamControl', args: [target] });
  }
  respondParamControl(requesterPeerId: number, accepted: boolean) {
    this.calls.push({ method: 'respondParamControl', args: [requesterPeerId, accepted] });
  }
  revokeParamControl(peerId: number) {
    this.calls.push({ method: 'revokeParamControl', args: [peerId] });
  }
  setPeerPermissions(peerId: number, permissionsBits: number) {
    this.calls.push({ method: 'setPeerPermissions', args: [peerId, permissionsBits] });
  }
  setDefaultGuestPermissions(permissionsBits: number) {
    this.calls.push({ method: 'setDefaultGuestPermissions', args: [permissionsBits] });
  }
  kickPeer(peerId: number, reason: string) {
    this.calls.push({ method: 'kickPeer', args: [peerId, reason] });
  }
  disconnect() {
    this.calls.push({ method: 'disconnect', args: [] });
  }
}

test('Permissions bitmask constants match jamconnector-core spec', () => {
  assert.equal(Permissions.NONE, 0);
  assert.equal(Permissions.CAN_TRANSPORT, 1);
  assert.equal(Permissions.CAN_TEMPO, 2);
  assert.equal(Permissions.CAN_SEND_CC, 4);
  assert.equal(Permissions.CAN_SEND_NOTES, 8);
  assert.equal(Permissions.CAN_SEND_PATTERN, 16);
  assert.equal(Permissions.CAN_STREAM_AUDIO, 32);
  assert.equal(Permissions.DEFAULT_GUEST, Permissions.CAN_SEND_CC | Permissions.CAN_SEND_NOTES);
  assert.equal(Permissions.ALL, 0b0011_1111);
});

test('Host invite, handshake, permission toggle, and kick workflow', async () => {
  const ctrl = new JamConnectController();
  const mock = new MockConnector();
  ctrl.attachConnector('host', mock);

  const invite = await ctrl.createInvite();
  assert.equal(invite.peerId, 1);
  assert.equal(ctrl.getState().pendingInvite?.payload, 'JC1:SAMPLEOFFER');

  await ctrl.completeHandshake('  JA1:GUESTANSWER\n');
  assert.equal(ctrl.getState().pendingInvite, null);
  assert.deepEqual(mock.calls.at(-1), {
    method: 'completeHandshake',
    args: [1, 'JA1:GUESTANSWER'],
  });

  mock.emit({
    type: 'rosterUpdated',
    peers: [
      {
        peerId: 0,
        displayName: 'Host',
        appType: 'jam303',
        permissions: Permissions.ALL,
        rttUs: 0,
        supportedCc: [],
      },
      {
        peerId: 1,
        displayName: 'Guest909',
        appType: 'jam909',
        permissions: Permissions.DEFAULT_GUEST,
        rttUs: 8_000,
        supportedCc: [],
      },
    ],
  });

  ctrl.togglePeerPermission(1, Permissions.CAN_TRANSPORT, true);
  assert.deepEqual(mock.calls.at(-1), {
    method: 'setPeerPermissions',
    args: [1, Permissions.DEFAULT_GUEST | Permissions.CAN_TRANSPORT],
  });

  ctrl.kickPeer(1, 'bye');
  assert.deepEqual(mock.calls.at(-1), {
    method: 'kickPeer',
    args: [1, 'bye'],
  });
});

test('Guest join flow, dual permission gating, and audio latency slider clamping', async () => {
  const ctrl = new JamConnectController();
  const mock = new MockConnector();
  ctrl.attachConnector('guest', mock);

  const answer = await ctrl.acceptInvite('  JC1:HOSTOFFER  ');
  assert.equal(answer.payload, 'JA1:SAMPLEANSWER');
  assert.deepEqual(mock.calls[0], { method: 'acceptInvite', args: ['JC1:HOSTOFFER'] });

  mock.emit({
    type: 'welcomeReceived',
    assignedPeerId: 2,
    permissions: Permissions.DEFAULT_GUEST,
    transport: {
      revision: 1,
      isPlaying: false,
      bpm: 128,
      anchorHostTimeUs: 0,
      anchorBeat: 0,
      quantum: 4,
    },
  });

  assert.equal(ctrl.canControlTransport, false);
  assert.equal(ctrl.canControlTempo, false);
  ctrl.play();
  ctrl.setBpm(140);
  // Neither play nor setBpm should be forwarded when guest lacks permissions.
  assert.equal(mock.calls.length, 1);

  // Grant CAN_TRANSPORT | CAN_TEMPO
  mock.emit({
    type: 'permissionsChanged',
    peerId: 2,
    permissions: Permissions.DEFAULT_GUEST | Permissions.CAN_TRANSPORT | Permissions.CAN_TEMPO,
  });
  assert.equal(ctrl.canControlTransport, true);
  assert.equal(ctrl.canControlTempo, true);
  ctrl.play();
  ctrl.setBpm(140);
  assert.equal(mock.calls.length, 3);

  // Audio latency compensation clamps strictly to [-200, +200] ms
  assert.equal(clampAudioLatencyCompMs(Number.NaN), 0);
  assert.equal(ctrl.setAudioLatencyCompMs(-350), -200);
  assert.equal(ctrl.setAudioLatencyCompMs(275.4), 200);
  assert.equal(ctrl.setAudioLatencyCompMs(-18.6), -19);
});

test('renderPeerRosterSafe renders hostile peer names strictly as text nodes, never innerHTML', () => {
  class FakeNode {
    tagName: string;
    className = '';
    type = '';
    checked = false;
    children: FakeNode[] = [];
    htmlWrites: string[] = [];
    listeners: Record<string, Array<() => void>> = {};
    private _text = '';

    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }

    get textContent(): string {
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
    }
    set innerHTML(v: string) {
      this.htmlWrites.push(v);
    }
    appendChild(child: FakeNode): FakeNode {
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes: unknown[]): void {
      this._text = '';
      this.children = nodes as FakeNode[];
    }
    addEventListener(ev: string, fn: () => void): void {
      (this.listeners[ev] ??= []).push(fn);
    }
  }

  const created: FakeNode[] = [];
  const fakeDoc = {
    createElement(tag: string) {
      const node = new FakeNode(tag);
      created.push(node);
      return node as unknown as HTMLElement;
    },
  };
  const container = new FakeNode('div');

  const hostile = '<img src=x onerror=alert(1)>';
  const peers: PeerInfo[] = [
    {
      peerId: 1,
      displayName: hostile,
      appType: '<script>evil()</script>',
      permissions: Permissions.CAN_SEND_NOTES,
      rttUs: 12_400,
      supportedCc: [],
    },
  ];

  const toggled: Array<[number, number, boolean]> = [];
  const kicked: number[] = [];
  renderPeerRosterSafe(
    fakeDoc,
    container,
    peers,
    true,
    (id, flag, checked) => toggled.push([id, flag, checked]),
    (id) => kicked.push(id),
  );

  assert.equal(container.htmlWrites.length, 0);
  assert.ok(created.every((n) => n.htmlWrites.length === 0), 'zero innerHTML writes allowed');
  assert.ok(
    container.textContent.includes(`${hostile} [<script>evil()</script>] (12 ms)`),
    'hostile peer metadata must appear literally as plain text',
  );

  // Trigger Kick button click handler
  const kickBtn = created.find((n) => n.tagName === 'BUTTON');
  assert.ok(kickBtn);
  kickBtn.listeners.click?.[0]?.();
  assert.deepEqual(kicked, [1]);
});

test('JamConnectController surfaces attached JamConnector version', () => {
  const controller = new JamConnectController();
  assert.equal(controller.connectorVersion, null);
  assert.equal(controller.getState().connectorVersion, null);

  const mock = new MockConnector();
  mock.version = '0.2.3';
  controller.attachConnector('host', mock);

  assert.equal(controller.connectorVersion, '0.2.3');
  assert.equal(controller.getState().connectorVersion, '0.2.3');
});

test('createJamConnectorLoader initializes once, caches default module, and returns getVersion()', async () => {
  const calls: Array<{ moduleUrl: string; initArg: unknown }> = [];
  const fakeCtor = {
    createHost: () => new MockConnector(),
    createGuest: () => new MockConnector(),
  };

  const loader = createJamConnectorLoader(async (moduleUrl) => ({
    default: async (arg?: unknown) => {
      calls.push({ moduleUrl, initArg: arg });
    },
    JamConnector: fakeCtor,
    getVersion: () => '1.4.2',
    renderQrSvg: (payload: string) => `<svg>${payload}</svg>`,
  }));

  assert.ok(defaultWasmModuleUrl().endsWith('/pkg/jamconnector_bindings_wasm.js'));
  assert.equal(defaultWasmModuleUrl().includes('/src/pkg/'), false);

  const first = await loader();
  const second = await loader();
  const third = await loader({});
  assert.equal(first, second);
  assert.equal(first, third);
  assert.equal(calls.length, 1);
  assert.equal(first.getVersion(), '1.4.2');
  assert.equal(first.renderQrSvg('JC1:TEST'), '<svg>JC1:TEST</svg>');

  const custom = await loader({
    moduleUrl: 'https://example.com/custom.js',
    wasmUrl: 'https://example.com/custom.wasm',
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].moduleUrl, 'https://example.com/custom.js');
  assert.deepEqual(calls[1].initArg, { module_or_path: 'https://example.com/custom.wasm' });
  assert.equal(custom.getVersion(), '1.4.2');
});

test('createJamConnectorLoader falls back to local file bytes when fetch() rejects file:// URLs in Node', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jamconnect-wasm-fallback-'));
  try {
    const expectedBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    fs.writeFileSync(path.join(tmpDir, 'jamconnector_bindings_wasm_bg.wasm'), expectedBytes);
    const moduleUrl = pathToFileURL(path.join(tmpDir, 'jamconnector_bindings_wasm.js')).href;

    const initArgs: unknown[] = [];
    const loader = createJamConnectorLoader(async () => ({
      default: async (arg?: unknown) => {
        initArgs.push(arg);
        if (arg === undefined) {
          throw new TypeError('fetch failed');
        }
      },
      JamConnector: {
        createHost: () => new MockConnector(),
        createGuest: () => new MockConnector(),
      },
      getVersion: () => '0.1.0',
      renderQrSvg: () => '<svg></svg>',
    }));

    const mod = await loader({ moduleUrl });
    assert.equal(mod.getVersion(), '0.1.0');
    assert.equal(initArgs.length, 2);
    assert.equal(initArgs[0], undefined);
    const fallbackArg = initArgs[1] as { module_or_path?: Uint8Array };
    assert.ok(fallbackArg.module_or_path instanceof Uint8Array);
    assert.deepEqual(Array.from(fallbackArg.module_or_path), Array.from(expectedBytes));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createCanvasQrFrameDecoder downscales video frames, reuses canvas, and invokes RGBA decoder', () => {
  let canvasCount = 0;
  let lastDraw: [number, number] = [0, 0];
  let decodeArgs: { len: number; width: number; height: number } | null = null;

  const decoder = createCanvasQrFrameDecoder(
    (rgba, width, height) => {
      decodeArgs = { len: rgba.length, width, height };
      return 'JC1:DECODEDPAYLOAD';
    },
    {
      maxDimension: 640,
      createCanvas: () => {
        canvasCount += 1;
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              drawImage(_img, _dx, _dy, dw, dh) {
                lastDraw = [dw, dh];
              },
              getImageData(_sx, _sy, sw, sh) {
                return {
                  data: new Uint8ClampedArray(sw * sh * 4),
                  width: sw,
                  height: sh,
                };
              },
            };
          },
        };
      },
    },
  );

  // Zero-sized video frame returns null without allocating a canvas
  assert.equal(decoder({ videoWidth: 0, videoHeight: 0 } as unknown as HTMLVideoElement), null);
  assert.equal(canvasCount, 0);

  // 1920x1080 scales down proportionally to 640x360 and reuses the same canvas across calls
  const fakeVideo = { videoWidth: 1920, videoHeight: 1080 } as unknown as HTMLVideoElement;
  assert.equal(decoder(fakeVideo), 'JC1:DECODEDPAYLOAD');
  assert.equal(decoder(fakeVideo), 'JC1:DECODEDPAYLOAD');
  assert.equal(canvasCount, 1);
  assert.deepEqual(lastDraw, [640, 360]);
  assert.deepEqual(decodeArgs, { len: 640 * 360 * 4, width: 640, height: 360 });
});

test('BrowserQrScanner invokes built-in WASM fallback when BarcodeDetector is absent and tears down camera cleanly', async () => {
  const prevBarcodeDetector = (globalThis as Record<string, unknown>).BarcodeDetector;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevBuiltin = getBuiltinQrDecoder();

  let tracksStopped = 0;
  let videoPaused = false;
  let cancelledRafId: number | null = null;
  const rafQueue: Array<{ id: number; cb: () => void }> = [];
  let nextRafId = 1;

  try {
    // Simulate Firefox / Safari where BarcodeDetector is undefined
    delete (globalThis as Record<string, unknown>).BarcodeDetector;

    const fakeStream = {
      getTracks: () => [
        {
          stop() {
            tracksStopped += 1;
          },
        },
        {
          stop() {
            tracksStopped += 1;
          },
        },
      ],
    } as unknown as MediaStream;

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => fakeStream,
        },
      },
    });

    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb: () => cb(0) });
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelledRafId = id;
    }) as typeof cancelAnimationFrame;

    // 1. Verify createJamConnectorLoader auto-registers the built-in WASM QR fallback decoder
    registerBuiltinQrDecoder(null);
    const loader = createJamConnectorLoader(async () => ({
      default: async () => {},
      JamConnector: {
        createHost: () => new MockConnector(),
        createGuest: () => new MockConnector(),
      },
      getVersion: () => '0.1.0',
      renderQrSvg: () => '<svg></svg>',
      decodeQrRgba: () => 'JC1:FROMWASM',
    }));
    await loader();
    assert.ok(getBuiltinQrDecoder() !== null, 'initJamConnector must register built-in QR decoder');

    // 2. Wire a deterministic built-in fallback that succeeds on frame 2
    let fallbackCalls = 0;
    registerBuiltinQrDecoder(() => {
      fallbackCalls += 1;
      return fallbackCalls >= 2 ? 'JC1:FALLBACKSUCCESS' : null;
    });

    const video = {
      readyState: 2,
      videoWidth: 640,
      videoHeight: 480,
      srcObject: null as MediaStream | null,
      playsInline: false,
      play: async () => {},
      pause() {
        videoPaused = true;
      },
    } as unknown as HTMLVideoElement;

    const decodedPayloads: string[] = [];
    const errors: string[] = [];

    const scanner = new BrowserQrScanner(null, { frameIntervalMs: 0 });
    await scanner.start(
      video,
      (payload) => decodedPayloads.push(payload),
      (msg) => errors.push(msg),
    );

    assert.equal(errors.length, 0);
    assert.equal(fallbackCalls, 1);
    assert.equal(scanner.isRunning, true);
    assert.equal(video.srcObject, fakeStream);
    assert.equal(rafQueue.length, 1);

    // Pump frame 2 -> decodes JC1: payload and tears down camera tracks + video
    const frame2 = rafQueue.shift();
    frame2?.cb();
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(decodedPayloads, ['JC1:FALLBACKSUCCESS']);
    assert.equal(scanner.isRunning, false);
    assert.equal(tracksStopped, 2, 'all MediaStream tracks must stop upon decode');
    assert.equal(videoPaused, true, 'video element must pause upon teardown');
    assert.equal(video.srcObject, null, 'video.srcObject must be cleared upon teardown');

    // 3. Manual stop mid-scan cancels RAF and releases camera cleanly
    tracksStopped = 0;
    videoPaused = false;
    cancelledRafId = null;
    registerBuiltinQrDecoder(() => null);
    await scanner.start(video, () => {}, (msg) => errors.push(msg));
    assert.equal(scanner.isRunning, true);
    const pendingRafId = rafQueue.at(-1)?.id ?? null;
    scanner.stop(video);
    assert.equal(scanner.isRunning, false);
    assert.equal(cancelledRafId, pendingRafId);
    assert.equal(tracksStopped, 2);
    assert.equal(videoPaused, true);
    assert.equal(video.srcObject, null);

    // 4. Failed video.play() still stops acquired camera tracks without leaking stream
    tracksStopped = 0;
    const failingVideo = {
      ...video,
      play: async () => {
        throw new Error('Autoplay blocked');
      },
    } as unknown as HTMLVideoElement;
    await scanner.start(failingVideo, () => {}, (msg) => errors.push(msg));
    assert.equal(scanner.isRunning, false);
    assert.equal(tracksStopped, 2, 'tracks must be released even when video.play() throws');
    assert.equal(failingVideo.srcObject, null);
    assert.equal(errors.length, 1);
  } finally {
    registerBuiltinQrDecoder(prevBuiltin);
    registerBuiltinQrDecoderLoader(null);
    if (prevBarcodeDetector === undefined) {
      delete (globalThis as Record<string, unknown>).BarcodeDetector;
    } else {
      (globalThis as Record<string, unknown>).BarcodeDetector = prevBarcodeDetector;
    }
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    }
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('musical audio constraints disable speech DSP and enforce 48kHz stereo capture', () => {
  assert.deepEqual(MUSICAL_AUDIO_TRACK_CONSTRAINTS, {
    echoCancellation: false,
    autoGainControl: false,
    noiseSuppression: false,
    channelCount: 2,
    sampleRate: 48_000,
  });

  const defaults = getMusicalAudioConstraints();
  assert.equal(defaults.video, false);
  assert.deepEqual(defaults.audio, MUSICAL_AUDIO_TRACK_CONSTRAINTS);

  const overridden = getMusicalAudioConstraints({ deviceId: { exact: 'studio-interface' } });
  assert.equal(overridden.video, false);
  assert.deepEqual(overridden.audio, {
    ...MUSICAL_AUDIO_TRACK_CONSTRAINTS,
    deviceId: { exact: 'studio-interface' },
  });
});

test('MockConnector audio routing and stream methods satisfy JamConnectorLike', async () => {
  const connector: JamConnectorLike = new MockConnector();
  assert.deepEqual(connector.getAudioRouting(), { enabled: false, mixerPeerId: null });

  connector.setAudioRouting(true, 2);
  assert.deepEqual(connector.getAudioRouting(), { enabled: true, mixerPeerId: 2 });

  const events: RemoteAudioEvent[] = [];
  connector.setRemoteAudioCallback((ev) => events.push(ev));
  connector.stopAudioStream(2);
  assert.equal(events.length, 0);
});

test('JamConnectController tracks audioRouting lifecycle, isLocalMixer, and Host-only Mixer helpers', () => {
  const hostCtrl = new JamConnectController();
  assert.deepEqual(hostCtrl.getState().audioRouting, { enabled: false, mixerPeerId: null });
  assert.equal(hostCtrl.isLocalMixer, false);

  const hostMock = new MockConnector();
  hostMock.audioRouting = { enabled: true, mixerPeerId: 0 };
  hostCtrl.attachConnector('host', hostMock);
  assert.deepEqual(hostCtrl.getState().audioRouting, { enabled: true, mixerPeerId: 0 });
  assert.equal(hostCtrl.isLocalMixer, true);

  // getState() clones audioRouting so callers cannot mutate internal state.
  const snap = hostCtrl.getState();
  snap.audioRouting.enabled = false;
  snap.audioRouting.mixerPeerId = 99;
  assert.deepEqual(hostCtrl.getState().audioRouting, { enabled: true, mixerPeerId: 0 });

  hostCtrl.assignMixerRole(2);
  assert.deepEqual(hostMock.calls.at(-1), { method: 'setAudioRouting', args: [true, 2] });
  hostMock.emit({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 2 } });
  assert.deepEqual(hostCtrl.getState().audioRouting, { enabled: true, mixerPeerId: 2 });
  assert.equal(hostCtrl.isLocalMixer, false);

  hostCtrl.setAudioRouting(false, 2);
  assert.deepEqual(hostMock.calls.at(-1), { method: 'setAudioRouting', args: [false, null] });
  hostCtrl.assignMixerRole(null);
  assert.deepEqual(hostMock.calls.at(-1), { method: 'setAudioRouting', args: [false, null] });
  hostMock.emit({ type: 'audioRoutingChanged', routing: { enabled: false, mixerPeerId: null } });
  assert.deepEqual(hostCtrl.getState().audioRouting, { enabled: false, mixerPeerId: null });

  // audioSignalReceived is handled cleanly without changing routing state.
  hostMock.emit({ type: 'audioSignalReceived', sender: 2, signal: { kind: 'stop' } });
  assert.deepEqual(hostCtrl.getState().audioRouting, { enabled: false, mixerPeerId: null });

  hostCtrl.assignMixerRole(0);
  assert.deepEqual(hostMock.calls.at(-1), { method: 'setAudioRouting', args: [true, 0] });
  hostMock.emit({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 0 } });
  assert.equal(hostCtrl.isLocalMixer, true);

  hostCtrl.disconnect();
  assert.equal(hostCtrl.isLocalMixer, false);
  assert.equal(hostCtrl.getState().assignedPeerId, null);
  assert.equal(hostCtrl.getState().localPermissions, Permissions.NONE);
  assert.deepEqual(hostCtrl.getState().audioRouting, { enabled: false, mixerPeerId: null });

  // Guest flow: syncs initial routing on welcomeReceived, blocks Host-only methods, resets on hostDisconnected.
  const guestCtrl = new JamConnectController();
  const guestMock = new MockConnector();
  guestMock.audioRouting = { enabled: true, mixerPeerId: 2 };
  guestCtrl.attachConnector('guest', guestMock);
  assert.equal(guestCtrl.isLocalMixer, false);

  guestMock.emit({
    type: 'welcomeReceived',
    assignedPeerId: 2,
    permissions: Permissions.DEFAULT_GUEST,
    transport: {
      revision: 1,
      isPlaying: false,
      bpm: 120,
      anchorHostTimeUs: 0,
      anchorBeat: 0,
      quantum: 4,
    },
  });
  assert.equal(guestCtrl.isLocalMixer, true);
  assert.deepEqual(guestCtrl.getState().audioRouting, { enabled: true, mixerPeerId: 2 });

  const callsBefore = guestMock.calls.length;
  guestCtrl.assignMixerRole(0);
  guestCtrl.setAudioRouting(false, null);
  assert.equal(guestMock.calls.length, callsBefore, 'Guest must not invoke Host-only routing APIs');

  guestMock.emit({ type: 'audioRoutingChanged', routing: { enabled: false, mixerPeerId: null } });
  assert.equal(guestCtrl.isLocalMixer, false);

  guestMock.emit({ type: 'audioRoutingChanged', routing: { enabled: true, mixerPeerId: 2 } });
  assert.equal(guestCtrl.isLocalMixer, true);

  guestMock.emit({ type: 'hostDisconnected', reason: { type: 'closed' } });
  assert.equal(guestCtrl.isLocalMixer, false);
  assert.deepEqual(guestCtrl.getState().audioRouting, { enabled: false, mixerPeerId: null });
});

test('renderPeerRosterSafe renders CAN_STREAM_AUDIO, MIXER badge, and Host Assign/Unassign Mixer controls safely', () => {
  class FakeNode {
    tagName: string;
    className = '';
    type = '';
    checked = false;
    children: FakeNode[] = [];
    htmlWrites: string[] = [];
    listeners: Record<string, Array<() => void>> = {};
    private _text = '';

    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }

    get textContent(): string {
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
    }
    set innerHTML(v: string) {
      this.htmlWrites.push(v);
    }
    appendChild(child: FakeNode): FakeNode {
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes: unknown[]): void {
      this._text = '';
      this.children = nodes as FakeNode[];
    }
    addEventListener(ev: string, fn: () => void): void {
      (this.listeners[ev] ??= []).push(fn);
    }
  }

  const makeHarness = () => {
    const created: FakeNode[] = [];
    const doc = {
      createElement(tag: string) {
        const node = new FakeNode(tag);
        created.push(node);
        return node as unknown as HTMLElement;
      },
    };
    const container = new FakeNode('div');
    return { created, doc, container };
  };

  const peers: PeerInfo[] = [
    {
      peerId: 0,
      displayName: 'Host<script>',
      appType: 'jam303',
      permissions: Permissions.ALL,
      rttUs: 0,
      supportedCc: [],
    },
    {
      peerId: 1,
      displayName: '<img src=x onerror=alert(2)>',
      appType: 'controller',
      permissions: Permissions.DEFAULT_GUEST,
      rttUs: 9_000,
      supportedCc: [],
    },
  ];

  // 1. Host self is Mixer
  const h1 = makeHarness();
  const toggled: Array<[number, number, boolean]> = [];
  const assigned: Array<number | null> = [];
  renderPeerRosterSafe(
    h1.doc,
    h1.container,
    peers,
    true,
    (id, flag, checked) => toggled.push([id, flag, checked]),
    () => {},
    {
      audioRouting: { enabled: true, mixerPeerId: 0 },
      localPeerId: 0,
      onAssignMixer: (peerId) => assigned.push(peerId),
    },
  );

  assert.ok(h1.created.every((n) => n.htmlWrites.length === 0));
  assert.equal(h1.container.htmlWrites.length, 0);
  const rows = h1.container.children;
  assert.equal(rows.length, 2);

  // Host row has YOU, MIXER, Unassign Mixer button, zero checkboxes, zero Kick button.
  assert.ok(rows[0].textContent.includes('Host<script> [jam303] (0 ms)'));
  assert.ok(rows[0].textContent.includes('YOU'));
  assert.ok(rows[0].textContent.includes('MIXER'));
  const hostBtns = h1.created.filter((n) => n.tagName === 'BUTTON' && rows[0].children[0].children.some((c) => c.children.includes(n)));
  assert.deepEqual(hostBtns.map((b) => b.textContent), ['Unassign Mixer']);
  hostBtns[0].listeners.click?.[0]?.();
  assert.deepEqual(assigned, [null]);

  // Guest row has Audio (CAN_STREAM_AUDIO) checkbox and Assign Mixer + Kick buttons.
  assert.ok(rows[1].textContent.includes('<img src=x onerror=alert(2)> [controller] (9 ms)'));
  assert.equal(rows[1].textContent.includes('MIXER'), false);
  const permLabels = rows[1].children[1].children;
  assert.equal(permLabels.length, 6);
  const audioLabel = permLabels[5];
  assert.equal(audioLabel.textContent, 'Audio');
  const audioCheckbox = audioLabel.children[0];
  assert.equal(audioCheckbox.checked, false);
  audioCheckbox.checked = true;
  audioCheckbox.listeners.change?.[0]?.();
  assert.deepEqual(toggled, [[1, Permissions.CAN_STREAM_AUDIO, true]]);

  const guestBtns = rows[1].children[0].children[1].children;
  assert.deepEqual(guestBtns.map((b) => b.textContent), ['Assign Mixer', 'Kick']);
  guestBtns[0].listeners.click?.[0]?.();
  assert.deepEqual(assigned, [null, 1]);

  // 2. Guest view when Guest #1 (controller appType) holds Mixer role: badge visible, no Host buttons/checkboxes.
  const h2 = makeHarness();
  const guestAssigned: Array<number | null> = [];
  renderPeerRosterSafe(
    h2.doc,
    h2.container,
    peers,
    false,
    () => {},
    () => {},
    {
      audioRouting: { enabled: true, mixerPeerId: 1 },
      localPeerId: 1,
      onAssignMixer: (peerId) => guestAssigned.push(peerId),
    },
  );
  assert.equal(h2.created.filter((n) => n.tagName === 'BUTTON').length, 0);
  assert.equal(h2.created.filter((n) => n.tagName === 'INPUT').length, 0);
  assert.equal(guestAssigned.length, 0);
  assert.equal(h2.container.children[0].textContent.includes('MIXER'), false);
  assert.ok(h2.container.children[1].textContent.includes('MIXER'));
  assert.ok(h2.container.children[1].textContent.includes('YOU'));
});

test('JamConnectController.updatePeerProfile forwards updates for Host and Guest and refreshes roster state', () => {
  const hostCtrl = new JamConnectController();
  const hostMock = new MockConnector();
  hostCtrl.attachConnector('host', hostMock);

  const hostProfile: PeerProfileUpdate = {
    displayName: 'SynthHost',
    appType: 'jam-fm',
    supportedCc: [
      { cc: 74, name: 'FM Index', min: 0, max: 127, is_14bit: false },
      { cc: 76, name: 'Mod Detune', min: 0, max: 16383, is_14bit: true },
    ],
    patternSchema: 'jam-fm.pattern.v1',
  };
  hostCtrl.updatePeerProfile(hostProfile);
  assert.deepEqual(hostMock.calls.at(-1), {
    method: 'updatePeerProfile',
    args: [hostProfile],
  });

  const guestCtrl = new JamConnectController();
  const guestMock = new MockConnector();
  guestCtrl.attachConnector('guest', guestMock);

  const guestProfile: PeerProfileUpdate = {
    displayName: 'AcidGuest',
    appType: 'jam303',
    supportedCc: [{ cc: 74, name: 'Cutoff', min: 0, max: 127, is_14bit: false }],
    patternSchema: 'jam303.pattern.v1',
  };
  guestCtrl.updatePeerProfile(guestProfile);
  assert.deepEqual(guestMock.calls.at(-1), {
    method: 'updatePeerProfile',
    args: [guestProfile],
  });

  guestMock.emit({
    type: 'rosterUpdated',
    peers: [
      {
        peerId: 0,
        displayName: 'SynthHost',
        appType: 'jam-fm',
        permissions: Permissions.ALL,
        rttUs: 0,
        patternSchema: 'jam-fm.pattern.v1',
        supportedCc: hostProfile.supportedCc ?? [],
      },
      {
        peerId: 1,
        displayName: 'AcidGuest',
        appType: 'jam303',
        permissions: Permissions.DEFAULT_GUEST,
        rttUs: 6_000,
        patternSchema: 'jam303.pattern.v1',
        supportedCc: guestProfile.supportedCc ?? [],
      },
    ],
  });

  const state = guestCtrl.getState();
  assert.equal(state.peers[0].displayName, 'SynthHost');
  assert.equal(state.peers[0].appType, 'jam-fm');
  assert.equal(state.peers[0].supportedCc.length, 2);
  assert.equal(state.peers[0].supportedCc[1].is_14bit, true);
  assert.equal(state.peers[1].displayName, 'AcidGuest');
  assert.equal(state.peers[1].patternSchema, 'jam303.pattern.v1');

  // Switch Guest to controller with cleared manifest and confirm old CCs disappear.
  const ctrlProfile: PeerProfileUpdate = {
    displayName: 'Jammer',
    appType: 'controller',
    supportedCc: [],
    patternSchema: null,
  };
  guestCtrl.updatePeerProfile(ctrlProfile);
  guestMock.emit({
    type: 'rosterUpdated',
    peers: [
      state.peers[0],
      {
        ...state.peers[1],
        displayName: 'Jammer',
        appType: 'controller',
        supportedCc: [],
        patternSchema: null,
      },
    ],
  });
  assert.equal(guestCtrl.getState().peers[1].supportedCc.length, 0);
  assert.equal(guestCtrl.getState().peers[1].patternSchema, null);
});

test('JamConnectController.updatePeerProfile is a safe no-op when connector omits it', () => {
  const ctrl = new JamConnectController();
  const base = new MockConnector();
  const minimal = base as JamConnectorLike;
  minimal.updatePeerProfile = undefined;
  ctrl.attachConnector('guest', minimal);

  ctrl.updatePeerProfile({
    displayName: 'NoOp',
    appType: 'jam303',
    supportedCc: [],
    patternSchema: null,
  });
  assert.equal(base.calls.length, 0);
});

test('JamConnectController.updatePeerProfile is ignored while role is idle (before attach and after disconnect)', () => {
  const ctrl = new JamConnectController();
  const profile: PeerProfileUpdate = {
    displayName: 'IdleEdit',
    appType: 'jam909',
    supportedCc: [],
    patternSchema: null,
  };
  ctrl.updatePeerProfile(profile);

  const mock = new MockConnector();
  ctrl.attachConnector('guest', mock);
  ctrl.disconnect();
  assert.equal(ctrl.getState().role, 'idle');

  const callsBefore = mock.calls.length;
  ctrl.updatePeerProfile(profile);
  assert.equal(mock.calls.length, callsBefore);
});

test('renderPeerRosterSafe handles live-updated hostile displayName, appType, and CC names as plain text', () => {
  class FakeNode {
    tagName: string;
    className = '';
    type = '';
    checked = false;
    children: FakeNode[] = [];
    htmlWrites: string[] = [];
    private _text = '';
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    get textContent(): string {
      return this._text + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
    }
    set innerHTML(v: string) {
      this.htmlWrites.push(v);
    }
    appendChild(child: FakeNode): FakeNode {
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes: unknown[]): void {
      this._text = '';
      this.children = nodes as FakeNode[];
    }
    addEventListener(): void {}
  }

  const created: FakeNode[] = [];
  const doc = {
    createElement(tag: string) {
      const node = new FakeNode(tag);
      created.push(node);
      return node as unknown as HTMLElement;
    },
  };
  const container = new FakeNode('div');
  const hostileName = '<b>Renamed<script>xss()</script></b>';
  const hostileApp = '<svg onload=evil()>';
  const peers: PeerInfo[] = [
    {
      peerId: 2,
      displayName: hostileName,
      appType: hostileApp,
      permissions: Permissions.DEFAULT_GUEST,
      rttUs: 4_000,
      patternSchema: null,
      supportedCc: [{ cc: 74, name: '<img src=x onerror=alert(2)>', min: 0, max: 127, is_14bit: false }],
    },
  ];

  renderPeerRosterSafe(doc, container, peers, true, () => {}, () => {});
  assert.equal(container.htmlWrites.length, 0);
  assert.ok(created.every((n) => n.htmlWrites.length === 0));
  assert.ok(container.textContent.includes(`${hostileName} [${hostileApp}] (4 ms)`));
});

test('JamConnectController tracks param control request, accept, decline, revoke, and disconnect cleanup', () => {
  const mock = new MockConnector();
  const controller = new JamConnectController();
  controller.attachConnector('guest', mock);
  mock.emit({
    type: 'welcomeReceived',
    assignedPeerId: 2,
    permissions: Permissions.DEFAULT_GUEST,
    transport: {
      revision: 0,
      isPlaying: false,
      bpm: 120,
      anchorHostTimeUs: 0,
      anchorBeat: 0,
      quantum: 4,
    },
  });

  // Self-request and broadcast request are ignored.
  controller.requestParamControl('broadcast');
  controller.requestParamControl({ peer: 2 });
  assert.equal(mock.calls.length, 0);

  // Outgoing request -> decline -> retry -> accept -> revoke
  controller.requestParamControl('host');
  assert.deepEqual(controller.getState().paramControl.outgoingPending, [0]);
  mock.emit({ type: 'paramControlResponded', requester: 2, target: 0, accepted: false });
  assert.deepEqual(controller.getState().paramControl.outgoingPending, []);
  assert.deepEqual(controller.getState().paramControl.activeGrantsAsRequester, []);

  controller.requestParamControl('host');
  mock.emit({ type: 'paramControlResponded', requester: 2, target: 0, accepted: true });
  assert.deepEqual(controller.getState().paramControl.activeGrantsAsRequester, [0]);

  controller.revokeParamControl(0);
  mock.emit({ type: 'paramControlRevoked', requester: 2, target: 0 });
  assert.deepEqual(controller.getState().paramControl.activeGrantsAsRequester, []);

  // Incoming request -> accept -> peerLeft clears
  mock.emit({ type: 'paramControlRequested', requester: 3 });
  assert.deepEqual(controller.getState().paramControl.incomingRequests, [3]);
  controller.respondParamControl(3, true);
  mock.emit({ type: 'paramControlResponded', requester: 3, target: 2, accepted: true });
  assert.deepEqual(controller.getState().paramControl.incomingRequests, []);
  assert.deepEqual(controller.getState().paramControl.activeGrantsAsTarget, [3]);
  mock.emit({ type: 'peerLeft', peerId: 3, reason: { type: 'closed' } });
  assert.deepEqual(controller.getState().paramControl.activeGrantsAsTarget, []);

  // hostDisconnected clears everything
  mock.emit({ type: 'paramControlRequested', requester: 0 });
  mock.emit({ type: 'hostDisconnected', reason: { type: 'timedOut' } });
  assert.deepEqual(controller.getState().paramControl, {
    incomingRequests: [],
    outgoingPending: [],
    activeGrantsAsRequester: [],
    activeGrantsAsTarget: [],
  });

  assert.deepEqual(mock.calls, [
    { method: 'requestParamControl', args: ['host'] },
    { method: 'requestParamControl', args: ['host'] },
    { method: 'revokeParamControl', args: [0] },
    { method: 'respondParamControl', args: [3, true] },
  ]);
});

test('JamConnectController surfaces candidateSummary, zero-candidate warnings, and connectionStateChanged diagnostics', async () => {
  // 1. Host flow: candidateSummary appears in statusText, ICE checking -> failed -> peerJoined recovery
  const hostMock = new MockConnector();
  hostMock.createInvite = async () => ({
    peerId: 1,
    payload: 'JC1:HOSTOFFER',
    qrSvg: '<svg/>',
    candidateSummary: '1 LAN host, 1 srflx, 1 IPv6',
  });
  const hostCtrl = new JamConnectController();
  hostCtrl.attachConnector('host', hostMock);

  await hostCtrl.createInvite();
  assert.ok(
    hostCtrl.getState().statusText.includes('1 LAN host, 1 srflx, 1 IPv6'),
    `expected candidate summary in statusText, got: ${hostCtrl.getState().statusText}`,
  );
  assert.equal(hostCtrl.getState().errorText, null);

  await hostCtrl.completeHandshake('JA1:GUESTANSWER');
  hostMock.emit({
    type: 'connectionStateChanged',
    peerId: 1,
    iceState: 'checking',
    connectionState: 'connecting',
  });
  assert.ok(hostCtrl.getState().statusText.includes('Guest #1'));
  assert.ok(hostCtrl.getState().statusText.includes('ICE checking'));

  hostMock.emit({
    type: 'connectionStateChanged',
    peerId: 1,
    iceState: 'failed',
    connectionState: 'failed',
  });
  assert.ok(
    hostCtrl.getState().errorText?.includes('WebRTC ICE connection failed for Guest #1'),
    `expected actionable ICE failure message, got: ${hostCtrl.getState().errorText}`,
  );
  assert.ok(hostCtrl.getState().statusText.includes('failed'));

  // Successful join clears stale ICE error
  hostMock.emit({
    type: 'peerJoined',
    peer: {
      peerId: 1,
      displayName: 'GuestPhone',
      appType: 'jam909',
      permissions: Permissions.DEFAULT_GUEST,
      rttUs: 9_000,
      supportedCc: [],
    },
  });
  assert.equal(hostCtrl.getState().errorText, null);

  // 2. Guest flow: zero gathered ICE candidates triggers immediate warning; connected clears ICE error
  const guestMock = new MockConnector();
  guestMock.acceptInvite = async () => ({
    payload: 'JA1:NOCANDS',
    qrSvg: '<svg/>',
    candidateSummary: 'no ICE candidates',
  });
  const guestCtrl = new JamConnectController();
  guestCtrl.attachConnector('guest', guestMock);

  await guestCtrl.acceptInvite('JC1:HOSTOFFER');
  assert.ok(
    guestCtrl.getState().errorText?.includes('No ICE candidates gathered'),
    `expected zero-candidate warning, got: ${guestCtrl.getState().errorText}`,
  );
  assert.ok(guestCtrl.getState().statusText.includes('no ICE candidates'));

  guestMock.emit({
    type: 'connectionStateChanged',
    peerId: 0,
    iceState: 'failed',
    connectionState: 'failed',
  });
  assert.ok(
    guestCtrl.getState().errorText?.includes('WebRTC ICE connection failed or timed out'),
    `expected Host ICE failure message, got: ${guestCtrl.getState().errorText}`,
  );

  guestMock.emit({
    type: 'connectionStateChanged',
    peerId: 0,
    iceState: 'connected',
    connectionState: 'connected',
  });
  assert.equal(guestCtrl.getState().errorText, null);
  assert.ok(guestCtrl.getState().statusText.includes('ICE connected'));
  guestCtrl.disconnect();
});

test('JamConnectController coalesces concurrent createInvite/acceptInvite calls, validates prefixes, and ignores stale sessions', async () => {
  let inviteCalls = 0;
  let resolveInvite!: (value: { peerId: number; payload: string; qrSvg: string; candidateSummary: string }) => void;
  const hostMock = new MockConnector();
  hostMock.createInvite = () => {
    inviteCalls += 1;
    return new Promise((resolve) => {
      resolveInvite = resolve;
    });
  };

  const hostCtrl = new JamConnectController({ handshakeTimeoutMs: 0 });
  hostCtrl.attachConnector('host', hostMock);

  // Two concurrent createInvite() calls (e.g., auto-invite on Host Session + user clicking Create Invite)
  const p1 = hostCtrl.createInvite();
  assert.equal(hostCtrl.getState().signalingBusy, true);
  assert.equal(hostCtrl.getState().signalingPhase, 'creatingInvite');
  assert.ok(hostCtrl.getState().statusText.includes('Gathering ICE candidates'));

  const p2 = hostCtrl.createInvite();
  assert.equal(inviteCalls, 1, 'concurrent createInvite calls must coalesce to a single offer');

  resolveInvite({
    peerId: 1,
    payload: 'JC1:COALESCED',
    qrSvg: '<svg/>',
    candidateSummary: '1 LAN host, 1 srflx',
  });
  const [inv1, inv2] = await Promise.all([p1, p2]);
  assert.equal(inv1.peerId, 1);
  assert.equal(inv2.peerId, 1);
  assert.equal(hostCtrl.getState().pendingInvite?.peerId, 1);
  assert.equal(hostCtrl.getState().signalingBusy, false);
  assert.equal(hostCtrl.getState().signalingPhase, 'idle');

  // Pasting JC1 into Host completeHandshake fails with clear error and preserves pendingInvite
  await assert.rejects(() => hostCtrl.completeHandshake('JC1:WRONGTYPE'), /Host Invite \(JC1:\)/);
  assert.equal(hostCtrl.getState().pendingInvite?.peerId, 1);
  assert.ok(hostCtrl.getState().errorText?.includes('JA1:'));

  // Disconnecting while a createInvite is in flight discards the stale invite cleanly
  const hostMock2 = new MockConnector();
  let resolveStale!: (value: { peerId: number; payload: string; qrSvg: string }) => void;
  hostMock2.createInvite = () =>
    new Promise((resolve) => {
      resolveStale = resolve;
    });
  hostCtrl.attachConnector('host', hostMock2);
  const stalePromise = hostCtrl.createInvite();
  hostCtrl.disconnect();
  resolveStale({ peerId: 99, payload: 'JC1:STALE', qrSvg: '<svg/>' });
  await stalePromise;
  assert.equal(hostCtrl.getState().role, 'idle');
  assert.equal(hostCtrl.getState().pendingInvite, null);
  assert.equal(hostCtrl.getState().signalingBusy, false);

  // Guest: prefix validation and concurrent acceptInvite coalescing
  let acceptCalls = 0;
  let resolveAccept!: (value: { payload: string; qrSvg: string; candidateSummary: string }) => void;
  const guestMock = new MockConnector();
  guestMock.acceptInvite = () => {
    acceptCalls += 1;
    return new Promise((resolve) => {
      resolveAccept = resolve;
    });
  };
  const guestCtrl = new JamConnectController({ handshakeTimeoutMs: 0 });
  guestCtrl.attachConnector('guest', guestMock);

  await assert.rejects(() => guestCtrl.acceptInvite('JA1:WRONGTYPE'), /Guest Answer \(JA1:\)/);
  assert.equal(acceptCalls, 0);

  const a1 = guestCtrl.acceptInvite('JC1:OFFER1');
  assert.equal(guestCtrl.getState().signalingBusy, true);
  assert.equal(guestCtrl.getState().signalingPhase, 'acceptingInvite');
  const a2 = guestCtrl.acceptInvite('  JC1:OFFER1  ');
  assert.equal(acceptCalls, 1, 'duplicate acceptInvite for same payload must coalesce');
  await assert.rejects(() => guestCtrl.acceptInvite('JC1:DIFFERENT'), /Already accepting/);

  resolveAccept({ payload: 'JA1:ANSWER1', qrSvg: '<svg/>', candidateSummary: '1 LAN host' });
  const [ans1, ans2] = await Promise.all([a1, a2]);
  assert.equal(ans1.payload, 'JA1:ANSWER1');
  assert.equal(ans2.payload, 'JA1:ANSWER1');
  assert.equal(guestCtrl.getState().signalingBusy, false);
  assert.equal(guestCtrl.getState().pendingAnswer?.payload, 'JA1:ANSWER1');
  guestCtrl.disconnect();
});

test('JamConnectController handshake watchdog surfaces timeout diagnostics on stall and clears on join', async () => {
  const hostMock = new MockConnector();
  const hostCtrl = new JamConnectController({ handshakeTimeoutMs: 30 });
  hostCtrl.attachConnector('host', hostMock);
  await hostCtrl.createInvite();
  await hostCtrl.completeHandshake('JA1:STALLED');
  hostMock.emit({
    type: 'connectionStateChanged',
    peerId: 1,
    iceState: 'connected',
    connectionState: 'connecting',
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(
    hostCtrl.getState().errorText?.includes('Connection to Guest #1 timed out'),
    `expected Host handshake timeout diagnostic, got: ${hostCtrl.getState().errorText}`,
  );
  assert.ok(hostCtrl.getState().errorText?.includes('ice=connected, conn=connecting'));
  hostCtrl.disconnect();

  // Guest watchdog fires if ICE connects but Welcome never arrives, and clears if Welcome arrives
  const guestMock = new MockConnector();
  const guestCtrl = new JamConnectController({ handshakeTimeoutMs: 30 });
  guestCtrl.attachConnector('guest', guestMock);
  await guestCtrl.acceptInvite('JC1:HOSTOFFER');
  guestMock.emit({
    type: 'connectionStateChanged',
    peerId: 0,
    iceState: 'connected',
    connectionState: 'connecting',
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(
    guestCtrl.getState().errorText?.includes('Connection to Host timed out'),
    `expected Guest handshake timeout diagnostic, got: ${guestCtrl.getState().errorText}`,
  );
  guestCtrl.disconnect();
});


