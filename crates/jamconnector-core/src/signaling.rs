//! Pluggable signaling abstraction supporting Serverless QR/text-blob (`JC1:`/`JA1:`)
//! in Phases 1–2 and Rendezvous relays or LAN mDNS in later phases.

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
