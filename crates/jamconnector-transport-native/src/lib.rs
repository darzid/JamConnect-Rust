//! Native Rust WebRTC transport (`webrtc-rs` + Tokio) and high-level async driver
//! (`NativeJamConnector`) for JamConnect desktop and mobile platforms.

mod audio;
mod driver;
mod transport;

pub use audio::{NativeAudioTrackHandle, ReceivedAudioPacket};
pub use driver::{MIDI_RING_BUFFER_CAPACITY, NativeConnectorError, NativeJamConnector};
pub use transport::{
    DEFAULT_ICE_GATHER_TIMEOUT_MS, MonotonicClock, NativeTransportConfig, NativeTransportError,
    NativeTransportEvent, NativeWebRtcTransport, REALTIME_CHANNEL_LABEL, RELIABLE_CHANNEL_LABEL,
};
