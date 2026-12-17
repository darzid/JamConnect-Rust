//! Pluggable signaling abstraction supporting Serverless QR/text-blob (`JC1:`/`JA1:`)
//! in Phases 1–2 and Rendezvous relays or LAN mDNS in later phases.

use crate::sdp::{CompactSdpKind, SdpCodecError, compress_sdp_to_qr, decompress_qr_to_sdp};

/// Abstraction for exchanging WebRTC SDP Offers and Answers between Host and Guest.
pub trait SignalingProvider {
    type Error;
    type InvitePayload;
    type AnswerPayload;

    /// Encode or publish a Host SDP Offer into a shareable invite payload.
    fn encode_invite(&self, raw_offer_sdp: &str) -> Result<Self::InvitePayload, Self::Error>;

    /// Decode or fetch a Host SDP Offer from an invite payload.
    fn decode_invite(&self, invite: &Self::InvitePayload) -> Result<String, Self::Error>;

    /// Encode or publish a Guest SDP Answer for the Host.
    fn encode_answer(&self, raw_answer_sdp: &str) -> Result<Self::AnswerPayload, Self::Error>;

    /// Decode or fetch a Guest SDP Answer on the Host.
    fn decode_answer(&self, answer: &Self::AnswerPayload) -> Result<String, Self::Error>;
}

/// Serverless QR / text-blob signaling provider (`JC1:` Offers and `JA1:` Answers).
#[derive(Debug, Default, Clone, Copy)]
pub struct ServerlessQrSignaling;

impl SignalingProvider for ServerlessQrSignaling {
    type Error = SdpCodecError;
    type InvitePayload = String;
    type AnswerPayload = String;

    fn encode_invite(&self, raw_offer_sdp: &str) -> Result<Self::InvitePayload, Self::Error> {
        compress_sdp_to_qr(raw_offer_sdp, CompactSdpKind::Offer)
    }

    fn decode_invite(&self, invite: &Self::InvitePayload) -> Result<String, Self::Error> {
        let (kind, sdp) = decompress_qr_to_sdp(invite)?;
        if kind != CompactSdpKind::Offer {
            return Err(SdpCodecError::UnexpectedKind {
                expected: CompactSdpKind::Offer,
                actual: kind,
            });
        }
        Ok(sdp)
    }

    fn encode_answer(&self, raw_answer_sdp: &str) -> Result<Self::AnswerPayload, Self::Error> {
        compress_sdp_to_qr(raw_answer_sdp, CompactSdpKind::Answer)
    }

    fn decode_answer(&self, answer: &Self::AnswerPayload) -> Result<String, Self::Error> {
        let (kind, sdp) = decompress_qr_to_sdp(answer)?;
        if kind != CompactSdpKind::Answer {
            return Err(SdpCodecError::UnexpectedKind {
                expected: CompactSdpKind::Answer,
                actual: kind,
            });
        }
        Ok(sdp)
    }
}
