//! Optional LAN discovery (UDP multicast / broadcast) [`SignalingProvider`] for JamConnect.
//!
//! Enables one-click Host discovery and compressed SDP Offer/Answer exchange (`JC1:`/`JA1:`)
//! on the same Wi-Fi/LAN network for native Android and Windows clients, without relying on
//! an external relay server or QR scanning.

pub mod guest;
pub mod host;
pub mod protocol;
pub mod provider;

pub use guest::{LanGuestConfig, LanGuestDiscoverer};
pub use host::{LanHostAdvertiser, LanHostConfig, ReceivedAnswer};
pub use protocol::{
    DEFAULT_BEACON_INTERVAL_MS, DEFAULT_BROADCAST_ADDR, DEFAULT_DISCOVERY_PORT,
    DEFAULT_HOST_TTL_MS, DEFAULT_MAX_DISCOVERED_HOSTS, DEFAULT_MULTICAST_ADDR,
    DEFAULT_MULTICAST_GROUP, DiscoveredHost, HostBeacon, LAN_MAGIC, LAN_PROTOCOL_VERSION,
    LanMessage, LanSignalingError, MAX_APP_KIND_BYTES, MAX_LABEL_BYTES, MAX_LAN_PACKET_BYTES,
    MAX_REASON_BYTES, decode_lan_message, encode_lan_message, now_unix_ms, validate_message,
};
pub use provider::{LanAnswerPayload, LanInvitePayload, LanSignalingProvider};
