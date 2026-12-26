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
    AudioRoutingState, AudioSignal, AudioSignalKind, CcParameterSpec, ErrorCode, HOST_PEER_ID,
    KickPeer, LIVENESS_TIMEOUT_US, MAX_AUDIO_SDP_BYTES, MAX_REALTIME_DATAGRAM_BYTES,
    MAX_RELIABLE_MESSAGE_BYTES, MidiCC, MidiNote, PROTOCOL_VERSION, ParamControl, ParamControlKind,
    PatternChange, PeerHello, PeerId, PeerInfo, PeerProfileUpdate, Permissions, PermissionsUpdate,
    ProtocolError, QuantizeGrid, RosterUpdate, SessionMetadata, SyncPing, SyncPong, TargetPeer,
    TransportRequest, TransportState, Welcome, WireEnvelope, WireMessage, decode_envelope,
    encode_envelope, prefer_musical_opus_sdp,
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

/// Build version of `JamConnector` (SemVer).
///
/// Defaults to the workspace Cargo package version (`CARGO_PKG_VERSION`) and can be
/// overridden at compile time by setting the `JAMCONNECTOR_VERSION` environment
/// variable during release builds.
pub const JAMCONNECTOR_VERSION: &str = match option_env!("JAMCONNECTOR_VERSION") {
    Some(version) if !version.is_empty() => version,
    _ => env!("CARGO_PKG_VERSION"),
};

/// Return the `JamConnector` build version string (SemVer).
///
/// Audio-thread-safe: zero heap allocations, zero locks, returns a `'static` string slice.
pub const fn connector_version() -> &'static str {
    JAMCONNECTOR_VERSION
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connector_version_is_valid_semver_and_consistent_across_cores() {
        let version = connector_version();
        assert_eq!(version, JAMCONNECTOR_VERSION);
        assert!(!version.is_empty());

        let base = version.split(['-', '+']).next().unwrap_or("");
        let parts: Vec<&str> = base.split('.').collect();
        assert_eq!(
            parts.len(),
            3,
            "JAMCONNECTOR_VERSION '{version}' must follow SemVer MAJOR.MINOR.PATCH"
        );
        for part in parts {
            assert!(
                part.parse::<u64>().is_ok(),
                "SemVer component '{part}' in '{version}' must be numeric"
            );
        }

        let host = HostCore::new(
            HostConfig::new(PeerConfig::new("Host", "jam303", "1.0.0")),
            0,
        )
        .expect("host init");
        assert_eq!(host.version(), version);

        let guest = GuestCore::new(GuestConfig::new(PeerConfig::new(
            "Guest", "jam909", "1.0.0",
        )));
        assert_eq!(guest.version(), version);

        let core_host = JamCore::Host(host);
        assert_eq!(core_host.version(), version);

        let core_guest = JamCore::Guest(guest);
        assert_eq!(core_guest.version(), version);
    }
}
