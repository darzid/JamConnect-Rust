/**
 * Dynamic remote MIDI CC controller state model for `app_type: "controller"`.
 * Discovers peers' `PeerHello.supported_cc` descriptors from `RosterUpdate` events,
 * sanitizes control ranges, tracks live values, and dispatches unicast or broadcast `MidiCC`.
 */

function sanitizeCcSpec(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const cc = Number(raw.cc);
  if (!Number.isInteger(cc) || cc < 0 || cc > 127) {
    return null;
  }
  const is14bit = Boolean(raw.is_14bit ?? raw.is14bit);
  const hardMax = is14bit ? 16383 : 127;
  const rawMin = Number.isFinite(raw.min) ? Math.round(raw.min) : 0;
  const rawMax = Number.isFinite(raw.max) ? Math.round(raw.max) : hardMax;
  const min = Math.max(0, Math.min(hardMax, rawMin));
  const max = Math.max(min, Math.min(hardMax, rawMax));
  const nameRaw = typeof raw.name === 'string' ? raw.name.trim() : '';
  const name = nameRaw.length > 0 ? nameRaw.slice(0, 48) : `CC ${cc}`;

  return { cc, name, min, max, is14bit };
}

/**
 * Convert a numeric `peerId` into the `JamConnector.sendMidiCC` target descriptor.
 */
export function buildTargetPeer(peerId) {
  if (peerId === 'broadcast') {
    return 'broadcast';
  }
  return peerId === 0 ? 'host' : { peer: peerId };
}

/**
 * Discover all peers from a `RosterUpdate` that advertise at least one valid `supportedCc` parameter.
 */
export function discoverControllablePeers(roster, selfPeerId = null) {
  if (!Array.isArray(roster)) {
    return [];
  }
  const discovered = [];
  for (const peer of roster) {
    if (!peer || typeof peer.peerId !== 'number') {
      continue;
    }
    if (selfPeerId !== null && peer.peerId === selfPeerId) {
      continue;
    }
    const rawSpecs = Array.isArray(peer.supportedCc)
      ? peer.supportedCc
      : Array.isArray(peer.supported_cc)
        ? peer.supported_cc
        : [];
    const seenCc = new Set();
    const controls = [];
    for (const raw of rawSpecs) {
      const spec = sanitizeCcSpec(raw);
      if (spec && !seenCc.has(spec.cc)) {
        seenCc.add(spec.cc);
        controls.push(spec);
      }
    }
    if (controls.length === 0) {
      continue;
    }
    discovered.push({
      peerId: peer.peerId,
      displayName: String(peer.displayName ?? `Peer #${peer.peerId}`),
      appType: String(peer.appType ?? 'unknown'),
      rttUs: Number(peer.rttUs ?? 0),
      controls,
    });
  }
  return discovered;
}

/**
 * Pure controller state manager tracking discovered peer CCs and sending clamped `MidiCC`.
 */
export class RemoteCcController {
  constructor() {
    this.targets = [];
    this.values = new Map(); // key: `${peerId}:${cc}` -> number
  }

  updateRoster(roster, selfPeerId = null) {
    this.targets = discoverControllablePeers(roster, selfPeerId);
    const activeKeys = new Set();
    for (const target of this.targets) {
      for (const ctrl of target.controls) {
        const key = `${target.peerId}:${ctrl.cc}`;
        activeKeys.add(key);
        if (!this.values.has(key)) {
          this.values.set(key, Math.round((ctrl.min + ctrl.max) / 2));
        } else {
          const prev = this.values.get(key);
          this.values.set(key, Math.max(ctrl.min, Math.min(ctrl.max, prev)));
        }
      }
    }
    for (const key of this.values.keys()) {
      if (!activeKeys.has(key)) {
        this.values.delete(key);
      }
    }
    return this.targets;
  }

  getTargets() {
    return this.targets;
  }

  getControlSpec(peerId, cc) {
    const target = this.targets.find((t) => t.peerId === peerId);
    return target?.controls.find((c) => c.cc === cc) ?? null;
  }

  getControlValue(peerId, cc) {
    const key = `${peerId}:${cc}`;
    if (this.values.has(key)) {
      return this.values.get(key);
    }
    const spec = this.getControlSpec(peerId, cc);
    return spec ? Math.round((spec.min + spec.max) / 2) : 0;
  }

  recordIncomingCc(senderPeerId, cc, value) {
    const spec = this.getControlSpec(senderPeerId, cc);
    if (!spec) {
      return false;
    }
    const clamped = Math.max(spec.min, Math.min(spec.max, Math.round(value)));
    this.values.set(`${senderPeerId}:${cc}`, clamped);
    return true;
  }

  /**
   * Clamp and dispatch a CC change to the target peer (or `'broadcast'`).
   */
  setControlValue(peerId, cc, rawValue, sendMidiCc, channel = 0) {
    const spec = this.getControlSpec(peerId, cc);
    if (!spec) {
      return null;
    }
    const safeVal = Number.isFinite(rawValue) ? Math.round(rawValue) : spec.min;
    const value = Math.max(spec.min, Math.min(spec.max, safeVal));
    this.values.set(`${peerId}:${cc}`, value);

    const target = buildTargetPeer(peerId);
    if (typeof sendMidiCc === 'function') {
      sendMidiCc(target, channel, spec.cc, value, spec.is14bit);
    }
    return {
      target,
      peerId,
      channel,
      cc: spec.cc,
      name: spec.name,
      value,
      is14bit: spec.is14bit,
    };
  }
}
