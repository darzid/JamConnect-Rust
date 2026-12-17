import {
  APP_PROFILES,
  DEMO_CC_SPECS,
  DEMO_PERMISSIONS,
  PATTERN_STEPS,
  beatToTransportPosition,
  decodePatternBytes,
  encodePatternBytes,
  midiNoteName,
} from './pattern.mjs';
import { DemoSynthEngine } from './synth.mjs';

const synth = new DemoSynthEngine();

let wasmModule = null;
let connector = null;
let role = 'idle'; // 'idle' | 'host' | 'guest'
let appProfileKey = 'jam303';
let steps = structuredClone(APP_PROFILES.jam303.defaultSteps);
let pendingInvitePeerId = null;
let localPermissions = DEMO_PERMISSIONS.NONE;
let assignedPeerId = null;
let peers = [];
let transport = {
  revision: 0,
  isPlaying: false,
  bpm: 120,
  anchorHostTimeUs: 0,
  anchorBeat: 0,
  quantum: 4,
};

let lastTriggeredTotalStep = -1;
let activeStepIndex = -1;
let qrStream = null;
let qrScanRaf = null;

// DOM elements
const $ = (id) => document.getElementById(id);
const statusDot = $('status-dot');
const statusText = $('status-text');
const versionBadge = $('version-badge');
const syncBadge = $('sync-badge');
const roleBadge = $('role-badge');
const transportStateBadge = $('transport-state-badge');
const wasmMissingBanner = $('wasm-missing-banner');
const errorBox = $('error-box');
const ledClock = $('led-clock');
const bpmReadout = $('bpm-readout');
const clockMeta = $('clock-meta');
const stepsGrid = $('steps-grid');
const padsGrid = $('pads-grid');
const rosterContainer = $('roster-container');
const peerCountBadge = $('peer-count-badge');
const eventLog = $('event-log');
const qrVideo = $('qr-video');

function appendLog(message, kind = '') {
  const entry = document.createElement('div');
  entry.className = kind ? `log-entry ${kind}` : 'log-entry';
  const time = new Date().toLocaleTimeString();
  entry.textContent = `[${time}] ${message}`;
  eventLog.prepend(entry);
  while (eventLog.children.length > 80) {
    eventLog.lastElementChild?.remove();
  }
}

function showError(message) {
  if (!message) {
    errorBox.hidden = true;
    errorBox.textContent = '';
    return;
  }
  errorBox.hidden = false;
  errorBox.textContent = message;
  appendLog(`ERROR: ${message}`, 'error');
}

function mountQrSvg(container, svgMarkup) {
  container.replaceChildren();
  if (!svgMarkup || !svgMarkup.trimStart().startsWith('<svg')) {
    return;
  }
  const parsed = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
  const svgNode = parsed.documentElement;
  if (svgNode && svgNode.tagName.toLowerCase() === 'svg') {
    container.appendChild(document.importNode(svgNode, true));
  }
}

function stopQrScanner() {
  if (qrScanRaf !== null) {
    cancelAnimationFrame(qrScanRaf);
    qrScanRaf = null;
  }
  if (qrStream) {
    for (const track of qrStream.getTracks()) {
      track.stop();
    }
    qrStream = null;
  }
  qrVideo.srcObject = null;
  qrVideo.hidden = true;
}

async function startQrScanner(onDecoded) {
  stopQrScanner();
  if (!navigator.mediaDevices?.getUserMedia || typeof globalThis.BarcodeDetector === 'undefined') {
    showError('Camera BarcodeDetector QR scanning is unavailable in this browser. Paste the JC1:/JA1: text payload instead.');
    return;
  }
  try {
    const detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
    qrStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false,
    });
    qrVideo.srcObject = qrStream;
    qrVideo.playsInline = true;
    qrVideo.hidden = false;
    await qrVideo.play();

    const tick = async () => {
      if (!qrStream) return;
      try {
        if (qrVideo.readyState >= 2) {
          const codes = await detector.detect(qrVideo);
          const raw = codes.find((c) => c.rawValue)?.rawValue;
          if (raw) {
            stopQrScanner();
            onDecoded(raw);
            return;
          }
        }
      } catch {
        // Ignore transient frame decode errors.
      }
      qrScanRaf = requestAnimationFrame(() => {
        void tick();
      });
    };
    void tick();
  } catch {
    stopQrScanner();
    showError('Camera permission denied or unavailable. Paste the JC1:/JA1: text payload instead.');
  }
}

function canControlTransport() {
  return (
    role === 'host' ||
    (role === 'guest' && (localPermissions & DEMO_PERMISSIONS.CAN_TRANSPORT) !== 0)
  );
}

function canControlTempo() {
  return (
    role === 'host' ||
    (role === 'guest' && (localPermissions & DEMO_PERMISSIONS.CAN_TEMPO) !== 0)
  );
}

function updateControlsUI() {
  roleBadge.textContent = role === 'host' ? 'Host' : role === 'guest' ? 'Guest' : 'Idle';
  $('disconnect-btn').hidden = role === 'idle';
  $('host-signaling').hidden = role !== 'host';
  $('guest-signaling').hidden = role !== 'guest';
  $('latency-panel').hidden = role !== 'guest';

  const txAllowed = canControlTransport();
  $('play-btn').disabled = !connector || !txAllowed;
  $('pause-btn').disabled = !connector || !txAllowed;
  $('stop-btn').disabled = !connector || !txAllowed;

  const tempoAllowed = canControlTempo();
  $('bpm-input').disabled = !connector || !tempoAllowed;
  $('apply-bpm-btn').disabled = !connector || !tempoAllowed;

  const patternAllowed =
    role === 'host' ||
    (role === 'guest' && (localPermissions & DEMO_PERMISSIONS.CAN_SEND_PATTERN) !== 0);
  $('broadcast-pattern-btn').disabled = !connector || !patternAllowed;

  transportStateBadge.textContent = transport.isPlaying ? 'Playing' : 'Stopped';
  bpmReadout.textContent = `${transport.bpm.toFixed(1)} BPM`;
}

function renderStepsGrid() {
  const buttons = [];
  for (let i = 0; i < PATTERN_STEPS; i += 1) {
    const step = steps[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'step-btn';
    if (step.active) btn.classList.add('active');
    if (i === activeStepIndex) btn.classList.add('playhead');

    const num = document.createElement('span');
    num.textContent = String(i + 1).padStart(2, '0');
    const note = document.createElement('span');
    note.textContent = appProfileKey === 'jam909' ? drumShortName(step.note) : midiNoteName(step.note);

    btn.appendChild(num);
    btn.appendChild(note);
    btn.addEventListener('click', () => {
      synth.ensureContext();
      steps[i].active = !steps[i].active;
      renderStepsGrid();
    });
    buttons.push(btn);
  }
  stepsGrid.replaceChildren(...buttons);
}

function drumShortName(note) {
  if (note === 36) return 'KCK';
  if (note === 38) return 'SNR';
  if (note === 39) return 'CLP';
  return 'HAT';
}

function renderLivePads() {
  const padSpecs =
    appProfileKey === 'jam909'
      ? [
          { label: 'Kick (36)', note: 36 },
          { label: 'Snare (38)', note: 38 },
          { label: 'Clap (39)', note: 39 },
          { label: 'Hat (42)', note: 42 },
        ]
      : [36, 38, 39, 41, 43, 46, 48, 51].map((note) => ({ label: midiNoteName(note), note }));

  const nodes = padSpecs.map(({ label, note }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pad-btn';
    btn.textContent = label;
    btn.addEventListener('click', () => {
      synth.triggerNote(appProfileKey, note, 115, 0);
      if (connector) {
        try {
          connector.sendMidiNote('broadcast', 0, note, 115, true, undefined);
          appendLog(`Sent MIDI Note ${label} (${note})`, 'highlight');
        } catch (err) {
          showError(String(err));
        }
      }
    });
    return btn;
  });
  padsGrid.replaceChildren(...nodes);
}

function renderRoster() {
  peerCountBadge.textContent = `${peers.length} peer${peers.length === 1 ? '' : 's'}`;
  if (peers.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'subtitle';
    empty.textContent = 'No peers connected yet.';
    rosterContainer.replaceChildren(empty);
    return;
  }

  // Strictly DOM text nodes only — never innerHTML — to prevent XSS from untrusted peer names.
  const cards = peers.map((peer) => {
    const card = document.createElement('div');
    card.className = 'peer-card';

    const top = document.createElement('div');
    top.className = 'row';
    top.style.justifyContent = 'space-between';

    const info = document.createElement('span');
    const rttMs = Math.round((peer.rttUs ?? 0) / 1000);
    const tag = peer.peerId === 0 ? 'HOST' : `GUEST #${peer.peerId}`;
    info.textContent = `${peer.displayName} [${peer.appType}] · ${tag} · ${rttMs} ms`;
    top.appendChild(info);

    if (role === 'host' && peer.peerId !== 0) {
      const kickBtn = document.createElement('button');
      kickBtn.type = 'button';
      kickBtn.className = 'danger';
      kickBtn.style.padding = '4px 8px';
      kickBtn.style.fontSize = '11px';
      kickBtn.textContent = 'Kick';
      kickBtn.addEventListener('click', () => {
        connector?.kickPeer(peer.peerId, 'Removed by Host');
      });
      top.appendChild(kickBtn);
    }
    card.appendChild(top);

    if (role === 'host' && peer.peerId !== 0) {
      const permRow = document.createElement('div');
      permRow.className = 'perm-list';

      const flags = [
        ['Transport', DEMO_PERMISSIONS.CAN_TRANSPORT],
        ['Tempo', DEMO_PERMISSIONS.CAN_TEMPO],
        ['MIDI CC', DEMO_PERMISSIONS.CAN_SEND_CC],
        ['Notes', DEMO_PERMISSIONS.CAN_SEND_NOTES],
        ['Pattern', DEMO_PERMISSIONS.CAN_SEND_PATTERN],
      ];

      for (const [labelText, bit] of flags) {
        const lbl = document.createElement('label');
        lbl.className = 'perm-item';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = (peer.permissions & bit) !== 0;
        cb.addEventListener('change', () => {
          const next = cb.checked ? peer.permissions | bit : peer.permissions & ~bit;
          connector?.setPeerPermissions(peer.peerId, next);
        });
        const span = document.createElement('span');
        span.textContent = labelText;
        lbl.appendChild(cb);
        lbl.appendChild(span);
        permRow.appendChild(lbl);
      }

      card.appendChild(permRow);
    }

    return card;
  });

  rosterContainer.replaceChildren(...cards);
}

function handleAppEvent(event) {
  switch (event.type) {
    case 'welcomeReceived':
      assignedPeerId = event.assignedPeerId;
      localPermissions = event.permissions;
      transport = event.transport;
      statusDot.className = 'status-dot online';
      statusText.textContent = `Connected as Guest #${assignedPeerId}`;
      $('guest-qr-wrap').hidden = true;
      appendLog(`Welcome received (Guest #${assignedPeerId}, BPM ${transport.bpm})`, 'highlight');
      updateControlsUI();
      break;
    case 'peerJoined':
      appendLog(`Peer joined: ${event.peer.displayName} [${event.peer.appType}]`, 'highlight');
      break;
    case 'peerLeft':
      appendLog(`Peer #${event.peerId} left (${event.reason.type})`);
      break;
    case 'hostDisconnected':
      statusDot.className = 'status-dot';
      statusText.textContent = `Host disconnected (${event.reason.type}) — audio free-running`;
      appendLog(`Host disconnected (${event.reason.type})`, 'error');
      break;
    case 'rosterUpdated':
      peers = event.peers;
      renderRoster();
      break;
    case 'transportChanged':
      transport = event.transport;
      $('bpm-input').value = String(transport.bpm);
      if (!transport.isPlaying) {
        lastTriggeredTotalStep = -1;
        activeStepIndex = -1;
        renderStepsGrid();
      }
      appendLog(
        `Transport rev ${transport.revision}: ${transport.isPlaying ? 'PLAY' : 'STOP/PAUSE'} @ ${transport.bpm} BPM (beat ${transport.anchorBeat.toFixed(2)})`,
        'highlight',
      );
      updateControlsUI();
      break;
    case 'permissionsChanged':
      if (assignedPeerId === event.peerId) {
        localPermissions = event.permissions;
      }
      peers = peers.map((p) =>
        p.peerId === event.peerId ? { ...p, permissions: event.permissions } : p,
      );
      renderRoster();
      updateControlsUI();
      appendLog(`Permissions updated for peer #${event.peerId} (mask 0x${event.permissions.toString(16)})`);
      break;
    case 'syncQualityChanged': {
      const rttMs = (event.quality.rttUs / 1000).toFixed(1);
      const offsetMs = (event.quality.offsetUs / 1000).toFixed(1);
      syncBadge.textContent = `Sync: ${rttMs} ms`;
      appendLog(`Sync locked: RTT ${rttMs} ms, offset ${offsetMs} ms`);
      break;
    }
    case 'midiReceived': {
      const ev = event.event;
      if (ev.kind === 'note' && ev.isOn) {
        const delaySec = Math.max(0, (ev.scheduledLocalTimeUs - performance.now() * 1000) / 1_000_000);
        synth.triggerNote(appProfileKey, ev.note, ev.velocity, delaySec);
        appendLog(`MIDI Note from #${ev.sender}: ${midiNoteName(ev.note)} vel ${ev.velocity}`);
      } else if (ev.kind === 'controlChange') {
        const applied = synth.applyMidiCC(ev.cc, ev.value, ev.is14bit);
        if (applied) {
          syncCcSlidersFromSynth();
        }
        appendLog(`MIDI CC ${ev.cc}=${ev.value} from #${ev.sender}`);
      }
      break;
    }
    case 'patternReceived': {
      const decoded = decodePatternBytes(event.payload);
      if (decoded) {
        steps = decoded;
        renderStepsGrid();
        appendLog(
          `Pattern received from #${event.sender} (${event.schemaVersion}, ${event.payload.length} B)`,
          'highlight',
        );
      }
      break;
    }
    case 'protocolError':
      showError(`${event.code}: ${event.detail}`);
      break;
  }
}

function syncCcSlidersFromSynth() {
  const cutoff = Math.round(synth.cutoffNorm * 127);
  const res = Math.round(synth.resonanceNorm * 127);
  const decay = Math.round(synth.decayNorm * 127);
  $('cc-cutoff').value = String(cutoff);
  $('cc-cutoff-val').textContent = String(cutoff);
  $('cc-res').value = String(res);
  $('cc-res-val').textContent = String(res);
  $('cc-decay').value = String(decay);
  $('cc-decay-val').textContent = String(decay);
}

function disconnectSession() {
  stopQrScanner();
  if (connector) {
    try {
      connector.disconnect();
      connector.free?.();
    } catch {
      // Ignore cleanup errors.
    }
    connector = null;
  }
  role = 'idle';
  assignedPeerId = null;
  pendingInvitePeerId = null;
  localPermissions = DEMO_PERMISSIONS.NONE;
  peers = [];
  lastTriggeredTotalStep = -1;
  activeStepIndex = -1;
  statusDot.className = 'status-dot';
  statusText.textContent = 'Offline — pick Host or Guest below';
  syncBadge.textContent = 'Sync: --';
  $('host-qr-wrap').hidden = true;
  $('guest-qr-wrap').hidden = true;
  renderRoster();
  renderStepsGrid();
  updateControlsUI();
}

function startHost() {
  if (!wasmModule) {
    showError('Build the WASM package first: run `npm run build:wasm` in clients/web.');
    return;
  }
  synth.ensureContext();
  disconnectSession();
  showError('');

  const profile = APP_PROFILES[appProfileKey];
  const displayName = $('display-name-input').value.trim() || 'Host';
  const initialBpm = Number($('bpm-input').value) || 120;

  try {
    connector = wasmModule.JamConnector.createHost({
      displayName,
      appType: profile.appType,
      appVersion: '0.1.0',
      patternSchema: profile.patternSchema,
      supportedCc: DEMO_CC_SPECS,
      initialBpm,
      quantum: 4,
      defaultGuestPermissions: DEMO_PERMISSIONS.DEFAULT_GUEST,
    });
    connector.setEventCallback(handleAppEvent);
    role = 'host';
    assignedPeerId = 0;
    localPermissions = DEMO_PERMISSIONS.ALL;
    statusDot.className = 'status-dot online';
    statusText.textContent = `Hosting as "${displayName}" (${profile.appType})`;
    syncBadge.textContent = 'Clock Authority';
    appendLog(`Started Host session (${profile.appType}, ${initialBpm} BPM)`, 'highlight');
    updateControlsUI();
  } catch (err) {
    showError(String(err));
  }
}

function startGuest() {
  if (!wasmModule) {
    showError('Build the WASM package first: run `npm run build:wasm` in clients/web.');
    return;
  }
  synth.ensureContext();
  disconnectSession();
  showError('');

  const profile = APP_PROFILES[appProfileKey];
  const displayName = $('display-name-input').value.trim() || 'Guest';

  try {
    connector = wasmModule.JamConnector.createGuest({
      displayName,
      appType: profile.appType,
      appVersion: '0.1.0',
      patternSchema: profile.patternSchema,
      supportedCc: DEMO_CC_SPECS,
    });
    connector.setEventCallback(handleAppEvent);
    role = 'guest';
    statusDot.className = 'status-dot pending';
    statusText.textContent = `Guest "${displayName}" ready — paste or scan Host JC1: invite`;
    syncBadge.textContent = 'Sync: waiting';
    appendLog(`Initialized Guest (${profile.appType})`, 'highlight');
    updateControlsUI();
  } catch (err) {
    showError(String(err));
  }
}

// High-resolution lookahead loop driven directly by Rust/WASM `getClockReading()`
function clockLoop() {
  if (connector) {
    try {
      const snap = connector.getClockState();
      const reading = connector.getClockReading(undefined);
      const pos = beatToTransportPosition(reading.beat, reading.quantum);

      ledClock.textContent = `${String(pos.bar).padStart(2, '0')} : ${pos.beatInBar} : ${pos.sixteenthInBeat}`;
      const offsetMs = (snap.currentOffsetUs / 1000).toFixed(1);
      clockMeta.textContent = `Offset: ${offsetMs} ms · Rev: ${snap.transport.revision}`;

      if (reading.isPlaying && pos.totalStep !== lastTriggeredTotalStep) {
        lastTriggeredTotalStep = pos.totalStep;
        activeStepIndex = pos.stepIndex;
        renderStepsGrid();
        const step = steps[activeStepIndex];
        if (step?.active) {
          synth.triggerNote(appProfileKey, step.note, step.velocity, 0);
        }
      }
    } catch {
      // Ignore transient reads during disconnect.
    }
  }
  requestAnimationFrame(clockLoop);
}

// Bind UI events
$('app-profile-select').addEventListener('change', (ev) => {
  appProfileKey = ev.target.value;
  steps = structuredClone(APP_PROFILES[appProfileKey].defaultSteps);
  renderStepsGrid();
  renderLivePads();
});

$('mute-btn').addEventListener('click', () => {
  synth.ensureContext();
  synth.setMuted(!synth.muted);
  $('mute-btn').textContent = synth.muted ? 'Audio: MUTED' : 'Audio: ON';
});

$('start-host-btn').addEventListener('click', startHost);
$('start-guest-btn').addEventListener('click', startGuest);
$('disconnect-btn').addEventListener('click', disconnectSession);
$('clear-log-btn').addEventListener('click', () => eventLog.replaceChildren());

$('create-invite-btn').addEventListener('click', async () => {
  if (!connector || role !== 'host') return;
  showError('');
  try {
    appendLog('Gathering ICE candidates (up to 1500 ms)...');
    const invite = await connector.createInvite();
    pendingInvitePeerId = invite.peerId;
    $('host-invite-out').value = invite.payload;
    mountQrSvg($('host-qr-box'), invite.qrSvg);
    $('host-qr-wrap').hidden = false;
    appendLog(`Invite ready for Guest #${invite.peerId} (${invite.payload.length} chars)`, 'highlight');
  } catch (err) {
    showError(String(err));
  }
});

$('copy-invite-btn').addEventListener('click', () => {
  const val = $('host-invite-out').value;
  if (val && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(val);
    appendLog('Copied JC1: invite payload to clipboard');
  }
});

$('complete-handshake-btn').addEventListener('click', async () => {
  if (!connector || role !== 'host' || pendingInvitePeerId === null) return;
  const answer = $('host-answer-in').value.trim();
  if (!answer) return;
  showError('');
  try {
    await connector.completeHandshake(pendingInvitePeerId, answer);
    appendLog(`Applied Guest #${pendingInvitePeerId} answer — establishing WebRTC DataChannels...`, 'highlight');
    $('host-answer-in').value = '';
    $('host-qr-wrap').hidden = true;
    pendingInvitePeerId = null;
  } catch (err) {
    showError(String(err));
  }
});

$('host-scan-btn').addEventListener('click', () => {
  void startQrScanner((decoded) => {
    $('host-answer-in').value = decoded;
    $('complete-handshake-btn').click();
  });
});

$('accept-invite-btn').addEventListener('click', async () => {
  if (!connector || role !== 'guest') return;
  const invite = $('guest-invite-in').value.trim();
  if (!invite) return;
  showError('');
  try {
    appendLog('Accepting Host invite & gathering ICE candidates...');
    const answer = await connector.acceptInvite(invite);
    $('guest-answer-out').value = answer.payload;
    mountQrSvg($('guest-qr-box'), answer.qrSvg);
    $('guest-qr-wrap').hidden = false;
    appendLog(`Answer ready (${answer.payload.length} chars) — share JA1: with Host`, 'highlight');
  } catch (err) {
    showError(String(err));
  }
});

$('copy-answer-btn').addEventListener('click', () => {
  const val = $('guest-answer-out').value;
  if (val && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(val);
    appendLog('Copied JA1: answer payload to clipboard');
  }
});

$('guest-scan-btn').addEventListener('click', () => {
  void startQrScanner((decoded) => {
    $('guest-invite-in').value = decoded;
    $('accept-invite-btn').click();
  });
});

$('play-btn').addEventListener('click', () => {
  synth.ensureContext();
  connector?.play($('quantize-select').value);
});
$('pause-btn').addEventListener('click', () => {
  connector?.pause($('quantize-select').value);
});
$('stop-btn').addEventListener('click', () => {
  connector?.stop($('quantize-select').value);
});
$('apply-bpm-btn').addEventListener('click', () => {
  const bpm = Number($('bpm-input').value);
  if (Number.isFinite(bpm)) {
    connector?.setBpm(bpm, $('quantize-select').value);
  }
});

$('latency-slider').addEventListener('input', (ev) => {
  const ms = Number(ev.target.value);
  $('latency-value').textContent = `${ms} ms`;
  connector?.setAudioLatencyCompMs(ms);
});

$('broadcast-pattern-btn').addEventListener('click', () => {
  if (!connector) return;
  const profile = APP_PROFILES[appProfileKey];
  const bytes = encodePatternBytes(steps);
  try {
    connector.sendPattern('broadcast', profile.appType, profile.patternSchema, bytes, undefined);
    appendLog(`Broadcasted ${bytes.length}-byte pattern (${profile.patternSchema})`, 'highlight');
  } catch (err) {
    showError(String(err));
  }
});

for (const [id, valId, cc] of [
  ['cc-cutoff', 'cc-cutoff-val', 74],
  ['cc-res', 'cc-res-val', 71],
  ['cc-decay', 'cc-decay-val', 75],
]) {
  $(id).addEventListener('input', (ev) => {
    const value = Number(ev.target.value);
    $(valId).textContent = String(value);
    synth.applyMidiCC(cc, value, false);
    if (connector) {
      try {
        connector.sendMidiCC('broadcast', 0, cc, value, false);
      } catch {
        // Ignore if guest lacks CAN_SEND_CC.
      }
    }
  });
}

async function boot() {
  renderStepsGrid();
  renderLivePads();
  renderRoster();
  updateControlsUI();

  try {
    const mod = await import('../pkg/jamconnector_bindings_wasm.js');
    await mod.default();
    wasmModule = mod;
    const version = typeof mod.getVersion === 'function' ? mod.getVersion() : '';
    if (versionBadge && version) {
      versionBadge.textContent = `v${version}`;
    }
    appendLog(
      version
        ? `Loaded Rust/WASM JamConnector v${version}`
        : 'Loaded Rust/WASM jamconnector-bindings-wasm module',
      'highlight',
    );
  } catch {
    wasmMissingBanner.hidden = false;
    appendLog('WASM bundle not found at ../pkg/jamconnector_bindings_wasm.js — run `npm run build:wasm`');
  }

  requestAnimationFrame(clockLoop);
}

void boot();
