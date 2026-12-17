//! Platform-independent Sans-IO core for JamConnect.
//!
//! This crate contains protocol definitions, CBOR framing, SDP compaction types,
//! signaling abstractions, and (in Phase 1+) clock synchronization and Host/Guest
//! state machines. It intentionally avoids OS sockets, threads, wall-clock calls,
//! and async runtimes so it compiles cleanly on native and `wasm32-unknown-unknown`.

pub mod protocol;
pub mod sdp;
pub mod signaling;
pub mod transport;

pub use protocol::{
    CcParameterSpec, ErrorCode, HOST_PEER_ID, KickPeer, LIVENESS_TIMEOUT_US, MidiCC, MidiNote,
    PROTOCOL_VERSION, PatternChange, PeerHello, PeerId, PeerInfo, Permissions, PermissionsUpdate,
    ProtocolError, QuantizeGrid, RosterUpdate, SyncPing, SyncPong, TargetPeer, TransportRequest,
    TransportState, Welcome, WireEnvelope, WireMessage, decode_envelope, encode_envelope,
};
pub use sdp::{
    ANSWER_PREFIX, CompactAddress, CompactCandidate, CompactSdp, CompactSdpKind,
    MAX_QR_PAYLOAD_CHARS, OFFER_PREFIX, SdpCodecError, decode_compact_sdp, encode_compact_sdp,
};
pub use signaling::SignalingProvider;
pub use transport::{ChannelKind, WebRtcTransport};
