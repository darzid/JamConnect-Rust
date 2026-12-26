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

/// Maximum permitted size (bytes) for an on-demand `jam-audio` SDP or ICE candidate string.
pub const MAX_AUDIO_SDP_BYTES: usize = 32_768;

/// Maximum permitted `jam-reliable` wire envelope size (bytes) enforced before CBOR decoding.
/// Exceeds `MAX_AUDIO_SDP_BYTES` (32 KiB) plus framing overhead and aligns with common 64 KiB
/// cross-browser SCTP reliable message limits.
pub const MAX_RELIABLE_MESSAGE_BYTES: usize = 64 * 1024;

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

/// Host-governed `jam-audio` session routing state (`ADR-003`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AudioRoutingState {
    pub enabled: bool,
    /// Designated Mixer peer receiving `jam-audio` tracks (`0` = Host, `>0` = Guest).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mixer_peer_id: Option<PeerId>,
}

/// On-demand `jam-audio` WebRTC signaling payload exchanged over `jam-reliable`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AudioSignalKind {
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    IceCandidate {
        candidate: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mline_index: Option<u16>,
    },
    Stop,
}

/// Routed `jam-audio` signaling packet between an audio sender and the designated Mixer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioSignal {
    pub target: TargetPeer,
    pub signal: AudioSignalKind,
}

/// Action for remote parameter-control consent signaling over `jam-reliable`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ParamControlKind {
    Request,
    Response { accepted: bool },
    Revoke,
}

/// Routed consent message governing targeted remote `MidiCC` parameter changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParamControl {
    pub target: TargetPeer,
    pub action: ParamControlKind,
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
    #[serde(rename = "profile")]
    PeerProfileUpdate(PeerProfileUpdate),
    #[serde(rename = "session_meta")]
    SessionMetaUpdate(SessionMetadata),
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

    // --- On-Demand Audio Streaming (jam-reliable) ---
    #[serde(rename = "audio_route")]
    AudioRoutingUpdate(AudioRoutingState),
    #[serde(rename = "audio_sig")]
    AudioSignal(AudioSignal),

    // --- Remote Parameter Control Consent (jam-reliable) ---
    #[serde(rename = "param_ctrl")]
    ParamControl(ParamControl),

    // --- Governance & Errors (jam-reliable) ---
    #[serde(rename = "perms")]
    PermissionsUpdate(PermissionsUpdate),
    #[serde(rename = "err")]
    ProtocolError(ProtocolError),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerHello {
    pub display_name: String,
    /// Standardized app identifier, e.g. `"jam303"`, `"jam909"`, `"jam-fm"`, `"controller"`, `"visualizer"`.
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

/// Live peer identity and capability update sent over `jam-reliable`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerProfileUpdate {
    pub display_name: String,
    /// Standardized app identifier, e.g. `"jam303"`, `"jam909"`, `"jam-fm"`, `"controller"`, `"visualizer"`.
    pub app_type: String,
    /// Optional CC parameters exposed for remote controller apps and visualizers.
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

/// Host-authored Jam Session identity synchronized to Guests over `jam-reliable`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMetadata {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub session_name: String,
}

impl SessionMetadata {
    /// Maximum length (in Unicode scalar values) of `session_id`.
    pub const MAX_SESSION_ID_LEN: usize = 80;
    /// Maximum length (in Unicode scalar values) of `session_name`.
    pub const MAX_SESSION_NAME_LEN: usize = 64;

    /// Returns `true` when neither `session_id` nor `session_name` is set.
    pub fn is_empty(&self) -> bool {
        self.session_id.is_empty() && self.session_name.is_empty()
    }

    /// Strips control, zero-width, and BiDi formatting characters, trims whitespace,
    /// and clamps `session_id` (80 chars) and `session_name` (64 chars).
    pub fn sanitized(&self) -> Self {
        Self {
            session_id: sanitize_metadata_str(&self.session_id, Self::MAX_SESSION_ID_LEN),
            session_name: sanitize_metadata_str(&self.session_name, Self::MAX_SESSION_NAME_LEN),
        }
    }
}

fn sanitize_metadata_str(input: &str, max_len: usize) -> String {
    input
        .chars()
        .filter(|&c| {
            !c.is_control()
                && !matches!(
                    c,
                    '\u{200B}'..='\u{200F}'
                        | '\u{202A}'..='\u{202E}'
                        | '\u{2060}'..='\u{206F}'
                        | '\u{FEFF}'
                )
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(max_len)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Welcome {
    pub assigned_peer_id: PeerId,
    pub permissions: Permissions,
    pub transport: TransportState,
    pub host_time_us: u64,
    pub roster: Vec<PeerInfo>,
    #[serde(default)]
    pub audio_routing: AudioRoutingState,
    #[serde(default, skip_serializing_if = "SessionMetadata::is_empty")]
    pub session_meta: SessionMetadata,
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

/// Tune Opus SDP `a=fmtp` lines for low-latency stereo musical audio (`ADR-003`):
/// ensures `minptime=10`, `useinbandfec=1`, `stereo=1`, `sprop-stereo=1`, and
/// `maxaveragebitrate=128000` are present on every Opus payload type while preserving
/// existing parameters and line endings.
pub fn prefer_musical_opus_sdp(sdp: &str) -> String {
    let line_ending = if sdp.contains("\r\n") { "\r\n" } else { "\n" };
    let trailing_newline = sdp.ends_with('\n');
    let lines: Vec<&str> = sdp.lines().map(|l| l.trim_end_matches('\r')).collect();

    let mut opus_pts: Vec<String> = Vec::new();
    for line in &lines {
        if let Some(rest) = line.strip_prefix("a=rtpmap:")
            && let Some((pt, codec)) = rest.split_once(' ')
        {
            let codec_lower = codec.to_ascii_lowercase();
            if codec_lower.starts_with("opus/48000") {
                opus_pts.push(pt.to_string());
            }
        }
    }

    if opus_pts.is_empty() {
        return sdp.to_string();
    }

    let required_params = [
        ("minptime", "10"),
        ("useinbandfec", "1"),
        ("stereo", "1"),
        ("sprop-stereo", "1"),
        ("maxaveragebitrate", "128000"),
    ];

    let mut seen_fmtp: Vec<String> = Vec::new();
    let mut out_lines: Vec<String> = Vec::with_capacity(lines.len() + opus_pts.len());

    for line in &lines {
        if let Some(rest) = line.strip_prefix("a=fmtp:")
            && let Some((pt, params)) = rest.split_once(' ')
            && opus_pts.iter().any(|o| o == pt)
        {
            seen_fmtp.push(pt.to_string());
            let mut merged: Vec<String> = params
                .split(';')
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .collect();

            for (key, val) in required_params {
                let prefix = format!("{key}=");
                if !merged.iter().any(|p| p.starts_with(&prefix)) {
                    merged.push(format!("{key}={val}"));
                }
            }

            out_lines.push(format!("a=fmtp:{pt} {}", merged.join(";")));
            continue;
        }
        out_lines.push((*line).to_string());
    }

    // If an Opus rtpmap had no fmtp line, insert one right after its rtpmap line.
    let mut final_lines: Vec<String> = Vec::with_capacity(out_lines.len() + opus_pts.len());
    for line in out_lines {
        let missing_pt = line
            .strip_prefix("a=rtpmap:")
            .and_then(|rest| rest.split_once(' '))
            .map(|(pt, _)| pt)
            .filter(|pt| opus_pts.iter().any(|o| o == *pt) && !seen_fmtp.iter().any(|s| s == *pt))
            .map(str::to_string);

        final_lines.push(line);
        if let Some(pt) = missing_pt {
            seen_fmtp.push(pt.clone());
            final_lines.push(format!(
                "a=fmtp:{pt} minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000"
            ));
        }
    }

    let mut out = final_lines.join(line_ending);
    if trailing_newline {
        out.push_str(line_ending);
    }
    out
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
    fn audio_routing_and_audio_signal_round_trip_and_opus_sdp_tuning() {
        let route_env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: HOST_PEER_ID,
            message: WireMessage::AudioRoutingUpdate(AudioRoutingState {
                enabled: true,
                mixer_peer_id: Some(2),
            }),
        };
        let route_bytes = encode_envelope(&route_env).expect("encode AudioRoutingUpdate");
        assert_eq!(
            decode_envelope(&route_bytes).expect("decode AudioRoutingUpdate"),
            route_env
        );

        let signals = [
            AudioSignalKind::Offer {
                sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n".to_string(),
            },
            AudioSignalKind::Answer {
                sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n".to_string(),
            },
            AudioSignalKind::IceCandidate {
                candidate: "candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host".to_string(),
                sdp_mid: Some("0".to_string()),
                sdp_mline_index: Some(0),
            },
            AudioSignalKind::Stop,
        ];
        for signal in signals {
            let sig_env = WireEnvelope {
                version: PROTOCOL_VERSION,
                sender: 1,
                message: WireMessage::AudioSignal(AudioSignal {
                    target: TargetPeer::Peer(2),
                    signal,
                }),
            };
            let bytes = encode_envelope(&sig_env).expect("encode AudioSignal");
            assert_eq!(
                decode_envelope(&bytes).expect("decode AudioSignal"),
                sig_env
            );
        }

        let sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\n";
        let tuned = prefer_musical_opus_sdp(sdp);
        assert!(tuned.contains(
            "a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000\r\n"
        ));

        let sdp_no_fmtp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n";
        let tuned_inserted = prefer_musical_opus_sdp(sdp_no_fmtp);
        assert!(tuned_inserted.contains(
            "a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000\r\n"
        ));
    }

    #[test]
    fn param_control_round_trip_and_size_budget() {
        let actions = [
            ParamControlKind::Request,
            ParamControlKind::Response { accepted: true },
            ParamControlKind::Response { accepted: false },
            ParamControlKind::Revoke,
        ];
        for target in [TargetPeer::Host, TargetPeer::Peer(2)] {
            for action in actions {
                let env = WireEnvelope {
                    version: PROTOCOL_VERSION,
                    sender: 1,
                    message: WireMessage::ParamControl(ParamControl { target, action }),
                };
                let bytes = encode_envelope(&env).expect("encode ParamControl");
                assert!(
                    bytes.len() < MAX_REALTIME_DATAGRAM_BYTES,
                    "ParamControl exceeded size budget: {} bytes",
                    bytes.len()
                );
                assert!(
                    bytes.len() < 120,
                    "ParamControl should stay compact (<120B), got {}B",
                    bytes.len()
                );
                let decoded = decode_envelope(&bytes).expect("decode ParamControl");
                assert_eq!(decoded, env);
            }
        }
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

    #[test]
    fn peer_profile_update_round_trip_and_wire_tag() {
        let full_env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: 2,
            message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
                display_name: "AcidGuest".to_string(),
                app_type: "jam-fm".to_string(),
                supported_cc: vec![
                    CcParameterSpec {
                        cc: 74,
                        name: "FM Index".to_string(),
                        min: 0,
                        max: 127,
                        is_14bit: false,
                    },
                    CcParameterSpec {
                        cc: 76,
                        name: "Mod Detune".to_string(),
                        min: 0,
                        max: 16_383,
                        is_14bit: true,
                    },
                ],
                pattern_schema: Some("jam-fm.pattern.v1".to_string()),
            }),
        };

        let bytes = encode_envelope(&full_env).expect("encode PeerProfileUpdate");
        assert!(
            bytes.len() < 256,
            "PeerProfileUpdate with 2 CCs should stay compact, got {}B",
            bytes.len()
        );
        let decoded = decode_envelope(&bytes).expect("decode PeerProfileUpdate");
        assert_eq!(decoded, full_env);

        let raw: ciborium::Value =
            ciborium::from_reader(bytes.as_slice()).expect("decode PeerProfileUpdate as Value");
        let entries = raw.as_map().expect("envelope map");
        let msg = entries
            .iter()
            .find(|(k, _)| k.as_text() == Some("m"))
            .and_then(|(_, v)| v.as_map())
            .expect("message map");
        let tag = msg
            .iter()
            .find(|(k, _)| k.as_text() == Some("t"))
            .and_then(|(_, v)| v.as_text());
        assert_eq!(tag, Some("profile"));

        let minimal_env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: HOST_PEER_ID,
            message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
                display_name: "RemoteCtrl".to_string(),
                app_type: "controller".to_string(),
                supported_cc: Vec::new(),
                pattern_schema: None,
            }),
        };
        let min_bytes = encode_envelope(&minimal_env).expect("encode minimal PeerProfileUpdate");
        assert!(
            min_bytes.len() < 100,
            "minimal PeerProfileUpdate should stay compact (<100B), got {}B",
            min_bytes.len()
        );
        assert_eq!(
            decode_envelope(&min_bytes).expect("decode minimal PeerProfileUpdate"),
            minimal_env
        );
    }

    #[test]
    fn session_metadata_round_trip_and_welcome_backwards_compat() {
        let meta = SessionMetadata {
            session_id: "sess-2026-12-25-abc".to_string(),
            session_name: "Jam Session 2026-12-25 21:30".to_string(),
        };
        let env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: HOST_PEER_ID,
            message: WireMessage::SessionMetaUpdate(meta.clone()),
        };
        let bytes = encode_envelope(&env).expect("encode SessionMetaUpdate");
        assert!(bytes.len() < 200, "SessionMetaUpdate should stay compact");
        assert_eq!(
            decode_envelope(&bytes).expect("decode SessionMetaUpdate"),
            env
        );

        let dirty = SessionMetadata {
            session_id: "  \u{202E}id-1\u{0000}  ".to_string(),
            session_name: format!("  {}  ", "A".repeat(80)),
        };
        let clean = dirty.sanitized();
        assert_eq!(clean.session_id, "id-1");
        assert_eq!(clean.session_name.chars().count(), 64);

        // Welcome with empty session_meta omits the field on the wire,
        // and decoding a Welcome without session_meta defaults to empty.
        let welcome_env = WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: HOST_PEER_ID,
            message: WireMessage::Welcome(Welcome {
                assigned_peer_id: 1,
                permissions: Permissions::DEFAULT_GUEST,
                transport: TransportState {
                    revision: 1,
                    is_playing: false,
                    bpm: 120.0,
                    anchor_host_time_us: 0,
                    anchor_beat: 0.0,
                    quantum: 4,
                },
                host_time_us: 1_000,
                roster: Vec::new(),
                audio_routing: AudioRoutingState::default(),
                session_meta: SessionMetadata::default(),
            }),
        };
        let w_bytes = encode_envelope(&welcome_env).expect("encode Welcome");
        let w_decoded = decode_envelope(&w_bytes).expect("decode Welcome");
        assert_eq!(w_decoded, welcome_env);
        let raw: ciborium::Value =
            ciborium::from_reader(w_bytes.as_slice()).expect("decode Welcome as Value");
        let d_map = raw
            .as_map()
            .expect("env map")
            .iter()
            .find(|(k, _)| k.as_text() == Some("m"))
            .and_then(|(_, v)| v.as_map())
            .and_then(|m| m.iter().find(|(k, _)| k.as_text() == Some("d")))
            .and_then(|(_, v)| v.as_map())
            .expect("welcome payload map");
        assert!(
            !d_map
                .iter()
                .any(|(k, _)| k.as_text() == Some("session_meta")),
            "empty session_meta must be omitted on the wire"
        );
    }
}
