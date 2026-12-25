import { AudioMixerEngine, VU_SEGMENT_COUNT, vuSegmentState } from './mixer.mjs';
import { RemoteCcController } from './controller.mjs';
import {
  APP_PROFILES,
  DEMO_PERMISSIONS,
  PATTERN_STEPS,
  beatToTransportPosition,
  decodePatternForSchema,
  encodePatternForProfile,
  midiNoteName,
} from './pattern.mjs';
import { DemoSynthEngine } from './synth.mjs';
import { MusicVisualizerEngine } from './visualizer.mjs';

const synth = new DemoSynthEngine();
const mixerEngine = new AudioMixerEngine();
const remoteController = new RemoteCcController();
const visualizer = new MusicVisualizerEngine();

let wasmModule = null;
let connector = null;
let role = 'idle'; // 'idle' | 'host' | 'guest'
let appProfileKey = 'jam303';
let steps = structuredClone(APP_PROFILES.jam303.defaultSteps);
let pendingInvitePeerId = null;
let localPermissions = DEMO_PERMISSIONS.NONE;
let assignedPeerId = null;
let peers = [];
let audioRouting = { enabled: false, mixerPeerId: null };
let hostSelectedMixerPeerId = 0;
let activeAudioStreamTarget = null;
let pendingAudioStreamTarget = null;
const mixerStripDom = new Map();
let masterVuSegments = [];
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
let displayNameDebounceTimer = null;
let lastSentProfileSignature = null;

// DOM elements
const $ = (id) => document.getElementById(id);
const statusDot = $('status-dot');
const statusText = $('status-text');
const versionBadge = $('version-badge');
const syncBadge = $('sync-badge');
const audioStreamBadge = $('audio-stream-badge');
const roleBadge = $('role-badge');
const transportStateBadge = $('transport-state-badge');
const wasmMissingBanner = $('wasm-missing-banner');
const errorBox = $('error-box');
const ledClock = $('led-clock');
const bpmReadout = $('bpm-readout');
const clockMeta = $('clock-meta');
const workspacePanelTitle = $('workspace-panel-title');
const instrumentPanel = $('instrument-panel');
const controllerPanel = $('controller-panel');
const visualizerPanel = $('visualizer-panel');
const audioRoutingEnabledToggle = $('audio-routing-enabled-toggle');
const audioMixerSelect = $('audio-mixer-select');
const audioMixerPanel = $('audio-mixer-panel');
const mixerRoleBadge = $('mixer-role-badge');
const mixerStripsContainer = $('mixer-strips-container');
const mixerMasterMuteBtn = $('mixer-master-mute-btn');
const mixerMasterFader = $('mixer-master-fader');
const mixerMasterVu = $('mixer-master-vu');
const mixerMasterDb = $('mixer-master-db');
const stepsGrid = $('steps-grid');
const padsGrid = $('pads-grid');
const localCcContainer = $('local-cc-container');
const remoteCcContainer = $('remote-cc-container');
const controllerPadsGrid = $('controller-pads-grid');
const visualizerCanvas = $('visualizer-canvas');
const vizStatsBadge = $('viz-stats-badge');
const rosterContainer = $('roster-container');
const peerCountBadge = $('peer-count-badge');
const eventLog = $('event-log');
const qrVideo = $('qr-video');

function currentProfile() {
  return APP_PROFILES[appProfileKey] ?? APP_PROFILES.jam303;
}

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
    showError(
      'Camera BarcodeDetector QR scanning is unavailable in this browser. Paste the JC1:/JA1: text payload instead.',
    );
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
    role === 'host' || (role === 'guest' && (localPermissions & DEMO_PERMISSIONS.CAN_TEMPO) !== 0)
  );
}

function canSendCc() {
  return (
    role === 'host' || (role === 'guest' && (localPermissions & DEMO_PERMISSIONS.CAN_SEND_CC) !== 0)
  );
}

function createVuSegments(meterEl, count = VU_SEGMENT_COUNT) {
  const segEls = [];
  if (!meterEl) {
    return segEls;
  }
  const dummyState = vuSegmentState(0, 0, count);
  for (const seg of dummyState) {
    const el = document.createElement('div');
    el.className = `vu-seg zone-${seg.zone}`;
    segEls.push(el);
  }
  meterEl.replaceChildren(...segEls);
  return segEls;
}

function paintVuMeter(meterEl, segEls, rmsNorm, peakHoldNorm) {
  if (!meterEl || segEls.length === 0) {
    return;
  }
  const states = vuSegmentState(rmsNorm, peakHoldNorm, segEls.length);
  for (let i = 0; i < states.length; i += 1) {
    const st = states[i];
    segEls[i].classList.toggle('lit', st.lit);
    segEls[i].classList.toggle('peak', st.peakHold);
  }
  meterEl.dataset.rmsNorm = rmsNorm.toFixed(3);
  meterEl.dataset.peakNorm = peakHoldNorm.toFixed(3);
}

function isLocalMixer() {
  return Boolean(
    connector &&
      role !== 'idle' &&
      assignedPeerId !== null &&
      audioRouting.enabled &&
      audioRouting.mixerPeerId === assignedPeerId,
  );
}

function peerLabelById(peerId) {
  const match = peers.find((p) => p.peerId === peerId);
  if (match) {
    return match.displayName;
  }
  if (peerId === 0) {
    return $('display-name-input').value.trim() || 'Host';
  }
  return `Peer #${peerId}`;
}

function buildLocalProfilePayload() {
  const profile = currentProfile();
  const rawName = $('display-name-input')?.value ?? '';
  return {
    displayName: rawName.trim(),
    appType: profile.appType,
    supportedCc: profile.supportedCc ?? [],
    patternSchema: profile.patternSchema ?? null,
  };
}

function clearDisplayNameDebounce() {
  if (displayNameDebounceTimer !== null) {
    clearTimeout(displayNameDebounceTimer);
    displayNameDebounceTimer = null;
  }
}

function syncLocalProfileToSession(force = false) {
  if (!connector || role === 'idle') {
    return;
  }
  if (typeof connector.updatePeerProfile !== 'function') {
    return;
  }
  const payload = buildLocalProfilePayload();
  const signature = JSON.stringify(payload);
  if (!force && signature === lastSentProfileSignature) {
    return;
  }
  try {
    connector.updatePeerProfile(payload);
    lastSentProfileSignature = signature;
  } catch (err) {
    showError(String(err));
  }
}

function refreshStatusTextFromRoster() {
  if (!connector || assignedPeerId === null) {
    return;
  }
  const self = peers.find((p) => p.peerId === assignedPeerId);
  if (!self) {
    return;
  }
  if (role === 'host') {
    statusText.textContent = `Hosting as "${self.displayName}" (${self.appType})`;
  } else if (role === 'guest') {
    statusText.textContent = `Connected as Guest #${assignedPeerId} — "${self.displayName}" (${self.appType})`;
  }
}

function renderHostAudioControls() {
  if (!audioMixerSelect || !audioRoutingEnabledToggle) {
    return;
  }
  const hostName = peerLabelById(0);
  const guestPeers = peers.filter((p) => p.peerId !== 0);

  if (
    hostSelectedMixerPeerId !== 0 &&
    !guestPeers.some((p) => p.peerId === hostSelectedMixerPeerId)
  ) {
    hostSelectedMixerPeerId = 0;
  }

  const options = [];
  const hostOpt = document.createElement('option');
  hostOpt.value = '0';
  hostOpt.textContent = `Host (Self · ${hostName})`;
  options.push(hostOpt);

  for (const peer of guestPeers) {
    const opt = document.createElement('option');
    opt.value = String(peer.peerId);
    opt.textContent = `Guest #${peer.peerId} · ${peer.displayName} [${peer.appType}]`;
    options.push(opt);
  }

  audioMixerSelect.replaceChildren(...options);
  const selectedId =
    audioRouting.enabled && audioRouting.mixerPeerId != null
      ? audioRouting.mixerPeerId
      : hostSelectedMixerPeerId;
  audioMixerSelect.value = String(selectedId);
  audioRoutingEnabledToggle.checked = Boolean(audioRouting.enabled);
}

function syncAudioUiBadges() {
  const muteBtn = $('mute-btn');
  if (muteBtn) {
    if (synth.muted) {
      muteBtn.textContent =
        activeAudioStreamTarget !== null ? 'Local: MUTED (Streaming)' : 'Audio: MUTED';
    } else {
      muteBtn.textContent = 'Audio: ON';
    }
  }
  if (!audioStreamBadge) {
    return;
  }
  if (!connector || role === 'idle') {
    audioStreamBadge.hidden = true;
    return;
  }
  if (isLocalMixer()) {
    audioStreamBadge.hidden = false;
    audioStreamBadge.className = 'badge mixer-badge';
    audioStreamBadge.textContent = 'Mixer Role Active';
    return;
  }
  if (audioRouting.enabled && audioRouting.mixerPeerId != null) {
    const mixerName = peerLabelById(audioRouting.mixerPeerId);
    audioStreamBadge.hidden = false;
    audioStreamBadge.className = 'badge';
    if (activeAudioStreamTarget === audioRouting.mixerPeerId) {
      audioStreamBadge.textContent = `Streaming Audio -> ${mixerName}`;
    } else if (currentProfile().mode !== 'instrument') {
      audioStreamBadge.textContent = `Mixer: ${mixerName} (No Synth)`;
    } else if (role === 'guest' && (localPermissions & DEMO_PERMISSIONS.CAN_STREAM_AUDIO) === 0) {
      audioStreamBadge.textContent = `Mixer: ${mixerName} (Await Audio Perm)`;
    } else {
      audioStreamBadge.textContent = `Connecting Audio -> ${mixerName}`;
    }
    return;
  }
  audioStreamBadge.hidden = true;
}

function renderMixerConsole() {
  if (!audioMixerPanel || !mixerStripsContainer) {
    return;
  }
  if (!isLocalMixer()) {
    audioMixerPanel.hidden = true;
    mixerStripDom.clear();
    mixerStripsContainer.replaceChildren();
    return;
  }

  audioMixerPanel.hidden = false;
  const channels = mixerEngine.getChannelStates();
  const master = mixerEngine.getMasterState();

  mixerRoleBadge.textContent = `MIXER · ${channels.length} stream${channels.length === 1 ? '' : 's'}`;
  mixerMasterMuteBtn.classList.toggle('mute-active', master.muted);
  mixerMasterMuteBtn.setAttribute('aria-pressed', String(master.muted));
  mixerMasterFader.value = String(master.faderNorm);
  mixerMasterDb.textContent = master.dbText;

  mixerStripDom.clear();
  if (channels.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'mixer-empty';
    empty.textContent =
      'Mixer active — waiting for audio streams (grant CAN_STREAM_AUDIO to guests or enable an instrument).';
    mixerStripsContainer.replaceChildren(empty);
    return;
  }

  // Build channel strips using DOM text nodes only (never innerHTML).
  const nodes = channels.map((ch) => {
    const strip = document.createElement('div');
    strip.className = 'mixer-strip';
    strip.dataset.channelId = ch.id;

    const tag = document.createElement('span');
    tag.className = 'mixer-strip-tag';
    tag.textContent = ch.isLocal ? `LOCAL · ${ch.appType}` : `CH #${ch.peerId} · ${ch.appType}`;

    const name = document.createElement('div');
    name.className = 'mixer-strip-name';
    name.textContent = ch.label;

    const btnRow = document.createElement('div');
    btnRow.className = 'mixer-btn-row';

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = `mixer-mini-btn${ch.muted ? ' mute-active' : ''}`;
    muteBtn.textContent = 'M';
    muteBtn.title = 'Mute Channel';
    muteBtn.setAttribute('aria-pressed', String(ch.muted));

    const soloBtn = document.createElement('button');
    soloBtn.type = 'button';
    soloBtn.className = `mixer-mini-btn${ch.solo ? ' solo-active' : ''}`;
    soloBtn.textContent = 'S';
    soloBtn.title = 'Solo Channel';
    soloBtn.setAttribute('aria-pressed', String(ch.solo));

    btnRow.appendChild(muteBtn);
    btnRow.appendChild(soloBtn);

    const bay = document.createElement('div');
    bay.className = 'mixer-fader-bay';

    const scale = document.createElement('div');
    scale.className = 'mixer-scale';
    scale.setAttribute('aria-hidden', 'true');
    for (const mark of ['+6', '0', '-12', '-24', '-∞']) {
      const span = document.createElement('span');
      span.textContent = mark;
      scale.appendChild(span);
    }

    const faderWrap = document.createElement('div');
    faderWrap.className = 'mixer-fader-wrap';
    const faderEl = document.createElement('input');
    faderEl.type = 'range';
    faderEl.className = 'mixer-vslider';
    faderEl.min = '0';
    faderEl.max = '1';
    faderEl.step = '0.01';
    faderEl.value = String(ch.faderNorm);
    faderEl.setAttribute('aria-label', `${ch.label} Level`);
    faderWrap.appendChild(faderEl);

    const meterEl = document.createElement('div');
    meterEl.className = 'mixer-vu-meter';
    meterEl.dataset.rmsNorm = ch.rmsNorm.toFixed(3);
    meterEl.dataset.peakNorm = ch.peakHoldNorm.toFixed(3);
    const segEls = createVuSegments(meterEl);

    bay.appendChild(scale);
    bay.appendChild(faderWrap);
    bay.appendChild(meterEl);

    const dbEl = document.createElement('div');
    dbEl.className = 'mixer-db-readout';
    dbEl.textContent = ch.dbText;

    faderEl.addEventListener('input', (ev) => {
      mixerEngine.setChannelFader(ch.id, Number(ev.target.value));
      const updated = mixerEngine.getChannelStates().find((s) => s.id === ch.id);
      if (updated) {
        dbEl.textContent = updated.dbText;
      }
    });

    muteBtn.addEventListener('click', () => {
      mixerEngine.setChannelMute(ch.id, !muteBtn.classList.contains('mute-active'));
      renderMixerConsole();
    });

    soloBtn.addEventListener('click', () => {
      mixerEngine.setChannelSolo(ch.id, !soloBtn.classList.contains('solo-active'));
      renderMixerConsole();
    });

    strip.appendChild(tag);
    strip.appendChild(name);
    strip.appendChild(btnRow);
    strip.appendChild(bay);
    strip.appendChild(dbEl);

    mixerStripDom.set(ch.id, {
      meterEl,
      segEls,
      dbEl,
      faderEl,
      muteBtn,
      soloBtn,
    });
    return strip;
  });

  mixerStripsContainer.replaceChildren(...nodes);
}

function syncMixerRoleAndSources() {
  if (isLocalMixer()) {
    mixerEngine.adoptAudioContext(synth.ensureContext());
    if (currentProfile().mode === 'instrument') {
      const bus = synth.getLocalMonitorBus();
      const selfPeer = peers.find((p) => p.peerId === assignedPeerId);
      const localName = `${selfPeer?.displayName || $('display-name-input').value.trim() || 'Jammer'} (You)`;
      mixerEngine.setLocalSource(bus, {
        peerId: assignedPeerId,
        label: localName,
        appType: currentProfile().appType,
      });
      synth.setRoutedThroughMixer(true);
    } else {
      mixerEngine.removeLocalSource();
      synth.setRoutedThroughMixer(false);
    }
    for (const peer of peers) {
      mixerEngine.updateChannelMeta(`peer:${peer.peerId}`, {
        label: peer.displayName,
        appType: peer.appType,
        peerId: peer.peerId,
      });
    }
    renderMixerConsole();
  } else {
    synth.setRoutedThroughMixer(false);
    if (mixerEngine.channels.size > 0 || (audioMixerPanel && !audioMixerPanel.hidden)) {
      mixerEngine.destroy();
      renderMixerConsole();
    }
  }
}

async function syncOutboundAudioStream() {
  const canStreamOutbound =
    Boolean(connector) &&
    role !== 'idle' &&
    assignedPeerId !== null &&
    audioRouting.enabled &&
    audioRouting.mixerPeerId != null &&
    audioRouting.mixerPeerId !== assignedPeerId &&
    currentProfile().mode === 'instrument' &&
    (role === 'host' || (localPermissions & DEMO_PERMISSIONS.CAN_STREAM_AUDIO) !== 0);

  const target = audioRouting.mixerPeerId;

  if (!canStreamOutbound) {
    if (
      activeAudioStreamTarget !== null &&
      audioRouting.enabled &&
      audioRouting.mixerPeerId === activeAudioStreamTarget
    ) {
      try {
        connector?.stopAudioStream?.(activeAudioStreamTarget);
      } catch {
        // Ignore teardown errors.
      }
    }
    activeAudioStreamTarget = null;
    pendingAudioStreamTarget = null;
    synth.setStreamingActive(false);
    syncAudioUiBadges();
    return;
  }

  if (activeAudioStreamTarget !== null && activeAudioStreamTarget !== target) {
    activeAudioStreamTarget = null;
  }

  if (activeAudioStreamTarget === target || pendingAudioStreamTarget === target) {
    syncAudioUiBadges();
    return;
  }

  pendingAudioStreamTarget = target;
  synth.setStreamingActive(true);
  syncAudioUiBadges();

  const stream = synth.getOutputMediaStream();
  if (!stream || typeof connector.startAudioStream !== 'function') {
    pendingAudioStreamTarget = null;
    syncAudioUiBadges();
    return;
  }

  try {
    await connector.startAudioStream(stream, target);
    const stillValid =
      Boolean(connector) &&
      role !== 'idle' &&
      audioRouting.enabled &&
      audioRouting.mixerPeerId === target &&
      assignedPeerId !== target &&
      currentProfile().mode === 'instrument' &&
      (role === 'host' || (localPermissions & DEMO_PERMISSIONS.CAN_STREAM_AUDIO) !== 0);

    if (pendingAudioStreamTarget === target && stillValid) {
      activeAudioStreamTarget = target;
    } else {
      try {
        connector?.stopAudioStream?.(target);
      } catch {
        // Ignore teardown errors.
      }
    }
  } catch (err) {
    appendLog(`Outbound audio stream notice: ${String(err)}`, 'error');
  } finally {
    if (pendingAudioStreamTarget === target) {
      pendingAudioStreamTarget = null;
    }
    syncAudioUiBadges();
  }
}

function updateControlsUI() {
  const profile = currentProfile();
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

  const isInstrument = profile.mode === 'instrument';
  const isController = profile.mode === 'controller';
  const isVisualizer = profile.mode === 'visualizer';

  instrumentPanel.hidden = !isInstrument;
  controllerPanel.hidden = !isController;
  visualizerPanel.hidden = !isVisualizer;
  $('broadcast-pattern-btn').hidden = !isInstrument;

  if (isInstrument) {
    workspacePanelTitle.textContent = `3. ${profile.label} — 16-Step Sequencer & Live MIDI / CC`;
  } else if (isController) {
    workspacePanelTitle.textContent = '3. Dynamic Remote CC Controller (Roster-Discovered)';
  } else {
    workspacePanelTitle.textContent = '3. Synchronized Music Visualizer (Clock + MIDI Reactive)';
  }

  const patternAllowed =
    isInstrument &&
    (role === 'host' ||
      (role === 'guest' && (localPermissions & DEMO_PERMISSIONS.CAN_SEND_PATTERN) !== 0));
  $('broadcast-pattern-btn').disabled = !connector || !patternAllowed;

  transportStateBadge.textContent = transport.isPlaying ? 'Playing' : 'Stopped';
  bpmReadout.textContent = `${transport.bpm.toFixed(1)} BPM`;
}

function renderStepsGrid() {
  if (currentProfile().mode !== 'instrument') {
    stepsGrid.replaceChildren();
    return;
  }
  const buttons = [];
  for (let i = 0; i < PATTERN_STEPS; i += 1) {
    const step = steps[i] ?? { active: false, note: 60, velocity: 100 };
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
  const profile = currentProfile();
  const padSpecs =
    appProfileKey === 'jam909'
      ? [
          { label: 'Kick (36)', note: 36 },
          { label: 'Snare (38)', note: 38 },
          { label: 'Clap (39)', note: 39 },
          { label: 'Hat (42)', note: 42 },
        ]
      : appProfileKey === 'jam-fm'
        ? [60, 62, 63, 65, 67, 70, 72, 75].map((note) => ({ label: midiNoteName(note), note }))
        : [36, 38, 39, 41, 43, 46, 48, 51].map((note) => ({ label: midiNoteName(note), note }));

  const makePadNodes = (triggerLocalAudio) =>
    padSpecs.map(({ label, note }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pad-btn';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        if (triggerLocalAudio) {
          synth.triggerNote(appProfileKey, note, 115, 0);
        }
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

  padsGrid.replaceChildren(...makePadNodes(profile.mode === 'instrument'));
  controllerPadsGrid.replaceChildren(...makePadNodes(false));
}

function renderLocalCcSliders() {
  const profile = currentProfile();
  const specs = profile.supportedCc ?? [];
  const rows = specs.map((spec) => {
    const wrap = document.createElement('div');
    wrap.className = 'cc-slider-row';

    const label = document.createElement('label');
    const inputId = `local-cc-${spec.cc}`;
    label.htmlFor = inputId;

    const valSpan = document.createElement('span');
    valSpan.id = `local-cc-val-${spec.cc}`;
    const currentVal = synth.getCcValue(spec.cc, spec.is_14bit);
    valSpan.textContent = String(currentVal);

    const bitsTag = spec.is_14bit ? ' (14-bit)' : '';
    label.textContent = `CC ${spec.cc} ${spec.name}${bitsTag}: `;
    label.appendChild(valSpan);

    const input = document.createElement('input');
    input.id = inputId;
    input.type = 'range';
    input.min = String(spec.min);
    input.max = String(spec.max);
    input.value = String(currentVal);
    input.dataset.cc = String(spec.cc);
    input.dataset.is14bit = spec.is_14bit ? '1' : '0';

    input.addEventListener('input', () => {
      const value = Number(input.value);
      valSpan.textContent = String(value);
      synth.applyMidiCC(spec.cc, value, spec.is_14bit);
      if (connector) {
        try {
          connector.sendMidiCC('broadcast', 0, spec.cc, value, spec.is_14bit);
        } catch {
          // Ignore if guest lacks CAN_SEND_CC.
        }
      }
    });

    wrap.appendChild(label);
    wrap.appendChild(input);
    return wrap;
  });

  localCcContainer.replaceChildren(...rows);
}

function syncLocalCcSlidersFromSynth() {
  const profile = currentProfile();
  for (const spec of profile.supportedCc ?? []) {
    const input = $(`local-cc-${spec.cc}`);
    const valSpan = $(`local-cc-val-${spec.cc}`);
    if (input && valSpan) {
      const val = synth.getCcValue(spec.cc, spec.is_14bit);
      input.value = String(val);
      valSpan.textContent = String(val);
    }
  }
}

function renderRemoteControllerPanel() {
  const targets = remoteController.getTargets();
  if (targets.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'subtitle';
    empty.textContent =
      'No remote peers with advertised supported_cc parameters yet. Connect to a JamConnect session with 303, 909, or FM Synth peers.';
    remoteCcContainer.replaceChildren(empty);
    return;
  }

  const ccEnabled = !connector || canSendCc();

  // Strictly DOM text nodes only — never innerHTML — to prevent XSS from untrusted peer names or CC names.
  const cards = targets.map((target) => {
    const card = document.createElement('div');
    card.className = 'cc-target-card';

    const header = document.createElement('div');
    header.className = 'row';
    header.style.justifyContent = 'space-between';

    const title = document.createElement('strong');
    const roleTag = target.peerId === 0 ? 'HOST' : `PEER #${target.peerId}`;
    title.textContent = `${target.displayName} [${target.appType}]`;

    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = roleTag;

    header.appendChild(title);
    header.appendChild(badge);
    card.appendChild(header);

    for (const ctrl of target.controls) {
      const row = document.createElement('div');
      row.className = 'cc-slider-row';

      const label = document.createElement('label');
      const sliderId = `remote-cc-${target.peerId}-${ctrl.cc}`;
      label.htmlFor = sliderId;

      const valueSpan = document.createElement('span');
      valueSpan.id = `remote-cc-val-${target.peerId}-${ctrl.cc}`;
      const currentVal = remoteController.getControlValue(target.peerId, ctrl.cc);
      valueSpan.textContent = String(currentVal);

      const resolution = ctrl.is14bit ? ' 14-bit' : '';
      label.textContent = `CC ${ctrl.cc} · ${ctrl.name} (${ctrl.min}–${ctrl.max}${resolution}): `;
      label.appendChild(valueSpan);

      const input = document.createElement('input');
      input.id = sliderId;
      input.type = 'range';
      input.min = String(ctrl.min);
      input.max = String(ctrl.max);
      input.value = String(currentVal);
      input.disabled = !ccEnabled;

      input.addEventListener('input', () => {
        const raw = Number(input.value);
        const dispatched = remoteController.setControlValue(
          target.peerId,
          ctrl.cc,
          raw,
          (dest, ch, ccNum, val, is14) => {
            if (connector) {
              try {
                connector.sendMidiCC(dest, ch, ccNum, val, is14);
              } catch (err) {
                showError(String(err));
              }
            }
          },
        );
        if (dispatched) {
          valueSpan.textContent = String(dispatched.value);
        }
      });

      row.appendChild(label);
      row.appendChild(input);
      card.appendChild(row);
    }

    return card;
  });

  remoteCcContainer.replaceChildren(...cards);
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

    const leftGroup = document.createElement('div');
    leftGroup.className = 'row';

    const info = document.createElement('span');
    const rttMs = Math.round((peer.rttUs ?? 0) / 1000);
    const tag = peer.peerId === 0 ? 'HOST' : `GUEST #${peer.peerId}`;
    const ccCount = Array.isArray(peer.supportedCc) ? peer.supportedCc.length : 0;
    const ccNote = ccCount > 0 ? ` · ${ccCount} CC` : '';
    info.textContent = `${peer.displayName} [${peer.appType}] · ${tag} · ${rttMs} ms${ccNote}`;
    leftGroup.appendChild(info);

    if (audioRouting.enabled && audioRouting.mixerPeerId === peer.peerId) {
      const mixerBadge = document.createElement('span');
      mixerBadge.className = 'badge mixer-badge';
      mixerBadge.textContent = 'MIXER';
      leftGroup.appendChild(mixerBadge);
    }

    top.appendChild(leftGroup);

    const actionGroup = document.createElement('div');
    actionGroup.className = 'row';

    if (role === 'host') {
      const isMixer = Boolean(audioRouting.enabled && audioRouting.mixerPeerId === peer.peerId);
      const mixerBtn = document.createElement('button');
      mixerBtn.type = 'button';
      mixerBtn.className = isMixer ? 'amber mixer-assign-btn' : 'secondary mixer-assign-btn';
      mixerBtn.dataset.peerId = String(peer.peerId);
      mixerBtn.dataset.mixerAction = isMixer ? 'unassign' : 'assign';
      mixerBtn.textContent = isMixer ? 'Unassign Mixer' : 'Assign Mixer';
      mixerBtn.addEventListener('click', () => {
        synth.ensureContext();
        try {
          if (isMixer) {
            connector?.setAudioRouting(false, null);
          } else {
            hostSelectedMixerPeerId = peer.peerId;
            connector?.setAudioRouting(true, peer.peerId);
          }
        } catch (err) {
          showError(String(err));
        }
      });
      actionGroup.appendChild(mixerBtn);
    }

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
      actionGroup.appendChild(kickBtn);
    }

    if (actionGroup.children.length > 0) {
      top.appendChild(actionGroup);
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
        ['Audio', DEMO_PERMISSIONS.CAN_STREAM_AUDIO],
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
      audioRouting = connector?.getAudioRouting?.() ?? { enabled: false, mixerPeerId: null };
      statusDot.className = 'status-dot online';
      statusText.textContent = `Connected as Guest #${assignedPeerId}`;
      $('guest-qr-wrap').hidden = true;
      appendLog(`Welcome received (Guest #${assignedPeerId}, BPM ${transport.bpm})`, 'highlight');
      syncMixerRoleAndSources();
      void syncOutboundAudioStream();
      syncAudioUiBadges();
      updateControlsUI();
      break;
    case 'peerJoined':
      appendLog(`Peer joined: ${event.peer.displayName} [${event.peer.appType}]`, 'highlight');
      break;
    case 'peerLeft':
      appendLog(`Peer #${event.peerId} left (${event.reason.type})`);
      break;
    case 'hostDisconnected':
      clearDisplayNameDebounce();
      lastSentProfileSignature = null;
      assignedPeerId = null;
      localPermissions = DEMO_PERMISSIONS.NONE;
      audioRouting = { enabled: false, mixerPeerId: null };
      activeAudioStreamTarget = null;
      pendingAudioStreamTarget = null;
      peers = [];
      remoteController.updateRoster([], null);
      synth.setStreamingActive(false);
      try {
        connector?.stopAudioStream?.();
      } catch {
        // Ignore cleanup errors.
      }
      statusDot.className = 'status-dot';
      statusText.textContent = `Host disconnected (${event.reason.type}) — audio free-running`;
      appendLog(`Host disconnected (${event.reason.type})`, 'error');
      renderHostAudioControls();
      syncMixerRoleAndSources();
      renderRoster();
      renderRemoteControllerPanel();
      syncAudioUiBadges();
      updateControlsUI();
      break;
    case 'rosterUpdated':
      peers = event.peers;
      remoteController.updateRoster(peers, assignedPeerId);
      refreshStatusTextFromRoster();
      renderHostAudioControls();
      renderRoster();
      renderRemoteControllerPanel();
      syncMixerRoleAndSources();
      syncAudioUiBadges();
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
      renderRemoteControllerPanel();
      if (assignedPeerId === event.peerId) {
        void syncOutboundAudioStream();
        syncAudioUiBadges();
      }
      updateControlsUI();
      appendLog(
        `Permissions updated for peer #${event.peerId} (mask 0x${event.permissions.toString(16)})`,
      );
      break;
    case 'audioRoutingChanged':
      audioRouting = event.routing ?? { enabled: false, mixerPeerId: null };
      if (role === 'host' && audioRouting.mixerPeerId != null) {
        hostSelectedMixerPeerId = audioRouting.mixerPeerId;
      }
      if (
        activeAudioStreamTarget !== null &&
        (!audioRouting.enabled || audioRouting.mixerPeerId !== activeAudioStreamTarget)
      ) {
        activeAudioStreamTarget = null;
        pendingAudioStreamTarget = null;
      }
      renderHostAudioControls();
      renderRoster();
      syncMixerRoleAndSources();
      void syncOutboundAudioStream();
      syncAudioUiBadges();
      appendLog(
        audioRouting.enabled
          ? `Audio streaming enabled -> Mixer #${audioRouting.mixerPeerId}`
          : 'Audio streaming disabled',
        'highlight',
      );
      break;
    case 'audioSignalReceived':
      if (event.signal?.kind === 'stop' && event.sender === activeAudioStreamTarget) {
        activeAudioStreamTarget = null;
        syncAudioUiBadges();
      }
      if (event.signal?.kind && event.signal.kind !== 'iceCandidate') {
        appendLog(`Audio signal (${event.signal.kind}) from #${event.sender}`);
      }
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
        const delaySec = Math.max(
          0,
          (ev.scheduledLocalTimeUs - performance.now() * 1000) / 1_000_000,
        );
        synth.triggerNote(appProfileKey, ev.note, ev.velocity, delaySec);
        visualizer.onMidiNote({
          sender: ev.sender,
          note: ev.note,
          velocity: ev.velocity,
          isOn: ev.isOn,
        });
        appendLog(`MIDI Note from #${ev.sender}: ${midiNoteName(ev.note)} vel ${ev.velocity}`);
      } else if (ev.kind === 'controlChange') {
        const applied = synth.applyMidiCC(ev.cc, ev.value, ev.is14bit);
        if (applied) {
          syncLocalCcSlidersFromSynth();
        }
        visualizer.onMidiCC({ cc: ev.cc, value: ev.value, is14bit: ev.is14bit });
        if (remoteController.recordIncomingCc(ev.sender, ev.cc, ev.value)) {
          const slider = $(`remote-cc-${ev.sender}-${ev.cc}`);
          const valSpan = $(`remote-cc-val-${ev.sender}-${ev.cc}`);
          if (slider && valSpan) {
            slider.value = String(ev.value);
            valSpan.textContent = String(ev.value);
          }
        }
        appendLog(`MIDI CC ${ev.cc}=${ev.value} from #${ev.sender}`);
      }
      break;
    }
    case 'patternReceived': {
      const decoded = decodePatternForSchema(event.schemaVersion, event.payload);
      if (decoded) {
        steps = decoded.steps;
        if (decoded.fmPatch) {
          synth.applyFmPatch(decoded.fmPatch);
          syncLocalCcSlidersFromSynth();
        }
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

function handleRemoteAudioEvent(event) {
  if (event.type === 'added') {
    if (!isLocalMixer()) {
      return;
    }
    const peerInfo = peers.find((p) => p.peerId === event.peerId);
    mixerEngine.adoptAudioContext(synth.ensureContext());
    mixerEngine.addRemoteStream(event.peerId, event.stream, {
      label: peerInfo?.displayName || `Peer #${event.peerId}`,
      appType: peerInfo?.appType || 'audio',
    });
    renderMixerConsole();
    appendLog(`Mixer connected audio stream from Peer #${event.peerId}`, 'highlight');
  } else if (event.type === 'removed') {
    mixerEngine.removeRemoteStream(event.peerId);
    renderMixerConsole();
    appendLog(`Mixer removed audio stream from Peer #${event.peerId}`);
  }
}

function disconnectSession() {
  stopQrScanner();
  clearDisplayNameDebounce();
  lastSentProfileSignature = null;
  synth.setStreamingActive(false);
  synth.setRoutedThroughMixer(false);
  mixerEngine.destroy();
  if (connector) {
    try {
      connector.stopAudioStream?.();
    } catch {
      // Ignore cleanup errors.
    }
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
  audioRouting = { enabled: false, mixerPeerId: null };
  hostSelectedMixerPeerId = 0;
  activeAudioStreamTarget = null;
  pendingAudioStreamTarget = null;
  peers = [];
  remoteController.updateRoster([], null);
  lastTriggeredTotalStep = -1;
  activeStepIndex = -1;
  statusDot.className = 'status-dot';
  statusText.textContent = 'Offline — pick Host or Guest below';
  syncBadge.textContent = 'Sync: --';
  $('host-qr-wrap').hidden = true;
  $('guest-qr-wrap').hidden = true;
  renderHostAudioControls();
  renderMixerConsole();
  renderRoster();
  renderRemoteControllerPanel();
  renderStepsGrid();
  syncAudioUiBadges();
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

  const profile = currentProfile();
  const displayName = $('display-name-input').value.trim() || 'Host';
  const initialBpm = Number($('bpm-input').value) || 120;

  try {
    connector = wasmModule.JamConnector.createHost({
      displayName,
      appType: profile.appType,
      appVersion: '0.1.0',
      patternSchema: profile.patternSchema,
      supportedCc: profile.supportedCc,
      initialBpm,
      quantum: 4,
      defaultGuestPermissions: DEMO_PERMISSIONS.DEFAULT_GUEST,
    });
    connector.setEventCallback(handleAppEvent);
    connector.setRemoteAudioCallback?.(handleRemoteAudioEvent);
    role = 'host';
    assignedPeerId = 0;
    localPermissions = DEMO_PERMISSIONS.ALL;
    peers = [
      {
        peerId: 0,
        displayName,
        appType: profile.appType,
        permissions: DEMO_PERMISSIONS.ALL,
        rttUs: 0,
        patternSchema: profile.patternSchema,
        supportedCc: profile.supportedCc,
      },
    ];
    remoteController.updateRoster(peers, assignedPeerId);
    lastSentProfileSignature = JSON.stringify(buildLocalProfilePayload());
    statusDot.className = 'status-dot online';
    statusText.textContent = `Hosting as "${displayName}" (${profile.appType})`;
    syncBadge.textContent = 'Clock Authority';
    appendLog(`Started Host session (${profile.appType}, ${initialBpm} BPM)`, 'highlight');
    renderHostAudioControls();
    renderRoster();
    renderMixerConsole();
    syncAudioUiBadges();
    updateControlsUI();
    renderRemoteControllerPanel();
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

  const profile = currentProfile();
  const displayName = $('display-name-input').value.trim() || 'Guest';

  try {
    connector = wasmModule.JamConnector.createGuest({
      displayName,
      appType: profile.appType,
      appVersion: '0.1.0',
      patternSchema: profile.patternSchema,
      supportedCc: profile.supportedCc,
    });
    connector.setEventCallback(handleAppEvent);
    connector.setRemoteAudioCallback?.(handleRemoteAudioEvent);
    role = 'guest';
    lastSentProfileSignature = JSON.stringify(buildLocalProfilePayload());
    statusDot.className = 'status-dot pending';
    statusText.textContent = `Guest "${displayName}" ready — paste or scan Host JC1: invite`;
    syncBadge.textContent = 'Sync: waiting';
    appendLog(`Initialized Guest (${profile.appType})`, 'highlight');
    renderHostAudioControls();
    renderMixerConsole();
    syncAudioUiBadges();
    updateControlsUI();
    renderRemoteControllerPanel();
  } catch (err) {
    showError(String(err));
  }
}

// High-resolution lookahead & visualizer loop driven directly by Rust/WASM `getClockReading()`
function clockLoop(nowMs) {
  let reading = {
    isPlaying: false,
    beat: 0,
    phase: 0,
    bpm: transport.bpm,
    quantum: transport.quantum,
  };

  if (connector) {
    try {
      const snap = connector.getClockState();
      reading = connector.getClockReading(undefined);
      const pos = beatToTransportPosition(reading.beat, reading.quantum);

      ledClock.textContent = `${String(pos.bar).padStart(2, '0')} : ${pos.beatInBar} : ${pos.sixteenthInBeat}`;
      const offsetMs = (snap.currentOffsetUs / 1000).toFixed(1);
      clockMeta.textContent = `Offset: ${offsetMs} ms · Rev: ${snap.transport.revision}`;

      if (
        currentProfile().mode === 'instrument' &&
        reading.isPlaying &&
        pos.totalStep !== lastTriggeredTotalStep
      ) {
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

  if (isLocalMixer()) {
    const meterSnap = mixerEngine.sampleMeters(nowMs);
    for (const ch of meterSnap.channels) {
      const dom = mixerStripDom.get(ch.id);
      if (dom) {
        paintVuMeter(dom.meterEl, dom.segEls, ch.rmsNorm, ch.peakHoldNorm);
        dom.dbEl.textContent = ch.dbText;
      }
    }
    paintVuMeter(
      mixerMasterVu,
      masterVuSegments,
      meterSnap.master.rmsNorm,
      meterSnap.master.peakHoldNorm,
    );
    mixerMasterDb.textContent = meterSnap.master.dbText;
  }

  if (currentProfile().mode === 'visualizer' && visualizerCanvas) {
    // Optional bonus: when the active Mixer peer happens to run Visualizer, feed master spectrum bins.
    if (isLocalMixer()) {
      const bins = mixerEngine.sampleMasterSpectrum();
      if (bins) {
        visualizer.onAudioSpectrum(bins);
      }
    }
    const state = visualizer.updateClock(reading, nowMs);
    const ctx = visualizerCanvas.getContext('2d');
    if (ctx) {
      visualizer.renderToCanvas(ctx, visualizerCanvas.width, visualizerCanvas.height);
    }
    const pulsePct = Math.round(state.beatPulse * 100);
    vizStatsBadge.textContent = `Beat Pulse: ${pulsePct}% · Step: ${state.activeStep >= 0 ? state.activeStep + 1 : '--'} · Bursts: ${state.burstCount}`;
  }

  requestAnimationFrame(clockLoop);
}

// Bind UI events
const displayNameInput = $('display-name-input');
if (displayNameInput) {
  displayNameInput.addEventListener('input', () => {
    clearDisplayNameDebounce();
    if (!connector || role === 'idle') {
      return;
    }
    displayNameDebounceTimer = setTimeout(() => {
      displayNameDebounceTimer = null;
      syncLocalProfileToSession();
    }, 200);
  });
  displayNameInput.addEventListener('change', () => {
    clearDisplayNameDebounce();
    syncLocalProfileToSession();
  });
}

$('app-profile-select').addEventListener('change', (ev) => {
  appProfileKey = ev.target.value;
  const profile = currentProfile();
  steps = structuredClone(profile.defaultSteps);
  lastTriggeredTotalStep = -1;
  activeStepIndex = -1;
  if (role === 'host' && peers.length === 1 && peers[0].peerId === 0) {
    peers = [
      {
        ...peers[0],
        appType: profile.appType,
        patternSchema: profile.patternSchema,
        supportedCc: profile.supportedCc,
      },
    ];
    remoteController.updateRoster(peers, assignedPeerId);
  }
  renderStepsGrid();
  renderLivePads();
  renderLocalCcSliders();
  renderHostAudioControls();
  renderRoster();
  renderRemoteControllerPanel();
  syncMixerRoleAndSources();
  void syncOutboundAudioStream();
  updateControlsUI();
  if (connector) {
    syncLocalProfileToSession();
    appendLog(`Switched mode to ${profile.label} (${profile.appType}) and updated session profile.`);
  }
});

$('mute-btn').addEventListener('click', () => {
  synth.ensureContext();
  synth.setMuted(!synth.muted);
  syncAudioUiBadges();
});

audioRoutingEnabledToggle.addEventListener('change', () => {
  if (!connector || role !== 'host') return;
  synth.ensureContext();
  const enabled = audioRoutingEnabledToggle.checked;
  const target = Number(audioMixerSelect.value);
  hostSelectedMixerPeerId = Number.isFinite(target) ? target : 0;
  try {
    connector.setAudioRouting(enabled, enabled ? hostSelectedMixerPeerId : null);
  } catch (err) {
    showError(String(err));
  }
});

audioMixerSelect.addEventListener('change', () => {
  const target = Number(audioMixerSelect.value);
  hostSelectedMixerPeerId = Number.isFinite(target) ? target : 0;
  if (!connector || role !== 'host') return;
  synth.ensureContext();
  if (audioRoutingEnabledToggle.checked) {
    try {
      connector.setAudioRouting(true, hostSelectedMixerPeerId);
    } catch (err) {
      showError(String(err));
    }
  }
});

mixerMasterFader.addEventListener('input', (ev) => {
  const val = Number(ev.target.value);
  mixerEngine.setMasterFader(val);
  const master = mixerEngine.getMasterState();
  mixerMasterDb.textContent = master.dbText;
});

mixerMasterMuteBtn.addEventListener('click', () => {
  const nextMuted = !mixerEngine.masterMuted;
  mixerEngine.setMasterMute(nextMuted);
  const master = mixerEngine.getMasterState();
  mixerMasterMuteBtn.classList.toggle('mute-active', master.muted);
  mixerMasterMuteBtn.setAttribute('aria-pressed', String(master.muted));
  mixerMasterDb.textContent = master.dbText;
});

$('start-host-btn').addEventListener('click', startHost);
$('start-guest-btn').addEventListener('click', startGuest);
$('disconnect-btn').addEventListener('click', disconnectSession);
$('clear-log-btn').addEventListener('click', () => eventLog.replaceChildren());

$('viz-test-note-btn').addEventListener('click', () => {
  const note = 48 + Math.floor(Math.random() * 24);
  visualizer.onMidiNote({ sender: 0, note, velocity: 118, isOn: true });
  appendLog(`Triggered local visualizer burst (${midiNoteName(note)})`);
});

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
    appendLog(
      `Invite ready for Guest #${invite.peerId} (${invite.payload.length} chars)`,
      'highlight',
    );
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
    appendLog(
      `Applied Guest #${pendingInvitePeerId} answer — establishing WebRTC DataChannels...`,
      'highlight',
    );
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
  const profile = currentProfile();
  if (!profile.patternSchema) return;
  const bytes = encodePatternForProfile(appProfileKey, steps, synth.getFmPatch());
  try {
    connector.sendPattern('broadcast', profile.appType, profile.patternSchema, bytes, undefined);
    appendLog(`Broadcasted ${bytes.length}-byte pattern (${profile.patternSchema})`, 'highlight');
  } catch (err) {
    showError(String(err));
  }
});

async function boot() {
  masterVuSegments = createVuSegments(mixerMasterVu);
  renderStepsGrid();
  renderLivePads();
  renderLocalCcSliders();
  renderRemoteControllerPanel();
  renderHostAudioControls();
  renderMixerConsole();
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
    appendLog(
      'WASM bundle not found at ../pkg/jamconnector_bindings_wasm.js — run `npm run build:wasm`',
    );
  }

  requestAnimationFrame(clockLoop);
}

void boot();
