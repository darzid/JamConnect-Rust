//! Mozilla UniFFI bindings exposing [`JamConnector`], lock-free [`JamClockHandle`],
//! [`JamAudioTrackHandle`], Error-Correction-Level-L SVG QR rendering, and pure-Rust
//! `rqrr` RGBA QR decoding to Android Kotlin (and future Swift) clients.

use bytes::Bytes;
use jamconnector_core::{
    AppEvent, AudioRoutingState, AudioSignalKind, CcParameterSpec, ClockReader, ClockReading,
    ClockSnapshot, DEFAULT_MAX_MESSAGES_PER_SEC, DEFAULT_SCHEDULE_LEAD_TIME_US, DisconnectReason,
    ErrorCode, GuestConfig, HostConfig, MidiCC, MidiConsumer, MidiNote, PatternChange, PeerConfig,
    PeerId, PeerInfo, PeerProfileUpdate, Permissions, ProtocolError, QuantizeGrid,
    ScheduledMidiEvent, ScheduledMidiPayload, SessionMetadata, SyncQuality, TargetPeer,
    TransportState, clamp_audio_latency_comp_us, connector_version,
};
use jamconnector_transport_native::{
    DEFAULT_ICE_GATHER_TIMEOUT_MS, MIDI_RING_BUFFER_CAPACITY, MonotonicClock,
    NativeAudioTrackHandle, NativeConnectorError, NativeJamConnector, NativeTransportConfig,
    ReceivedAudioPacket,
};
use qrcode::{EcLevel, QrCode, render::svg};
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub mod ffi;

uniffi::setup_scaffolding!();

/// Errors surfaced across the UniFFI boundary.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Error)]
pub enum JamConnectError {
    Clock { detail: String },
    Transport { detail: String },
    Sdp { detail: String },
    Audio { detail: String },
    Runtime { detail: String },
    InvalidRole { expected: String, actual: String },
    Shutdown,
    Qr { detail: String },
    InvalidArgument { detail: String },
}

impl fmt::Display for JamConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Clock { detail } => write!(f, "clock error: {detail}"),
            Self::Transport { detail } => write!(f, "transport error: {detail}"),
            Self::Sdp { detail } => write!(f, "SDP signaling error: {detail}"),
            Self::Audio { detail } => write!(f, "audio streaming error: {detail}"),
            Self::Runtime { detail } => write!(f, "runtime error: {detail}"),
            Self::InvalidRole { expected, actual } => {
                write!(
                    f,
                    "invalid connector role: expected {expected}, got {actual}"
                )
            }
            Self::Shutdown => write!(f, "connector has been shut down"),
            Self::Qr { detail } => write!(f, "QR error: {detail}"),
            Self::InvalidArgument { detail } => write!(f, "invalid argument: {detail}"),
        }
    }
}

impl std::error::Error for JamConnectError {}

impl From<NativeConnectorError> for JamConnectError {
    fn from(err: NativeConnectorError) -> Self {
        match err {
            NativeConnectorError::Clock(e) => Self::Clock {
                detail: e.to_string(),
            },
            NativeConnectorError::Transport(e) => Self::Transport {
                detail: e.to_string(),
            },
            NativeConnectorError::Sdp(e) => Self::Sdp {
                detail: e.to_string(),
            },
            NativeConnectorError::Audio(detail) => Self::Audio { detail },
            NativeConnectorError::Runtime(detail) => Self::Runtime { detail },
            NativeConnectorError::InvalidRole { expected, actual } => Self::InvalidRole {
                expected: expected.to_string(),
                actual: actual.to_string(),
            },
            NativeConnectorError::Shutdown => Self::Shutdown,
        }
    }
}

/// Bitmask constants matching `jamconnector_core::Permissions`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct PermissionConstants {
    pub none: u32,
    pub can_transport: u32,
    pub can_tempo: u32,
    pub can_send_cc: u32,
    pub can_send_notes: u32,
    pub can_send_pattern: u32,
    pub can_stream_audio: u32,
    pub default_guest: u32,
    pub all: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct UniffiCcParameterSpec {
    pub cc: u8,
    pub name: String,
    pub min: u16,
    pub max: u16,
    pub is_14bit: bool,
}

impl From<UniffiCcParameterSpec> for CcParameterSpec {
    fn from(v: UniffiCcParameterSpec) -> Self {
        Self {
            cc: v.cc,
            name: v.name,
            min: v.min,
            max: v.max,
            is_14bit: v.is_14bit,
        }
    }
}

impl From<CcParameterSpec> for UniffiCcParameterSpec {
    fn from(v: CcParameterSpec) -> Self {
        Self {
            cc: v.cc,
            name: v.name,
            min: v.min,
            max: v.max,
            is_14bit: v.is_14bit,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, uniffi::Record)]
pub struct UniffiSessionMetadata {
    pub session_id: String,
    pub session_name: String,
}

impl From<UniffiSessionMetadata> for SessionMetadata {
    fn from(v: UniffiSessionMetadata) -> Self {
        Self {
            session_id: v.session_id,
            session_name: v.session_name,
        }
    }
}

impl From<SessionMetadata> for UniffiSessionMetadata {
    fn from(v: SessionMetadata) -> Self {
        Self {
            session_id: v.session_id,
            session_name: v.session_name,
        }
    }
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct UniffiHostConfig {
    pub display_name: String,
    pub app_type: String,
    pub app_version: String,
    pub supported_cc: Vec<UniffiCcParameterSpec>,
    pub pattern_schema: Option<String>,
    pub initial_bpm: f64,
    pub quantum: u8,
    pub default_guest_permissions: u32,
    pub audio_latency_comp_ms: f64,
    pub session_id: Option<String>,
    pub session_name: Option<String>,
    pub ice_servers: Vec<String>,
    pub ice_gather_timeout_ms: u32,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct UniffiGuestConfig {
    pub display_name: String,
    pub app_type: String,
    pub app_version: String,
    pub supported_cc: Vec<UniffiCcParameterSpec>,
    pub pattern_schema: Option<String>,
    pub audio_latency_comp_ms: f64,
    pub ice_servers: Vec<String>,
    pub ice_gather_timeout_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct UniffiPeerProfileUpdate {
    pub display_name: String,
    pub app_type: String,
    pub supported_cc: Vec<UniffiCcParameterSpec>,
    pub pattern_schema: Option<String>,
}

impl From<UniffiPeerProfileUpdate> for PeerProfileUpdate {
    fn from(v: UniffiPeerProfileUpdate) -> Self {
        Self {
            display_name: v.display_name,
            app_type: v.app_type,
            supported_cc: v.supported_cc.into_iter().map(Into::into).collect(),
            pattern_schema: v.pattern_schema,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum UniffiQuantizeGrid {
    Immediate,
    NextBeat,
    NextBar,
}

impl From<UniffiQuantizeGrid> for QuantizeGrid {
    fn from(v: UniffiQuantizeGrid) -> Self {
        match v {
            UniffiQuantizeGrid::Immediate => Self::Immediate,
            UniffiQuantizeGrid::NextBeat => Self::NextBeat,
            UniffiQuantizeGrid::NextBar => Self::NextBar,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum UniffiTargetPeer {
    Broadcast,
    Host,
    Peer { peer_id: u32 },
}

impl From<UniffiTargetPeer> for TargetPeer {
    fn from(v: UniffiTargetPeer) -> Self {
        match v {
            UniffiTargetPeer::Broadcast => Self::Broadcast,
            UniffiTargetPeer::Host => Self::Host,
            UniffiTargetPeer::Peer { peer_id } => Self::Peer(peer_id),
        }
    }
}

impl From<TargetPeer> for UniffiTargetPeer {
    fn from(v: TargetPeer) -> Self {
        match v {
            TargetPeer::Broadcast => Self::Broadcast,
            TargetPeer::Host => Self::Host,
            TargetPeer::Peer(peer_id) => Self::Peer { peer_id },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct UniffiInvitePayload {
    pub peer_id: u32,
    pub payload: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct UniffiAnswerPayload {
    pub payload: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Copy, PartialEq, uniffi::Record)]
pub struct UniffiTransportState {
    pub revision: u64,
    pub is_playing: bool,
    pub bpm: f64,
    pub anchor_host_time_us: u64,
    pub anchor_beat: f64,
    pub quantum: u8,
}

impl From<TransportState> for UniffiTransportState {
    fn from(v: TransportState) -> Self {
        Self {
            revision: v.revision,
            is_playing: v.is_playing,
            bpm: v.bpm,
            anchor_host_time_us: v.anchor_host_time_us,
            anchor_beat: v.anchor_beat,
            quantum: v.quantum,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, uniffi::Record)]
pub struct UniffiClockSnapshot {
    pub current_offset_us: i64,
    pub audio_latency_comp_us: i64,
    pub transport: UniffiTransportState,
    pub previous_transport: Option<UniffiTransportState>,
}

impl From<ClockSnapshot> for UniffiClockSnapshot {
    fn from(v: ClockSnapshot) -> Self {
        Self {
            current_offset_us: v.current_offset_us,
            audio_latency_comp_us: v.audio_latency_comp_us,
            transport: v.transport.into(),
            previous_transport: v.previous_transport.map(Into::into),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, uniffi::Record)]
pub struct UniffiClockReading {
    pub effective_host_time_us: u64,
    pub is_playing: bool,
    pub beat: f64,
    pub phase: f64,
    pub bpm: f64,
    pub quantum: u8,
}

impl From<ClockReading> for UniffiClockReading {
    fn from(v: ClockReading) -> Self {
        Self {
            effective_host_time_us: v.effective_host_time_us,
            is_playing: v.is_playing,
            beat: v.beat,
            phase: v.phase,
            bpm: v.bpm,
            quantum: v.quantum,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct UniffiSyncQuality {
    pub locked: bool,
    pub rtt_us: u32,
    pub jitter_us: u32,
    pub offset_us: i64,
    pub drift_remaining_us: i64,
}

impl From<SyncQuality> for UniffiSyncQuality {
    fn from(v: SyncQuality) -> Self {
        Self {
            locked: v.locked,
            rtt_us: v.rtt_us,
            jitter_us: v.jitter_us,
            offset_us: v.offset_us,
            drift_remaining_us: v.drift_remaining_us,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct UniffiPeerInfo {
    pub peer_id: u32,
    pub display_name: String,
    pub app_type: String,
    pub permissions: u32,
    pub rtt_us: u32,
    pub pattern_schema: Option<String>,
    pub supported_cc: Vec<UniffiCcParameterSpec>,
}

impl From<PeerInfo> for UniffiPeerInfo {
    fn from(v: PeerInfo) -> Self {
        Self {
            peer_id: v.peer_id,
            display_name: v.display_name,
            app_type: v.app_type,
            permissions: v.permissions.bits(),
            rtt_us: v.rtt_us,
            pattern_schema: v.pattern_schema,
            supported_cc: v.supported_cc.into_iter().map(Into::into).collect(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct UniffiAudioRoutingState {
    pub enabled: bool,
    pub mixer_peer_id: Option<u32>,
}

impl From<AudioRoutingState> for UniffiAudioRoutingState {
    fn from(v: AudioRoutingState) -> Self {
        Self {
            enabled: v.enabled,
            mixer_peer_id: v.mixer_peer_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum UniffiAudioSignalKind {
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    IceCandidate {
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    },
    Stop,
}

impl From<AudioSignalKind> for UniffiAudioSignalKind {
    fn from(v: AudioSignalKind) -> Self {
        match v {
            AudioSignalKind::Offer { sdp } => Self::Offer { sdp },
            AudioSignalKind::Answer { sdp } => Self::Answer { sdp },
            AudioSignalKind::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
            } => Self::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
            },
            AudioSignalKind::Stop => Self::Stop,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum UniffiDisconnectReason {
    Closed,
    Goodbye,
    TimedOut,
    Kicked { reason: String },
}

impl From<DisconnectReason> for UniffiDisconnectReason {
    fn from(v: DisconnectReason) -> Self {
        match v {
            DisconnectReason::Closed => Self::Closed,
            DisconnectReason::Goodbye => Self::Goodbye,
            DisconnectReason::TimedOut => Self::TimedOut,
            DisconnectReason::Kicked(reason) => Self::Kicked { reason },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum UniffiErrorCode {
    UnsupportedVersion,
    PermissionDenied,
    UnknownTargetPeer,
    SchemaMismatch,
    MalformedPacket,
    RateLimited,
}

impl From<ErrorCode> for UniffiErrorCode {
    fn from(v: ErrorCode) -> Self {
        match v {
            ErrorCode::UnsupportedVersion => Self::UnsupportedVersion,
            ErrorCode::PermissionDenied => Self::PermissionDenied,
            ErrorCode::UnknownTargetPeer => Self::UnknownTargetPeer,
            ErrorCode::SchemaMismatch => Self::SchemaMismatch,
            ErrorCode::MalformedPacket => Self::MalformedPacket,
            ErrorCode::RateLimited => Self::RateLimited,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct UniffiProtocolError {
    pub code: UniffiErrorCode,
    pub detail: String,
}

impl From<ProtocolError> for UniffiProtocolError {
    fn from(v: ProtocolError) -> Self {
        Self {
            code: v.code.into(),
            detail: v.detail,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum UniffiScheduledMidiPayload {
    Note {
        channel: u8,
        note: u8,
        velocity: u8,
        is_on: bool,
    },
    ControlChange {
        channel: u8,
        cc: u8,
        value: u16,
        is_14bit: bool,
        is_targeted: bool,
    },
}

impl From<ScheduledMidiPayload> for UniffiScheduledMidiPayload {
    fn from(v: ScheduledMidiPayload) -> Self {
        match v {
            ScheduledMidiPayload::Note {
                channel,
                note,
                velocity,
                is_on,
            } => Self::Note {
                channel,
                note,
                velocity,
                is_on,
            },
            ScheduledMidiPayload::ControlChange {
                channel,
                cc,
                value,
                is_14bit,
                is_targeted,
            } => Self::ControlChange {
                channel,
                cc,
                value,
                is_14bit,
                is_targeted,
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct UniffiScheduledMidiEvent {
    pub sender: u32,
    pub scheduled_local_time_us: u64,
    pub payload: UniffiScheduledMidiPayload,
}

impl From<ScheduledMidiEvent> for UniffiScheduledMidiEvent {
    fn from(v: ScheduledMidiEvent) -> Self {
        Self {
            sender: v.sender,
            scheduled_local_time_us: v.scheduled_local_time_us,
            payload: v.payload.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct UniffiReceivedAudioPacket {
    pub sender: u32,
    pub sequence_number: u16,
    pub timestamp: u32,
    pub payload: Vec<u8>,
}

impl From<ReceivedAudioPacket> for UniffiReceivedAudioPacket {
    fn from(v: ReceivedAudioPacket) -> Self {
        Self {
            sender: v.sender,
            sequence_number: v.sequence_number,
            timestamp: v.timestamp,
            payload: v.payload,
        }
    }
}

/// High-level JamConnect session events emitted to Kotlin/Swift listeners.
#[derive(Debug, Clone, PartialEq, uniffi::Enum)]
pub enum UniffiAppEvent {
    WelcomeReceived {
        assigned_peer_id: u32,
        permissions: u32,
        transport: UniffiTransportState,
    },
    PeerJoined {
        peer: UniffiPeerInfo,
    },
    PeerLeft {
        peer_id: u32,
        reason: UniffiDisconnectReason,
    },
    HostDisconnected {
        reason: UniffiDisconnectReason,
    },
    RosterUpdated {
        peers: Vec<UniffiPeerInfo>,
    },
    TransportChanged {
        transport: UniffiTransportState,
    },
    PermissionsChanged {
        peer_id: u32,
        permissions: u32,
    },
    AudioRoutingChanged {
        routing: UniffiAudioRoutingState,
    },
    SessionMetaChanged {
        session_id: String,
        session_name: String,
    },
    AudioSignalReceived {
        sender: u32,
        signal: UniffiAudioSignalKind,
    },
    ParamControlRequested {
        requester: u32,
    },
    ParamControlResponded {
        requester: u32,
        target: u32,
        accepted: bool,
    },
    ParamControlRevoked {
        requester: u32,
        target: u32,
    },
    MidiReceived {
        event: UniffiScheduledMidiEvent,
    },
    PatternReceived {
        sender: u32,
        app_type: String,
        schema_version: String,
        apply_at_beat: Option<f64>,
        payload: Vec<u8>,
    },
    SyncQualityChanged {
        quality: UniffiSyncQuality,
    },
    ProtocolError {
        peer_id: u32,
        error: UniffiProtocolError,
    },
}

impl From<AppEvent> for UniffiAppEvent {
    fn from(event: AppEvent) -> Self {
        match event {
            AppEvent::WelcomeReceived {
                assigned_peer_id,
                permissions,
                transport,
            } => Self::WelcomeReceived {
                assigned_peer_id,
                permissions: permissions.bits(),
                transport: transport.into(),
            },
            AppEvent::PeerJoined(peer) => Self::PeerJoined { peer: peer.into() },
            AppEvent::PeerLeft { peer_id, reason } => Self::PeerLeft {
                peer_id,
                reason: reason.into(),
            },
            AppEvent::HostDisconnected { reason } => Self::HostDisconnected {
                reason: reason.into(),
            },
            AppEvent::RosterUpdated(peers) => Self::RosterUpdated {
                peers: peers.into_iter().map(Into::into).collect(),
            },
            AppEvent::TransportChanged(transport) => Self::TransportChanged {
                transport: transport.into(),
            },
            AppEvent::PermissionsChanged {
                peer_id,
                permissions,
            } => Self::PermissionsChanged {
                peer_id,
                permissions: permissions.bits(),
            },
            AppEvent::AudioRoutingChanged(routing) => Self::AudioRoutingChanged {
                routing: routing.into(),
            },
            AppEvent::SessionMetaChanged(meta) => Self::SessionMetaChanged {
                session_id: meta.session_id,
                session_name: meta.session_name,
            },
            AppEvent::AudioSignalReceived { sender, signal } => Self::AudioSignalReceived {
                sender,
                signal: signal.into(),
            },
            AppEvent::ParamControlRequested { requester } => {
                Self::ParamControlRequested { requester }
            }
            AppEvent::ParamControlResponded {
                requester,
                target,
                accepted,
            } => Self::ParamControlResponded {
                requester,
                target,
                accepted,
            },
            AppEvent::ParamControlRevoked { requester, target } => {
                Self::ParamControlRevoked { requester, target }
            }
            AppEvent::MidiReceived(event) => Self::MidiReceived {
                event: event.into(),
            },
            AppEvent::PatternReceived { sender, pattern } => Self::PatternReceived {
                sender,
                app_type: pattern.app_type,
                schema_version: pattern.schema_version,
                apply_at_beat: pattern.apply_at_beat,
                payload: pattern.payload,
            },
            AppEvent::SyncQualityChanged(quality) => Self::SyncQualityChanged {
                quality: quality.into(),
            },
            AppEvent::ProtocolError { peer_id, error } => Self::ProtocolError {
                peer_id,
                error: error.into(),
            },
        }
    }
}

/// Foreign listener receiving high-level [`UniffiAppEvent`] notifications from Rust.
#[uniffi::export(with_foreign)]
pub trait JamEventListener: Send + Sync {
    fn on_event(&self, event: UniffiAppEvent);
}

/// Foreign listener receiving incoming remote `jam-audio` Opus RTP payloads on the Mixer peer.
#[uniffi::export(with_foreign)]
pub trait AudioPacketListener: Send + Sync {
    fn on_audio_packet(&self, packet: UniffiReceivedAudioPacket);
}

/// Convert a millisecond latency compensation value to clamped microseconds.
fn latency_ms_to_us(comp_ms: f64) -> i64 {
    if !comp_ms.is_finite() {
        return 0;
    }
    clamp_audio_latency_comp_us((comp_ms * 1_000.0).round() as i64)
}

fn build_host_configs(config: UniffiHostConfig) -> (HostConfig, NativeTransportConfig) {
    let app_version = if config.app_version.trim().is_empty() {
        "0.1.0".to_string()
    } else {
        config.app_version
    };
    let peer = PeerConfig {
        display_name: config.display_name,
        app_type: config.app_type,
        app_version,
        supported_cc: config.supported_cc.into_iter().map(Into::into).collect(),
        pattern_schema: config.pattern_schema,
    };
    let initial_bpm = if config.initial_bpm.is_finite() && config.initial_bpm > 0.0 {
        config.initial_bpm
    } else {
        120.0
    };
    let quantum = if config.quantum == 0 {
        4
    } else {
        config.quantum
    };
    let host_config = HostConfig {
        peer,
        initial_bpm,
        quantum,
        default_guest_permissions: Permissions::from_bits_truncate(
            config.default_guest_permissions,
        ),
        schedule_lead_time_us: DEFAULT_SCHEDULE_LEAD_TIME_US,
        audio_latency_comp_us: latency_ms_to_us(config.audio_latency_comp_ms),
        max_messages_per_second: DEFAULT_MAX_MESSAGES_PER_SEC,
        session_meta: SessionMetadata {
            session_id: config.session_id.unwrap_or_default(),
            session_name: config.session_name.unwrap_or_default(),
        },
    };
    let transport_config = NativeTransportConfig {
        ice_servers: config.ice_servers,
        ice_gather_timeout_ms: if config.ice_gather_timeout_ms == 0 {
            DEFAULT_ICE_GATHER_TIMEOUT_MS
        } else {
            config.ice_gather_timeout_ms
        },
    };
    (host_config, transport_config)
}

fn build_guest_configs(config: UniffiGuestConfig) -> (GuestConfig, NativeTransportConfig) {
    let app_version = if config.app_version.trim().is_empty() {
        "0.1.0".to_string()
    } else {
        config.app_version
    };
    let peer = PeerConfig {
        display_name: config.display_name,
        app_type: config.app_type,
        app_version,
        supported_cc: config.supported_cc.into_iter().map(Into::into).collect(),
        pattern_schema: config.pattern_schema,
    };
    let guest_config = GuestConfig {
        peer,
        audio_latency_comp_us: latency_ms_to_us(config.audio_latency_comp_ms),
    };
    let transport_config = NativeTransportConfig {
        ice_servers: config.ice_servers,
        ice_gather_timeout_ms: if config.ice_gather_timeout_ms == 0 {
            DEFAULT_ICE_GATHER_TIMEOUT_MS
        } else {
            config.ice_gather_timeout_ms
        },
    };
    (guest_config, transport_config)
}

/// Return the compile-time embedded `JamConnector` SemVer version string.
#[uniffi::export]
pub fn get_version() -> String {
    connector_version().to_string()
}

/// Return permission bitmask constants matching `jamconnector_core::Permissions`.
#[uniffi::export]
pub fn permission_flags() -> PermissionConstants {
    PermissionConstants {
        none: Permissions::NONE.bits(),
        can_transport: Permissions::CAN_TRANSPORT.bits(),
        can_tempo: Permissions::CAN_TEMPO.bits(),
        can_send_cc: Permissions::CAN_SEND_CC.bits(),
        can_send_notes: Permissions::CAN_SEND_NOTES.bits(),
        can_send_pattern: Permissions::CAN_SEND_PATTERN.bits(),
        can_stream_audio: Permissions::CAN_STREAM_AUDIO.bits(),
        default_guest: Permissions::DEFAULT_GUEST.bits(),
        all: Permissions::ALL.bits(),
    }
}

/// Render a QR payload (e.g., `JC1:...` or `JA1:...`) into a crisp SVG string using
/// Error Correction Level L (Section 3.1).
#[uniffi::export]
pub fn render_qr_svg(payload: String) -> Result<String, JamConnectError> {
    let code =
        QrCode::with_error_correction_level(payload.as_bytes(), EcLevel::L).map_err(|e| {
            JamConnectError::Qr {
                detail: format!("QR encode error: {e}"),
            }
        })?;
    let raw_svg = code
        .render::<svg::Color<'_>>()
        .min_dimensions(200, 200)
        .dark_color(svg::Color("#0f172a"))
        .light_color(svg::Color("#ffffff"))
        .build();
    let svg_str = match raw_svg.find("<svg") {
        Some(idx) => raw_svg[idx..].to_string(),
        None => raw_svg,
    };
    Ok(svg_str)
}

/// Decode a QR code directly from an RGBA8 pixel buffer.
///
/// Prefers JamConnect signaling payloads (`JC1:` / `JA1:`) if multiple QR codes are present,
/// otherwise returns the first decoded non-empty UTF-8 string.
#[uniffi::export]
pub fn decode_qr_rgba(rgba: Vec<u8>, width: u32, height: u32) -> Option<String> {
    if width == 0 || height == 0 {
        return None;
    }
    let w = usize::try_from(width).ok()?;
    let h = usize::try_from(height).ok()?;
    let expected_len = w.checked_mul(h)?.checked_mul(4)?;
    if rgba.len() < expected_len {
        return None;
    }

    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(w, h, |x, y| {
        let idx = (y * w + x) * 4;
        let r = u32::from(rgba[idx]);
        let g = u32::from(rgba[idx + 1]);
        let b = u32::from(rgba[idx + 2]);
        ((77 * r + 150 * g + 29 * b) >> 8) as u8
    });

    let grids = prepared.detect_grids();
    let mut first_decoded: Option<String> = None;
    for grid in grids {
        if let Ok((_meta, content)) = grid.decode()
            && !content.is_empty()
        {
            if content.starts_with("JC1:") || content.starts_with("JA1:") {
                return Some(content);
            }
            if first_decoded.is_none() {
                first_decoded = Some(content);
            }
        }
    }
    first_decoded
}

/// Cloneable, lock-free clock handle sharing the driver's exact [`MonotonicClock`] epoch.
///
/// Safe to pass to a dedicated audio thread / Oboe rendering loop.
#[derive(uniffi::Object)]
pub struct JamClockHandle {
    reader: ClockReader,
    clock: MonotonicClock,
}

#[uniffi::export]
impl JamClockHandle {
    /// Current monotonic timestamp in microseconds on this session's clock epoch.
    pub fn now_us(&self) -> u64 {
        self.clock.now_us()
    }

    /// Read the latest [`UniffiClockSnapshot`] directly from the lock-free SeqLock.
    pub fn get_clock_state(&self) -> UniffiClockSnapshot {
        self.reader.get_clock_state().into()
    }

    /// Evaluate the instantaneous musical [`UniffiClockReading`] at [`Self::now_us()`].
    pub fn get_clock_reading(&self) -> UniffiClockReading {
        self.reader
            .get_clock_state()
            .read_at(self.clock.now_us())
            .into()
    }

    /// Evaluate the musical [`UniffiClockReading`] at an explicit local monotonic timestamp.
    pub fn read_at(&self, local_time_us: u64) -> UniffiClockReading {
        self.reader.get_clock_state().read_at(local_time_us).into()
    }

    /// Convert a target musical beat to a local monotonic timestamp (microseconds).
    pub fn beat_to_local_time_us(&self, target_beat: f64) -> Option<u64> {
        self.reader
            .get_clock_state()
            .beat_to_local_time_us(target_beat)
    }
}

/// Handle for enqueueing raw encoded Opus frames onto an active `jam-audio` track.
#[derive(uniffi::Object)]
pub struct JamAudioTrackHandle {
    inner: NativeAudioTrackHandle,
}

#[uniffi::export(async_runtime = "tokio")]
impl JamAudioTrackHandle {
    /// Enqueue a single encoded Opus frame with its duration in milliseconds.
    pub async fn write_opus_frame(
        &self,
        opus_payload: Vec<u8>,
        duration_ms: u32,
    ) -> Result<(), JamConnectError> {
        self.inner
            .write_opus_frame(
                Bytes::from(opus_payload),
                Duration::from_millis(duration_ms.into()),
            )
            .await
            .map_err(|e| JamConnectError::Audio {
                detail: e.to_string(),
            })
    }
}

/// Thread-safe UniFFI wrapper around [`NativeJamConnector`] for Android Kotlin/Flutter.
#[derive(uniffi::Object)]
pub struct JamConnector {
    inner: NativeJamConnector,
    midi_consumer: Mutex<Option<MidiConsumer<MIDI_RING_BUFFER_CAPACITY>>>,
}

impl JamConnector {
    fn wrap(inner: NativeJamConnector) -> Arc<Self> {
        let midi_consumer = Mutex::new(inner.take_midi_consumer());
        Arc::new(Self {
            inner,
            midi_consumer,
        })
    }
}

#[uniffi::export]
impl JamConnector {
    /// Create and start a Host `JamConnector` session driver.
    #[uniffi::constructor]
    pub fn create_host(config: UniffiHostConfig) -> Result<Arc<Self>, JamConnectError> {
        let (host_config, transport_config) = build_host_configs(config);
        let inner = NativeJamConnector::create_host(host_config, transport_config)?;
        Ok(Self::wrap(inner))
    }

    /// Create and start a Guest `JamConnector` session driver.
    #[uniffi::constructor]
    pub fn create_guest(config: UniffiGuestConfig) -> Result<Arc<Self>, JamConnectError> {
        let (guest_config, transport_config) = build_guest_configs(config);
        let inner = NativeJamConnector::create_guest(guest_config, transport_config)?;
        Ok(Self::wrap(inner))
    }

    /// Return the embedded `JamConnector` SemVer version string.
    pub fn get_version(&self) -> String {
        self.inner.get_version().to_string()
    }

    /// Returns `true` for a Host session, or `false` for a Guest session.
    pub fn is_host(&self) -> bool {
        self.inner.is_host()
    }

    /// Current monotonic timestamp in microseconds on this session's clock epoch.
    pub fn now_us(&self) -> u64 {
        self.inner.now_us()
    }

    /// Obtain a lock-free [`JamClockHandle`] sharing this session's exact clock epoch.
    pub fn clock_handle(&self) -> Arc<JamClockHandle> {
        Arc::new(JamClockHandle {
            reader: self.inner.clock_reader(),
            clock: self.inner.clock(),
        })
    }

    /// Read the latest [`UniffiClockSnapshot`] directly from the lock-free SeqLock.
    pub fn get_clock_state(&self) -> UniffiClockSnapshot {
        self.inner.get_clock_state().into()
    }

    /// Evaluate the instantaneous musical [`UniffiClockReading`] at [`Self::now_us()`].
    pub fn get_clock_reading(&self) -> UniffiClockReading {
        self.inner.get_clock_reading().into()
    }

    /// Drain up to `max_events` pending MIDI events from the lock-free SPSC ring buffer.
    pub fn poll_midi_events(&self, max_events: u32) -> Vec<UniffiScheduledMidiEvent> {
        let mut out = Vec::new();
        if max_events == 0 {
            return out;
        }
        let mut guard = self.midi_consumer.lock().unwrap_or_else(|e| e.into_inner());
        let Some(consumer) = guard.as_mut() else {
            return out;
        };
        for _ in 0..max_events {
            match consumer.pop() {
                Some(ev) => out.push(ev.into()),
                None => break,
            }
        }
        out
    }

    /// Register or clear the [`JamEventListener`] receiving session [`UniffiAppEvent`]s.
    pub fn set_event_listener(&self, listener: Option<Arc<dyn JamEventListener>>) {
        match listener {
            Some(l) => self
                .inner
                .set_event_callback(move |ev| l.on_event(ev.into())),
            None => self.inner.clear_event_callback(),
        }
    }

    /// Register or clear the [`AudioPacketListener`] receiving incoming `jam-audio` Opus packets.
    pub fn set_audio_packet_listener(&self, listener: Option<Arc<dyn AudioPacketListener>>) {
        match listener {
            Some(l) => self
                .inner
                .set_audio_packet_callback(move |pkt| l.on_audio_packet(pkt.into())),
            None => self.inner.clear_audio_packet_callback(),
        }
    }

    /// Start global playback using `quantize` scheduling.
    pub fn play(&self, quantize: UniffiQuantizeGrid) -> Result<(), JamConnectError> {
        Ok(self.inner.play(quantize.into())?)
    }

    /// Pause global playback (freezing current beat) using `quantize` scheduling.
    pub fn pause(&self, quantize: UniffiQuantizeGrid) -> Result<(), JamConnectError> {
        Ok(self.inner.pause(quantize.into())?)
    }

    /// Stop global playback (resetting beat to `0.0`) using `quantize` scheduling.
    pub fn stop(&self, quantize: UniffiQuantizeGrid) -> Result<(), JamConnectError> {
        Ok(self.inner.stop(quantize.into())?)
    }

    /// Update global tempo (BPM) using `quantize` scheduling.
    pub fn set_bpm(&self, bpm: f64, quantize: UniffiQuantizeGrid) -> Result<(), JamConnectError> {
        Ok(self.inner.set_bpm(bpm, quantize.into())?)
    }

    /// Set local audio latency compensation in milliseconds (clamped to `-200..=+200 ms`).
    pub fn set_audio_latency_comp_ms(&self, comp_ms: f64) -> Result<(), JamConnectError> {
        Ok(self
            .inner
            .set_audio_latency_comp_us(latency_ms_to_us(comp_ms))?)
    }

    /// Set local audio latency compensation in microseconds (clamped to `-200_000..=+200_000`).
    pub fn set_audio_latency_comp_us(&self, comp_us: i64) -> Result<(), JamConnectError> {
        Ok(self
            .inner
            .set_audio_latency_comp_us(clamp_audio_latency_comp_us(comp_us))?)
    }

    /// Send a MIDI Note On/Off message through the JamConnect session.
    pub fn send_midi_note(
        &self,
        target: UniffiTargetPeer,
        channel: u8,
        note: u8,
        velocity: u8,
        is_on: bool,
        scheduled_beat: Option<f64>,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.send_midi_note(MidiNote {
            target: target.into(),
            channel,
            note,
            velocity,
            is_on,
            scheduled_beat,
        })?)
    }

    /// Send a MIDI Control Change message through the JamConnect session.
    pub fn send_midi_cc(
        &self,
        target: UniffiTargetPeer,
        channel: u8,
        cc: u8,
        value: u16,
        is_14bit: bool,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.send_midi_cc(MidiCC {
            target: target.into(),
            channel,
            cc,
            value,
            is_14bit,
        })?)
    }

    /// Send a schema-tagged pattern payload through the JamConnect session.
    pub fn send_pattern(
        &self,
        target: UniffiTargetPeer,
        app_type: String,
        schema_version: String,
        payload: Vec<u8>,
        apply_at_beat: Option<f64>,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.send_pattern(PatternChange {
            target: target.into(),
            app_type,
            schema_version,
            apply_at_beat,
            payload,
        })?)
    }

    /// Update this peer's display name, app type, supported CC manifest, and pattern schema live.
    pub fn update_peer_profile(
        &self,
        profile: UniffiPeerProfileUpdate,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.update_peer_profile(profile.into())?)
    }

    /// Request explicit remote parameter-control consent from `target`.
    pub fn request_param_control(&self, target: UniffiTargetPeer) -> Result<(), JamConnectError> {
        Ok(self.inner.request_param_control(target.into())?)
    }

    /// Accept or decline a pending remote parameter-control request from `requester`.
    pub fn respond_param_control(
        &self,
        requester: u32,
        accepted: bool,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.respond_param_control(requester, accepted)?)
    }

    /// Revoke an active grant or cancel a pending parameter-control relationship with `peer_id`.
    pub fn revoke_param_control(&self, peer_id: u32) -> Result<(), JamConnectError> {
        Ok(self.inner.revoke_param_control(peer_id)?)
    }

    /// Return the latest Host-governed `jam-audio` routing configuration.
    pub fn get_audio_routing(&self) -> UniffiAudioRoutingState {
        self.inner.audio_routing().into()
    }

    /// Host-only: enable/disable `jam-audio` streaming and assign the Mixer peer.
    pub fn set_audio_routing(
        &self,
        enabled: bool,
        mixer_peer_id: Option<u32>,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.set_audio_routing(enabled, mixer_peer_id)?)
    }

    /// Host-only: update the active Jam Session ID and name broadcast to Guests.
    pub fn set_session_meta(
        &self,
        session_id: String,
        session_name: String,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.set_session_meta(session_id, session_name)?)
    }

    /// Stop an active `jam-audio` stream (or all streams when `target_peer_id` is `None`).
    pub fn stop_audio_stream(&self, target_peer_id: Option<u32>) -> Result<(), JamConnectError> {
        Ok(self.inner.stop_audio_stream(target_peer_id)?)
    }

    /// Host-only: update the permissions bitmask for a specific Guest.
    pub fn set_peer_permissions(
        &self,
        peer_id: u32,
        permissions: u32,
    ) -> Result<(), JamConnectError> {
        Ok(self
            .inner
            .set_peer_permissions(peer_id, Permissions::from_bits_truncate(permissions))?)
    }

    /// Host-only: update default permissions assigned to newly joining Guests.
    pub fn set_default_guest_permissions(&self, permissions: u32) -> Result<(), JamConnectError> {
        Ok(self
            .inner
            .set_default_guest_permissions(Permissions::from_bits_truncate(permissions))?)
    }

    /// Host-only: kick a specific Guest with an explanatory reason string.
    pub fn kick_peer(&self, peer_id: u32, reason: String) -> Result<(), JamConnectError> {
        Ok(self.inner.kick_peer(peer_id, reason)?)
    }

    /// Orderly disconnect from the session (`Goodbye` + close peer connections).
    pub fn disconnect(&self) -> Result<(), JamConnectError> {
        Ok(self.inner.disconnect()?)
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl JamConnector {
    /// Host: create a new WebRTC peer connection and return its compressed `JC1:` payload + SVG QR.
    pub async fn create_invite(&self) -> Result<UniffiInvitePayload, JamConnectError> {
        let (peer_id, payload) = self.inner.create_invite().await?;
        let qr_svg = render_qr_svg(payload.clone())?;
        Ok(UniffiInvitePayload {
            peer_id,
            payload,
            qr_svg,
        })
    }

    /// Guest: accept a Host `JC1:...` invite and return a compressed `JA1:` Answer + SVG QR.
    pub async fn accept_invite(
        &self,
        invite_jc1: String,
    ) -> Result<UniffiAnswerPayload, JamConnectError> {
        let payload = self.inner.accept_invite(&invite_jc1).await?;
        let qr_svg = render_qr_svg(payload.clone())?;
        Ok(UniffiAnswerPayload { payload, qr_svg })
    }

    /// Host: apply a Guest's `JA1:...` Answer payload to complete the handshake for `peer_id`.
    pub async fn complete_handshake(
        &self,
        peer_id: PeerId,
        answer_ja1: String,
    ) -> Result<(), JamConnectError> {
        Ok(self.inner.complete_handshake(peer_id, &answer_ja1).await?)
    }

    /// Open an outbound Opus audio stream to `target_peer_id` (or the designated Mixer).
    pub async fn start_audio_stream(
        &self,
        target_peer_id: Option<u32>,
    ) -> Result<Arc<JamAudioTrackHandle>, JamConnectError> {
        let handle = self.inner.start_audio_stream(target_peer_id).await?;
        Ok(Arc::new(JamAudioTrackHandle { inner: handle }))
    }

    /// Cleanly close all WebRTC peer connections and stop the background driver task.
    pub async fn shutdown(&self) {
        self.inner.clear_event_callback();
        self.inner.clear_audio_packet_callback();
        self.inner.shutdown().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render_qr_to_rgba(payload: &str, scale: usize, quiet_zone: usize) -> (Vec<u8>, u32, u32) {
        let code = QrCode::with_error_correction_level(payload.as_bytes(), EcLevel::L).unwrap();
        let width_mods = code.width();
        let total = width_mods + quiet_zone * 2;
        let dim = total * scale;
        let mut rgba = vec![255u8; dim * dim * 4];
        for y in 0..width_mods {
            for x in 0..width_mods {
                if code[(x, y)] == qrcode::Color::Dark {
                    for dy in 0..scale {
                        for dx in 0..scale {
                            let px = (x + quiet_zone) * scale + dx;
                            let py = (y + quiet_zone) * scale + dy;
                            let idx = (py * dim + px) * 4;
                            rgba[idx] = 0;
                            rgba[idx + 1] = 0;
                            rgba[idx + 2] = 0;
                            rgba[idx + 3] = 255;
                        }
                    }
                }
            }
        }
        (rgba, dim as u32, dim as u32)
    }

    #[test]
    fn version_and_permission_flags_match_core() {
        assert_eq!(get_version(), connector_version());
        let flags = permission_flags();
        assert_eq!(flags.none, Permissions::NONE.bits());
        assert_eq!(flags.can_transport, Permissions::CAN_TRANSPORT.bits());
        assert_eq!(flags.can_tempo, Permissions::CAN_TEMPO.bits());
        assert_eq!(flags.can_send_cc, Permissions::CAN_SEND_CC.bits());
        assert_eq!(flags.can_send_notes, Permissions::CAN_SEND_NOTES.bits());
        assert_eq!(flags.can_send_pattern, Permissions::CAN_SEND_PATTERN.bits());
        assert_eq!(flags.can_stream_audio, Permissions::CAN_STREAM_AUDIO.bits());
        assert_eq!(flags.default_guest, Permissions::DEFAULT_GUEST.bits());
        assert_eq!(flags.all, Permissions::ALL.bits());
    }

    #[test]
    fn render_qr_svg_and_decode_rgba_round_trip() {
        let payload = "JC1:0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let svg = render_qr_svg(payload.to_string()).expect("render_qr_svg should succeed");
        assert!(svg.starts_with("<svg"));
        assert!(svg.contains("#0f172a"));

        let (rgba, w, h) = render_qr_to_rgba(payload, 4, 4);
        assert_eq!(decode_qr_rgba(rgba, w, h), Some(payload.to_string()));
        assert_eq!(decode_qr_rgba(vec![0; 16], 0, 4), None);
        assert_eq!(decode_qr_rgba(vec![0; 10], 4, 4), None);
    }

    #[test]
    fn config_defaults_and_latency_clamping() {
        let (host_cfg, transport_cfg) = build_host_configs(UniffiHostConfig {
            display_name: "PixelHost".into(),
            app_type: "jam303".into(),
            app_version: "".into(),
            supported_cc: vec![],
            pattern_schema: Some("jam303.full.v1".into()),
            initial_bpm: f64::NAN,
            quantum: 0,
            default_guest_permissions: Permissions::DEFAULT_GUEST.bits(),
            audio_latency_comp_ms: 999.0,
            session_id: Some("sess-1".into()),
            session_name: Some("Jam 1".into()),
            ice_servers: vec![],
            ice_gather_timeout_ms: 0,
        });
        assert_eq!(host_cfg.peer.app_version, "0.1.0");
        assert_eq!(host_cfg.initial_bpm, 120.0);
        assert_eq!(host_cfg.quantum, 4);
        assert_eq!(host_cfg.audio_latency_comp_us, 200_000);
        assert_eq!(host_cfg.session_meta.session_id, "sess-1");
        assert_eq!(
            transport_cfg.ice_gather_timeout_ms,
            DEFAULT_ICE_GATHER_TIMEOUT_MS
        );
        assert_eq!(latency_ms_to_us(f64::INFINITY), 0);
        assert_eq!(latency_ms_to_us(-500.0), -200_000);
    }

    #[test]
    fn invalid_role_calls_return_structured_error() {
        let guest = JamConnector::create_guest(UniffiGuestConfig {
            display_name: "Guest".into(),
            app_type: "jam909".into(),
            app_version: "0.1.0".into(),
            supported_cc: vec![],
            pattern_schema: None,
            audio_latency_comp_ms: 0.0,
            ice_servers: vec![],
            ice_gather_timeout_ms: 250,
        })
        .expect("guest creation outside tokio runtime should succeed");

        let rt_err = guest.set_audio_routing(true, Some(0)).unwrap_err();
        assert_eq!(
            rt_err,
            JamConnectError::InvalidRole {
                expected: "host".into(),
                actual: "guest".into(),
            }
        );
        let meta_err = guest
            .set_session_meta("id".into(), "name".into())
            .unwrap_err();
        assert_eq!(
            meta_err,
            JamConnectError::InvalidRole {
                expected: "host".into(),
                actual: "guest".into(),
            }
        );
    }
}
