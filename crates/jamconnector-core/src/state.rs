//! Sans-IO Host and Guest state machines (`HostCore`, `GuestCore`, `JamCore`).
//!
//! Neither state machine spawns threads, touches OS sockets, or reads wall-clock time.
//! The platform driver (Tokio, browser event loop, or `jamconnector-sim`) feeds discrete
//! [`CoreInput`] events and executes the returned [`CoreOutput`] commands.

use crate::clock::{
    ClockError, ClockSnapshot, ClockSync, ClockWriter, DEFAULT_SCHEDULE_LEAD_TIME_US,
    ScheduledMidiEvent, clamp_audio_latency_comp_us, initial_transport_state,
    schedule_transport_request,
};
use crate::protocol::{
    AudioRoutingState, AudioSignal, AudioSignalKind, CcParameterSpec, CodecError, ErrorCode,
    HOST_PEER_ID, KickPeer, LIVENESS_TIMEOUT_US, MAX_AUDIO_SDP_BYTES, MAX_REALTIME_DATAGRAM_BYTES,
    MAX_RELIABLE_MESSAGE_BYTES, MidiCC, MidiNote, PROTOCOL_VERSION, ParamControl, ParamControlKind,
    PatternChange, PeerHello, PeerId, PeerInfo, PeerProfileUpdate, Permissions, PermissionsUpdate,
    ProtocolError, RosterUpdate, SessionMetadata, SyncPing, SyncPong, TargetPeer, TransportRequest,
    TransportState, Welcome, WireEnvelope, WireMessage, decode_envelope, encode_envelope,
};
use crate::transport::{
    AppEvent, ChannelKind, CoreInput, CoreOutput, DisconnectReason, LocalCommand,
};
use std::collections::{BTreeMap, BTreeSet};

/// Default maximum packets per second accepted from a single Guest before rate limiting.
pub const DEFAULT_MAX_MESSAGES_PER_SEC: u32 = 500;
const MAX_DISPLAY_STR_LEN: usize = 64;
const MAX_SUPPORTED_CC_LEN: usize = 128;
const ONE_SECOND_US: u64 = 1_000_000;

/// Identity and capability manifest for a local JamConnect peer (Host or Guest).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerConfig {
    pub display_name: String,
    pub app_type: String,
    pub app_version: String,
    pub supported_cc: Vec<CcParameterSpec>,
    pub pattern_schema: Option<String>,
}

impl PeerConfig {
    /// Construct a minimal peer configuration with no CC manifest or pattern schema.
    pub fn new(
        display_name: impl Into<String>,
        app_type: impl Into<String>,
        app_version: impl Into<String>,
    ) -> Self {
        Self {
            display_name: display_name.into(),
            app_type: app_type.into(),
            app_version: app_version.into(),
            supported_cc: Vec::new(),
            pattern_schema: None,
        }
    }

    fn to_hello(&self) -> PeerHello {
        PeerHello {
            display_name: sanitize_str(&self.display_name, "Jammer"),
            app_type: sanitize_str(&self.app_type, "unknown"),
            app_version: sanitize_str(&self.app_version, "0.1.0"),
            supported_cc: sanitize_supported_cc(self.supported_cc.clone()),
            pattern_schema: sanitize_optional_str(self.pattern_schema.as_deref()),
        }
    }
}

/// Configuration for initializing a [`HostCore`].
#[derive(Debug, Clone)]
pub struct HostConfig {
    pub peer: PeerConfig,
    pub initial_bpm: f64,
    pub quantum: u8,
    pub default_guest_permissions: Permissions,
    pub schedule_lead_time_us: u64,
    pub audio_latency_comp_us: i64,
    /// Per-guest packet rate limit (`0` disables rate limiting).
    pub max_messages_per_second: u32,
    /// Optional Host-authored Jam Session identity synced to Guests.
    pub session_meta: SessionMetadata,
}

impl HostConfig {
    /// Create a sensible default Host configuration (`120 BPM`, `4/4`, `DEFAULT_GUEST` permissions).
    pub fn new(peer: PeerConfig) -> Self {
        Self {
            peer,
            initial_bpm: 120.0,
            quantum: 4,
            default_guest_permissions: Permissions::DEFAULT_GUEST,
            schedule_lead_time_us: DEFAULT_SCHEDULE_LEAD_TIME_US,
            audio_latency_comp_us: 0,
            max_messages_per_second: DEFAULT_MAX_MESSAGES_PER_SEC,
            session_meta: SessionMetadata::default(),
        }
    }
}

/// Configuration for initializing a [`GuestCore`].
#[derive(Debug, Clone)]
pub struct GuestConfig {
    pub peer: PeerConfig,
    pub audio_latency_comp_us: i64,
}

impl GuestConfig {
    /// Create a default Guest configuration with zero audio latency compensation.
    pub fn new(peer: PeerConfig) -> Self {
        Self {
            peer,
            audio_latency_comp_us: 0,
        }
    }
}

/// Returns the required WebRTC DataChannel for a given [`WireMessage`] (Section 6.1).
pub const fn expected_channel(msg: &WireMessage) -> ChannelKind {
    match msg {
        WireMessage::SyncPing(_)
        | WireMessage::SyncPong(_)
        | WireMessage::MidiNote(_)
        | WireMessage::MidiCC(_) => ChannelKind::Realtime,
        WireMessage::PeerHello(_)
        | WireMessage::Welcome(_)
        | WireMessage::RosterUpdate(_)
        | WireMessage::PeerProfileUpdate(_)
        | WireMessage::SessionMetaUpdate(_)
        | WireMessage::KickPeer(_)
        | WireMessage::Goodbye
        | WireMessage::TransportRequest(_)
        | WireMessage::TransportState(_)
        | WireMessage::PatternChange(_)
        | WireMessage::AudioRoutingUpdate(_)
        | WireMessage::AudioSignal(_)
        | WireMessage::ParamControl(_)
        | WireMessage::PermissionsUpdate(_)
        | WireMessage::ProtocolError(_) => ChannelKind::Reliable,
    }
}

struct PeerSession {
    authenticated: bool,
    info: Option<PeerInfo>,
    last_seen_us: u64,
    rate_window_start_us: u64,
    rate_window_count: u32,
}

/// Authoritative Sans-IO Host state machine.
pub struct HostCore {
    config: HostConfig,
    host_info: PeerInfo,
    peers: BTreeMap<PeerId, PeerSession>,
    transport: TransportState,
    snapshot: ClockSnapshot,
    clock_writer: Option<ClockWriter>,
    audio_routing: AudioRoutingState,
    session_meta: SessionMetadata,
    active_audio_senders: BTreeSet<PeerId>,
    param_control_grants: BTreeSet<(PeerId, PeerId)>,
    pending_param_requests: BTreeSet<(PeerId, PeerId)>,
}

impl HostCore {
    /// Create a new [`HostCore`] initialized at monotonic timestamp `start_time_us`.
    pub fn new(config: HostConfig, start_time_us: u64) -> Result<Self, ClockError> {
        let transport = initial_transport_state(config.initial_bpm, config.quantum, start_time_us)?;
        let session_meta = config.session_meta.sanitized();
        let host_info = PeerInfo {
            peer_id: HOST_PEER_ID,
            display_name: sanitize_str(&config.peer.display_name, "Host"),
            app_type: sanitize_str(&config.peer.app_type, "unknown"),
            permissions: Permissions::ALL,
            rtt_us: 0,
            pattern_schema: sanitize_optional_str(config.peer.pattern_schema.as_deref()),
            supported_cc: sanitize_supported_cc(config.peer.supported_cc.clone()),
        };
        let snapshot = ClockSnapshot {
            current_offset_us: 0,
            audio_latency_comp_us: clamp_audio_latency_comp_us(config.audio_latency_comp_us),
            transport,
            previous_transport: None,
        };
        Ok(Self {
            config,
            host_info,
            peers: BTreeMap::new(),
            transport,
            snapshot,
            clock_writer: None,
            audio_routing: AudioRoutingState::default(),
            session_meta,
            active_audio_senders: BTreeSet::new(),
            param_control_grants: BTreeSet::new(),
            pending_param_requests: BTreeSet::new(),
        })
    }

    /// Attach a lock-free [`ClockWriter`] so every clock/transport update is published automatically.
    pub fn with_clock_writer(mut self, mut writer: ClockWriter) -> Self {
        writer.publish(self.snapshot);
        self.clock_writer = Some(writer);
        self
    }

    /// Current authoritative [`ClockSnapshot`].
    pub const fn clock_snapshot(&self) -> ClockSnapshot {
        self.snapshot
    }

    /// Return the `JamConnector` build version string (SemVer).
    ///
    /// Audio-thread-safe: zero allocations, zero locks.
    pub const fn version(&self) -> &'static str {
        crate::JAMCONNECTOR_VERSION
    }

    /// Current authoritative [`TransportState`].
    pub const fn transport(&self) -> TransportState {
        self.transport
    }

    /// Current Host-governed `jam-audio` routing & Mixer designation.
    pub const fn audio_routing(&self) -> AudioRoutingState {
        self.audio_routing
    }

    /// Current Host-authored Jam Session identity synced to Guests.
    pub fn session_meta(&self) -> &SessionMetadata {
        &self.session_meta
    }

    /// Active approved `(requester, target)` remote parameter-control grants.
    pub const fn param_control_grants(&self) -> &BTreeSet<(PeerId, PeerId)> {
        &self.param_control_grants
    }

    /// Pending `(requester, target)` remote parameter-control requests awaiting approval.
    pub const fn pending_param_requests(&self) -> &BTreeSet<(PeerId, PeerId)> {
        &self.pending_param_requests
    }

    /// Current roster including the Host (`PeerId = 0`) and all authenticated Guests.
    pub fn roster(&self) -> Vec<PeerInfo> {
        let mut list = Vec::with_capacity(1 + self.peers.len());
        list.push(self.host_info.clone());
        for session in self.peers.values() {
            if session.authenticated
                && let Some(info) = &session.info
            {
                list.push(info.clone());
            }
        }
        list
    }

    /// Feed a discrete [`CoreInput`] event into the Host state machine and drain all [`CoreOutput`]s.
    pub fn handle_input(&mut self, input: CoreInput) -> Vec<CoreOutput> {
        let mut out = Vec::new();
        match input {
            CoreInput::Tick { now_us } => self.on_tick(now_us, &mut out),
            CoreInput::PeerConnected { peer_id, now_us } => {
                self.on_peer_connected(peer_id, now_us, &mut out);
            }
            CoreInput::PeerDisconnected { peer_id, .. } => {
                self.remove_peer(peer_id, DisconnectReason::Closed, &mut out);
            }
            CoreInput::PacketReceived {
                peer_id,
                channel,
                now_us,
                bytes,
            } => {
                self.on_packet_received(peer_id, channel, now_us, &bytes, &mut out);
            }
            CoreInput::LocalCommand { now_us, command } => {
                self.on_local_command(now_us, command, &mut out);
            }
        }
        out
    }

    fn on_peer_connected(&mut self, peer_id: PeerId, now_us: u64, out: &mut Vec<CoreOutput>) {
        if peer_id == HOST_PEER_ID {
            return;
        }
        self.peers.insert(
            peer_id,
            PeerSession {
                authenticated: false,
                info: None,
                last_seen_us: now_us,
                rate_window_start_us: now_us,
                rate_window_count: 0,
            },
        );
        self.schedule_next_liveness_wakeup(out);
    }

    fn on_tick(&mut self, now_us: u64, out: &mut Vec<CoreOutput>) {
        let timed_out: Vec<PeerId> = self
            .peers
            .iter()
            .filter(|(_, session)| {
                now_us.saturating_sub(session.last_seen_us) >= LIVENESS_TIMEOUT_US
            })
            .map(|(&peer_id, _)| peer_id)
            .collect();

        for peer_id in timed_out {
            out.push(CoreOutput::ClosePeer { peer_id });
            self.remove_peer(peer_id, DisconnectReason::TimedOut, out);
        }

        self.schedule_next_liveness_wakeup(out);
    }

    fn on_packet_received(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
        bytes: &[u8],
        out: &mut Vec<CoreOutput>,
    ) {
        let Some(session) = self.peers.get_mut(&peer_id) else {
            return;
        };
        session.last_seen_us = now_us;

        // Per-guest rate limiting
        if self.config.max_messages_per_second > 0 {
            if now_us.saturating_sub(session.rate_window_start_us) >= ONE_SECOND_US {
                session.rate_window_start_us = now_us;
                session.rate_window_count = 0;
            }
            session.rate_window_count = session.rate_window_count.saturating_add(1);
            if session.rate_window_count > self.config.max_messages_per_second {
                if session.rate_window_count == self.config.max_messages_per_second + 1 {
                    self.send_error(
                        peer_id,
                        ErrorCode::RateLimited,
                        "packet rate limit exceeded",
                        out,
                    );
                }
                return;
            }
        }

        if channel == ChannelKind::Realtime && bytes.len() > MAX_REALTIME_DATAGRAM_BYTES {
            self.send_error(
                peer_id,
                ErrorCode::MalformedPacket,
                "realtime datagram exceeds 1200-byte MTU",
                out,
            );
            return;
        }
        if channel == ChannelKind::Reliable && bytes.len() > MAX_RELIABLE_MESSAGE_BYTES {
            self.send_error(
                peer_id,
                ErrorCode::MalformedPacket,
                "reliable message exceeds MAX_RELIABLE_MESSAGE_BYTES",
                out,
            );
            return;
        }

        let envelope = match decode_envelope(bytes) {
            Ok(env) => env,
            Err(CodecError::UnsupportedVersion { expected, actual }) => {
                self.send_error(
                    peer_id,
                    ErrorCode::UnsupportedVersion,
                    format!("expected protocol v{expected}, got v{actual}"),
                    out,
                );
                return;
            }
            Err(err) => {
                self.send_error(peer_id, ErrorCode::MalformedPacket, err.to_string(), out);
                return;
            }
        };

        // Enforce channel affinity (Section 6.1)
        if expected_channel(&envelope.message) != channel {
            self.send_error(
                peer_id,
                ErrorCode::MalformedPacket,
                "message arrived on unexpected DataChannel",
                out,
            );
            return;
        }

        // Anti-spoofing (Section 6.6): always trust the authenticated transport peer_id,
        // never `envelope.sender`.
        let sender = peer_id;

        let is_authenticated = self
            .peers
            .get(&sender)
            .is_some_and(|session| session.authenticated);

        if !is_authenticated {
            match envelope.message {
                WireMessage::PeerHello(hello) => {
                    self.handle_peer_hello(sender, hello, now_us, out);
                }
                WireMessage::Goodbye => {
                    out.push(CoreOutput::ClosePeer { peer_id: sender });
                    self.remove_peer(sender, DisconnectReason::Goodbye, out);
                }
                _ => {
                    self.send_error(
                        sender,
                        ErrorCode::MalformedPacket,
                        "PeerHello required before session messages",
                        out,
                    );
                }
            }
            return;
        }

        match envelope.message {
            WireMessage::PeerHello(_) => {
                self.send_error(
                    sender,
                    ErrorCode::MalformedPacket,
                    "duplicate PeerHello",
                    out,
                );
            }
            WireMessage::PeerProfileUpdate(profile) => {
                self.handle_peer_profile_update(sender, profile, out);
            }
            WireMessage::Goodbye => {
                out.push(CoreOutput::ClosePeer { peer_id: sender });
                self.remove_peer(sender, DisconnectReason::Goodbye, out);
            }
            WireMessage::SyncPing(ping) => {
                self.handle_sync_ping(sender, ping, now_us, out);
            }
            WireMessage::TransportRequest(req) => {
                self.handle_transport_request(sender, req, now_us, out);
            }
            WireMessage::MidiNote(note) => {
                self.handle_midi_note(sender, note, now_us, out);
            }
            WireMessage::MidiCC(cc) => {
                self.handle_midi_cc(sender, cc, now_us, out);
            }
            WireMessage::PatternChange(pattern) => {
                self.handle_pattern_change(sender, pattern, out);
            }
            WireMessage::AudioSignal(audio_signal) => {
                self.handle_audio_signal(sender, audio_signal, out);
            }
            WireMessage::ParamControl(control) => {
                self.handle_param_control(sender, control, out);
            }
            // Host-only messages are never accepted from Guests.
            WireMessage::Welcome(_)
            | WireMessage::RosterUpdate(_)
            | WireMessage::TransportState(_)
            | WireMessage::PermissionsUpdate(_)
            | WireMessage::AudioRoutingUpdate(_)
            | WireMessage::SessionMetaUpdate(_)
            | WireMessage::KickPeer(_)
            | WireMessage::SyncPong(_) => {
                self.send_error(
                    sender,
                    ErrorCode::PermissionDenied,
                    "host-only message rejected from guest",
                    out,
                );
            }
            WireMessage::ProtocolError(error) => {
                out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                    peer_id: sender,
                    error,
                }));
            }
        }
    }

    fn handle_peer_hello(
        &mut self,
        peer_id: PeerId,
        hello: PeerHello,
        now_us: u64,
        out: &mut Vec<CoreOutput>,
    ) {
        let permissions = self.config.default_guest_permissions;
        let info = PeerInfo {
            peer_id,
            display_name: sanitize_str(&hello.display_name, "Jammer"),
            app_type: sanitize_str(&hello.app_type, "unknown"),
            permissions,
            rtt_us: 0,
            pattern_schema: sanitize_optional_str(hello.pattern_schema.as_deref()),
            supported_cc: sanitize_supported_cc(hello.supported_cc),
        };

        if let Some(session) = self.peers.get_mut(&peer_id) {
            session.authenticated = true;
            session.info = Some(info.clone());
        }

        let roster = self.roster();
        self.send_to(
            peer_id,
            HOST_PEER_ID,
            WireMessage::Welcome(Welcome {
                assigned_peer_id: peer_id,
                permissions,
                transport: self.transport,
                host_time_us: now_us,
                roster: roster.clone(),
                audio_routing: self.audio_routing,
                session_meta: self.session_meta.clone(),
            }),
            out,
        );

        out.push(CoreOutput::AppEvent(AppEvent::PeerJoined(info)));
        self.broadcast_roster(out);
    }

    fn handle_peer_profile_update(
        &mut self,
        sender: PeerId,
        profile: PeerProfileUpdate,
        out: &mut Vec<CoreOutput>,
    ) {
        let sanitized = sanitize_profile_update(profile);
        let app_type_changed;
        if sender == HOST_PEER_ID {
            app_type_changed = self.host_info.app_type != sanitized.app_type;
            let changed = self.host_info.display_name != sanitized.display_name
                || app_type_changed
                || self.host_info.pattern_schema != sanitized.pattern_schema
                || self.host_info.supported_cc != sanitized.supported_cc;
            if !changed {
                return;
            }
            self.config.peer.display_name = sanitized.display_name.clone();
            self.config.peer.app_type = sanitized.app_type.clone();
            self.config.peer.pattern_schema = sanitized.pattern_schema.clone();
            self.config.peer.supported_cc = sanitized.supported_cc.clone();
            self.host_info.display_name = sanitized.display_name;
            self.host_info.app_type = sanitized.app_type;
            self.host_info.pattern_schema = sanitized.pattern_schema;
            self.host_info.supported_cc = sanitized.supported_cc;
        } else if let Some(session) = self.peers.get_mut(&sender)
            && session.authenticated
            && let Some(info) = session.info.as_mut()
        {
            app_type_changed = info.app_type != sanitized.app_type;
            let changed = info.display_name != sanitized.display_name
                || app_type_changed
                || info.pattern_schema != sanitized.pattern_schema
                || info.supported_cc != sanitized.supported_cc;
            if !changed {
                return;
            }
            info.display_name = sanitized.display_name;
            info.app_type = sanitized.app_type;
            info.pattern_schema = sanitized.pattern_schema;
            info.supported_cc = sanitized.supported_cc;
        } else {
            return;
        }

        if app_type_changed {
            self.revoke_ineligible_param_grants_for(sender, out);
        }
        self.broadcast_roster(out);
    }

    fn handle_sync_ping(
        &mut self,
        peer_id: PeerId,
        ping: SyncPing,
        now_us: u64,
        out: &mut Vec<CoreOutput>,
    ) {
        if let Some(session) = self.peers.get_mut(&peer_id)
            && let Some(info) = session.info.as_mut()
        {
            info.rtt_us = ping.last_rtt_us;
        }

        self.send_to(
            peer_id,
            HOST_PEER_ID,
            WireMessage::SyncPong(SyncPong {
                seq: ping.seq,
                t_client_send_us: ping.t_client_send_us,
                t_host_recv_us: now_us,
                t_host_send_us: now_us,
            }),
            out,
        );
    }

    fn handle_transport_request(
        &mut self,
        sender: PeerId,
        req: TransportRequest,
        now_us: u64,
        out: &mut Vec<CoreOutput>,
    ) {
        let required = match req {
            TransportRequest::Play { .. }
            | TransportRequest::Pause { .. }
            | TransportRequest::Stop { .. } => Permissions::CAN_TRANSPORT,
            TransportRequest::SetBpm { .. } => Permissions::CAN_TEMPO,
        };

        if !self.peer_has_permission(sender, required) {
            self.send_error(
                sender,
                ErrorCode::PermissionDenied,
                "missing transport or tempo permission",
                out,
            );
            return;
        }

        match schedule_transport_request(
            &self.transport,
            now_us,
            self.config.schedule_lead_time_us,
            req,
        ) {
            Ok(next) => self.apply_and_broadcast_transport(next, out),
            Err(err) => {
                self.send_error(sender, ErrorCode::MalformedPacket, err.to_string(), out);
            }
        }
    }

    fn handle_midi_note(
        &mut self,
        sender: PeerId,
        note: MidiNote,
        now_us: u64,
        out: &mut Vec<CoreOutput>,
    ) {
        if sender != HOST_PEER_ID && !self.peer_has_permission(sender, Permissions::CAN_SEND_NOTES)
        {
            self.send_error(
                sender,
                ErrorCode::PermissionDenied,
                "missing CAN_SEND_NOTES permission",
                out,
            );
            return;
        }
        if note.channel > 15
            || note.note > 127
            || note.velocity > 127
            || note.scheduled_beat.is_some_and(|b| !b.is_finite())
        {
            self.send_error(
                sender,
                ErrorCode::MalformedPacket,
                "MIDI note fields out of range",
                out,
            );
            return;
        }

        let deliver_to_host = |this: &Self, out: &mut Vec<CoreOutput>| {
            let local_time_us = note
                .scheduled_beat
                .and_then(|beat| this.snapshot.beat_to_local_time_us(beat))
                .unwrap_or(now_us);
            out.push(CoreOutput::AppEvent(AppEvent::MidiReceived(
                ScheduledMidiEvent::from_note(sender, note, local_time_us),
            )));
        };

        match note.target {
            TargetPeer::Host => {
                if sender != HOST_PEER_ID {
                    deliver_to_host(self, out);
                }
            }
            TargetPeer::Peer(dest) => {
                if dest == HOST_PEER_ID {
                    deliver_to_host(self, out);
                } else if self.is_authenticated_guest(dest) {
                    self.send_to(dest, sender, WireMessage::MidiNote(note), out);
                } else {
                    self.report_unknown_target(sender, dest, out);
                }
            }
            TargetPeer::Broadcast => {
                if sender != HOST_PEER_ID {
                    deliver_to_host(self, out);
                }
                self.broadcast_except(sender, sender, WireMessage::MidiNote(note), out);
            }
        }
    }

    fn handle_midi_cc(
        &mut self,
        sender: PeerId,
        cc: MidiCC,
        now_us: u64,
        out: &mut Vec<CoreOutput>,
    ) {
        if sender != HOST_PEER_ID && !self.peer_has_permission(sender, Permissions::CAN_SEND_CC) {
            self.send_error(
                sender,
                ErrorCode::PermissionDenied,
                "missing CAN_SEND_CC permission",
                out,
            );
            return;
        }
        let max_val = if cc.is_14bit { 16_383 } else { 127 };
        if cc.channel > 15 || cc.cc > 127 || cc.value > max_val {
            self.send_error(
                sender,
                ErrorCode::MalformedPacket,
                "MIDI CC fields out of range",
                out,
            );
            return;
        }

        match cc.target {
            TargetPeer::Host | TargetPeer::Peer(HOST_PEER_ID) => {
                if sender == HOST_PEER_ID {
                    self.report_param_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "cannot target self with remote parameter control",
                        out,
                    );
                    return;
                }
                if !self.is_param_control_authorized(sender, HOST_PEER_ID) {
                    self.report_param_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "targeted remote parameter control requires eligible app_type and accepted approval",
                        out,
                    );
                    return;
                }
                out.push(CoreOutput::AppEvent(AppEvent::MidiReceived(
                    ScheduledMidiEvent::from_cc_targeted(sender, cc, true, now_us),
                )));
            }
            TargetPeer::Peer(dest) => {
                if dest == sender {
                    self.report_param_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "cannot target self with remote parameter control",
                        out,
                    );
                    return;
                }
                if !self.is_authenticated_guest(dest) {
                    self.report_unknown_target(sender, dest, out);
                    return;
                }
                if !self.is_param_control_authorized(sender, dest) {
                    self.report_param_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "targeted remote parameter control requires eligible app_type and accepted approval",
                        out,
                    );
                    return;
                }
                self.send_to(dest, sender, WireMessage::MidiCC(cc), out);
            }
            TargetPeer::Broadcast => {
                if sender != HOST_PEER_ID {
                    out.push(CoreOutput::AppEvent(AppEvent::MidiReceived(
                        ScheduledMidiEvent::from_cc_targeted(sender, cc, false, now_us),
                    )));
                }
                self.broadcast_except(sender, sender, WireMessage::MidiCC(cc), out);
            }
        }
    }

    fn handle_pattern_change(
        &mut self,
        sender: PeerId,
        pattern: PatternChange,
        out: &mut Vec<CoreOutput>,
    ) {
        if sender != HOST_PEER_ID
            && !self.peer_has_permission(sender, Permissions::CAN_SEND_PATTERN)
        {
            self.send_error(
                sender,
                ErrorCode::PermissionDenied,
                "missing CAN_SEND_PATTERN permission",
                out,
            );
            return;
        }
        if pattern.apply_at_beat.is_some_and(|b| !b.is_finite()) {
            self.send_error(
                sender,
                ErrorCode::MalformedPacket,
                "pattern apply_at_beat must be finite",
                out,
            );
            return;
        }

        let schema_matches =
            |peer_schema: Option<&str>| peer_schema == Some(pattern.schema_version.as_str());

        match pattern.target {
            TargetPeer::Host | TargetPeer::Peer(HOST_PEER_ID) => {
                if !schema_matches(self.host_info.pattern_schema.as_deref()) {
                    self.report_schema_mismatch(sender, &pattern.schema_version, out);
                    return;
                }
                out.push(CoreOutput::AppEvent(AppEvent::PatternReceived {
                    sender,
                    pattern,
                }));
            }
            TargetPeer::Peer(dest) => {
                let Some(dest_session) = self.peers.get(&dest).filter(|s| s.authenticated) else {
                    self.report_unknown_target(sender, dest, out);
                    return;
                };
                let dest_schema = dest_session
                    .info
                    .as_ref()
                    .and_then(|info| info.pattern_schema.as_deref());
                if !schema_matches(dest_schema) {
                    self.report_schema_mismatch(sender, &pattern.schema_version, out);
                    return;
                }
                self.send_to(dest, sender, WireMessage::PatternChange(pattern), out);
            }
            TargetPeer::Broadcast => {
                if sender != HOST_PEER_ID
                    && schema_matches(self.host_info.pattern_schema.as_deref())
                {
                    out.push(CoreOutput::AppEvent(AppEvent::PatternReceived {
                        sender,
                        pattern: pattern.clone(),
                    }));
                }
                let recipients: Vec<PeerId> = self
                    .peers
                    .iter()
                    .filter(|(id, s)| {
                        **id != sender
                            && s.authenticated
                            && schema_matches(
                                s.info.as_ref().and_then(|i| i.pattern_schema.as_deref()),
                            )
                    })
                    .map(|(&id, _)| id)
                    .collect();

                for dest in recipients {
                    self.send_to(
                        dest,
                        sender,
                        WireMessage::PatternChange(pattern.clone()),
                        out,
                    );
                }
            }
        }
    }

    fn on_local_command(&mut self, now_us: u64, command: LocalCommand, out: &mut Vec<CoreOutput>) {
        match command {
            LocalCommand::Play { quantize } => {
                self.apply_local_transport(TransportRequest::Play { quantize }, now_us, out);
            }
            LocalCommand::Pause { quantize } => {
                self.apply_local_transport(TransportRequest::Pause { quantize }, now_us, out);
            }
            LocalCommand::Stop { quantize } => {
                self.apply_local_transport(TransportRequest::Stop { quantize }, now_us, out);
            }
            LocalCommand::SetBpm { bpm, quantize } => {
                self.apply_local_transport(TransportRequest::SetBpm { bpm, quantize }, now_us, out);
            }
            LocalCommand::SendMidiNote(note) => {
                self.handle_midi_note(HOST_PEER_ID, note, now_us, out);
            }
            LocalCommand::SendMidiCC(cc) => {
                self.handle_midi_cc(HOST_PEER_ID, cc, now_us, out);
            }
            LocalCommand::SendPattern(pattern) => {
                self.handle_pattern_change(HOST_PEER_ID, pattern, out);
            }
            LocalCommand::UpdatePeerProfile(profile) => {
                self.handle_peer_profile_update(HOST_PEER_ID, profile, out);
            }
            LocalCommand::SetAudioLatencyComp { comp_us } => {
                self.snapshot.audio_latency_comp_us = clamp_audio_latency_comp_us(comp_us);
                self.publish_snapshot();
            }
            LocalCommand::SetAudioRouting {
                enabled,
                mixer_peer_id,
            } => {
                self.set_audio_routing(enabled, mixer_peer_id, out);
            }
            LocalCommand::SetSessionMeta(meta) => {
                self.set_session_meta(meta, out);
            }
            LocalCommand::SendAudioSignal(signal) => {
                self.handle_audio_signal(HOST_PEER_ID, signal, out);
            }
            LocalCommand::RequestParamControl { target } => {
                self.handle_param_control(
                    HOST_PEER_ID,
                    ParamControl {
                        target,
                        action: ParamControlKind::Request,
                    },
                    out,
                );
            }
            LocalCommand::RespondParamControl {
                requester,
                accepted,
            } => {
                self.handle_param_control(
                    HOST_PEER_ID,
                    ParamControl {
                        target: peer_to_target(requester),
                        action: ParamControlKind::Response { accepted },
                    },
                    out,
                );
            }
            LocalCommand::RevokeParamControl { peer_id } => {
                self.handle_param_control(
                    HOST_PEER_ID,
                    ParamControl {
                        target: peer_to_target(peer_id),
                        action: ParamControlKind::Revoke,
                    },
                    out,
                );
            }
            LocalCommand::SetPeerPermissions {
                peer_id,
                permissions,
            } => {
                let updated = self.peers.get_mut(&peer_id).and_then(|s| {
                    if s.authenticated
                        && let Some(info) = s.info.as_mut()
                    {
                        info.permissions = permissions;
                        return Some(());
                    }
                    None
                });
                if updated.is_none() {
                    self.report_unknown_target(HOST_PEER_ID, peer_id, out);
                    return;
                }
                if !permissions.contains(Permissions::CAN_STREAM_AUDIO) {
                    self.teardown_sender_audio_stream(peer_id, out);
                }
                self.send_to(
                    peer_id,
                    HOST_PEER_ID,
                    WireMessage::PermissionsUpdate(PermissionsUpdate {
                        target_peer: peer_id,
                        permissions,
                    }),
                    out,
                );
                out.push(CoreOutput::AppEvent(AppEvent::PermissionsChanged {
                    peer_id,
                    permissions,
                }));
                self.broadcast_roster(out);
            }
            LocalCommand::SetDefaultGuestPermissions { permissions } => {
                self.config.default_guest_permissions = permissions;
            }
            LocalCommand::KickPeer { peer_id, reason } => {
                if !self.peers.contains_key(&peer_id) {
                    self.report_unknown_target(HOST_PEER_ID, peer_id, out);
                    return;
                }
                self.send_to(
                    peer_id,
                    HOST_PEER_ID,
                    WireMessage::KickPeer(KickPeer {
                        reason: reason.clone(),
                    }),
                    out,
                );
                out.push(CoreOutput::ClosePeer { peer_id });
                self.remove_peer(peer_id, DisconnectReason::Kicked(reason), out);
            }
            LocalCommand::Disconnect => {
                self.teardown_audio_streams(out);
                if self.audio_routing != AudioRoutingState::default() {
                    self.audio_routing = AudioRoutingState::default();
                    out.push(CoreOutput::AppEvent(AppEvent::AudioRoutingChanged(
                        self.audio_routing,
                    )));
                }
                let ids: Vec<PeerId> = self.peers.keys().copied().collect();
                for peer_id in ids {
                    self.send_to(peer_id, HOST_PEER_ID, WireMessage::Goodbye, out);
                    out.push(CoreOutput::ClosePeer { peer_id });
                    self.remove_peer(peer_id, DisconnectReason::Goodbye, out);
                }
            }
        }
    }

    fn set_session_meta(&mut self, meta: SessionMetadata, out: &mut Vec<CoreOutput>) {
        let sanitized = meta.sanitized();
        if sanitized == self.session_meta {
            return;
        }
        self.session_meta = sanitized.clone();
        self.broadcast_except(
            HOST_PEER_ID,
            HOST_PEER_ID,
            WireMessage::SessionMetaUpdate(sanitized.clone()),
            out,
        );
        out.push(CoreOutput::AppEvent(AppEvent::SessionMetaChanged(
            sanitized,
        )));
    }

    fn set_audio_routing(
        &mut self,
        enabled: bool,
        mixer_peer_id: Option<PeerId>,
        out: &mut Vec<CoreOutput>,
    ) {
        if enabled && mixer_peer_id.is_none() {
            self.report_audio_error(
                HOST_PEER_ID,
                ErrorCode::MalformedPacket,
                "enabled audio routing requires mixer_peer_id",
                out,
            );
            return;
        }
        if let Some(mixer) = mixer_peer_id
            && mixer != HOST_PEER_ID
            && !self.is_authenticated_guest(mixer)
        {
            self.report_unknown_target(HOST_PEER_ID, mixer, out);
            return;
        }
        let next = AudioRoutingState {
            enabled,
            mixer_peer_id,
        };
        if next == self.audio_routing {
            return;
        }
        if self.audio_routing.enabled
            && (!next.enabled || self.audio_routing.mixer_peer_id != next.mixer_peer_id)
        {
            self.teardown_audio_streams(out);
        }
        self.audio_routing = next;
        self.broadcast_except(
            HOST_PEER_ID,
            HOST_PEER_ID,
            WireMessage::AudioRoutingUpdate(next),
            out,
        );
        out.push(CoreOutput::AppEvent(AppEvent::AudioRoutingChanged(next)));
    }

    fn handle_audio_signal(
        &mut self,
        sender: PeerId,
        audio_signal: AudioSignal,
        out: &mut Vec<CoreOutput>,
    ) {
        if audio_signal_exceeds_limit(&audio_signal.signal) {
            self.report_audio_error(
                sender,
                ErrorCode::MalformedPacket,
                "audio signal exceeds MAX_AUDIO_SDP_BYTES",
                out,
            );
            return;
        }
        if !self.audio_routing.enabled {
            self.report_audio_error(
                sender,
                ErrorCode::PermissionDenied,
                "audio streaming is disabled",
                out,
            );
            return;
        }
        let Some(mixer) = self.audio_routing.mixer_peer_id else {
            self.report_audio_error(
                sender,
                ErrorCode::PermissionDenied,
                "audio streaming has no designated mixer",
                out,
            );
            return;
        };
        let dest = match audio_signal.target {
            TargetPeer::Broadcast => {
                self.report_audio_error(
                    sender,
                    ErrorCode::PermissionDenied,
                    "audio signals cannot be broadcast",
                    out,
                );
                return;
            }
            TargetPeer::Host => HOST_PEER_ID,
            TargetPeer::Peer(id) => id,
        };
        if dest == sender {
            self.report_audio_error(
                sender,
                ErrorCode::PermissionDenied,
                "cannot send audio signal to self",
                out,
            );
            return;
        }
        if dest != HOST_PEER_ID && !self.is_authenticated_guest(dest) {
            self.report_unknown_target(sender, dest, out);
            return;
        }

        match &audio_signal.signal {
            AudioSignalKind::Offer { .. } => {
                if dest != mixer {
                    self.report_audio_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "audio offer target must be the designated mixer",
                        out,
                    );
                    return;
                }
                if !self.can_peer_stream_audio(sender) {
                    self.report_audio_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "missing CAN_STREAM_AUDIO permission",
                        out,
                    );
                    return;
                }
                self.active_audio_senders.insert(sender);
            }
            AudioSignalKind::Answer { .. } => {
                if sender != mixer {
                    self.report_audio_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "only the designated mixer may send an audio answer",
                        out,
                    );
                    return;
                }
                if !self.can_peer_stream_audio(dest) {
                    self.report_audio_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "target peer lacks CAN_STREAM_AUDIO permission",
                        out,
                    );
                    return;
                }
            }
            AudioSignalKind::IceCandidate { .. } => {
                if sender != mixer && dest != mixer {
                    self.report_audio_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "audio ICE candidates must involve the designated mixer",
                        out,
                    );
                    return;
                }
                let stream_sender = if sender == mixer { dest } else { sender };
                if !self.can_peer_stream_audio(stream_sender) {
                    self.report_audio_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "missing CAN_STREAM_AUDIO permission",
                        out,
                    );
                    return;
                }
            }
            AudioSignalKind::Stop => {
                if sender == mixer {
                    self.active_audio_senders.remove(&dest);
                } else if dest == mixer {
                    let can_stream_sender = self.can_peer_stream_audio(sender);
                    let was_active = self.active_audio_senders.remove(&sender);
                    if !was_active && !can_stream_sender {
                        self.report_audio_error(
                            sender,
                            ErrorCode::PermissionDenied,
                            "missing CAN_STREAM_AUDIO permission",
                            out,
                        );
                        return;
                    }
                } else {
                    self.report_audio_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "audio stop signal must involve the designated mixer",
                        out,
                    );
                    return;
                }
            }
        }

        self.deliver_audio_signal(dest, sender, audio_signal.signal, out);
    }

    fn can_peer_stream_audio(&self, peer_id: PeerId) -> bool {
        peer_id == HOST_PEER_ID || self.peer_has_permission(peer_id, Permissions::CAN_STREAM_AUDIO)
    }

    fn teardown_sender_audio_stream(&mut self, sender: PeerId, out: &mut Vec<CoreOutput>) {
        if !self.active_audio_senders.remove(&sender) {
            return;
        }
        if let Some(mixer_id) = self.audio_routing.mixer_peer_id {
            self.deliver_audio_signal(mixer_id, sender, AudioSignalKind::Stop, out);
            if sender != mixer_id {
                self.deliver_audio_signal(sender, mixer_id, AudioSignalKind::Stop, out);
            }
        }
    }

    fn teardown_audio_streams(&mut self, out: &mut Vec<CoreOutput>) {
        let active: Vec<PeerId> = self.active_audio_senders.iter().copied().collect();
        self.active_audio_senders.clear();
        let Some(mixer_id) = self.audio_routing.mixer_peer_id else {
            return;
        };
        for sender in active {
            self.deliver_audio_signal(mixer_id, sender, AudioSignalKind::Stop, out);
            if sender != mixer_id {
                self.deliver_audio_signal(sender, mixer_id, AudioSignalKind::Stop, out);
            }
        }
    }

    fn deliver_audio_signal(
        &self,
        dest: PeerId,
        sender: PeerId,
        signal: AudioSignalKind,
        out: &mut Vec<CoreOutput>,
    ) {
        if dest == HOST_PEER_ID {
            out.push(CoreOutput::AppEvent(AppEvent::AudioSignalReceived {
                sender,
                signal,
            }));
        } else if self.is_authenticated_guest(dest) {
            self.send_to(
                dest,
                sender,
                WireMessage::AudioSignal(AudioSignal {
                    target: TargetPeer::Peer(dest),
                    signal,
                }),
                out,
            );
        }
    }

    fn report_audio_error(
        &self,
        sender: PeerId,
        code: ErrorCode,
        detail: &str,
        out: &mut Vec<CoreOutput>,
    ) {
        if sender == HOST_PEER_ID {
            out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                peer_id: HOST_PEER_ID,
                error: ProtocolError {
                    code,
                    detail: detail.to_string(),
                },
            }));
        } else {
            self.send_error(sender, code, detail, out);
        }
    }

    fn handle_param_control(
        &mut self,
        sender: PeerId,
        control: ParamControl,
        out: &mut Vec<CoreOutput>,
    ) {
        let dest = match control.target {
            TargetPeer::Broadcast => {
                self.report_param_error(
                    sender,
                    ErrorCode::PermissionDenied,
                    "parameter control messages cannot be broadcast",
                    out,
                );
                return;
            }
            TargetPeer::Host => HOST_PEER_ID,
            TargetPeer::Peer(id) => id,
        };
        if dest == sender {
            self.report_param_error(
                sender,
                ErrorCode::PermissionDenied,
                "cannot send parameter control message to self",
                out,
            );
            return;
        }
        if dest != HOST_PEER_ID && !self.is_authenticated_guest(dest) {
            self.report_unknown_target(sender, dest, out);
            return;
        }

        match control.action {
            ParamControlKind::Request => {
                if !self.is_param_pair_eligible(sender, dest) {
                    self.report_param_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "incompatible app types for remote parameter control",
                        out,
                    );
                    return;
                }
                if self.param_control_grants.contains(&(sender, dest))
                    || !self.pending_param_requests.insert((sender, dest))
                {
                    return;
                }
                self.deliver_param_control(dest, sender, dest, ParamControlKind::Request, out);
            }
            ParamControlKind::Response { accepted } => {
                let (requester, target) = (dest, sender);
                if !self.pending_param_requests.remove(&(requester, target)) {
                    self.report_param_error(
                        sender,
                        ErrorCode::PermissionDenied,
                        "no pending parameter control request from peer",
                        out,
                    );
                    return;
                }
                if accepted {
                    if !self.is_param_pair_eligible(requester, target) {
                        self.report_param_error(
                            sender,
                            ErrorCode::PermissionDenied,
                            "incompatible app types for remote parameter control",
                            out,
                        );
                        self.deliver_param_control(
                            requester,
                            requester,
                            target,
                            ParamControlKind::Response { accepted: false },
                            out,
                        );
                        return;
                    }
                    self.param_control_grants.insert((requester, target));
                }
                let action = ParamControlKind::Response { accepted };
                self.deliver_param_control(requester, requester, target, action, out);
                self.deliver_param_control(target, requester, target, action, out);
            }
            ParamControlKind::Revoke => {
                for (requester, target) in [(sender, dest), (dest, sender)] {
                    let removed_pending = self.pending_param_requests.remove(&(requester, target));
                    let removed_grant = self.param_control_grants.remove(&(requester, target));
                    if removed_pending || removed_grant {
                        self.notify_param_revoked(requester, target, out);
                    }
                }
            }
        }
    }

    fn peer_app_type(&self, peer_id: PeerId) -> Option<&str> {
        if peer_id == HOST_PEER_ID {
            Some(self.host_info.app_type.as_str())
        } else {
            self.peers
                .get(&peer_id)
                .filter(|s| s.authenticated)
                .and_then(|s| s.info.as_ref())
                .map(|info| info.app_type.as_str())
        }
    }

    fn is_param_pair_eligible(&self, requester: PeerId, target: PeerId) -> bool {
        let (Some(req_app), Some(tgt_app)) =
            (self.peer_app_type(requester), self.peer_app_type(target))
        else {
            return false;
        };
        is_param_control_eligible(req_app, tgt_app)
    }

    fn is_param_control_authorized(&self, requester: PeerId, target: PeerId) -> bool {
        self.param_control_grants.contains(&(requester, target))
            && self.is_param_pair_eligible(requester, target)
    }

    /// Deliver a canonical `(requester, target)` parameter-control action to `recipient`.
    /// On the wire, `envelope.sender` is always `requester` and `msg.target` is always `target`.
    fn deliver_param_control(
        &self,
        recipient: PeerId,
        requester: PeerId,
        target: PeerId,
        action: ParamControlKind,
        out: &mut Vec<CoreOutput>,
    ) {
        if recipient == HOST_PEER_ID {
            let event = match action {
                ParamControlKind::Request => AppEvent::ParamControlRequested { requester },
                ParamControlKind::Response { accepted } => AppEvent::ParamControlResponded {
                    requester,
                    target,
                    accepted,
                },
                ParamControlKind::Revoke => AppEvent::ParamControlRevoked { requester, target },
            };
            out.push(CoreOutput::AppEvent(event));
        } else if self.is_authenticated_guest(recipient) {
            self.send_to(
                recipient,
                requester,
                WireMessage::ParamControl(ParamControl {
                    target: peer_to_target(target),
                    action,
                }),
                out,
            );
        }
    }

    fn notify_param_revoked(&self, requester: PeerId, target: PeerId, out: &mut Vec<CoreOutput>) {
        self.deliver_param_control(requester, requester, target, ParamControlKind::Revoke, out);
        if target != requester {
            self.deliver_param_control(target, requester, target, ParamControlKind::Revoke, out);
        }
    }

    /// Remove any pending requests or active grants involving `changed_peer_id` that are
    /// no longer eligible after an `app_type` change, notifying both surviving peers.
    pub(crate) fn revoke_ineligible_param_grants_for(
        &mut self,
        changed_peer_id: PeerId,
        out: &mut Vec<CoreOutput>,
    ) {
        let to_revoke: Vec<(PeerId, PeerId)> = self
            .pending_param_requests
            .iter()
            .chain(self.param_control_grants.iter())
            .filter(|&&(req, tgt)| {
                (req == changed_peer_id || tgt == changed_peer_id)
                    && !self.is_param_pair_eligible(req, tgt)
            })
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        for (requester, target) in to_revoke {
            self.pending_param_requests.remove(&(requester, target));
            self.param_control_grants.remove(&(requester, target));
            self.notify_param_revoked(requester, target, out);
        }
    }

    fn report_param_error(
        &self,
        sender: PeerId,
        code: ErrorCode,
        detail: &str,
        out: &mut Vec<CoreOutput>,
    ) {
        self.report_audio_error(sender, code, detail, out);
    }

    fn apply_local_transport(
        &mut self,
        req: TransportRequest,
        now_us: u64,
        out: &mut Vec<CoreOutput>,
    ) {
        match schedule_transport_request(
            &self.transport,
            now_us,
            self.config.schedule_lead_time_us,
            req,
        ) {
            Ok(next) => self.apply_and_broadcast_transport(next, out),
            Err(err) => {
                out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                    peer_id: HOST_PEER_ID,
                    error: ProtocolError {
                        code: ErrorCode::MalformedPacket,
                        detail: err.to_string(),
                    },
                }));
            }
        }
    }

    fn apply_and_broadcast_transport(&mut self, next: TransportState, out: &mut Vec<CoreOutput>) {
        let prev = self.transport;
        self.transport = next;
        self.snapshot.previous_transport = Some(prev);
        self.snapshot.transport = next;
        self.publish_snapshot();

        self.broadcast_except(
            HOST_PEER_ID,
            HOST_PEER_ID,
            WireMessage::TransportState(next),
            out,
        );
        out.push(CoreOutput::AppEvent(AppEvent::TransportChanged(next)));
    }

    fn remove_peer(
        &mut self,
        peer_id: PeerId,
        reason: DisconnectReason,
        out: &mut Vec<CoreOutput>,
    ) {
        let Some(removed) = self.peers.remove(&peer_id) else {
            return;
        };
        if self.audio_routing.mixer_peer_id == Some(peer_id) {
            let active: Vec<PeerId> = self.active_audio_senders.iter().copied().collect();
            self.active_audio_senders.clear();
            for sender in active {
                if sender != peer_id {
                    self.deliver_audio_signal(sender, peer_id, AudioSignalKind::Stop, out);
                }
            }
            self.audio_routing = AudioRoutingState::default();
            self.broadcast_except(
                HOST_PEER_ID,
                HOST_PEER_ID,
                WireMessage::AudioRoutingUpdate(self.audio_routing),
                out,
            );
            out.push(CoreOutput::AppEvent(AppEvent::AudioRoutingChanged(
                self.audio_routing,
            )));
        } else if self.active_audio_senders.remove(&peer_id)
            && let Some(mixer_id) = self.audio_routing.mixer_peer_id
        {
            self.deliver_audio_signal(mixer_id, peer_id, AudioSignalKind::Stop, out);
        }
        let affected_param_pairs: Vec<(PeerId, PeerId)> = self
            .pending_param_requests
            .iter()
            .chain(self.param_control_grants.iter())
            .filter(|&&(req, tgt)| req == peer_id || tgt == peer_id)
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        for (requester, target) in affected_param_pairs {
            self.pending_param_requests.remove(&(requester, target));
            self.param_control_grants.remove(&(requester, target));
            self.notify_param_revoked(requester, target, out);
        }
        if removed.authenticated {
            out.push(CoreOutput::AppEvent(AppEvent::PeerLeft { peer_id, reason }));
            self.broadcast_roster(out);
        }
    }

    fn broadcast_roster(&self, out: &mut Vec<CoreOutput>) {
        let peers = self.roster();
        self.broadcast_except(
            HOST_PEER_ID,
            HOST_PEER_ID,
            WireMessage::RosterUpdate(RosterUpdate {
                peers: peers.clone(),
            }),
            out,
        );
        out.push(CoreOutput::AppEvent(AppEvent::RosterUpdated(peers)));
    }

    fn peer_has_permission(&self, peer_id: PeerId, required: Permissions) -> bool {
        self.peers
            .get(&peer_id)
            .filter(|s| s.authenticated)
            .and_then(|s| s.info.as_ref())
            .is_some_and(|info| info.permissions.contains(required))
    }

    fn is_authenticated_guest(&self, peer_id: PeerId) -> bool {
        self.peers
            .get(&peer_id)
            .is_some_and(|session| session.authenticated)
    }

    fn send_to(
        &self,
        dest_peer_id: PeerId,
        sender: PeerId,
        message: WireMessage,
        out: &mut Vec<CoreOutput>,
    ) {
        let channel = expected_channel(&message);
        let envelope = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender,
            message,
        };
        if let Ok(bytes) = encode_envelope(&envelope) {
            out.push(CoreOutput::SendPacket {
                peer_id: dest_peer_id,
                channel,
                bytes,
            });
        }
    }

    fn broadcast_except(
        &self,
        exclude_peer_id: PeerId,
        sender: PeerId,
        message: WireMessage,
        out: &mut Vec<CoreOutput>,
    ) {
        let channel = expected_channel(&message);
        let envelope = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender,
            message,
        };
        let Ok(bytes) = encode_envelope(&envelope) else {
            return;
        };
        for (&peer_id, session) in &self.peers {
            if peer_id != exclude_peer_id && session.authenticated {
                out.push(CoreOutput::SendPacket {
                    peer_id,
                    channel,
                    bytes: bytes.clone(),
                });
            }
        }
    }

    fn send_error(
        &self,
        peer_id: PeerId,
        code: ErrorCode,
        detail: impl Into<String>,
        out: &mut Vec<CoreOutput>,
    ) {
        self.send_to(
            peer_id,
            HOST_PEER_ID,
            WireMessage::ProtocolError(ProtocolError {
                code,
                detail: detail.into(),
            }),
            out,
        );
    }

    fn report_unknown_target(&self, sender: PeerId, target: PeerId, out: &mut Vec<CoreOutput>) {
        let detail = format!("unknown target peer {target}");
        if sender == HOST_PEER_ID {
            out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                peer_id: HOST_PEER_ID,
                error: ProtocolError {
                    code: ErrorCode::UnknownTargetPeer,
                    detail,
                },
            }));
        } else {
            self.send_error(sender, ErrorCode::UnknownTargetPeer, detail, out);
        }
    }

    fn report_schema_mismatch(&self, sender: PeerId, schema: &str, out: &mut Vec<CoreOutput>) {
        let detail = format!("incompatible pattern schema '{schema}'");
        if sender == HOST_PEER_ID {
            out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                peer_id: HOST_PEER_ID,
                error: ProtocolError {
                    code: ErrorCode::SchemaMismatch,
                    detail,
                },
            }));
        } else {
            self.send_error(sender, ErrorCode::SchemaMismatch, detail, out);
        }
    }

    fn schedule_next_liveness_wakeup(&self, out: &mut Vec<CoreOutput>) {
        if let Some(earliest_deadline) = self
            .peers
            .values()
            .map(|s| s.last_seen_us.saturating_add(LIVENESS_TIMEOUT_US))
            .min()
        {
            out.push(CoreOutput::ScheduleWakeup {
                next_wakeup_us: earliest_deadline,
            });
        }
    }

    fn publish_snapshot(&mut self) {
        if let Some(writer) = self.clock_writer.as_mut() {
            writer.publish(self.snapshot);
        }
    }
}

/// Lifecycle state of a [`GuestCore`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuestPhase {
    Disconnected,
    Handshaking,
    Connected,
}

/// Guest Sans-IO state machine with clock sync, slewing, dual permission gating, and liveness detection.
pub struct GuestCore {
    config: GuestConfig,
    phase: GuestPhase,
    assigned_peer_id: Option<PeerId>,
    permissions: Permissions,
    roster: Vec<PeerInfo>,
    audio_routing: AudioRoutingState,
    session_meta: SessionMetadata,
    param_control_grants: BTreeSet<(PeerId, PeerId)>,
    pending_param_requests: BTreeSet<(PeerId, PeerId)>,
    clock_sync: ClockSync,
    last_host_seen_us: u64,
    snapshot: ClockSnapshot,
    clock_writer: Option<ClockWriter>,
    pending_profile_update: bool,
}

impl GuestCore {
    /// Create a new [`GuestCore`] in [`GuestPhase::Disconnected`].
    pub fn new(config: GuestConfig) -> Self {
        let mut snapshot = ClockSnapshot::default_stopped();
        snapshot.audio_latency_comp_us = clamp_audio_latency_comp_us(config.audio_latency_comp_us);
        Self {
            config,
            phase: GuestPhase::Disconnected,
            assigned_peer_id: None,
            permissions: Permissions::NONE,
            roster: Vec::new(),
            audio_routing: AudioRoutingState::default(),
            session_meta: SessionMetadata::default(),
            param_control_grants: BTreeSet::new(),
            pending_param_requests: BTreeSet::new(),
            clock_sync: ClockSync::new(0),
            last_host_seen_us: 0,
            snapshot,
            clock_writer: None,
            pending_profile_update: false,
        }
    }

    /// Attach a lock-free [`ClockWriter`] so every clock/transport/latency update is published automatically.
    pub fn with_clock_writer(mut self, mut writer: ClockWriter) -> Self {
        writer.publish(self.snapshot);
        self.clock_writer = Some(writer);
        self
    }

    /// Current Guest lifecycle phase.
    pub const fn phase(&self) -> GuestPhase {
        self.phase
    }

    /// Host-assigned `PeerId` once `Welcome` has been received.
    pub const fn assigned_peer_id(&self) -> Option<PeerId> {
        self.assigned_peer_id
    }

    /// Current Guest permissions granted by the Host.
    pub const fn permissions(&self) -> Permissions {
        self.permissions
    }

    /// Current session `jam-audio` routing configuration.
    pub const fn audio_routing(&self) -> AudioRoutingState {
        self.audio_routing
    }

    /// Current Host-authored Jam Session identity synced from the Host.
    pub fn session_meta(&self) -> &SessionMetadata {
        &self.session_meta
    }

    /// Active approved `(requester, target)` remote parameter-control grants involving this Guest.
    pub const fn param_control_grants(&self) -> &BTreeSet<(PeerId, PeerId)> {
        &self.param_control_grants
    }

    /// Pending incoming `(requester, target)` remote parameter-control requests awaiting decision.
    pub const fn pending_param_requests(&self) -> &BTreeSet<(PeerId, PeerId)> {
        &self.pending_param_requests
    }

    /// Latest [`ClockSnapshot`] synchronized with the Host.
    pub const fn clock_snapshot(&self) -> ClockSnapshot {
        self.snapshot
    }

    /// Return the `JamConnector` build version string (SemVer).
    ///
    /// Audio-thread-safe: zero allocations, zero locks.
    pub const fn version(&self) -> &'static str {
        crate::JAMCONNECTOR_VERSION
    }

    /// Reference to the underlying [`ClockSync`] filter.
    pub const fn clock_sync(&self) -> &ClockSync {
        &self.clock_sync
    }

    /// Latest session roster received from the Host.
    pub fn roster(&self) -> &[PeerInfo] {
        &self.roster
    }

    /// Feed a discrete [`CoreInput`] event into the Guest state machine and drain all [`CoreOutput`]s.
    pub fn handle_input(&mut self, input: CoreInput) -> Vec<CoreOutput> {
        let mut out = Vec::new();
        match input {
            CoreInput::Tick { now_us } => self.on_tick(now_us, &mut out),
            CoreInput::PeerConnected { peer_id, now_us } => {
                if peer_id == HOST_PEER_ID {
                    self.on_host_connected(now_us, &mut out);
                }
            }
            CoreInput::PeerDisconnected { peer_id, .. } => {
                if peer_id == HOST_PEER_ID && self.phase != GuestPhase::Disconnected {
                    self.phase = GuestPhase::Disconnected;
                    self.audio_routing = AudioRoutingState::default();
                    self.session_meta = SessionMetadata::default();
                    self.pending_profile_update = false;
                    self.clear_param_control_state();
                    out.push(CoreOutput::AppEvent(AppEvent::HostDisconnected {
                        reason: DisconnectReason::Closed,
                    }));
                }
            }
            CoreInput::PacketReceived {
                peer_id,
                channel,
                now_us,
                bytes,
            } => {
                if peer_id == HOST_PEER_ID {
                    self.on_host_packet(channel, now_us, &bytes, &mut out);
                }
            }
            CoreInput::LocalCommand { now_us, command } => {
                self.on_local_command(now_us, command, &mut out);
            }
        }
        out
    }

    fn clear_param_control_state(&mut self) {
        self.param_control_grants.clear();
        self.pending_param_requests.clear();
    }

    fn on_host_connected(&mut self, now_us: u64, out: &mut Vec<CoreOutput>) {
        self.phase = GuestPhase::Handshaking;
        self.assigned_peer_id = None;
        self.permissions = Permissions::NONE;
        self.audio_routing = AudioRoutingState::default();
        self.session_meta = SessionMetadata::default();
        self.pending_profile_update = false;
        self.clear_param_control_state();
        self.last_host_seen_us = now_us;
        self.clock_sync = ClockSync::new(now_us);

        // Send PeerHello on jam-reliable first; wait for Welcome before sending
        // SyncPing on jam-realtime so cross-channel reordering cannot race PeerHello.
        self.send_to_host(WireMessage::PeerHello(self.config.peer.to_hello()), out);
        self.schedule_wakeup(out);
    }

    fn on_tick(&mut self, now_us: u64, out: &mut Vec<CoreOutput>) {
        if self.phase == GuestPhase::Disconnected {
            return;
        }

        // Enforce 5-second Host liveness timeout (Section 4.1 & Section 8)
        if now_us.saturating_sub(self.last_host_seen_us) >= LIVENESS_TIMEOUT_US {
            self.phase = GuestPhase::Disconnected;
            self.audio_routing = AudioRoutingState::default();
            self.session_meta = SessionMetadata::default();
            self.pending_profile_update = false;
            self.clear_param_control_state();
            out.push(CoreOutput::ClosePeer {
                peer_id: HOST_PEER_ID,
            });
            // Intentionally leave `self.snapshot` intact so local audio can free-run cleanly.
            out.push(CoreOutput::AppEvent(AppEvent::HostDisconnected {
                reason: DisconnectReason::TimedOut,
            }));
            return;
        }

        if self.phase == GuestPhase::Connected {
            if let Some(ping) = self.clock_sync.poll_ping(now_us) {
                self.send_to_host(WireMessage::SyncPing(ping), out);
            }

            let prev_offset = self.snapshot.current_offset_us;
            let new_offset = self.clock_sync.tick(now_us);
            if new_offset != prev_offset {
                self.snapshot.current_offset_us = new_offset;
                self.publish_snapshot();
            }
        }

        self.schedule_wakeup(out);
    }

    fn on_host_packet(
        &mut self,
        channel: ChannelKind,
        now_us: u64,
        bytes: &[u8],
        out: &mut Vec<CoreOutput>,
    ) {
        if self.phase == GuestPhase::Disconnected {
            return;
        }
        if channel == ChannelKind::Realtime && bytes.len() > MAX_REALTIME_DATAGRAM_BYTES {
            return;
        }
        if channel == ChannelKind::Reliable && bytes.len() > MAX_RELIABLE_MESSAGE_BYTES {
            return;
        }

        let Ok(envelope) = decode_envelope(bytes) else {
            return;
        };
        if expected_channel(&envelope.message) != channel {
            return;
        }

        self.last_host_seen_us = now_us;

        match envelope.message {
            WireMessage::Welcome(welcome) => {
                let was_handshaking = self.phase == GuestPhase::Handshaking;
                self.assigned_peer_id = Some(welcome.assigned_peer_id);
                self.permissions = welcome.permissions;
                self.roster = welcome.roster.clone();
                self.audio_routing = welcome.audio_routing;
                self.session_meta = welcome.session_meta.sanitized();
                self.phase = GuestPhase::Connected;
                self.snapshot.previous_transport = None;
                self.snapshot.transport = welcome.transport;
                self.publish_snapshot();

                out.push(CoreOutput::AppEvent(AppEvent::WelcomeReceived {
                    assigned_peer_id: welcome.assigned_peer_id,
                    permissions: welcome.permissions,
                    transport: welcome.transport,
                }));
                out.push(CoreOutput::AppEvent(AppEvent::TransportChanged(
                    welcome.transport,
                )));
                out.push(CoreOutput::AppEvent(AppEvent::PermissionsChanged {
                    peer_id: welcome.assigned_peer_id,
                    permissions: welcome.permissions,
                }));
                out.push(CoreOutput::AppEvent(AppEvent::RosterUpdated(
                    welcome.roster,
                )));
                if welcome.audio_routing != AudioRoutingState::default() {
                    out.push(CoreOutput::AppEvent(AppEvent::AudioRoutingChanged(
                        welcome.audio_routing,
                    )));
                }
                if !self.session_meta.is_empty() {
                    out.push(CoreOutput::AppEvent(AppEvent::SessionMetaChanged(
                        self.session_meta.clone(),
                    )));
                }

                if core::mem::take(&mut self.pending_profile_update) {
                    let pending = sanitize_profile_update(PeerProfileUpdate {
                        display_name: self.config.peer.display_name.clone(),
                        app_type: self.config.peer.app_type.clone(),
                        supported_cc: self.config.peer.supported_cc.clone(),
                        pattern_schema: self.config.peer.pattern_schema.clone(),
                    });
                    self.send_to_host(WireMessage::PeerProfileUpdate(pending), out);
                }

                // Begin rapid clock acquisition immediately once the Host has authenticated us.
                if was_handshaking {
                    self.clock_sync = ClockSync::new(now_us);
                    if let Some(ping) = self.clock_sync.poll_ping(now_us) {
                        self.send_to_host(WireMessage::SyncPing(ping), out);
                    }
                    self.schedule_wakeup(out);
                }
            }
            WireMessage::SyncPong(pong) => {
                let was_locked = self.clock_sync.valid_sample_count() > 0;
                if let Some(update) = self.clock_sync.handle_pong(pong, now_us) {
                    self.snapshot.current_offset_us = self.clock_sync.current_offset_us();
                    self.publish_snapshot();
                    if !was_locked || update.discontinuity {
                        out.push(CoreOutput::AppEvent(AppEvent::SyncQualityChanged(
                            update.quality,
                        )));
                    }
                }
            }
            WireMessage::TransportState(next) => {
                if next.revision <= self.snapshot.transport.revision {
                    return;
                }
                let prev = self.snapshot.transport;
                self.snapshot.previous_transport = Some(prev);
                self.snapshot.transport = next;
                self.publish_snapshot();
                out.push(CoreOutput::AppEvent(AppEvent::TransportChanged(next)));
            }
            WireMessage::PermissionsUpdate(update) => {
                if self.assigned_peer_id == Some(update.target_peer) {
                    self.permissions = update.permissions;
                    out.push(CoreOutput::AppEvent(AppEvent::PermissionsChanged {
                        peer_id: update.target_peer,
                        permissions: update.permissions,
                    }));
                }
            }
            WireMessage::RosterUpdate(roster) => {
                self.roster = roster.peers.clone();
                out.push(CoreOutput::AppEvent(AppEvent::RosterUpdated(roster.peers)));
            }
            WireMessage::MidiNote(note) => {
                let local_time_us = note
                    .scheduled_beat
                    .and_then(|beat| self.snapshot.beat_to_local_time_us(beat))
                    .unwrap_or(now_us);
                out.push(CoreOutput::AppEvent(AppEvent::MidiReceived(
                    ScheduledMidiEvent::from_note(envelope.sender, note, local_time_us),
                )));
            }
            WireMessage::MidiCC(cc) => {
                let is_targeted = matches!(
                    cc.target,
                    TargetPeer::Peer(id) if Some(id) == self.assigned_peer_id
                );
                out.push(CoreOutput::AppEvent(AppEvent::MidiReceived(
                    ScheduledMidiEvent::from_cc_targeted(envelope.sender, cc, is_targeted, now_us),
                )));
            }
            WireMessage::PatternChange(pattern) => {
                out.push(CoreOutput::AppEvent(AppEvent::PatternReceived {
                    sender: envelope.sender,
                    pattern,
                }));
            }
            WireMessage::AudioRoutingUpdate(routing) => {
                self.audio_routing = routing;
                out.push(CoreOutput::AppEvent(AppEvent::AudioRoutingChanged(routing)));
            }
            WireMessage::SessionMetaUpdate(meta) => {
                if envelope.sender == HOST_PEER_ID {
                    let sanitized = meta.sanitized();
                    self.session_meta = sanitized.clone();
                    out.push(CoreOutput::AppEvent(AppEvent::SessionMetaChanged(
                        sanitized,
                    )));
                }
            }
            WireMessage::AudioSignal(audio_signal) => {
                out.push(CoreOutput::AppEvent(AppEvent::AudioSignalReceived {
                    sender: envelope.sender,
                    signal: audio_signal.signal,
                }));
            }
            WireMessage::ParamControl(control) => {
                self.handle_param_control(envelope.sender, control, out);
            }
            WireMessage::KickPeer(kick) => {
                self.phase = GuestPhase::Disconnected;
                self.audio_routing = AudioRoutingState::default();
                self.session_meta = SessionMetadata::default();
                self.pending_profile_update = false;
                self.clear_param_control_state();
                out.push(CoreOutput::ClosePeer {
                    peer_id: HOST_PEER_ID,
                });
                out.push(CoreOutput::AppEvent(AppEvent::HostDisconnected {
                    reason: DisconnectReason::Kicked(kick.reason),
                }));
            }
            WireMessage::Goodbye => {
                self.phase = GuestPhase::Disconnected;
                self.audio_routing = AudioRoutingState::default();
                self.session_meta = SessionMetadata::default();
                self.pending_profile_update = false;
                self.clear_param_control_state();
                out.push(CoreOutput::ClosePeer {
                    peer_id: HOST_PEER_ID,
                });
                out.push(CoreOutput::AppEvent(AppEvent::HostDisconnected {
                    reason: DisconnectReason::Goodbye,
                }));
            }
            WireMessage::ProtocolError(error) => {
                out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                    peer_id: HOST_PEER_ID,
                    error,
                }));
            }
            // Guests never process PeerHello, PeerProfileUpdate, SyncPing, or TransportRequest.
            WireMessage::PeerHello(_)
            | WireMessage::PeerProfileUpdate(_)
            | WireMessage::SyncPing(_)
            | WireMessage::TransportRequest(_) => {}
        }
    }

    fn handle_param_control(
        &mut self,
        requester: PeerId,
        control: ParamControl,
        out: &mut Vec<CoreOutput>,
    ) {
        let target = match control.target {
            TargetPeer::Host => HOST_PEER_ID,
            TargetPeer::Peer(id) => id,
            TargetPeer::Broadcast => return,
        };
        match control.action {
            ParamControlKind::Request => {
                if Some(target) == self.assigned_peer_id {
                    self.pending_param_requests.insert((requester, target));
                    out.push(CoreOutput::AppEvent(AppEvent::ParamControlRequested {
                        requester,
                    }));
                }
            }
            ParamControlKind::Response { accepted } => {
                self.pending_param_requests.remove(&(requester, target));
                if accepted {
                    self.param_control_grants.insert((requester, target));
                } else {
                    self.param_control_grants.remove(&(requester, target));
                }
                out.push(CoreOutput::AppEvent(AppEvent::ParamControlResponded {
                    requester,
                    target,
                    accepted,
                }));
            }
            ParamControlKind::Revoke => {
                self.pending_param_requests.remove(&(requester, target));
                self.param_control_grants.remove(&(requester, target));
                out.push(CoreOutput::AppEvent(AppEvent::ParamControlRevoked {
                    requester,
                    target,
                }));
            }
        }
    }

    fn on_local_command(&mut self, _now_us: u64, command: LocalCommand, out: &mut Vec<CoreOutput>) {
        if let LocalCommand::SetAudioLatencyComp { comp_us } = command {
            self.snapshot.audio_latency_comp_us = clamp_audio_latency_comp_us(comp_us);
            self.publish_snapshot();
            return;
        }

        if let LocalCommand::UpdatePeerProfile(profile) = command {
            let sanitized = sanitize_profile_update(profile);
            self.config.peer.display_name = sanitized.display_name.clone();
            self.config.peer.app_type = sanitized.app_type.clone();
            self.config.peer.supported_cc = sanitized.supported_cc.clone();
            self.config.peer.pattern_schema = sanitized.pattern_schema.clone();
            if self.phase == GuestPhase::Connected {
                self.pending_profile_update = false;
                self.send_to_host(WireMessage::PeerProfileUpdate(sanitized), out);
            } else if self.phase == GuestPhase::Handshaking {
                self.pending_profile_update = true;
            }
            return;
        }

        if let LocalCommand::Disconnect = command {
            if self.phase != GuestPhase::Disconnected {
                self.send_to_host(WireMessage::Goodbye, out);
                self.phase = GuestPhase::Disconnected;
                self.audio_routing = AudioRoutingState::default();
                self.session_meta = SessionMetadata::default();
                self.pending_profile_update = false;
                self.clear_param_control_state();
                out.push(CoreOutput::ClosePeer {
                    peer_id: HOST_PEER_ID,
                });
            }
            return;
        }

        if self.phase != GuestPhase::Connected {
            return;
        }

        match command {
            LocalCommand::Play { quantize } => {
                self.send_if_permitted(
                    Permissions::CAN_TRANSPORT,
                    WireMessage::TransportRequest(TransportRequest::Play { quantize }),
                    out,
                );
            }
            LocalCommand::Pause { quantize } => {
                self.send_if_permitted(
                    Permissions::CAN_TRANSPORT,
                    WireMessage::TransportRequest(TransportRequest::Pause { quantize }),
                    out,
                );
            }
            LocalCommand::Stop { quantize } => {
                self.send_if_permitted(
                    Permissions::CAN_TRANSPORT,
                    WireMessage::TransportRequest(TransportRequest::Stop { quantize }),
                    out,
                );
            }
            LocalCommand::SetBpm { bpm, quantize } => {
                self.send_if_permitted(
                    Permissions::CAN_TEMPO,
                    WireMessage::TransportRequest(TransportRequest::SetBpm { bpm, quantize }),
                    out,
                );
            }
            LocalCommand::SendMidiNote(note) => {
                self.send_if_permitted(
                    Permissions::CAN_SEND_NOTES,
                    WireMessage::MidiNote(note),
                    out,
                );
            }
            LocalCommand::SendMidiCC(cc) => {
                self.send_if_permitted(Permissions::CAN_SEND_CC, WireMessage::MidiCC(cc), out);
            }
            LocalCommand::SendPattern(pattern) => {
                self.send_if_permitted(
                    Permissions::CAN_SEND_PATTERN,
                    WireMessage::PatternChange(pattern),
                    out,
                );
            }
            LocalCommand::SetAudioRouting { .. } | LocalCommand::SetSessionMeta(_) => {
                let peer_id = self.assigned_peer_id.unwrap_or(0);
                out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                    peer_id,
                    error: ProtocolError {
                        code: ErrorCode::PermissionDenied,
                        detail: "host-only command cannot be executed by a guest".to_string(),
                    },
                }));
            }
            LocalCommand::SendAudioSignal(signal) => {
                self.send_audio_signal(signal, out);
            }
            LocalCommand::RequestParamControl { target } => {
                let my_id = self.assigned_peer_id.unwrap_or(0);
                if matches!(target, TargetPeer::Broadcast)
                    || matches!(target, TargetPeer::Peer(id) if Some(id) == self.assigned_peer_id)
                {
                    out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                        peer_id: my_id,
                        error: ProtocolError {
                            code: ErrorCode::PermissionDenied,
                            detail: "invalid target for remote parameter control request"
                                .to_string(),
                        },
                    }));
                    return;
                }
                self.send_to_host(
                    WireMessage::ParamControl(ParamControl {
                        target,
                        action: ParamControlKind::Request,
                    }),
                    out,
                );
            }
            LocalCommand::RespondParamControl {
                requester,
                accepted,
            } => {
                self.send_to_host(
                    WireMessage::ParamControl(ParamControl {
                        target: peer_to_target(requester),
                        action: ParamControlKind::Response { accepted },
                    }),
                    out,
                );
            }
            LocalCommand::RevokeParamControl { peer_id } => {
                self.send_to_host(
                    WireMessage::ParamControl(ParamControl {
                        target: peer_to_target(peer_id),
                        action: ParamControlKind::Revoke,
                    }),
                    out,
                );
            }
            LocalCommand::SetPeerPermissions { .. }
            | LocalCommand::SetDefaultGuestPermissions { .. }
            | LocalCommand::KickPeer { .. } => {
                let peer_id = self.assigned_peer_id.unwrap_or(0);
                out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                    peer_id,
                    error: ProtocolError {
                        code: ErrorCode::PermissionDenied,
                        detail: "host-only command cannot be executed by a guest".to_string(),
                    },
                }));
            }
            LocalCommand::SetAudioLatencyComp { .. }
            | LocalCommand::UpdatePeerProfile(_)
            | LocalCommand::Disconnect => {}
        }
    }

    fn send_audio_signal(&self, signal: AudioSignal, out: &mut Vec<CoreOutput>) {
        let my_id = self.assigned_peer_id.unwrap_or(0);
        let push_err = |out: &mut Vec<CoreOutput>, code: ErrorCode, detail: &str| {
            out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                peer_id: my_id,
                error: ProtocolError {
                    code,
                    detail: detail.to_string(),
                },
            }));
        };

        if audio_signal_exceeds_limit(&signal.signal) {
            push_err(
                out,
                ErrorCode::MalformedPacket,
                "audio signal exceeds MAX_AUDIO_SDP_BYTES",
            );
            return;
        }
        let Some(mixer) = self
            .audio_routing
            .mixer_peer_id
            .filter(|_| self.audio_routing.enabled)
        else {
            push_err(
                out,
                ErrorCode::PermissionDenied,
                "audio streaming is disabled",
            );
            return;
        };
        let dest = match signal.target {
            TargetPeer::Broadcast => {
                push_err(
                    out,
                    ErrorCode::PermissionDenied,
                    "audio signals cannot be broadcast",
                );
                return;
            }
            TargetPeer::Host => HOST_PEER_ID,
            TargetPeer::Peer(id) => id,
        };
        if dest == my_id {
            push_err(
                out,
                ErrorCode::PermissionDenied,
                "cannot send audio signal to self",
            );
            return;
        }

        match &signal.signal {
            AudioSignalKind::Offer { .. } => {
                if dest != mixer {
                    push_err(
                        out,
                        ErrorCode::PermissionDenied,
                        "audio offer target must be the designated mixer",
                    );
                    return;
                }
                self.send_if_permitted(
                    Permissions::CAN_STREAM_AUDIO,
                    WireMessage::AudioSignal(signal),
                    out,
                );
            }
            AudioSignalKind::Answer { .. } => {
                if my_id != mixer {
                    push_err(
                        out,
                        ErrorCode::PermissionDenied,
                        "only the designated mixer may send an audio answer",
                    );
                    return;
                }
                self.send_to_host(WireMessage::AudioSignal(signal), out);
            }
            AudioSignalKind::IceCandidate { .. } => {
                if my_id == mixer {
                    self.send_to_host(WireMessage::AudioSignal(signal), out);
                } else if dest == mixer {
                    self.send_if_permitted(
                        Permissions::CAN_STREAM_AUDIO,
                        WireMessage::AudioSignal(signal),
                        out,
                    );
                } else {
                    push_err(
                        out,
                        ErrorCode::PermissionDenied,
                        "audio ICE candidates must involve the designated mixer",
                    );
                }
            }
            AudioSignalKind::Stop => {
                if my_id == mixer || dest == mixer {
                    self.send_to_host(WireMessage::AudioSignal(signal), out);
                } else {
                    push_err(
                        out,
                        ErrorCode::PermissionDenied,
                        "audio stop signal must involve the designated mixer",
                    );
                }
            }
        }
    }

    fn send_if_permitted(
        &self,
        required: Permissions,
        message: WireMessage,
        out: &mut Vec<CoreOutput>,
    ) {
        if !self.permissions.contains(required) {
            let peer_id = self.assigned_peer_id.unwrap_or(0);
            out.push(CoreOutput::AppEvent(AppEvent::ProtocolError {
                peer_id,
                error: ProtocolError {
                    code: ErrorCode::PermissionDenied,
                    detail: format!("local guest lacks required permission {required:?}"),
                },
            }));
            return;
        }
        self.send_to_host(message, out);
    }

    fn send_to_host(&self, message: WireMessage, out: &mut Vec<CoreOutput>) {
        let channel = expected_channel(&message);
        let envelope = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: self.assigned_peer_id.unwrap_or(0),
            message,
        };
        if let Ok(bytes) = encode_envelope(&envelope) {
            out.push(CoreOutput::SendPacket {
                peer_id: HOST_PEER_ID,
                channel,
                bytes,
            });
        }
    }

    fn schedule_wakeup(&self, out: &mut Vec<CoreOutput>) {
        let liveness_deadline = self.last_host_seen_us.saturating_add(LIVENESS_TIMEOUT_US);
        let next_wakeup_us = if self.phase == GuestPhase::Connected {
            self.clock_sync.next_ping_at_us().min(liveness_deadline)
        } else {
            liveness_deadline
        };
        out.push(CoreOutput::ScheduleWakeup { next_wakeup_us });
    }

    fn publish_snapshot(&mut self) {
        if let Some(writer) = self.clock_writer.as_mut() {
            writer.publish(self.snapshot);
        }
    }
}

/// Role-polymorphic Sans-IO core wrapper for platform drivers and bindings.
pub enum JamCore {
    Host(HostCore),
    Guest(GuestCore),
}

impl JamCore {
    /// Feed a discrete [`CoreInput`] event into the active Host or Guest state machine.
    pub fn handle_input(&mut self, input: CoreInput) -> Vec<CoreOutput> {
        match self {
            Self::Host(host) => host.handle_input(input),
            Self::Guest(guest) => guest.handle_input(input),
        }
    }

    /// Read the current [`ClockSnapshot`] synchronously.
    pub const fn clock_snapshot(&self) -> ClockSnapshot {
        match self {
            Self::Host(host) => host.clock_snapshot(),
            Self::Guest(guest) => guest.clock_snapshot(),
        }
    }

    /// Return the `JamConnector` build version string (SemVer).
    ///
    /// Audio-thread-safe: zero allocations, zero locks.
    pub const fn version(&self) -> &'static str {
        match self {
            Self::Host(host) => host.version(),
            Self::Guest(guest) => guest.version(),
        }
    }

    /// Return the current session `jam-audio` routing configuration.
    pub const fn audio_routing(&self) -> AudioRoutingState {
        match self {
            Self::Host(host) => host.audio_routing(),
            Self::Guest(guest) => guest.audio_routing(),
        }
    }

    /// Return the current Host-authored Jam Session metadata.
    pub fn session_meta(&self) -> &SessionMetadata {
        match self {
            Self::Host(host) => host.session_meta(),
            Self::Guest(guest) => guest.session_meta(),
        }
    }
}

fn audio_signal_exceeds_limit(signal: &AudioSignalKind) -> bool {
    match signal {
        AudioSignalKind::Offer { sdp } | AudioSignalKind::Answer { sdp } => {
            sdp.len() > MAX_AUDIO_SDP_BYTES
        }
        AudioSignalKind::IceCandidate {
            candidate,
            sdp_mid,
            sdp_mline_index: _,
        } => {
            candidate.len() > MAX_AUDIO_SDP_BYTES
                || sdp_mid
                    .as_ref()
                    .is_some_and(|mid| mid.len() > MAX_AUDIO_SDP_BYTES)
        }
        AudioSignalKind::Stop => false,
    }
}

fn is_stripped_profile_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}'
        )
}

fn sanitize_str(input: &str, fallback: &str) -> String {
    let cleaned: String = input
        .chars()
        .filter(|&c| !is_stripped_profile_char(c))
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    trimmed.chars().take(MAX_DISPLAY_STR_LEN).collect()
}

fn sanitize_optional_str(input: Option<&str>) -> Option<String> {
    let cleaned: String = input?
        .chars()
        .filter(|&c| !is_stripped_profile_char(c))
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_DISPLAY_STR_LEN).collect())
}

fn sanitize_supported_cc(specs: Vec<CcParameterSpec>) -> Vec<CcParameterSpec> {
    let mut seen = [false; 128];
    let mut out = Vec::new();
    for spec in specs {
        let Some(slot) = seen.get_mut(usize::from(spec.cc)) else {
            continue;
        };
        if *slot {
            continue;
        }
        *slot = true;
        let hard_max = if spec.is_14bit { 16_383 } else { 127 };
        let min = spec.min.min(hard_max);
        let max = spec.max.clamp(min, hard_max);
        out.push(CcParameterSpec {
            cc: spec.cc,
            name: sanitize_str(&spec.name, "CC"),
            min,
            max,
            is_14bit: spec.is_14bit,
        });
        if out.len() >= MAX_SUPPORTED_CC_LEN {
            break;
        }
    }
    out
}

fn sanitize_profile_update(update: PeerProfileUpdate) -> PeerProfileUpdate {
    PeerProfileUpdate {
        display_name: sanitize_str(&update.display_name, "Jammer"),
        app_type: sanitize_str(&update.app_type, "unknown"),
        supported_cc: sanitize_supported_cc(update.supported_cc),
        pattern_schema: sanitize_optional_str(update.pattern_schema.as_deref()),
    }
}

fn is_param_control_eligible(requester_app: &str, target_app: &str) -> bool {
    requester_app == "controller"
        || (requester_app != "unknown" && !requester_app.is_empty() && requester_app == target_app)
}

const fn peer_to_target(peer_id: PeerId) -> TargetPeer {
    if peer_id == HOST_PEER_ID {
        TargetPeer::Host
    } else {
        TargetPeer::Peer(peer_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn authenticate_guest(host: &mut HostCore, peer_id: PeerId, name: &str, app_type: &str) {
        let _ = host.handle_input(CoreInput::PeerConnected {
            peer_id,
            now_us: 100,
        });
        let hello = encode_envelope(&WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: 0,
            message: WireMessage::PeerHello(PeerHello {
                display_name: name.to_string(),
                app_type: app_type.to_string(),
                app_version: "1.0.0".to_string(),
                supported_cc: Vec::new(),
                pattern_schema: None,
            }),
        })
        .expect("encode hello");
        let _ = host.handle_input(CoreInput::PacketReceived {
            peer_id,
            channel: ChannelKind::Reliable,
            now_us: 200,
            bytes: hello,
        });
    }

    #[test]
    fn param_control_eligibility_rules() {
        assert!(is_param_control_eligible("controller", "jam303"));
        assert!(is_param_control_eligible("controller", "unknown"));
        assert!(is_param_control_eligible("controller", "controller"));
        assert!(is_param_control_eligible("jam303", "jam303"));
        assert!(!is_param_control_eligible("jam909", "jam303"));
        assert!(!is_param_control_eligible("visualizer", "jam303"));
        assert!(!is_param_control_eligible("unknown", "unknown"));
        assert!(!is_param_control_eligible("", ""));
    }

    #[test]
    fn revoke_ineligible_param_grants_for_clears_and_notifies_both_peers() {
        let mut host = HostCore::new(
            HostConfig::new(PeerConfig::new("Host", "jam303", "1.0.0")),
            0,
        )
        .expect("host init");
        authenticate_guest(&mut host, 1, "SynthA", "jam303");
        authenticate_guest(&mut host, 2, "Ctrl", "controller");
        authenticate_guest(&mut host, 3, "SynthB", "jam303");

        // Grant (1 -> 0), grant (2 -> 1), and pending (3 -> 1)
        host.param_control_grants.insert((1, HOST_PEER_ID));
        host.param_control_grants.insert((2, 1));
        host.pending_param_requests.insert((3, 1));

        // Guest 1 switches from jam303 -> jam909:
        // (1 -> 0) and pending (3 -> 1) become ineligible; (2 -> 1) (controller -> jam909) stays valid!
        if let Some(info) = host.peers.get_mut(&1).and_then(|s| s.info.as_mut()) {
            info.app_type = "jam909".to_string();
        }
        let mut out = Vec::new();
        host.revoke_ineligible_param_grants_for(1, &mut out);

        assert!(!host.param_control_grants().contains(&(1, HOST_PEER_ID)));
        assert!(!host.pending_param_requests().contains(&(3, 1)));
        assert!(host.param_control_grants().contains(&(2, 1)));

        assert!(out.iter().any(|o| matches!(
            o,
            CoreOutput::AppEvent(AppEvent::ParamControlRevoked {
                requester: 1,
                target: HOST_PEER_ID
            })
        )));
        // Guest 1 and Guest 3 must both receive wire Revoke for (3, 1).
        for recipient in [1u32, 3u32] {
            assert!(out.iter().any(|o| match o {
                CoreOutput::SendPacket {
                    peer_id,
                    channel: ChannelKind::Reliable,
                    bytes,
                } if *peer_id == recipient => {
                    decode_envelope(bytes).is_ok_and(|env| {
                        env.sender == 3
                            && env.message
                                == WireMessage::ParamControl(ParamControl {
                                    target: TargetPeer::Peer(1),
                                    action: ParamControlKind::Revoke,
                                })
                    })
                }
                _ => false,
            }));
        }

        // Guest 2 (controller) switches to visualizer -> (2 -> 1) (jam909) becomes ineligible.
        if let Some(info) = host.peers.get_mut(&2).and_then(|s| s.info.as_mut()) {
            info.app_type = "visualizer".to_string();
        }
        out.clear();
        host.revoke_ineligible_param_grants_for(2, &mut out);
        assert!(host.param_control_grants().is_empty());
        assert!(
            out.iter()
                .filter(|o| matches!(o, CoreOutput::SendPacket { .. }))
                .count()
                == 2
        );
    }
}
