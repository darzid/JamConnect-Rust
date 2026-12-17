//! Wire protocol v1.0 types, permission bitmasks, and CBOR framing.

use bitflags::bitflags;
use serde::{Deserialize, Serialize};
use std::fmt;

/// Current JamConnect wire protocol version.
pub const PROTOCOL_VERSION: u8 = 1;

/// Peer identifier within a session (`0` = Host, `1..=u32::MAX - 1` = Guests).
pub type PeerId = u32;

/// Reserved `PeerId` of the session Host.
pub const HOST_PEER_ID: PeerId = 0;

/// Maximum permitted `jam-realtime` datagram size (bytes) to avoid UDP/SCTP fragmentation.
pub const MAX_REALTIME_DATAGRAM_BYTES: usize = 1_200;

/// Packet inactivity threshold (microseconds) before emitting `PeerDisconnected` / `HostDisconnected`.
pub const LIVENESS_TIMEOUT_US: u64 = 5_000_000;

bitflags! {
    /// Host-managed permissions bitmask per Guest.
    /// Serialized as a single unsigned integer (`u32`) in CBOR.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
    #[serde(transparent)]
    pub struct Permissions: u32 {
        const NONE             = 0b0000_0000;
        const CAN_TRANSPORT    = 0b0000_0001; // Global Play / Pause / Stop
        const CAN_TEMPO        = 0b0000_0010; // Global BPM changes
        const CAN_SEND_CC      = 0b0000_0100; // MIDI Control Change to peers
        const CAN_SEND_NOTES   = 0b0000_1000; // MIDI Note On / Off to peers
        const CAN_SEND_PATTERN = 0b0001_0000; // Pattern sync to compatible apps
        const CAN_STREAM_AUDIO = 0b0010_0000; // Attach WebRTC audio track

        const DEFAULT_GUEST    = Self::CAN_SEND_CC.bits()
                               | Self::CAN_SEND_NOTES.bits();
        const ALL              = 0b0011_1111;
    }
}

/// Destination selector for routed messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TargetPeer {
    /// Deliver to all connected peers except the sender.
    Broadcast,
    /// Deliver only to the Host.
    Host,
    /// Deliver to a specific peer (routed via Host).
    Peer(PeerId),
}

/// Outer CBOR framing envelope for every WebRTC DataChannel packet.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WireEnvelope {
    /// Protocol version (must equal [`PROTOCOL_VERSION`]).
    #[serde(rename = "v")]
    pub version: u8,
    /// Sender `PeerId` (overwritten/verified by Host; `0` before `Welcome`).
    #[serde(rename = "s")]
    pub sender: PeerId,
    /// Concrete message payload.
    #[serde(rename = "m")]
    pub message: WireMessage,
}

/// Tagged protocol message variants.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", content = "d")]
pub enum WireMessage {
    // --- Handshake & Session (jam-reliable) ---
    #[serde(rename = "hello")]
    PeerHello(PeerHello),
    #[serde(rename = "welcome")]
    Welcome(Welcome),
    #[serde(rename = "roster")]
    RosterUpdate(RosterUpdate),
    #[serde(rename = "kick")]
    KickPeer(KickPeer),
    #[serde(rename = "bye")]
    Goodbye,

    // --- Clock Sync (jam-realtime) ---
    #[serde(rename = "ping")]
    SyncPing(SyncPing),
    #[serde(rename = "pong")]
    SyncPong(SyncPong),

    // --- Transport (jam-reliable) ---
    #[serde(rename = "tx_req")]
    TransportRequest(TransportRequest),
    #[serde(rename = "tx_state")]
    TransportState(TransportState),

    // --- Musical Data ---
    #[serde(rename = "note")]
    MidiNote(MidiNote),
    #[serde(rename = "cc")]
    MidiCC(MidiCC),
    #[serde(rename = "pat")]
    PatternChange(PatternChange),

    // --- Governance & Errors (jam-reliable) ---
    #[serde(rename = "perms")]
    PermissionsUpdate(PermissionsUpdate),
    #[serde(rename = "err")]
    ProtocolError(ProtocolError),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerHello {
    pub display_name: String,
    /// Standardized app identifier, e.g. `"jam303"`, `"jam909"`, `"jam-fm"`, `"visualizer"`.
    pub app_type: String,
    /// SemVer string, e.g. `"1.2.0"`.
    pub app_version: String,
    /// Optional CC parameters exposed for remote controller apps.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_cc: Vec<CcParameterSpec>,
    /// Schema ID for pattern exchange, e.g. `"jam303.pattern.v1"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern_schema: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CcParameterSpec {
    pub cc: u8,
    pub name: String,
    pub min: u16,
    pub max: u16,
    pub is_14bit: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Welcome {
    pub assigned_peer_id: PeerId,
    pub permissions: Permissions,
    pub transport: TransportState,
    pub host_time_us: u64,
    pub roster: Vec<PeerInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerInfo {
    pub peer_id: PeerId,
    pub display_name: String,
    pub app_type: String,
    pub permissions: Permissions,
    pub rtt_us: u32,
    pub pattern_schema: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_cc: Vec<CcParameterSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RosterUpdate {
    pub peers: Vec<PeerInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KickPeer {
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPing {
    pub seq: u32,
    /// Guest monotonic timestamp when ping was sent (microseconds).
    pub t_client_send_us: u64,
    /// Guest's most recently measured RTT in microseconds (`0` before first sample).
    #[serde(default)]
    pub last_rtt_us: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPong {
    pub seq: u32,
    /// Echoed Guest send timestamp.
    pub t_client_send_us: u64,
    /// Host monotonic timestamp when ping was received.
    pub t_host_recv_us: u64,
    /// Host monotonic timestamp when pong was transmitted.
    pub t_host_send_us: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum QuantizeGrid {
    /// Apply after a fixed network lead time (e.g., 150 ms).
    Immediate,
    /// Align to the next integer beat boundary.
    NextBeat,
    /// Align to the next bar boundary (multiple of `quantum`).
    NextBar,
}

/// Guest -> Host request to change transport (validated against permissions).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum TransportRequest {
    Play {
        quantize: QuantizeGrid,
    },
    /// Stops playback and freezes `anchor_beat` at the transition beat.
    Pause {
        quantize: QuantizeGrid,
    },
    /// Stops playback and resets `anchor_beat` to `0.0`.
    Stop {
        quantize: QuantizeGrid,
    },
    SetBpm {
        bpm: f64,
        quantize: QuantizeGrid,
    },
}

/// Host -> All authoritative timeline anchor.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct TransportState {
    /// Monotonic revision counter to ignore stale updates.
    pub revision: u64,
    pub is_playing: bool,
    pub bpm: f64,
    /// Host monotonic time (us) at which this state takes effect.
    pub anchor_host_time_us: u64,
    /// Exact beat position at `anchor_host_time_us`.
    pub anchor_beat: f64,
    /// Beats per bar (e.g., `4` for 4/4 time).
    pub quantum: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct MidiNote {
    pub target: TargetPeer,
    pub channel: u8,
    pub note: u8,
    pub velocity: u8,
    pub is_on: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_beat: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MidiCC {
    pub target: TargetPeer,
    pub channel: u8,
    pub cc: u8,
    pub value: u16,
    pub is_14bit: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PatternChange {
    pub target: TargetPeer,
    pub app_type: String,
    pub schema_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_at_beat: Option<f64>,
    #[serde(with = "serde_bytes")]
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionsUpdate {
    pub target_peer: PeerId,
    pub permissions: Permissions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorCode {
    UnsupportedVersion,
    PermissionDenied,
    UnknownTargetPeer,
    SchemaMismatch,
    MalformedPacket,
    RateLimited,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub detail: String,
}

/// Error returned while encoding or decoding CBOR envelopes.
#[derive(Debug)]
pub enum CodecError {
    Encode(String),
    Decode(String),
    UnsupportedVersion { expected: u8, actual: u8 },
}

impl fmt::Display for CodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Encode(msg) => write!(f, "CBOR encode error: {msg}"),
            Self::Decode(msg) => write!(f, "CBOR decode error: {msg}"),
            Self::UnsupportedVersion { expected, actual } => {
                write!(
                    f,
                    "unsupported protocol version: expected {expected}, got {actual}"
                )
            }
        }
    }
}

impl std::error::Error for CodecError {}

/// Serialize a [`WireEnvelope`] into compact CBOR bytes.
pub fn encode_envelope(envelope: &WireEnvelope) -> Result<Vec<u8>, CodecError> {
    let mut buf = Vec::new();
    ciborium::into_writer(envelope, &mut buf).map_err(|err| CodecError::Encode(err.to_string()))?;
    Ok(buf)
}

/// Deserialize a [`WireEnvelope`] from CBOR bytes and verify [`PROTOCOL_VERSION`].
pub fn decode_envelope(bytes: &[u8]) -> Result<WireEnvelope, CodecError> {
    let envelope: WireEnvelope =
        ciborium::from_reader(bytes).map_err(|err| CodecError::Decode(err.to_string()))?;
    if envelope.version != PROTOCOL_VERSION {
        return Err(CodecError::UnsupportedVersion {
            expected: PROTOCOL_VERSION,
            actual: envelope.version,
        });
    }
    Ok(envelope)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permissions_bitflags_match_spec_and_serialize_as_u32() {
        assert_eq!(Permissions::NONE.bits(), 0);
        assert_eq!(
            Permissions::DEFAULT_GUEST,
            Permissions::CAN_SEND_CC | Permissions::CAN_SEND_NOTES
        );
        assert_eq!(Permissions::ALL.bits(), 0b0011_1111);

        let mut encoded = Vec::new();
        ciborium::into_writer(&Permissions::DEFAULT_GUEST, &mut encoded)
            .expect("serialize permissions");
        let raw_u32: u32 = ciborium::from_reader(encoded.as_slice()).expect("decode as u32");
        assert_eq!(raw_u32, Permissions::DEFAULT_GUEST.bits());
    }

    #[test]
    fn sync_ping_round_trip_and_size_budget() {
        let env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: 2,
            message: WireMessage::SyncPing(SyncPing {
                seq: 42,
                t_client_send_us: 1_845_200_100,
                last_rtt_us: 14_200,
            }),
        };

        let bytes = encode_envelope(&env).expect("encode SyncPing");
        assert!(
            bytes.len() < MAX_REALTIME_DATAGRAM_BYTES,
            "SyncPing exceeded realtime MTU budget: {} bytes",
            bytes.len()
        );
        assert!(
            bytes.len() < 100,
            "SyncPing should stay compact (<100B), got {}B",
            bytes.len()
        );

        let decoded = decode_envelope(&bytes).expect("decode SyncPing");
        assert_eq!(decoded, env);
    }

    #[test]
    fn transport_requests_round_trip_including_pause_and_stop() {
        let requests = [
            TransportRequest::Play {
                quantize: QuantizeGrid::Immediate,
            },
            TransportRequest::Pause {
                quantize: QuantizeGrid::NextBeat,
            },
            TransportRequest::Stop {
                quantize: QuantizeGrid::NextBar,
            },
            TransportRequest::SetBpm {
                bpm: 132.5,
                quantize: QuantizeGrid::NextBeat,
            },
        ];

        for req in requests {
            let env = WireEnvelope {
                version: PROTOCOL_VERSION,
                sender: 3,
                message: WireMessage::TransportRequest(req),
            };
            let bytes = encode_envelope(&env).expect("encode TransportRequest");
            let decoded = decode_envelope(&bytes).expect("decode TransportRequest");
            assert_eq!(decoded, env);
        }
    }

    #[test]
    fn midi_note_and_pattern_change_round_trip() {
        let note_env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: 2,
            message: WireMessage::MidiNote(MidiNote {
                target: TargetPeer::Peer(3),
                channel: 0,
                note: 36,
                velocity: 110,
                is_on: true,
                scheduled_beat: Some(16.5),
            }),
        };
        let note_bytes = encode_envelope(&note_env).expect("encode MidiNote");
        assert!(note_bytes.len() < MAX_REALTIME_DATAGRAM_BYTES);
        assert_eq!(
            decode_envelope(&note_bytes).expect("decode MidiNote"),
            note_env
        );

        let pat_env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: 2,
            message: WireMessage::PatternChange(PatternChange {
                target: TargetPeer::Broadcast,
                app_type: "jam303".to_string(),
                schema_version: "jam303.pattern.v1".to_string(),
                apply_at_beat: Some(32.0),
                payload: vec![0x01, 0x00, 0x24, 0x7F, 0xDE, 0xAD],
            }),
        };
        let pat_bytes = encode_envelope(&pat_env).expect("encode PatternChange");
        assert_eq!(
            decode_envelope(&pat_bytes).expect("decode PatternChange"),
            pat_env
        );
    }

    #[test]
    fn decode_rejects_wrong_protocol_version_and_malformed_cbor() {
        let bad_version = WireEnvelope {
            version: PROTOCOL_VERSION + 1,
            sender: HOST_PEER_ID,
            message: WireMessage::Goodbye,
        };
        let bytes = encode_envelope(&bad_version).expect("encode bad version");
        assert!(matches!(
            decode_envelope(&bytes),
            Err(CodecError::UnsupportedVersion {
                expected: PROTOCOL_VERSION,
                actual: 2
            })
        ));

        assert!(matches!(
            decode_envelope(&[0xFF, 0xFE, 0x00]),
            Err(CodecError::Decode(_))
        ));
    }
}
