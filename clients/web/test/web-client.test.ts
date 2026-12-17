import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  JamConnectController,
  Permissions,
  clampAudioLatencyCompMs,
  createJamConnectorLoader,
  defaultWasmModuleUrl,
  renderPeerRosterSafe,
  type AppEvent,
  type JamConnectorLike,
  type PeerInfo,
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
  sendMidiNote(...args: unknown[]) {
    this.calls.push({ method: 'sendMidiNote', args });
  }
  sendMidiCC(...args: unknown[]) {
    this.calls.push({ method: 'sendMidiCC', args });
  }
  sendPattern(...args: unknown[]) {
    this.calls.push({ method: 'sendPattern', args });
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

  const first = await loader();
  const second = await loader();
  assert.equal(first, second);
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
