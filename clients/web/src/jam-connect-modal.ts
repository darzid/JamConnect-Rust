import { BrowserQrScanner } from './qr-scanner.ts';
import {
  Permissions,
  clampAudioLatencyCompMs,
  type AnswerPayload,
  type AppEvent,
  type AudioRoutingState,
  type InvitePayload,
  type JamConnectorLike,
  type PeerInfo,
  type PeerProfileUpdate,
  type QrFrameDecoder,
  type SyncQuality,
  type TargetPeer,
  type TransportState,
} from './types.ts';

export type SessionRole = 'idle' | 'host' | 'guest';

export type SignalingPhase =
  | 'idle'
  | 'creatingInvite'
  | 'acceptingInvite'
  | 'completingHandshake';

export interface JamConnectControllerOptions {
  /**
   * Milliseconds to wait after `completeHandshake()` (Host) or active ICE
   * negotiation (Guest) before surfacing a handshake timeout diagnostic if
   * `peerJoined` / `welcomeReceived` has not arrived. Set to `0` to disable.
   * Defaults to `15_000`.
   */
  handshakeTimeoutMs?: number;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;

export interface ParamControlState {
  incomingRequests: number[];
  outgoingPending: number[];
  activeGrantsAsRequester: number[];
  activeGrantsAsTarget: number[];
}

export interface ModalViewState {
  role: SessionRole;
  connected: boolean;
  connectorVersion: string | null;
  assignedPeerId: number | null;
  localPermissions: number;
  audioRouting: AudioRoutingState;
  paramControl: ParamControlState;
  transport: TransportState;
  peers: PeerInfo[];
  syncQuality: SyncQuality | null;
  audioLatencyCompMs: number;
  pendingInvite: InvitePayload | null;
  pendingAnswer: AnswerPayload | null;
  signalingBusy: boolean;
  signalingPhase: SignalingPhase;
  statusText: string;
  errorText: string | null;
}

const DEFAULT_TRANSPORT: TransportState = {
  revision: 0,
  isPlaying: false,
  bpm: 120,
  anchorHostTimeUs: 0,
  anchorBeat: 0,
  quantum: 4,
};

function emptyParamControlState(): ParamControlState {
  return {
    incomingRequests: [],
    outgoingPending: [],
    activeGrantsAsRequester: [],
    activeGrantsAsTarget: [],
  };
}

/**
 * Pure UI state controller backing `<jam-connect-modal>`.
 * Separated from Shadow DOM plumbing so all Host/Guest flows, dual permission gating,
 * latency clamping, and XSS-safe peer roster updates can be unit tested directly in Node.
 */
export class JamConnectController {
  private connector: JamConnectorLike | null = null;
  private state: ModalViewState;
  private listeners: Array<(state: ModalViewState) => void> = [];
  private handshakeTimeoutMs: number;
  private sessionGen = 0;
  private inFlightInvite: Promise<InvitePayload> | null = null;
  private inFlightAccept: { payload: string; promise: Promise<AnswerPayload> } | null = null;
  private inFlightComplete: Promise<void> | null = null;
  private handshakeWatchdogs = new Map<number, ReturnType<typeof setTimeout>>();
  private lastIceStates = new Map<number, string>();

  constructor(options?: JamConnectControllerOptions) {
    const rawTimeout = options?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.handshakeTimeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 0 ? Math.trunc(rawTimeout) : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.state = {
      role: 'idle',
      connected: false,
      connectorVersion: null,
      assignedPeerId: null,
      localPermissions: Permissions.NONE,
      audioRouting: { enabled: false, mixerPeerId: null },
      paramControl: emptyParamControlState(),
      transport: { ...DEFAULT_TRANSPORT },
      peers: [],
      syncQuality: null,
      audioLatencyCompMs: 0,
      pendingInvite: null,
      pendingAnswer: null,
      signalingBusy: false,
      signalingPhase: 'idle',
      statusText: 'Offline',
      errorText: null,
    };
  }

  getState(): ModalViewState {
    return {
      ...this.state,
      audioRouting: { ...this.state.audioRouting },
      paramControl: {
        incomingRequests: [...this.state.paramControl.incomingRequests],
        outgoingPending: [...this.state.paramControl.outgoingPending],
        activeGrantsAsRequester: [...this.state.paramControl.activeGrantsAsRequester],
        activeGrantsAsTarget: [...this.state.paramControl.activeGrantsAsTarget],
      },
      transport: { ...this.state.transport },
      peers: this.state.peers.map((p) => ({ ...p })),
      syncQuality: this.state.syncQuality ? { ...this.state.syncQuality } : null,
    };
  }

  subscribe(listener: (state: ModalViewState) => void): () => void {
    this.listeners.push(listener);
    listener(this.getState());
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  attachConnector(role: 'host' | 'guest', connector: JamConnectorLike): void {
    this.sessionGen += 1;
    this.inFlightInvite = null;
    this.inFlightAccept = null;
    this.inFlightComplete = null;
    this.clearAllWatchdogs();
    this.lastIceStates.clear();

    this.connector = connector;
    this.state.role = role;
    this.state.connected = role === 'host';
    this.state.connectorVersion = connector.getVersion();
    this.state.assignedPeerId = role === 'host' ? 0 : null;
    this.state.localPermissions = role === 'host' ? Permissions.ALL : Permissions.NONE;
    this.state.audioRouting = this.readConnectorAudioRouting();
    this.state.paramControl = emptyParamControlState();
    this.state.pendingInvite = null;
    this.state.pendingAnswer = null;
    this.state.signalingBusy = false;
    this.state.signalingPhase = 'idle';
    this.state.errorText = null;
    this.state.statusText = role === 'host' ? 'Hosting session' : 'Ready to join';

    connector.setEventCallback((event) => this.handleEvent(event));
    this.emit();
  }

  get connectorVersion(): string | null {
    return this.state.connectorVersion;
  }

  get isLocalMixer(): boolean {
    return Boolean(
      this.state.connected &&
        this.state.assignedPeerId !== null &&
        this.state.audioRouting.enabled &&
        this.state.audioRouting.mixerPeerId === this.state.assignedPeerId,
    );
  }

  get canControlTransport(): boolean {
    return (
      this.state.role === 'host' ||
      (this.state.connected && (this.state.localPermissions & Permissions.CAN_TRANSPORT) !== 0)
    );
  }

  get canControlTempo(): boolean {
    return (
      this.state.role === 'host' ||
      (this.state.connected && (this.state.localPermissions & Permissions.CAN_TEMPO) !== 0)
    );
  }

  setAudioRouting(enabled: boolean, mixerPeerId: number | null = null): void {
    if (!this.connector || this.state.role !== 'host') {
      return;
    }
    this.connector.setAudioRouting(enabled, enabled ? mixerPeerId : null);
  }

  assignMixerRole(peerId: number | null): void {
    if (peerId === null) {
      this.setAudioRouting(false, null);
      return;
    }
    this.setAudioRouting(true, peerId);
  }

  private readConnectorAudioRouting(): AudioRoutingState {
    const routing = this.connector?.getAudioRouting?.();
    if (!routing) {
      return { enabled: false, mixerPeerId: null };
    }
    return {
      enabled: Boolean(routing.enabled),
      mixerPeerId: routing.mixerPeerId ?? null,
    };
  }

  private clearWatchdog(peerId: number): void {
    const timer = this.handshakeWatchdogs.get(peerId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.handshakeWatchdogs.delete(peerId);
    }
  }

  private clearAllWatchdogs(): void {
    for (const timer of this.handshakeWatchdogs.values()) {
      clearTimeout(timer);
    }
    this.handshakeWatchdogs.clear();
  }

  private startHandshakeWatchdog(peerId: number): void {
    if (this.handshakeTimeoutMs <= 0) {
      return;
    }
    if (this.handshakeWatchdogs.has(peerId)) {
      return;
    }
    const gen = this.sessionGen;
    const timer = setTimeout(() => {
      this.handshakeWatchdogs.delete(peerId);
      if (this.sessionGen !== gen) {
        return;
      }
      if (this.state.role === 'host') {
        if (this.state.peers.some((p) => p.peerId === peerId)) {
          return;
        }
        const iceDiag = this.lastIceStates.get(peerId);
        const iceSuffix = iceDiag ? ` (WebRTC: ${iceDiag})` : '';
        this.state.statusText = `Guest #${peerId} handshake timed out`;
        this.state.errorText = `Connection to Guest #${peerId} timed out before completing the handshake${iceSuffix}. Make sure the JA1 answer matches this invite, keep both tabs active, and create a fresh invite to retry.`;
        this.emit();
      } else if (this.state.role === 'guest' && !this.state.connected) {
        const iceDiag = this.lastIceStates.get(peerId);
        const iceSuffix = iceDiag ? ` (WebRTC: ${iceDiag})` : '';
        this.state.statusText = 'Handshake with Host timed out';
        this.state.errorText = `Connection to Host timed out before completing the handshake${iceSuffix}. Ask Host for a fresh JC1 invite and retry while both tabs stay active.`;
        this.emit();
      }
    }, this.handshakeTimeoutMs);
    (timer as { unref?: () => void }).unref?.();
    this.handshakeWatchdogs.set(peerId, timer);
  }

  async createInvite(): Promise<InvitePayload> {
    if (!this.connector || this.state.role !== 'host') {
      throw new Error('Attach a Host connector before creating an invite');
    }
    // Coalesce concurrent calls (e.g., auto-invite on Host Session + clicking Create Invite)
    // so a second offer can never silently overwrite pendingInvite with a different peerId.
    if (this.inFlightInvite) {
      return this.inFlightInvite;
    }
    if (this.inFlightComplete) {
      throw new Error('Finishing handshake for current Guest — please wait');
    }

    const gen = this.sessionGen;
    const connector = this.connector;
    this.state.errorText = null;
    this.state.pendingInvite = null;
    this.state.signalingBusy = true;
    this.state.signalingPhase = 'creatingInvite';
    this.state.statusText = 'Gathering ICE candidates (up to 3s)...';
    this.emit();

    const task = (async (): Promise<InvitePayload> => {
      try {
        const invite = await connector.createInvite();
        if (this.sessionGen !== gen) {
          return invite;
        }
        this.state.pendingInvite = invite;
        const summarySuffix = invite.candidateSummary ? ` · ICE: ${invite.candidateSummary}` : '';
        this.state.statusText = `Invite ready for Guest #${invite.peerId}${summarySuffix}`;
        if (invite.candidateSummary === 'no ICE candidates') {
          this.state.errorText =
            'No ICE candidates gathered. Check browser WebRTC settings (e.g., Brave Shields / VPN) and create a fresh invite.';
        }
        return invite;
      } catch (err) {
        if (this.sessionGen === gen) {
          this.state.errorText = String(err);
          this.state.statusText = 'Failed to create invite';
        }
        throw err;
      } finally {
        if (this.sessionGen === gen) {
          this.inFlightInvite = null;
          this.state.signalingBusy = false;
          this.state.signalingPhase = 'idle';
          this.emit();
        }
      }
    })();

    this.inFlightInvite = task;
    return task;
  }

  async completeHandshake(answerPayload: string): Promise<void> {
    if (!this.connector || this.state.role !== 'host') {
      throw new Error('No pending invite to complete');
    }
    if (this.inFlightInvite) {
      throw new Error('Still gathering ICE candidates for the invite — wait until JC1 is ready');
    }
    if (this.inFlightComplete) {
      return this.inFlightComplete;
    }
    if (!this.state.pendingInvite) {
      throw new Error('No pending invite to complete');
    }

    const trimmed = answerPayload.trim();
    if (trimmed.startsWith('JC1:')) {
      const msg = 'That is a Host Invite (JC1:). Paste the Guest Answer (JA1:...) instead.';
      this.state.errorText = msg;
      this.emit();
      throw new Error(msg);
    }
    if (!trimmed.startsWith('JA1:')) {
      const msg = 'Invalid answer payload. Expected a Guest Answer starting with JA1:.';
      this.state.errorText = msg;
      this.emit();
      throw new Error(msg);
    }

    const gen = this.sessionGen;
    const connector = this.connector;
    const peerId = this.state.pendingInvite.peerId;
    this.state.errorText = null;
    this.state.signalingBusy = true;
    this.state.signalingPhase = 'completingHandshake';
    this.state.statusText = `Applying Guest #${peerId} answer...`;
    this.emit();

    const task = (async (): Promise<void> => {
      try {
        await connector.completeHandshake(peerId, trimmed);
        if (this.sessionGen !== gen) {
          return;
        }
        this.state.pendingInvite = null;
        this.state.statusText = `Connecting Guest #${peerId}...`;
        this.startHandshakeWatchdog(peerId);
      } catch (err) {
        if (this.sessionGen === gen) {
          this.state.errorText = String(err);
          this.state.statusText = `Failed to apply Guest #${peerId} answer`;
        }
        throw err;
      } finally {
        if (this.sessionGen === gen) {
          this.inFlightComplete = null;
          this.state.signalingBusy = false;
          this.state.signalingPhase = 'idle';
          this.emit();
        }
      }
    })();

    this.inFlightComplete = task;
    return task;
  }

  async acceptInvite(invitePayload: string): Promise<AnswerPayload> {
    if (!this.connector || this.state.role !== 'guest') {
      throw new Error('Attach a Guest connector before accepting an invite');
    }

    const trimmed = invitePayload.trim();
    if (trimmed.startsWith('JA1:')) {
      const msg = 'That is a Guest Answer (JA1:). Paste the Host Invite (JC1:...) instead.';
      this.state.errorText = msg;
      this.emit();
      throw new Error(msg);
    }
    if (!trimmed.startsWith('JC1:')) {
      const msg = 'Invalid invite payload. Expected a Host Invite starting with JC1:.';
      this.state.errorText = msg;
      this.emit();
      throw new Error(msg);
    }

    if (this.inFlightAccept) {
      if (this.inFlightAccept.payload === trimmed) {
        return this.inFlightAccept.promise;
      }
      throw new Error('Already accepting an invite — wait for ICE gathering to finish');
    }

    const gen = this.sessionGen;
    const connector = this.connector;
    this.clearWatchdog(0);
    this.state.errorText = null;
    this.state.pendingAnswer = null;
    this.state.signalingBusy = true;
    this.state.signalingPhase = 'acceptingInvite';
    this.state.statusText = 'Accepting invite & gathering ICE candidates (up to 3s)...';
    this.emit();

    const task = (async (): Promise<AnswerPayload> => {
      try {
        const answer = await connector.acceptInvite(trimmed);
        if (this.sessionGen !== gen) {
          return answer;
        }
        this.state.pendingAnswer = answer;
        const summarySuffix = answer.candidateSummary ? ` · ICE: ${answer.candidateSummary}` : '';
        this.state.statusText = `Show or send Answer QR to Host${summarySuffix}`;
        if (answer.candidateSummary === 'no ICE candidates') {
          this.state.errorText =
            'No ICE candidates gathered. Check browser WebRTC settings (e.g., Brave Shields / VPN) and retry.';
        }
        return answer;
      } catch (err) {
        if (this.sessionGen === gen) {
          this.state.errorText = String(err);
          this.state.statusText = 'Failed to accept invite';
        }
        throw err;
      } finally {
        if (this.sessionGen === gen) {
          this.inFlightAccept = null;
          this.state.signalingBusy = false;
          this.state.signalingPhase = 'idle';
          this.emit();
        }
      }
    })();

    this.inFlightAccept = { payload: trimmed, promise: task };
    return task;
  }

  togglePeerPermission(peerId: number, flag: number, enabled: boolean): void {
    if (!this.connector || this.state.role !== 'host') {
      return;
    }
    const peer = this.state.peers.find((p) => p.peerId === peerId);
    if (!peer) {
      return;
    }
    const next = enabled ? peer.permissions | flag : peer.permissions & ~flag;
    this.connector.setPeerPermissions(peerId, next);
  }

  setPeerPermissions(peerId: number, permissions: number): void {
    if (!this.connector || this.state.role !== 'host') {
      return;
    }
    const masked = (Number.isFinite(permissions) ? Math.trunc(permissions) : 0) & Permissions.ALL;
    this.connector.setPeerPermissions(peerId, masked);
  }

  kickPeer(peerId: number, reason = 'Removed by Host'): void {
    if (!this.connector || this.state.role !== 'host') {
      return;
    }
    this.connector.kickPeer(peerId, reason);
  }

  updatePeerProfile(profile: PeerProfileUpdate): void {
    if (!this.connector || this.state.role === 'idle') {
      return;
    }
    this.connector.updatePeerProfile?.(profile);
  }

  requestParamControl(target: TargetPeer): void {
    if (!this.connector || this.state.role === 'idle' || target === 'broadcast') {
      return;
    }
    const targetId = target === 'host' ? 0 : target.peer;
    if (this.state.assignedPeerId === targetId) {
      return;
    }
    this.connector.requestParamControl?.(target);
    if (
      !this.state.paramControl.outgoingPending.includes(targetId) &&
      !this.state.paramControl.activeGrantsAsRequester.includes(targetId)
    ) {
      this.state.paramControl.outgoingPending.push(targetId);
      this.emit();
    }
  }

  respondParamControl(requesterPeerId: number, accepted: boolean): void {
    if (!this.connector || this.state.role === 'idle') {
      return;
    }
    this.connector.respondParamControl?.(requesterPeerId, accepted);
  }

  revokeParamControl(peerId: number): void {
    if (!this.connector || this.state.role === 'idle') {
      return;
    }
    this.connector.revokeParamControl?.(peerId);
  }

  setAudioLatencyCompMs(compMs: number): number {
    const clamped = clampAudioLatencyCompMs(compMs);
    this.state.audioLatencyCompMs = clamped;
    this.connector?.setAudioLatencyCompMs(clamped);
    this.emit();
    return clamped;
  }

  play(): void {
    if (this.canControlTransport) {
      this.connector?.play('immediate');
    }
  }

  pause(): void {
    if (this.canControlTransport) {
      this.connector?.pause('immediate');
    }
  }

  stop(): void {
    if (this.canControlTransport) {
      this.connector?.stop('immediate');
    }
  }

  setBpm(bpm: number): void {
    if (this.canControlTempo && Number.isFinite(bpm)) {
      this.connector?.setBpm(bpm, 'immediate');
    }
  }

  disconnect(): void {
    this.sessionGen += 1;
    this.inFlightInvite = null;
    this.inFlightAccept = null;
    this.inFlightComplete = null;
    this.clearAllWatchdogs();
    this.lastIceStates.clear();

    this.connector?.disconnect();
    this.connector = null;
    this.state.connected = false;
    this.state.role = 'idle';
    this.state.assignedPeerId = null;
    this.state.localPermissions = Permissions.NONE;
    this.state.audioRouting = { enabled: false, mixerPeerId: null };
    this.state.paramControl = emptyParamControlState();
    this.state.peers = [];
    this.state.pendingInvite = null;
    this.state.pendingAnswer = null;
    this.state.signalingBusy = false;
    this.state.signalingPhase = 'idle';
    this.state.syncQuality = null;
    this.state.errorText = null;
    this.state.statusText = 'Offline';
    this.emit();
  }

  private clearTransientConnectionError(): void {
    if (
      this.state.errorText?.startsWith('WebRTC ICE connection') ||
      this.state.errorText?.startsWith('Connection to ')
    ) {
      this.state.errorText = null;
    }
  }

  handleEvent(event: AppEvent): void {
    switch (event.type) {
      case 'welcomeReceived':
        this.clearWatchdog(0);
        this.clearTransientConnectionError();
        this.state.connected = true;
        this.state.assignedPeerId = event.assignedPeerId;
        this.state.localPermissions = event.permissions;
        this.state.audioRouting = this.readConnectorAudioRouting();
        this.state.transport = { ...event.transport };
        this.state.pendingAnswer = null;
        this.state.statusText = `Connected as Guest #${event.assignedPeerId}`;
        break;
      case 'rosterUpdated':
        this.state.peers = event.peers.map((p) => ({ ...p }));
        break;
      case 'transportChanged':
        this.state.transport = { ...event.transport };
        break;
      case 'permissionsChanged':
        if (this.state.assignedPeerId === event.peerId) {
          this.state.localPermissions = event.permissions;
        }
        this.state.peers = this.state.peers.map((p) =>
          p.peerId === event.peerId ? { ...p, permissions: event.permissions } : p,
        );
        break;
      case 'audioRoutingChanged':
        this.state.audioRouting = {
          enabled: Boolean(event.routing?.enabled),
          mixerPeerId: event.routing?.mixerPeerId ?? null,
        };
        break;
      case 'paramControlRequested':
        if (!this.state.paramControl.incomingRequests.includes(event.requester)) {
          this.state.paramControl.incomingRequests.push(event.requester);
        }
        break;
      case 'paramControlResponded': {
        const localId = this.state.assignedPeerId;
        this.state.paramControl.incomingRequests =
          this.state.paramControl.incomingRequests.filter((id) => id !== event.requester);
        this.state.paramControl.outgoingPending =
          this.state.paramControl.outgoingPending.filter((id) => id !== event.target);
        if (event.accepted) {
          if (localId === event.requester) {
            if (!this.state.paramControl.activeGrantsAsRequester.includes(event.target)) {
              this.state.paramControl.activeGrantsAsRequester.push(event.target);
            }
          }
          if (localId === event.target) {
            if (!this.state.paramControl.activeGrantsAsTarget.includes(event.requester)) {
              this.state.paramControl.activeGrantsAsTarget.push(event.requester);
            }
          }
        } else {
          if (localId === event.requester) {
            this.state.paramControl.activeGrantsAsRequester =
              this.state.paramControl.activeGrantsAsRequester.filter((id) => id !== event.target);
          }
          if (localId === event.target) {
            this.state.paramControl.activeGrantsAsTarget =
              this.state.paramControl.activeGrantsAsTarget.filter((id) => id !== event.requester);
          }
        }
        break;
      }
      case 'paramControlRevoked': {
        const localId = this.state.assignedPeerId;
        if (localId === event.target) {
          this.state.paramControl.incomingRequests =
            this.state.paramControl.incomingRequests.filter((id) => id !== event.requester);
          this.state.paramControl.activeGrantsAsTarget =
            this.state.paramControl.activeGrantsAsTarget.filter((id) => id !== event.requester);
        }
        if (localId === event.requester) {
          this.state.paramControl.outgoingPending =
            this.state.paramControl.outgoingPending.filter((id) => id !== event.target);
          this.state.paramControl.activeGrantsAsRequester =
            this.state.paramControl.activeGrantsAsRequester.filter((id) => id !== event.target);
        }
        break;
      }
      case 'peerLeft':
        this.clearWatchdog(event.peerId);
        this.lastIceStates.delete(event.peerId);
        this.state.paramControl.incomingRequests =
          this.state.paramControl.incomingRequests.filter((id) => id !== event.peerId);
        this.state.paramControl.outgoingPending =
          this.state.paramControl.outgoingPending.filter((id) => id !== event.peerId);
        this.state.paramControl.activeGrantsAsRequester =
          this.state.paramControl.activeGrantsAsRequester.filter((id) => id !== event.peerId);
        this.state.paramControl.activeGrantsAsTarget =
          this.state.paramControl.activeGrantsAsTarget.filter((id) => id !== event.peerId);
        break;
      case 'syncQualityChanged':
        this.state.syncQuality = { ...event.quality };
        break;
      case 'hostDisconnected':
        this.clearAllWatchdogs();
        this.state.connected = false;
        this.state.audioRouting = { enabled: false, mixerPeerId: null };
        this.state.paramControl = emptyParamControlState();
        this.state.statusText =
          event.reason.type === 'kicked'
            ? `Disconnected: ${event.reason.reason}`
            : `Host disconnected (${event.reason.type})`;
        break;
      case 'protocolError':
        this.state.errorText = `${event.code}: ${event.detail}`;
        break;
      case 'connectionStateChanged': {
        this.lastIceStates.set(event.peerId, `ice=${event.iceState}, conn=${event.connectionState}`);
        const failed = event.iceState === 'failed' || event.connectionState === 'failed';
        const disconnected =
          event.iceState === 'disconnected' || event.connectionState === 'disconnected';
        const connected =
          event.iceState === 'connected' ||
          event.iceState === 'completed' ||
          event.connectionState === 'connected';
        const checking =
          event.iceState === 'checking' || event.connectionState === 'connecting';

        if (failed) {
          this.clearWatchdog(event.peerId);
          this.state.statusText =
            this.state.role === 'host'
              ? `Guest #${event.peerId} ICE connection failed`
              : 'ICE connection failed';
          this.state.errorText =
            this.state.role === 'host'
              ? `WebRTC ICE connection failed for Guest #${event.peerId}. Keep both browsers in the foreground (QR scan works best on mobile), disable Brave Shields / VPN if enabled, and create a fresh invite.`
              : 'WebRTC ICE connection failed or timed out waiting for Host. Make sure Host applies your JA1 answer promptly while both browsers stay in the foreground, and check Shields / VPN / firewall settings.';
        } else if (connected) {
          this.clearTransientConnectionError();
          if (this.state.role === 'host' && !this.state.peers.some((p) => p.peerId === event.peerId)) {
            this.state.statusText = `Guest #${event.peerId} ICE connected — finishing handshake...`;
            this.startHandshakeWatchdog(event.peerId);
          } else if (this.state.role === 'guest' && !this.state.connected) {
            this.state.statusText = 'ICE connected — finishing handshake with Host...';
            this.startHandshakeWatchdog(0);
          }
        } else if (disconnected) {
          if (this.state.role === 'host' && !this.state.peers.some((p) => p.peerId === event.peerId)) {
            this.state.statusText = `Guest #${event.peerId} ICE disconnected — retrying...`;
          } else if (this.state.role === 'guest' && !this.state.connected) {
            this.state.statusText = 'Host ICE disconnected — retrying...';
          }
        } else if (checking) {
          if (this.state.role === 'host' && !this.state.pendingInvite) {
            this.state.statusText = `Connecting Guest #${event.peerId} (ICE checking)...`;
          } else if (this.state.role === 'guest' && !this.state.connected && !this.state.pendingAnswer) {
            this.state.statusText = 'Connecting to Host (ICE checking)...';
          }
        }
        break;
      }
      case 'peerJoined':
        this.clearWatchdog(event.peer.peerId);
        this.clearTransientConnectionError();
        this.state.statusText = `Hosting session (${event.peer.displayName} joined)`;
        break;
      case 'audioSignalReceived':
      case 'midiReceived':
      case 'patternReceived':
        break;
    }
    this.emit();
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export interface RenderPeerRosterOptions {
  audioRouting?: AudioRoutingState;
  onAssignMixer?: (peerId: number | null) => void;
  localPeerId?: number | null;
}

/**
 * Safely renders a peer roster list using DOM text nodes only (never `innerHTML`),
 * preventing XSS from untrusted remote `displayName` or `appType` values.
 */
export function renderPeerRosterSafe(
  doc: Pick<Document, 'createElement'>,
  container: { replaceChildren: (...nodes: Array<Node | string>) => void },
  peers: PeerInfo[],
  isHost: boolean,
  onTogglePerm: (peerId: number, flag: number, checked: boolean) => void,
  onKick: (peerId: number) => void,
  options?: RenderPeerRosterOptions,
): void {
  const rows: HTMLElement[] = [];

  for (const peer of peers) {
    const row = doc.createElement('div');
    row.className = 'jc-peer-row';

    const header = doc.createElement('div');
    header.className = 'jc-peer-header';

    const infoGroup = doc.createElement('div');
    infoGroup.className = 'jc-peer-info';

    const nameEl = doc.createElement('span');
    nameEl.className = 'jc-peer-name';
    const rttMs = Math.round(peer.rttUs / 1_000);
    nameEl.textContent = `${peer.displayName} [${peer.appType}] (${rttMs} ms)`;
    infoGroup.appendChild(nameEl);

    if (
      options?.localPeerId !== undefined &&
      options.localPeerId !== null &&
      peer.peerId === options.localPeerId
    ) {
      const youBadge = doc.createElement('span');
      youBadge.className = 'jc-badge';
      youBadge.textContent = 'YOU';
      infoGroup.appendChild(youBadge);
    }

    const isMixer = Boolean(
      options?.audioRouting?.enabled && options.audioRouting.mixerPeerId === peer.peerId,
    );
    if (isMixer) {
      const mixerBadge = doc.createElement('span');
      mixerBadge.className = 'jc-badge jc-badge-mixer';
      mixerBadge.textContent = 'MIXER';
      infoGroup.appendChild(mixerBadge);
    }

    header.appendChild(infoGroup);

    const actions = doc.createElement('div');
    actions.className = 'jc-peer-actions';

    if (isHost && options?.onAssignMixer) {
      const mixerBtn = doc.createElement('button');
      mixerBtn.type = 'button';
      mixerBtn.className = isMixer ? 'jc-btn jc-btn-amber' : 'jc-btn jc-btn-secondary';
      mixerBtn.textContent = isMixer ? 'Unassign Mixer' : 'Assign Mixer';
      mixerBtn.addEventListener('click', () => options.onAssignMixer?.(isMixer ? null : peer.peerId));
      actions.appendChild(mixerBtn);
    }

    if (isHost && peer.peerId !== 0) {
      const kickBtn = doc.createElement('button');
      kickBtn.className = 'jc-btn jc-btn-danger';
      kickBtn.textContent = 'Kick';
      kickBtn.addEventListener('click', () => onKick(peer.peerId));
      actions.appendChild(kickBtn);
    }

    if (actions.children.length > 0) {
      header.appendChild(actions);
    }

    row.appendChild(header);

    if (isHost && peer.peerId !== 0) {
      const permsWrap = doc.createElement('div');
      permsWrap.className = 'jc-perm-row';

      const flags: Array<[string, number]> = [
        ['Transport', Permissions.CAN_TRANSPORT],
        ['Tempo', Permissions.CAN_TEMPO],
        ['MIDI CC', Permissions.CAN_SEND_CC],
        ['Notes', Permissions.CAN_SEND_NOTES],
        ['Pattern', Permissions.CAN_SEND_PATTERN],
        ['Audio', Permissions.CAN_STREAM_AUDIO],
      ];

      for (const [labelText, bit] of flags) {
        const label = doc.createElement('label');
        label.className = 'jc-perm-label';
        const input = doc.createElement('input') as HTMLInputElement;
        input.type = 'checkbox';
        input.checked = (peer.permissions & bit) !== 0;
        input.addEventListener('change', () => onTogglePerm(peer.peerId, bit, input.checked));
        const span = doc.createElement('span');
        span.textContent = labelText;
        label.appendChild(input);
        label.appendChild(span);
        permsWrap.appendChild(label);
      }

      row.appendChild(permsWrap);
    }

    rows.push(row);
  }

  container.replaceChildren(...rows);
}

const MODAL_STYLES = `
:host { display: block; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #e2e8f0; }
.jc-card { background: #0f172a; border: 1px solid #334155; border-radius: 12px; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.jc-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.jc-badge { background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 4px 8px; font-size: 12px; }
.jc-badge-mixer { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.55); color: #fbbf24; font-weight: 700; }
.jc-btn { background: #10b981; color: #020617; border: none; border-radius: 6px; padding: 6px 12px; font-weight: 700; cursor: pointer; font-family: inherit; font-size: 12px; }
.jc-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.jc-btn-secondary { background: #334155; color: #f8fafc; }
.jc-btn-amber { background: #f59e0b; color: #020617; }
.jc-btn-danger { background: #e11d48; color: #fff; }
.jc-input { width: 100%; box-sizing: border-box; background: #020617; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 8px; font-family: inherit; font-size: 12px; }
.jc-qr-box { background: #ffffff; padding: 12px; border-radius: 8px; display: inline-flex; justify-content: center; align-items: center; }
.jc-peer-row { background: #020617; border: 1px solid #1e293b; border-radius: 8px; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
.jc-peer-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
.jc-peer-info { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.jc-peer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.jc-perm-row { display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; }
.jc-perm-label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
.jc-error { color: #fda4af; background: #4c0519; border: 1px solid #9f1239; border-radius: 6px; padding: 6px 8px; font-size: 12px; }
.jc-video { width: 100%; max-width: 280px; border-radius: 8px; border: 1px solid #334155; }
.jc-latency-controls { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 180px; }
.jc-latency-controls input[type="range"] { flex: 1; min-width: 0; }
.jc-step-btn { min-width: 28px; height: 28px; padding: 0; display: inline-flex; align-items: center; justify-content: center; font-size: 14px; line-height: 1; flex-shrink: 0; touch-action: manipulation; }
`;

const BaseElement: typeof HTMLElement =
  typeof HTMLElement !== 'undefined'
    ? HTMLElement
    : (class {} as unknown as typeof HTMLElement);

/**
 * Framework-agnostic `<jam-connect-modal>` Web Component (Shadow DOM).
 * Works directly in Vanilla JS, React, Vue, and Svelte.
 */
export class JamConnectModalElement extends BaseElement {
  readonly controller = new JamConnectController();
  private scanner: BrowserQrScanner;
  private unsubscribe: (() => void) | null = null;

  constructor() {
    super();
    this.scanner = new BrowserQrScanner();
    if (typeof this.attachShadow === 'function') {
      this.attachShadow({ mode: 'open' });
    }
  }

  setQrFrameDecoder(decoder: QrFrameDecoder | null): void {
    this.scanner.stop();
    this.scanner = new BrowserQrScanner(decoder);
  }

  connectedCallback(): void {
    this.renderShell();
    this.unsubscribe = this.controller.subscribe((state) => this.syncView(state));
  }

  disconnectedCallback(): void {
    this.scanner.stop();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private renderShell(): void {
    const root = this.shadowRoot;
    if (!root) {
      return;
    }
    const style = document.createElement('style');
    style.textContent = MODAL_STYLES;

    const card = document.createElement('div');
    card.className = 'jc-card';
    card.innerHTML = `
      <div class="jc-row">
        <strong id="jc-status">Offline</strong>
        <div class="jc-row">
          <span id="jc-version-badge" class="jc-badge" hidden></span>
          <span id="jc-sync-badge" class="jc-badge">Sync: --</span>
        </div>
      </div>
      <div id="jc-error" class="jc-error" hidden></div>
      <div class="jc-row">
        <button id="jc-invite-btn" class="jc-btn" type="button">Invite Guest</button>
        <button id="jc-play-btn" class="jc-btn jc-btn-secondary" type="button">Play</button>
        <button id="jc-pause-btn" class="jc-btn jc-btn-secondary" type="button">Pause</button>
        <button id="jc-stop-btn" class="jc-btn jc-btn-secondary" type="button">Stop</button>
        <button id="jc-disconnect-btn" class="jc-btn jc-btn-danger" type="button">Disconnect</button>
      </div>
      <div id="jc-qr-panel" hidden>
        <div id="jc-qr-box" class="jc-qr-box"></div>
        <textarea id="jc-payload-out" class="jc-input" rows="3" readonly></textarea>
        <button id="jc-copy-btn" class="jc-btn jc-btn-secondary" type="button">Copy Payload</button>
      </div>
      <div id="jc-input-panel" class="jc-row">
        <textarea id="jc-payload-in" class="jc-input" rows="2" placeholder="Paste JC1: invite (Guest) or JA1: answer (Host)"></textarea>
        <button id="jc-submit-payload-btn" class="jc-btn" type="button">Apply Payload</button>
        <button id="jc-scan-btn" class="jc-btn jc-btn-secondary" type="button">Scan QR</button>
        <video id="jc-video" class="jc-video" hidden></video>
      </div>
      <div id="jc-latency-row" class="jc-row" hidden>
        <label for="jc-latency-slider">Audio Latency Comp: <span id="jc-latency-val">0 ms</span></label>
        <div class="jc-latency-controls">
          <button id="jc-latency-dec" class="jc-btn jc-btn-secondary jc-step-btn" type="button" aria-label="Decrease audio latency compensation" title="Decrease (-1 ms)">-</button>
          <input id="jc-latency-slider" type="range" min="-200" max="200" step="1" value="0" />
          <button id="jc-latency-inc" class="jc-btn jc-btn-secondary jc-step-btn" type="button" aria-label="Increase audio latency compensation" title="Increase (+1 ms)">+</button>
        </div>
      </div>
      <div id="jc-roster"></div>
    `;

    root.replaceChildren(style, card);

    root.getElementById('jc-invite-btn')?.addEventListener('click', () => {
      void this.controller.createInvite().catch(() => {});
    });
    root.getElementById('jc-play-btn')?.addEventListener('click', () => this.controller.play());
    root.getElementById('jc-pause-btn')?.addEventListener('click', () => this.controller.pause());
    root.getElementById('jc-stop-btn')?.addEventListener('click', () => this.controller.stop());
    root
      .getElementById('jc-disconnect-btn')
      ?.addEventListener('click', () => this.controller.disconnect());

    root.getElementById('jc-copy-btn')?.addEventListener('click', () => {
      const outEl = root.getElementById('jc-payload-out') as HTMLTextAreaElement | null;
      if (outEl?.value && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(outEl.value);
      }
    });

    root.getElementById('jc-submit-payload-btn')?.addEventListener('click', () => {
      const inEl = root.getElementById('jc-payload-in') as HTMLTextAreaElement | null;
      const value = inEl?.value.trim();
      if (!value) {
        return;
      }
      const role = this.controller.getState().role;
      const task =
        role === 'host'
          ? this.controller.completeHandshake(value)
          : role === 'guest'
            ? this.controller.acceptInvite(value)
            : null;
      if (task) {
        void task
          .then(() => {
            if (inEl) {
              inEl.value = '';
            }
          })
          .catch(() => {});
      }
    });

    root.getElementById('jc-scan-btn')?.addEventListener('click', () => {
      const video = root.getElementById('jc-video') as HTMLVideoElement | null;
      const errEl = root.getElementById('jc-error');
      if (!video) {
        return;
      }
      if (this.scanner.isRunning) {
        this.scanner.stop(video);
        video.hidden = true;
        return;
      }
      video.hidden = false;
      void this.scanner.start(
        video,
        (decoded) => {
          video.hidden = true;
          const role = this.controller.getState().role;
          if (role === 'host') {
            void this.controller.completeHandshake(decoded).catch(() => {});
          } else if (role === 'guest') {
            void this.controller.acceptInvite(decoded).catch(() => {});
          }
        },
        (msg) => {
          video.hidden = true;
          if (errEl) {
            errEl.textContent = msg;
            errEl.hidden = false;
          }
        },
      );
    });

    root.getElementById('jc-latency-slider')?.addEventListener('input', (ev) => {
      const target = ev.target as HTMLInputElement;
      this.controller.setAudioLatencyCompMs(Number(target.value));
    });
    root.getElementById('jc-latency-dec')?.addEventListener('click', () => {
      this.controller.setAudioLatencyCompMs(this.controller.getState().audioLatencyCompMs - 1);
    });
    root.getElementById('jc-latency-inc')?.addEventListener('click', () => {
      this.controller.setAudioLatencyCompMs(this.controller.getState().audioLatencyCompMs + 1);
    });
  }

  private syncView(state: ModalViewState): void {
    const root = this.shadowRoot;
    if (!root) {
      return;
    }

    const statusEl = root.getElementById('jc-status');
    if (statusEl) {
      statusEl.textContent = `${state.statusText} (${state.transport.bpm.toFixed(1)} BPM)`;
    }

    const versionEl = root.getElementById('jc-version-badge');
    if (versionEl) {
      versionEl.hidden = !state.connectorVersion;
      versionEl.textContent = state.connectorVersion ? `v${state.connectorVersion}` : '';
    }

    const syncEl = root.getElementById('jc-sync-badge');
    if (syncEl) {
      if (state.syncQuality?.locked) {
        const rttMs = (state.syncQuality.rttUs / 1_000).toFixed(1);
        syncEl.textContent = `Sync: ${rttMs} ms`;
      } else {
        syncEl.textContent = state.role === 'host' ? 'Clock Authority' : 'Sync: --';
      }
    }

    const errEl = root.getElementById('jc-error');
    if (errEl) {
      errEl.hidden = !state.errorText;
      errEl.textContent = state.errorText ?? '';
    }

    const inviteBtn = root.getElementById('jc-invite-btn') as HTMLButtonElement | null;
    if (inviteBtn) {
      inviteBtn.hidden = state.role !== 'host';
      inviteBtn.disabled = state.signalingBusy;
      inviteBtn.textContent =
        state.signalingPhase === 'creatingInvite' ? 'Gathering ICE...' : 'Invite Guest';
    }

    const submitBtn = root.getElementById('jc-submit-payload-btn') as HTMLButtonElement | null;
    if (submitBtn) {
      submitBtn.disabled =
        state.signalingBusy || (state.role === 'host' && !state.pendingInvite);
    }

    const scanBtn = root.getElementById('jc-scan-btn') as HTMLButtonElement | null;
    if (scanBtn) {
      scanBtn.disabled = state.signalingBusy;
    }

    const canTx = this.controller.canControlTransport;
    for (const id of ['jc-play-btn', 'jc-pause-btn', 'jc-stop-btn']) {
      const btn = root.getElementById(id) as HTMLButtonElement | null;
      if (btn) {
        btn.disabled = !canTx;
      }
    }

    const qrPanel = root.getElementById('jc-qr-panel');
    const qrBox = root.getElementById('jc-qr-box');
    const payloadOut = root.getElementById('jc-payload-out') as HTMLTextAreaElement | null;
    const activePayload = state.pendingInvite ?? state.pendingAnswer;
    if (qrPanel && qrBox && payloadOut) {
      qrPanel.hidden = !activePayload;
      if (activePayload) {
        payloadOut.value = activePayload.payload;
        if (activePayload.qrSvg.trimStart().startsWith('<svg')) {
          const parsed = new DOMParser().parseFromString(activePayload.qrSvg, 'image/svg+xml');
          const svgNode = parsed.documentElement;
          if (svgNode && svgNode.tagName.toLowerCase() === 'svg') {
            qrBox.replaceChildren(document.importNode(svgNode, true));
          }
        }
      } else {
        qrBox.replaceChildren();
        payloadOut.value = '';
      }
    }

    const latencyRow = root.getElementById('jc-latency-row');
    const latencyVal = root.getElementById('jc-latency-val');
    const latencySlider = root.getElementById('jc-latency-slider') as HTMLInputElement | null;
    if (latencyRow && latencyVal) {
      latencyRow.hidden = state.role !== 'guest';
      latencyVal.textContent = `${state.audioLatencyCompMs} ms`;
      if (latencySlider) {
        latencySlider.value = String(state.audioLatencyCompMs);
      }
    }

    const rosterEl = root.getElementById('jc-roster');
    if (rosterEl) {
      renderPeerRosterSafe(
        document,
        rosterEl,
        state.peers,
        state.role === 'host',
        (peerId, flag, checked) => this.controller.togglePeerPermission(peerId, flag, checked),
        (peerId) => this.controller.kickPeer(peerId),
        {
          audioRouting: state.audioRouting,
          localPeerId: state.assignedPeerId,
          onAssignMixer: (peerId) => this.controller.assignMixerRole(peerId),
        },
      );
    }
  }
}

export function registerJamConnectModal(tagName = 'jam-connect-modal'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, JamConnectModalElement);
  }
}
