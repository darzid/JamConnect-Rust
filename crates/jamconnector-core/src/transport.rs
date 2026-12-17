//! Logical DataChannel selectors and async WebRTC platform adapter trait.

use crate::protocol::PeerId;
use core::future::Future;

/// Logical WebRTC DataChannel selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelKind {
    /// `ordered: false`, `maxRetransmits: 0` (SyncPing/Pong, MIDI).
    Realtime,
    /// `ordered: true`, reliable (Handshake, transport, patterns, permissions, roster).
    Reliable,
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
