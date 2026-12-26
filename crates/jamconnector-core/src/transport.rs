//! Sans-IO event/command boundary (`CoreInput`, `CoreOutput`, `LocalCommand`, `AppEvent`),
//! logical DataChannel selectors, and async WebRTC platform adapter trait.

use crate::clock::{ScheduledMidiEvent, SyncQuality};
use crate::protocol::{
    AudioRoutingState, AudioSignal, AudioSignalKind, MidiCC, MidiNote, PatternChange, PeerId,
    PeerInfo, PeerProfileUpdate, Permissions, ProtocolError, QuantizeGrid, SessionMetadata,
    TargetPeer, TransportState,
};
use core::future::Future;

/// Logical WebRTC DataChannel selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ChannelKind {
    /// `ordered: false`, `maxRetransmits: 0` (SyncPing/Pong, MIDI).
    Realtime,
    /// `ordered: true`, reliable (Handshake, transport, patterns, permissions, roster).
    Reliable,
}

/// Reason a remote peer or Host connection ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DisconnectReason {
    /// Underlying WebRTC DataChannel closed.
    Closed,
    /// Peer sent an orderly `Goodbye`.
    Goodbye,
    /// No packets received within `LIVENESS_TIMEOUT_US` (5 seconds).
    TimedOut,
    /// Host explicitly kicked the Guest with a reason string.
    Kicked(String),
}

/// Local application commands fed into `HostCore` / `GuestCore` via [`CoreInput::LocalCommand`].
#[derive(Debug, Clone, PartialEq)]
pub enum LocalCommand {
    /// Request or trigger global playback start.
    Play { quantize: QuantizeGrid },
    /// Request or trigger global playback pause (freezes `anchor_beat`).
    Pause { quantize: QuantizeGrid },
    /// Request or trigger global playback stop (resets `anchor_beat` to `0.0`).
    Stop { quantize: QuantizeGrid },
    /// Request or trigger global tempo change.
    SetBpm { bpm: f64, quantize: QuantizeGrid },
    /// Send a MIDI Note On/Off message to `target`.
    SendMidiNote(MidiNote),
    /// Send a MIDI Control Change message to `target`.
    SendMidiCC(MidiCC),
    /// Send a schema-tagged pattern payload to `target`.
    SendPattern(PatternChange),
    /// Update this peer's display name, app type, supported CC manifest, and pattern schema live.
    UpdatePeerProfile(PeerProfileUpdate),
    /// Set local audio latency compensation (clamped to `-200 ms..=+200 ms`).
    SetAudioLatencyComp { comp_us: i64 },
    /// Host-only: enable/disable on-demand `jam-audio` streaming and designate the Mixer peer.
    SetAudioRouting {
        enabled: bool,
        mixer_peer_id: Option<PeerId>,
    },
    /// Host-only: update the active Jam Session ID and name broadcast to Guests.
    SetSessionMeta(SessionMetadata),
    /// Send an on-demand `jam-audio` WebRTC signaling message to a target peer via the Host.
    SendAudioSignal(AudioSignal),
    /// Request explicit consent to send targeted parameter-change `MidiCC` to `target`.
    RequestParamControl { target: TargetPeer },
    /// Accept or decline a pending remote parameter-control request from `requester`.
    RespondParamControl { requester: PeerId, accepted: bool },
    /// Revoke an active grant or cancel a pending parameter-control relationship with `peer_id`.
    RevokeParamControl { peer_id: PeerId },
    /// Host-only: update permissions bitmask for a specific Guest.
    SetPeerPermissions {
        peer_id: PeerId,
        permissions: Permissions,
    },
    /// Host-only: update default permissions assigned to newly joining Guests.
    SetDefaultGuestPermissions { permissions: Permissions },
    /// Host-only: disconnect a specific Guest with an explanatory reason.
    KickPeer { peer_id: PeerId, reason: String },
    /// Orderly disconnect from the session (`Goodbye` + close peer connections).
    Disconnect,
}

/// High-level events emitted by `HostCore` / `GuestCore` to the hosting music application.
#[derive(Debug, Clone, PartialEq)]
pub enum AppEvent {
    /// Guest handshake completed with Host-assigned identity and initial state.
    WelcomeReceived {
        assigned_peer_id: PeerId,
        permissions: Permissions,
        transport: TransportState,
    },
    /// A new Guest completed `PeerHello` handshake (Host).
    PeerJoined(PeerInfo),
    /// A Guest disconnected, timed out, or was kicked (Host).
    PeerLeft {
        peer_id: PeerId,
        reason: DisconnectReason,
    },
    /// The Host disconnected, timed out, or kicked this Guest (Guest).
    HostDisconnected { reason: DisconnectReason },
    /// Updated roster of active peers in the session.
    RosterUpdated(Vec<PeerInfo>),
    /// Authoritative transport timeline changed.
    TransportChanged(TransportState),
    /// Permissions changed for `peer_id`.
    PermissionsChanged {
        peer_id: PeerId,
        permissions: Permissions,
    },
    /// Host-governed `jam-audio` routing or Mixer assignment changed.
    AudioRoutingChanged(AudioRoutingState),
    /// Host-authored Jam Session ID or name changed.
    SessionMetaChanged(SessionMetadata),
    /// On-demand `jam-audio` WebRTC signaling message arrived from `sender`.
    AudioSignalReceived {
        sender: PeerId,
        signal: AudioSignalKind,
    },
    /// Another peer requested explicit permission to change this peer's parameters.
    ParamControlRequested { requester: PeerId },
    /// A pending remote parameter-control request was accepted or declined.
    ParamControlResponded {
        requester: PeerId,
        target: PeerId,
        accepted: bool,
    },
    /// A parameter-control grant or pending request between `requester` and `target` was revoked.
    ParamControlRevoked { requester: PeerId, target: PeerId },
    /// Incoming MIDI Note or CC with pre-computed local execution timestamp.
    MidiReceived(ScheduledMidiEvent),
    /// Incoming compatible pattern payload.
    PatternReceived {
        sender: PeerId,
        pattern: PatternChange,
    },
    /// Guest clock synchronization quality or discontinuity status updated.
    SyncQualityChanged(SyncQuality),
    /// Protocol or permission error reported by the Host or local gate.
    ProtocolError {
        peer_id: PeerId,
        error: ProtocolError,
    },
}

/// Discrete inputs fed into `HostCore` / `GuestCore` by the platform driver or simulator.
#[derive(Debug, Clone, PartialEq)]
pub enum CoreInput {
    /// Periodic timer tick with current monotonic clock (microseconds).
    Tick { now_us: u64 },
    /// Raw CBOR bytes received from a peer's DataChannel.
    PacketReceived {
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
        bytes: Vec<u8>,
    },
    /// WebRTC DataChannels for a peer are now open and ready.
    PeerConnected { peer_id: PeerId, now_us: u64 },
    /// WebRTC connection to a peer closed externally.
    PeerDisconnected { peer_id: PeerId, now_us: u64 },
    /// Local application command with current monotonic timestamp (microseconds).
    LocalCommand { now_us: u64, command: LocalCommand },
}

/// Discrete outputs drained from `HostCore` / `GuestCore` and executed by the platform driver.
#[derive(Debug, Clone, PartialEq)]
pub enum CoreOutput {
    /// Transmit serialized CBOR bytes over a peer's DataChannel.
    SendPacket {
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: Vec<u8>,
    },
    /// Close the underlying WebRTC peer connection.
    ClosePeer { peer_id: PeerId },
    /// Deliver a high-level event to the host music application.
    AppEvent(AppEvent),
    /// Schedule the next `CoreInput::Tick` at or before `next_wakeup_us`.
    ScheduleWakeup { next_wakeup_us: u64 },
}

/// Platform-specific WebRTC adapter trait implemented by
/// `jamconnector-transport-native` (Tokio) and `jamconnector-transport-wasm` (JS Promises).
pub trait WebRtcTransport {
    type Error;

    /// Create a new peer connection and asynchronously return the raw local SDP Offer
    /// (after ICE gathering completes or times out).
    fn create_offer(&mut self) -> impl Future<Output = Result<(PeerId, String), Self::Error>>;

    /// Accept a remote SDP Offer, create the local Answer, and return raw SDP asynchronously.
    fn accept_offer(
        &mut self,
        remote_sdp: &str,
    ) -> impl Future<Output = Result<(PeerId, String), Self::Error>>;

    /// Complete the handshake on the Host using the Guest's raw SDP Answer.
    fn apply_answer(
        &mut self,
        peer_id: PeerId,
        remote_sdp: &str,
    ) -> impl Future<Output = Result<(), Self::Error>>;

    /// Send raw bytes over the specified DataChannel.
    fn send(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: &[u8],
    ) -> Result<(), Self::Error>;

    /// Close and clean up a peer connection.
    fn close(&mut self, peer_id: PeerId);
}
