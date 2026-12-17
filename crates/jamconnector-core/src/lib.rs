//! Platform-independent Sans-IO core for JamConnect.
//!
//! This crate contains protocol definitions, CBOR framing, SDP compaction and
//! reconstruction, signaling abstractions, NTP clock synchronization with smooth
//! slewing, lock-free audio-thread primitives, and Host/Guest Sans-IO state machines.
//! It intentionally avoids OS sockets, threads, wall-clock calls, and async runtimes
//! so it compiles cleanly on native and `wasm32-unknown-unknown`.

pub mod clock;
pub mod protocol;
pub mod sdp;
pub mod signaling;
pub mod state;
pub mod transport;

pub use clock::{
    ACQUISITION_PHASE_DURATION_US, ACQUISITION_PING_INTERVAL_US, ClockError, ClockReader,
    ClockReading, ClockSample, ClockSnapshot, ClockSync, ClockWriter,
    DEFAULT_SCHEDULE_LEAD_TIME_US, DISCONTINUITY_THRESHOLD_US, FASTEST_SAMPLE_COUNT,
    INITIAL_LOCK_SAMPLES, MAX_AUDIO_LATENCY_COMP_US, MAX_BPM, MAX_SLEW_RATE_US_PER_SEC,
    MAX_VALID_RTT_US, MIN_AUDIO_LATENCY_COMP_US, MIN_BPM, MidiConsumer, MidiProducer,
    SAMPLE_WINDOW_LEN, STEADY_PING_INTERVAL_US, ScheduledMidiEvent, ScheduledMidiPayload,
    SyncQuality, SyncUpdate, beat_at_host_time, clamp_audio_latency_comp_us, clock_channel,
    host_time_for_beat, initial_transport_state, midi_ring_buffer, schedule_transport_request,
};
pub use protocol::{
    CcParameterSpec, ErrorCode, HOST_PEER_ID, KickPeer, LIVENESS_TIMEOUT_US,
    MAX_REALTIME_DATAGRAM_BYTES, MidiCC, MidiNote, PROTOCOL_VERSION, PatternChange, PeerHello,
    PeerId, PeerInfo, Permissions, PermissionsUpdate, ProtocolError, QuantizeGrid, RosterUpdate,
    SyncPing, SyncPong, TargetPeer, TransportRequest, TransportState, Welcome, WireEnvelope,
    WireMessage, decode_envelope, encode_envelope,
};
pub use sdp::{
    ANSWER_PREFIX, CompactAddress, CompactCandidate, CompactSdp, CompactSdpKind,
    MAX_COMPACT_CANDIDATES, MAX_QR_PAYLOAD_CHARS, OFFER_PREFIX, SdpCodecError, compact_to_sdp,
    compress_sdp_to_qr, decode_compact_sdp, decompress_qr_to_sdp, encode_compact_sdp,
    sdp_to_compact,
};
pub use signaling::{ServerlessQrSignaling, SignalingProvider};
pub use state::{
    DEFAULT_MAX_MESSAGES_PER_SEC, GuestConfig, GuestCore, GuestPhase, HostConfig, HostCore,
    JamCore, PeerConfig, expected_channel,
};
pub use transport::{
    AppEvent, ChannelKind, CoreInput, CoreOutput, DisconnectReason, LocalCommand, WebRtcTransport,
};
