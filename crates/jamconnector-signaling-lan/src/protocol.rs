//! Wire protocol, bounds, and error types for JamConnect LAN discovery signaling.
//!
//! Packets are framed with a fixed magic header (`JCLAN1\0`) followed by a CBOR-encoded
//! [`LanMessage`]. Total datagram size is capped at [`MAX_LAN_PACKET_BYTES`] (1,400 bytes)
//! to fit cleanly within a single Wi-Fi / Ethernet MTU without IP fragmentation.

use std::fmt;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::{SystemTime, UNIX_EPOCH};

use jamconnector_core::{
    ANSWER_PREFIX, MAX_QR_PAYLOAD_CHARS, OFFER_PREFIX, PROTOCOL_VERSION, SdpCodecError,
};
use serde::{Deserialize, Serialize};

/// Fixed 7-byte magic prefix identifying JamConnect LAN discovery v1 datagrams.
pub const LAN_MAGIC: &[u8; 7] = b"JCLAN1\0";

/// Wire version for LAN discovery datagrams.
pub const LAN_PROTOCOL_VERSION: u16 = 1;

/// Default administratively scoped IPv4 multicast group (`239.255.74.67` — `"JC"`).
pub const DEFAULT_MULTICAST_GROUP: Ipv4Addr = Ipv4Addr::new(239, 255, 74, 67);

/// Default UDP port for LAN discovery beacons (mDNS-style multicast & broadcast fallback).
pub const DEFAULT_DISCOVERY_PORT: u16 = 47470;

/// Default broadcast target address.
pub const DEFAULT_BROADCAST_ADDR: SocketAddr = SocketAddr::V4(SocketAddrV4::new(
    Ipv4Addr::BROADCAST,
    DEFAULT_DISCOVERY_PORT,
));

/// Default multicast target address.
pub const DEFAULT_MULTICAST_ADDR: SocketAddr = SocketAddr::V4(SocketAddrV4::new(
    DEFAULT_MULTICAST_GROUP,
    DEFAULT_DISCOVERY_PORT,
));

/// Maximum datagram size in bytes (fits safely inside a 1,500-byte MTU with headers).
pub const MAX_LAN_PACKET_BYTES: usize = 1400;

/// Maximum UTF-8 byte length for human-readable labels (`session_name`, `host_name`, `guest_name`).
pub const MAX_LABEL_BYTES: usize = 64;

/// Maximum UTF-8 byte length for `app_kind` identifiers (e.g. `"jam303"`, `"jam909"`).
pub const MAX_APP_KIND_BYTES: usize = 32;

/// Maximum UTF-8 byte length for an optional rejection reason in [`LanMessage::AnswerAck`].
pub const MAX_REASON_BYTES: usize = 128;

/// Default number of discovered hosts kept in the Guest discovery table.
pub const DEFAULT_MAX_DISCOVERED_HOSTS: usize = 64;

/// Default TTL after which a silent Host beacon expires from the Guest table (milliseconds).
pub const DEFAULT_HOST_TTL_MS: u64 = 10_000;

/// Default Host beacon interval (milliseconds).
pub const DEFAULT_BEACON_INTERVAL_MS: u64 = 1_500;

/// Wire message exchanged over UDP multicast/broadcast (beacons) or unicast (handshake).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum LanMessage {
    /// Periodic Host announcement sent to the discovery group/broadcast address.
    Beacon(HostBeacon),
    /// One-click join request sent by a Guest to a discovered Host's `signal_port`.
    OfferRequest { request_id: u64, guest_name: String },
    /// Host reply carrying the compressed `JC1:` SDP Offer.
    OfferResponse {
        request_id: u64,
        session_id: u64,
        compact_offer: String,
    },
    /// Guest reply carrying the compressed `JA1:` SDP Answer.
    AnswerSubmit {
        request_id: u64,
        session_id: u64,
        guest_name: String,
        compact_answer: String,
    },
    /// Host acknowledgement for an [`LanMessage::AnswerSubmit`] message.
    AnswerAck {
        request_id: u64,
        accepted: bool,
        reason: Option<String>,
    },
}

/// Discoverable metadata advertised by a Host over LAN.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostBeacon {
    /// LAN discovery protocol version ([`LAN_PROTOCOL_VERSION`]).
    pub lan_version: u16,
    /// JamConnect wire `PROTOCOL_VERSION` supported by the Host.
    pub protocol_version: u8,
    /// Unique identifier for the hosted session.
    pub session_id: u64,
    /// Human-readable session name (e.g. `"Jam Session 2026-12-26 06:00"`).
    pub session_name: String,
    /// Host display name.
    pub host_name: String,
    /// Host application identifier (e.g. `"jam303"`, `"android-kotlin"`).
    pub app_kind: String,
    /// Unicast UDP port on the Host accepting `OfferRequest` / `AnswerSubmit`.
    pub signal_port: u16,
    /// Number of currently connected peers (excluding or including host as set by caller).
    pub peer_count: u16,
    /// Unix epoch timestamp in milliseconds when the beacon was sent.
    pub timestamp_ms: u64,
}

/// A discovered Host entry resolved from a [`HostBeacon`] and its UDP source address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredHost {
    pub session_id: u64,
    pub session_name: String,
    pub host_name: String,
    pub app_kind: String,
    pub protocol_version: u8,
    /// Host unicast signaling endpoint (`source_ip:beacon.signal_port`).
    pub signal_addr: SocketAddr,
    pub peer_count: u16,
    /// Unix epoch timestamp in milliseconds when the latest beacon was received locally.
    pub last_seen_ms: u64,
}

/// Errors returned by LAN discovery encoding, networking, and `SignalingProvider` methods.
#[derive(Debug)]
pub enum LanSignalingError {
    /// Underlying UDP I/O error.
    Io(io::Error),
    /// CBOR encoding failed.
    Encode(String),
    /// CBOR decoding failed or magic/version header was invalid.
    Decode(String),
    /// Datagram exceeded [`MAX_LAN_PACKET_BYTES`].
    PacketTooLarge { size: usize, max: usize },
    /// Received packet or field failed validation.
    InvalidMessage(String),
    /// Incompatible `lan_version` or JamConnect `protocol_version`.
    VersionMismatch { expected: u16, actual: u16 },
    /// Compact SDP encoding/decoding failed.
    Sdp(SdpCodecError),
    /// Operation timed out waiting for a Host or Guest datagram.
    Timeout,
    /// Host explicitly rejected the submitted answer.
    Rejected(String),
    /// `SignalingProvider` called without the required role/state configured.
    InvalidState(String),
}

impl fmt::Display for LanSignalingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "LAN signaling I/O error: {err}"),
            Self::Encode(msg) => write!(f, "LAN signaling encode error: {msg}"),
            Self::Decode(msg) => write!(f, "LAN signaling decode error: {msg}"),
            Self::PacketTooLarge { size, max } => {
                write!(f, "LAN packet size {size} exceeds limit {max} bytes")
            }
            Self::InvalidMessage(msg) => write!(f, "invalid LAN signaling message: {msg}"),
            Self::VersionMismatch { expected, actual } => {
                write!(
                    f,
                    "LAN signaling version mismatch: expected {expected}, got {actual}"
                )
            }
            Self::Sdp(err) => write!(f, "SDP codec error: {err}"),
            Self::Timeout => write!(f, "LAN signaling request timed out"),
            Self::Rejected(reason) => write!(f, "LAN signaling answer rejected: {reason}"),
            Self::InvalidState(msg) => write!(f, "invalid LAN signaling state: {msg}"),
        }
    }
}

impl std::error::Error for LanSignalingError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(err) => Some(err),
            Self::Sdp(err) => Some(err),
            _ => None,
        }
    }
}

impl From<io::Error> for LanSignalingError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

impl From<SdpCodecError> for LanSignalingError {
    fn from(value: SdpCodecError) -> Self {
        Self::Sdp(value)
    }
}

/// Current Unix epoch time in milliseconds (clamped to `0` if system clock precedes epoch).
pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Truncate a string safely on a UTF-8 char boundary to at most `max_bytes`.
pub(crate) fn truncate_utf8(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_string()
}

/// Validate a [`LanMessage`] against size, prefix, and version invariants.
pub fn validate_message(msg: &LanMessage) -> Result<(), LanSignalingError> {
    match msg {
        LanMessage::Beacon(b) => {
            if b.lan_version != LAN_PROTOCOL_VERSION {
                return Err(LanSignalingError::VersionMismatch {
                    expected: LAN_PROTOCOL_VERSION,
                    actual: b.lan_version,
                });
            }
            if b.protocol_version != PROTOCOL_VERSION {
                return Err(LanSignalingError::VersionMismatch {
                    expected: u16::from(PROTOCOL_VERSION),
                    actual: u16::from(b.protocol_version),
                });
            }
            if b.signal_port == 0 {
                return Err(LanSignalingError::InvalidMessage(
                    "beacon signal_port must be non-zero".to_string(),
                ));
            }
            if b.session_name.len() > MAX_LABEL_BYTES {
                return Err(LanSignalingError::InvalidMessage(
                    "session_name exceeds length limit".to_string(),
                ));
            }
            if b.host_name.len() > MAX_LABEL_BYTES {
                return Err(LanSignalingError::InvalidMessage(
                    "host_name exceeds length limit".to_string(),
                ));
            }
            if b.app_kind.len() > MAX_APP_KIND_BYTES {
                return Err(LanSignalingError::InvalidMessage(
                    "app_kind exceeds length limit".to_string(),
                ));
            }
            Ok(())
        }
        LanMessage::OfferRequest { guest_name, .. } => {
            if guest_name.len() > MAX_LABEL_BYTES {
                return Err(LanSignalingError::InvalidMessage(
                    "guest_name exceeds length limit".to_string(),
                ));
            }
            Ok(())
        }
        LanMessage::OfferResponse { compact_offer, .. } => {
            if compact_offer.len() > MAX_QR_PAYLOAD_CHARS
                || !compact_offer.starts_with(OFFER_PREFIX)
            {
                return Err(LanSignalingError::InvalidMessage(format!(
                    "compact_offer must start with '{OFFER_PREFIX}' and be <= {MAX_QR_PAYLOAD_CHARS} chars"
                )));
            }
            Ok(())
        }
        LanMessage::AnswerSubmit {
            guest_name,
            compact_answer,
            ..
        } => {
            if guest_name.len() > MAX_LABEL_BYTES {
                return Err(LanSignalingError::InvalidMessage(
                    "guest_name exceeds length limit".to_string(),
                ));
            }
            if compact_answer.len() > MAX_QR_PAYLOAD_CHARS
                || !compact_answer.starts_with(ANSWER_PREFIX)
            {
                return Err(LanSignalingError::InvalidMessage(format!(
                    "compact_answer must start with '{ANSWER_PREFIX}' and be <= {MAX_QR_PAYLOAD_CHARS} chars"
                )));
            }
            Ok(())
        }
        LanMessage::AnswerAck { reason, .. } => {
            if let Some(r) = reason
                && r.len() > MAX_REASON_BYTES
            {
                return Err(LanSignalingError::InvalidMessage(
                    "ack reason exceeds length limit".to_string(),
                ));
            }
            Ok(())
        }
    }
}

/// Encode and validate a [`LanMessage`] into a UDP-ready byte buffer.
pub fn encode_lan_message(msg: &LanMessage) -> Result<Vec<u8>, LanSignalingError> {
    validate_message(msg)?;
    let mut buf = Vec::with_capacity(256);
    buf.extend_from_slice(LAN_MAGIC);
    ciborium::into_writer(msg, &mut buf)
        .map_err(|err| LanSignalingError::Encode(err.to_string()))?;
    if buf.len() > MAX_LAN_PACKET_BYTES {
        return Err(LanSignalingError::PacketTooLarge {
            size: buf.len(),
            max: MAX_LAN_PACKET_BYTES,
        });
    }
    Ok(buf)
}

/// Decode and validate a [`LanMessage`] from a received UDP datagram.
pub fn decode_lan_message(bytes: &[u8]) -> Result<LanMessage, LanSignalingError> {
    if bytes.len() > MAX_LAN_PACKET_BYTES {
        return Err(LanSignalingError::PacketTooLarge {
            size: bytes.len(),
            max: MAX_LAN_PACKET_BYTES,
        });
    }
    let body = bytes
        .strip_prefix(LAN_MAGIC)
        .ok_or_else(|| LanSignalingError::Decode("missing JCLAN1 magic header".to_string()))?;
    let msg: LanMessage =
        ciborium::from_reader(body).map_err(|err| LanSignalingError::Decode(err.to_string()))?;
    validate_message(&msg)?;
    Ok(msg)
}
