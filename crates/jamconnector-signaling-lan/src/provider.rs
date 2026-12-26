//! [`SignalingProvider`] implementation backed by LAN UDP discovery and
//! [`ServerlessQrSignaling`] SDP compaction (`JC1:` / `JA1:`).

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use jamconnector_core::{ServerlessQrSignaling, SignalingProvider};

use crate::guest::LanGuestDiscoverer;
use crate::host::LanHostAdvertiser;
use crate::protocol::{DiscoveredHost, LanSignalingError};

/// Strongly typed Host invite payload produced/consumed by [`LanSignalingProvider`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LanInvitePayload {
    pub session_id: u64,
    pub request_id: u64,
    pub host_addr: SocketAddr,
    pub compact_offer: String,
}

/// Strongly typed Guest answer payload produced/consumed by [`LanSignalingProvider`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LanAnswerPayload {
    pub session_id: u64,
    pub request_id: u64,
    pub guest_name: String,
    pub compact_answer: String,
}

enum LanRole {
    /// Offline / codec-only mode (no sockets attached).
    CodecOnly,
    /// Host mode: `encode_invite` stages the compressed Offer on the advertiser.
    Host { advertiser: Arc<LanHostAdvertiser> },
    /// Guest mode: `encode_answer` sends the compressed Answer directly to `target_host`.
    Guest {
        discoverer: Arc<LanGuestDiscoverer>,
        target_host: DiscoveredHost,
        request_id: u64,
        guest_name: String,
        timeout: Duration,
    },
}

/// [`SignalingProvider`] implementation for one-click LAN discovery and SDP exchange.
///
/// Reuses [`ServerlessQrSignaling`] so all LAN payloads carry the standard compact
/// `JC1:` / `JA1:` strings (well under 600 bytes) inside single UDP datagrams.
pub struct LanSignalingProvider {
    qr: ServerlessQrSignaling,
    role: LanRole,
}

impl LanSignalingProvider {
    /// Create a codec-only provider (useful for testing or decoding payloads without sockets).
    pub fn codec_only() -> Self {
        Self {
            qr: ServerlessQrSignaling,
            role: LanRole::CodecOnly,
        }
    }

    /// Create a Host-mode provider bound to a [`LanHostAdvertiser`].
    pub fn for_host(advertiser: Arc<LanHostAdvertiser>) -> Self {
        Self {
            qr: ServerlessQrSignaling,
            role: LanRole::Host { advertiser },
        }
    }

    /// Create a Guest-mode provider bound to a discovered Host and request correlation ID.
    pub fn for_guest(
        discoverer: Arc<LanGuestDiscoverer>,
        target_host: DiscoveredHost,
        request_id: u64,
        guest_name: impl Into<String>,
        timeout: Duration,
    ) -> Self {
        Self {
            qr: ServerlessQrSignaling,
            role: LanRole::Guest {
                discoverer,
                target_host,
                request_id,
                guest_name: guest_name.into(),
                timeout,
            },
        }
    }

    /// Convenience helper for Guests: request a [`LanInvitePayload`] from a discovered Host.
    pub fn fetch_invite(
        discoverer: &LanGuestDiscoverer,
        host: &DiscoveredHost,
        guest_name: &str,
        timeout: Duration,
    ) -> Result<LanInvitePayload, LanSignalingError> {
        let (request_id, compact_offer) = discoverer.request_offer(host, guest_name, timeout)?;
        Ok(LanInvitePayload {
            session_id: host.session_id,
            request_id,
            host_addr: host.signal_addr,
            compact_offer,
        })
    }

    /// Convenience helper for Hosts: wait for a Guest [`LanAnswerPayload`] up to `timeout`.
    pub fn wait_for_answer(
        &self,
        timeout: Duration,
    ) -> Result<LanAnswerPayload, LanSignalingError> {
        match &self.role {
            LanRole::Host { advertiser } => {
                let received = advertiser.recv_answer(timeout)?;
                Ok(LanAnswerPayload {
                    session_id: received.session_id,
                    request_id: received.request_id,
                    guest_name: received.guest_name,
                    compact_answer: received.compact_answer,
                })
            }
            _ => Err(LanSignalingError::InvalidState(
                "wait_for_answer called on non-Host LanSignalingProvider".to_string(),
            )),
        }
    }
}

impl SignalingProvider for LanSignalingProvider {
    type Error = LanSignalingError;
    type InvitePayload = LanInvitePayload;
    type AnswerPayload = LanAnswerPayload;

    fn encode_invite(&self, raw_offer_sdp: &str) -> Result<Self::InvitePayload, Self::Error> {
        let compact_offer = self.qr.encode_invite(raw_offer_sdp)?;
        match &self.role {
            LanRole::Host { advertiser } => {
                advertiser.set_pending_offer(compact_offer.clone())?;
                Ok(LanInvitePayload {
                    session_id: advertiser.session_id(),
                    request_id: 0,
                    host_addr: advertiser.signal_addr(),
                    compact_offer,
                })
            }
            LanRole::CodecOnly => Ok(LanInvitePayload {
                session_id: 0,
                request_id: 0,
                host_addr: SocketAddr::from(([0, 0, 0, 0], 0)),
                compact_offer,
            }),
            LanRole::Guest { .. } => Err(LanSignalingError::InvalidState(
                "encode_invite called on Guest-mode LanSignalingProvider".to_string(),
            )),
        }
    }

    fn decode_invite(&self, invite: &Self::InvitePayload) -> Result<String, Self::Error> {
        Ok(self.qr.decode_invite(&invite.compact_offer)?)
    }

    fn encode_answer(&self, raw_answer_sdp: &str) -> Result<Self::AnswerPayload, Self::Error> {
        let compact_answer = self.qr.encode_answer(raw_answer_sdp)?;
        match &self.role {
            LanRole::Guest {
                discoverer,
                target_host,
                request_id,
                guest_name,
                timeout,
            } => {
                discoverer.submit_answer(
                    target_host,
                    *request_id,
                    guest_name,
                    &compact_answer,
                    *timeout,
                )?;
                Ok(LanAnswerPayload {
                    session_id: target_host.session_id,
                    request_id: *request_id,
                    guest_name: guest_name.clone(),
                    compact_answer,
                })
            }
            LanRole::CodecOnly => Ok(LanAnswerPayload {
                session_id: 0,
                request_id: 0,
                guest_name: String::new(),
                compact_answer,
            }),
            LanRole::Host { .. } => Err(LanSignalingError::InvalidState(
                "encode_answer called on Host-mode LanSignalingProvider".to_string(),
            )),
        }
    }

    fn decode_answer(&self, answer: &Self::AnswerPayload) -> Result<String, Self::Error> {
        Ok(self.qr.decode_answer(&answer.compact_answer)?)
    }
}
