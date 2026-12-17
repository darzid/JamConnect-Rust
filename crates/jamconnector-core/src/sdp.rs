//! Compact SDP data structures and CBOR + optional Deflate + Base45 encoding/decoding
//! supporting IPv4, IPv6, and browser `<uuid>.local` mDNS candidates.

use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr};

/// QR / text-blob prefix for a Host SDP Offer.
pub const OFFER_PREFIX: &str = "JC1:";
/// QR / text-blob prefix for a Guest SDP Answer.
pub const ANSWER_PREFIX: &str = "JA1:";
/// Maximum allowed QR payload length (characters) per Section 3.1 & Section 8.
pub const MAX_QR_PAYLOAD_CHARS: usize = 600;

const FLAG_UNCOMPRESSED: u8 = 0x00;
const FLAG_RAW_DEFLATE: u8 = 0x01;

/// SDP role / prefix selector for compact payload framing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactSdpKind {
    Offer,
    Answer,
}

impl CompactSdpKind {
    pub const fn prefix(self) -> &'static str {
        match self {
            Self::Offer => OFFER_PREFIX,
            Self::Answer => ANSWER_PREFIX,
        }
    }
}

/// Compact ICE candidate host address representation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CompactAddress {
    /// Raw 4-byte IPv4 address.
    V4([u8; 4]),
    /// Raw 16-byte IPv6 address.
    V6([u8; 16]),
    /// Raw 16-byte UUID for browser-obfuscated `<uuid>.local` mDNS host candidates.
    MdnsUuid([u8; 16]),
}

impl CompactAddress {
    /// Format this address into its SDP candidate host string (`192.168.1.5`, `::1`, or `<uuid>.local`).
    pub fn to_sdp_host(&self) -> String {
        match *self {
            Self::V4(octets) => Ipv4Addr::from(octets).to_string(),
            Self::V6(octets) => Ipv6Addr::from(octets).to_string(),
            Self::MdnsUuid(b) => format!(
                "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}.local",
                b[0],
                b[1],
                b[2],
                b[3],
                b[4],
                b[5],
                b[6],
                b[7],
                b[8],
                b[9],
                b[10],
                b[11],
                b[12],
                b[13],
                b[14],
                b[15]
            ),
        }
    }
}

/// Compact semantic representation of a DataChannel-only WebRTC SDP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactSdp {
    pub ufrag: String,
    pub pwd: String,
    #[serde(with = "serde_bytes")]
    pub fingerprint: [u8; 32],
    /// `0` = actpass, `1` = active, `2` = passive.
    pub setup: u8,
    pub candidates: Vec<CompactCandidate>,
}

/// Compact representation of a filtered UDP ICE candidate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactCandidate {
    pub address: CompactAddress,
    pub port: u16,
    pub priority: u32,
    /// `0` = host, `1` = srflx, `2` = relay.
    pub cand_type: u8,
}

/// Error returned when encoding or decoding compact SDP QR strings.
#[derive(Debug, PartialEq, Eq)]
pub enum SdpCodecError {
    InvalidPrefix,
    EmptyPayload,
    UnknownCompressionFlag(u8),
    Base45Decode(String),
    Compression(String),
    Cbor(String),
}

impl fmt::Display for SdpCodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPrefix => write!(f, "compact SDP must start with 'JC1:' or 'JA1:'"),
            Self::EmptyPayload => write!(f, "compact SDP payload is empty"),
            Self::UnknownCompressionFlag(flag) => {
                write!(f, "unknown compact SDP compression flag: 0x{flag:02x}")
            }
            Self::Base45Decode(msg) => write!(f, "Base45 decode error: {msg}"),
            Self::Compression(msg) => write!(f, "Deflate error: {msg}"),
            Self::Cbor(msg) => write!(f, "CBOR error: {msg}"),
        }
    }
}

impl std::error::Error for SdpCodecError {}

/// Encode a [`CompactSdp`] into a QR-ready Base45 string (`JC1:...` or `JA1:...`)
/// using CBOR + optional level-9 raw Deflate (applied only when smaller).
pub fn encode_compact_sdp(sdp: &CompactSdp, kind: CompactSdpKind) -> Result<String, SdpCodecError> {
    let mut cbor = Vec::new();
    ciborium::into_writer(sdp, &mut cbor).map_err(|e| SdpCodecError::Cbor(e.to_string()))?;

    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
    encoder
        .write_all(&cbor)
        .map_err(|e| SdpCodecError::Compression(e.to_string()))?;
    let deflated = encoder
        .finish()
        .map_err(|e| SdpCodecError::Compression(e.to_string()))?;

    let mut framed = Vec::with_capacity(1 + cbor.len().min(deflated.len()));
    if deflated.len() < cbor.len() {
        framed.push(FLAG_RAW_DEFLATE);
        framed.extend_from_slice(&deflated);
    } else {
        framed.push(FLAG_UNCOMPRESSED);
        framed.extend_from_slice(&cbor);
    }

    let mut out = String::from(kind.prefix());
    out.push_str(&base45::encode(&framed));
    Ok(out)
}

/// Decode a `JC1:...` or `JA1:...` QR string back into its kind and [`CompactSdp`].
pub fn decode_compact_sdp(encoded: &str) -> Result<(CompactSdpKind, CompactSdp), SdpCodecError> {
    let (kind, body) = if let Some(rest) = encoded.strip_prefix(OFFER_PREFIX) {
        (CompactSdpKind::Offer, rest)
    } else if let Some(rest) = encoded.strip_prefix(ANSWER_PREFIX) {
        (CompactSdpKind::Answer, rest)
    } else {
        return Err(SdpCodecError::InvalidPrefix);
    };

    let framed = base45::decode(body).map_err(|e| SdpCodecError::Base45Decode(e.to_string()))?;
    let (&flag, payload) = framed.split_first().ok_or(SdpCodecError::EmptyPayload)?;

    let cbor_bytes = match flag {
        FLAG_UNCOMPRESSED => payload.to_vec(),
        FLAG_RAW_DEFLATE => {
            let mut decoder = DeflateDecoder::new(payload);
            let mut inflated = Vec::new();
            decoder
                .read_to_end(&mut inflated)
                .map_err(|e| SdpCodecError::Compression(e.to_string()))?;
            inflated
        }
        other => return Err(SdpCodecError::UnknownCompressionFlag(other)),
    };

    let sdp: CompactSdp = ciborium::from_reader(cbor_bytes.as_slice())
        .map_err(|e| SdpCodecError::Cbor(e.to_string()))?;
    Ok((kind, sdp))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_address_formats_ipv4_ipv6_and_mdns_uuid() {
        assert_eq!(
            CompactAddress::V4([192, 168, 1, 42]).to_sdp_host(),
            "192.168.1.42"
        );
        assert_eq!(
            CompactAddress::V6([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]).to_sdp_host(),
            "::1"
        );

        let uuid_bytes = [
            0x55, 0x0e, 0x84, 0x00, 0xe2, 0x9b, 0x41, 0xd4, 0xa7, 0x16, 0x44, 0x66, 0x55, 0x44,
            0x00, 0x00,
        ];
        assert_eq!(
            CompactAddress::MdnsUuid(uuid_bytes).to_sdp_host(),
            "550e8400-e29b-41d4-a716-446655440000.local"
        );
    }

    #[test]
    fn compact_sdp_qr_round_trip_stays_under_600_chars() {
        let sdp = CompactSdp {
            ufrag: "abcd".to_string(),
            pwd: "0123456789abcdef01234567".to_string(),
            fingerprint: [0xAB; 32],
            setup: 0,
            candidates: vec![
                CompactCandidate {
                    address: CompactAddress::V4([192, 168, 1, 10]),
                    port: 51234,
                    priority: 2_122_260_223,
                    cand_type: 0,
                },
                CompactCandidate {
                    address: CompactAddress::MdnsUuid([0x11; 16]),
                    port: 51235,
                    priority: 2_122_194_687,
                    cand_type: 0,
                },
            ],
        };

        let offer = encode_compact_sdp(&sdp, CompactSdpKind::Offer).expect("encode offer");
        assert!(offer.starts_with(OFFER_PREFIX));
        assert!(
            offer.len() < MAX_QR_PAYLOAD_CHARS,
            "Expected QR payload < {MAX_QR_PAYLOAD_CHARS} chars, got {}",
            offer.len()
        );
        let (kind, decoded) = decode_compact_sdp(&offer).expect("decode offer");
        assert_eq!(kind, CompactSdpKind::Offer);
        assert_eq!(decoded, sdp);

        let answer = encode_compact_sdp(&sdp, CompactSdpKind::Answer).expect("encode answer");
        assert!(answer.starts_with(ANSWER_PREFIX));
        let (ans_kind, ans_decoded) = decode_compact_sdp(&answer).expect("decode answer");
        assert_eq!(ans_kind, CompactSdpKind::Answer);
        assert_eq!(ans_decoded, sdp);
    }

    #[test]
    fn decode_rejects_bad_prefix_and_unknown_flag() {
        assert_eq!(
            decode_compact_sdp("BAD:1234"),
            Err(SdpCodecError::InvalidPrefix)
        );
        let bad_flag = format!("{OFFER_PREFIX}{}", base45::encode([0x7F, 0x01]));
        assert_eq!(
            decode_compact_sdp(&bad_flag),
            Err(SdpCodecError::UnknownCompressionFlag(0x7F))
        );
    }
}
