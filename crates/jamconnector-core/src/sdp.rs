//! Semantic WebRTC DataChannel SDP parser, reconstructor, and QR framing
//! (CBOR + optional raw Deflate + Base45 with `JC1:` / `JA1:` prefixes).
//!
//! Supports IPv4, IPv6, and browser-obfuscated `<uuid>.local` mDNS candidates
//! while keeping encoded QR payloads well under 600 characters.

use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::fmt;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr};

/// QR / text-blob prefix for a Host SDP Offer.
pub const OFFER_PREFIX: &str = "JC1:";
/// QR / text-blob prefix for a Guest SDP Answer.
pub const ANSWER_PREFIX: &str = "JA1:";
/// Maximum allowed QR payload length (characters) per Section 3.1 & Section 8.
pub const MAX_QR_PAYLOAD_CHARS: usize = 600;
/// Maximum number of UDP ICE candidates retained in a [`CompactSdp`].
pub const MAX_COMPACT_CANDIDATES: usize = 6;

/// Maximum permitted inflated CBOR size (bytes) to protect against Deflate zip-bombs.
const MAX_INFLATED_CBOR_BYTES: usize = 4_096;
/// RFC 8445 upper bound on ICE `ufrag` / `pwd` length.
const MAX_ICE_CRED_LEN: usize = 256;

const FLAG_UNCOMPRESSED: u8 = 0x00;
const FLAG_RAW_DEFLATE: u8 = 0x01;

const SETUP_ACTPASS: u8 = 0;
const SETUP_ACTIVE: u8 = 1;
const SETUP_PASSIVE: u8 = 2;

const CAND_TYPE_HOST: u8 = 0;
const CAND_TYPE_SRFLX: u8 = 1;
const CAND_TYPE_RELAY: u8 = 2;

/// SDP role / prefix selector for compact payload framing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactSdpKind {
    Offer,
    Answer,
}

impl CompactSdpKind {
    /// Returns `"JC1:"` for an Offer or `"JA1:"` for an Answer.
    pub const fn prefix(self) -> &'static str {
        match self {
            Self::Offer => OFFER_PREFIX,
            Self::Answer => ANSWER_PREFIX,
        }
    }
}

/// Compact ICE candidate host address representation.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum CompactAddress {
    /// Raw 4-byte IPv4 address.
    V4([u8; 4]),
    /// Raw 16-byte IPv6 address.
    V6([u8; 16]),
    /// Raw 16-byte UUID for browser-obfuscated `<uuid>.local` mDNS host candidates.
    MdnsUuid([u8; 16]),
}

impl CompactAddress {
    /// Parse an SDP candidate host field into a [`CompactAddress`], filtering out
    /// unroutable addresses (unspecified, IPv4 `169.254.x.x` link-local, IPv6 `fe80::/10`
    /// link-local, RFC 4193 undefined `fc00::/8`, and non-UUID hostnames).
    pub fn parse_sdp_host(host: &str) -> Option<Self> {
        if let Ok(v4) = host.parse::<Ipv4Addr>() {
            if v4.is_link_local() || v4.is_unspecified() {
                return None;
            }
            return Some(Self::V4(v4.octets()));
        }

        if let Ok(v6) = host.parse::<Ipv6Addr>() {
            if v6.is_unspecified() || is_ipv6_link_local(v6) || is_ipv6_undefined_ula(v6) {
                return None;
            }
            return Some(Self::V6(v6.octets()));
        }

        parse_mdns_uuid_host(host).map(Self::MdnsUuid)
    }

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

    const fn is_ipv6(&self) -> bool {
        matches!(self, Self::V6(_))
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

impl CompactSdp {
    /// Produce a concise, human-readable summary of the ICE candidate classes included in this
    /// compact SDP (e.g., `"1 LAN host, 1 srflx, 1 IPv6"` or `"no ICE candidates"`).
    pub fn candidate_summary(&self) -> String {
        if self.candidates.is_empty() {
            return "no ICE candidates".to_string();
        }
        let mut lan_host = 0usize;
        let mut mdns_host = 0usize;
        let mut srflx = 0usize;
        let mut ipv6_host = 0usize;
        let mut relay = 0usize;

        for cand in &self.candidates {
            match (&cand.address, cand.cand_type) {
                (CompactAddress::V4(_), CAND_TYPE_HOST) => lan_host += 1,
                (CompactAddress::MdnsUuid(_), CAND_TYPE_HOST) => mdns_host += 1,
                (CompactAddress::V6(_), CAND_TYPE_HOST) => ipv6_host += 1,
                (_, CAND_TYPE_SRFLX) => srflx += 1,
                (_, CAND_TYPE_RELAY) => relay += 1,
                _ => {}
            }
        }

        let mut parts = Vec::new();
        if lan_host > 0 {
            parts.push(format!("{lan_host} LAN host"));
        }
        if mdns_host > 0 {
            parts.push(format!("{mdns_host} mDNS host"));
        }
        if srflx > 0 {
            parts.push(format!("{srflx} srflx"));
        }
        if ipv6_host > 0 {
            parts.push(format!("{ipv6_host} IPv6"));
        }
        if relay > 0 {
            parts.push(format!("{relay} relay"));
        }
        if parts.is_empty() {
            format!("{} candidate(s)", self.candidates.len())
        } else {
            parts.join(", ")
        }
    }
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

/// Error returned while parsing, reconstructing, encoding, or decoding compact SDPs.
#[derive(Debug, PartialEq, Eq)]
pub enum SdpCodecError {
    InvalidPrefix,
    UnexpectedKind {
        expected: CompactSdpKind,
        actual: CompactSdpKind,
    },
    EmptyPayload,
    PayloadTooLarge {
        max_bytes: usize,
    },
    UnknownCompressionFlag(u8),
    Base45Decode(String),
    Compression(String),
    Cbor(String),
    MissingField(&'static str),
    InvalidField {
        field: &'static str,
        detail: String,
    },
}

impl fmt::Display for SdpCodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPrefix => write!(f, "compact SDP must start with 'JC1:' or 'JA1:'"),
            Self::UnexpectedKind { expected, actual } => {
                write!(
                    f,
                    "unexpected compact SDP kind: expected {expected:?}, got {actual:?}"
                )
            }
            Self::EmptyPayload => write!(f, "compact SDP payload is empty"),
            Self::PayloadTooLarge { max_bytes } => {
                write!(
                    f,
                    "compact SDP payload exceeded {max_bytes} byte safety cap"
                )
            }
            Self::UnknownCompressionFlag(flag) => {
                write!(f, "unknown compact SDP compression flag: 0x{flag:02x}")
            }
            Self::Base45Decode(msg) => write!(f, "Base45 decode error: {msg}"),
            Self::Compression(msg) => write!(f, "Deflate error: {msg}"),
            Self::Cbor(msg) => write!(f, "CBOR error: {msg}"),
            Self::MissingField(field) => write!(f, "missing required SDP field: {field}"),
            Self::InvalidField { field, detail } => {
                write!(f, "invalid SDP field '{field}': {detail}")
            }
        }
    }
}

impl std::error::Error for SdpCodecError {}

/// Semantically extract the minimal DataChannel WebRTC fields and filtered UDP ICE
/// candidates from a raw RFC 8866 SDP string.
pub fn sdp_to_compact(raw_sdp: &str) -> Result<CompactSdp, SdpCodecError> {
    let mut session_ufrag: Option<String> = None;
    let mut session_pwd: Option<String> = None;
    let mut session_fingerprint: Option<[u8; 32]> = None;
    let mut session_setup: Option<u8> = None;

    let mut app_ufrag: Option<String> = None;
    let mut app_pwd: Option<String> = None;
    let mut app_fingerprint: Option<[u8; 32]> = None;
    let mut app_setup: Option<u8> = None;

    let mut in_media_section = false;
    let mut in_application_section = false;
    let mut has_application_section = false;
    let mut raw_candidates: Vec<CompactCandidate> = Vec::new();

    for raw_line in raw_sdp.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }

        if let Some(media) = line.strip_prefix("m=") {
            in_media_section = true;
            in_application_section = media.starts_with("application ");
            if in_application_section {
                has_application_section = true;
            }
            continue;
        }

        // Ignore attributes belonging to non-application media sections (e.g., audio/video).
        if in_media_section && !in_application_section {
            continue;
        }

        let Some(attr) = line.strip_prefix("a=") else {
            continue;
        };

        if let Some(val) = attr.strip_prefix("ice-ufrag:") {
            let trimmed = val.trim();
            validate_ice_cred("ice-ufrag", trimmed)?;
            if in_application_section {
                app_ufrag = Some(trimmed.to_string());
            } else {
                session_ufrag = Some(trimmed.to_string());
            }
        } else if let Some(val) = attr.strip_prefix("ice-pwd:") {
            let trimmed = val.trim();
            validate_ice_cred("ice-pwd", trimmed)?;
            if in_application_section {
                app_pwd = Some(trimmed.to_string());
            } else {
                session_pwd = Some(trimmed.to_string());
            }
        } else if let Some(val) = attr.strip_prefix("fingerprint:") {
            let fp = parse_sha256_fingerprint(val.trim())?;
            if in_application_section {
                app_fingerprint = Some(fp);
            } else {
                session_fingerprint = Some(fp);
            }
        } else if let Some(val) = attr.strip_prefix("setup:") {
            let setup = parse_setup(val.trim())?;
            if in_application_section {
                app_setup = Some(setup);
            } else {
                session_setup = Some(setup);
            }
        } else if let Some(val) = attr.strip_prefix("candidate:")
            && let Some(cand) = parse_candidate_line(val.trim())
        {
            raw_candidates.push(cand);
        }
    }

    if in_media_section && !has_application_section {
        return Err(SdpCodecError::MissingField("m=application"));
    }

    let ufrag = app_ufrag
        .or(session_ufrag)
        .ok_or(SdpCodecError::MissingField("a=ice-ufrag"))?;
    let pwd = app_pwd
        .or(session_pwd)
        .ok_or(SdpCodecError::MissingField("a=ice-pwd"))?;
    let fingerprint = app_fingerprint
        .or(session_fingerprint)
        .ok_or(SdpCodecError::MissingField("a=fingerprint:sha-256"))?;
    let setup = app_setup
        .or(session_setup)
        .ok_or(SdpCodecError::MissingField("a=setup"))?;

    let candidates = filter_and_prioritize_candidates(raw_candidates);

    let compact = CompactSdp {
        ufrag,
        pwd,
        fingerprint,
        setup,
        candidates,
    };
    validate_compact_sdp(&compact)?;
    Ok(compact)
}

/// Reconstruct a standards-compliant RFC 8866 DataChannel WebRTC SDP from a [`CompactSdp`].
///
/// The reconstructed SDP uses CRLF (`\r\n`) line endings, includes `BUNDLE 0`, `mid:0`,
/// `sctp-port:5000`, `max-message-size:262144`, `a=end-of-candidates`, and placeholder
/// `raddr 0.0.0.0 rport 0` (`::` for IPv6) on `srflx`/`relay` candidates for full
/// Chrome, Firefox, Safari, and `webrtc-rs` compatibility.
pub fn compact_to_sdp(compact: &CompactSdp) -> Result<String, SdpCodecError> {
    validate_compact_sdp(compact)?;

    let setup_str = match compact.setup {
        SETUP_ACTPASS => "actpass",
        SETUP_ACTIVE => "active",
        SETUP_PASSIVE => "passive",
        other => {
            return Err(SdpCodecError::InvalidField {
                field: "setup",
                detail: format!("unknown setup code {other}"),
            });
        }
    };

    let fingerprint_str = format_sha256_fingerprint(&compact.fingerprint);

    let mut out = String::with_capacity(512 + compact.candidates.len() * 80);
    out.push_str("v=0\r\n");
    out.push_str("o=- 0 2 IN IP4 127.0.0.1\r\n");
    out.push_str("s=-\r\n");
    out.push_str("t=0 0\r\n");
    out.push_str("a=group:BUNDLE 0\r\n");
    out.push_str("a=extmap-allow-mixed\r\n");
    out.push_str("a=msid-semantic: WMS\r\n");
    out.push_str("m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n");
    out.push_str("c=IN IP4 0.0.0.0\r\n");
    out.push_str("a=ice-ufrag:");
    out.push_str(&compact.ufrag);
    out.push_str("\r\n");
    out.push_str("a=ice-pwd:");
    out.push_str(&compact.pwd);
    out.push_str("\r\n");
    out.push_str("a=ice-options:trickle\r\n");
    out.push_str("a=fingerprint:sha-256 ");
    out.push_str(&fingerprint_str);
    out.push_str("\r\n");
    out.push_str("a=setup:");
    out.push_str(setup_str);
    out.push_str("\r\n");
    out.push_str("a=mid:0\r\n");
    out.push_str("a=sctp-port:5000\r\n");
    out.push_str("a=max-message-size:262144\r\n");

    for (idx, cand) in compact.candidates.iter().enumerate() {
        let typ = match cand.cand_type {
            CAND_TYPE_HOST => "host",
            CAND_TYPE_SRFLX => "srflx",
            CAND_TYPE_RELAY => "relay",
            other => {
                return Err(SdpCodecError::InvalidField {
                    field: "cand_type",
                    detail: format!("unknown candidate type code {other}"),
                });
            }
        };

        let host = cand.address.to_sdp_host();
        let foundation = idx + 1;
        out.push_str(&format!(
            "a=candidate:{foundation} 1 udp {} {host} {} typ {typ}",
            cand.priority, cand.port
        ));

        // RFC 8839 requires `raddr` and `rport` for non-host candidates (`srflx` / `relay`).
        if cand.cand_type != CAND_TYPE_HOST {
            let raddr = if cand.address.is_ipv6() {
                "::"
            } else {
                "0.0.0.0"
            };
            out.push_str(&format!(" raddr {raddr} rport 0"));
        }
        out.push_str("\r\n");
    }

    out.push_str("a=end-of-candidates\r\n");
    Ok(out)
}

/// Encode a [`CompactSdp`] into a QR-ready Base45 string (`JC1:...` or `JA1:...`)
/// using CBOR + optional level-9 raw Deflate (applied only when smaller).
pub fn encode_compact_sdp(sdp: &CompactSdp, kind: CompactSdpKind) -> Result<String, SdpCodecError> {
    validate_compact_sdp(sdp)?;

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

/// Decode a `JC1:...` or `JA1:...` QR string (ignoring surrounding whitespace) back into
/// its kind and validated [`CompactSdp`].
pub fn decode_compact_sdp(encoded: &str) -> Result<(CompactSdpKind, CompactSdp), SdpCodecError> {
    let trimmed = encoded.trim();
    let (kind, body) = if let Some(rest) = trimmed.strip_prefix(OFFER_PREFIX) {
        (CompactSdpKind::Offer, rest)
    } else if let Some(rest) = trimmed.strip_prefix(ANSWER_PREFIX) {
        (CompactSdpKind::Answer, rest)
    } else {
        return Err(SdpCodecError::InvalidPrefix);
    };

    let framed = base45::decode(body).map_err(|e| SdpCodecError::Base45Decode(e.to_string()))?;
    let (&flag, payload) = framed.split_first().ok_or(SdpCodecError::EmptyPayload)?;

    let cbor_bytes = match flag {
        FLAG_UNCOMPRESSED => {
            if payload.len() > MAX_INFLATED_CBOR_BYTES {
                return Err(SdpCodecError::PayloadTooLarge {
                    max_bytes: MAX_INFLATED_CBOR_BYTES,
                });
            }
            payload.to_vec()
        }
        FLAG_RAW_DEFLATE => {
            let decoder = DeflateDecoder::new(payload);
            let mut inflated = Vec::new();
            decoder
                .take((MAX_INFLATED_CBOR_BYTES + 1) as u64)
                .read_to_end(&mut inflated)
                .map_err(|e| SdpCodecError::Compression(e.to_string()))?;
            if inflated.len() > MAX_INFLATED_CBOR_BYTES {
                return Err(SdpCodecError::PayloadTooLarge {
                    max_bytes: MAX_INFLATED_CBOR_BYTES,
                });
            }
            inflated
        }
        other => return Err(SdpCodecError::UnknownCompressionFlag(other)),
    };

    let sdp: CompactSdp = ciborium::from_reader(cbor_bytes.as_slice())
        .map_err(|e| SdpCodecError::Cbor(e.to_string()))?;
    validate_compact_sdp(&sdp)?;
    Ok((kind, sdp))
}

/// Convenience helper: parse raw SDP and encode directly to a QR-ready `JC1:`/`JA1:` string.
pub fn compress_sdp_to_qr(raw_sdp: &str, kind: CompactSdpKind) -> Result<String, SdpCodecError> {
    let compact = sdp_to_compact(raw_sdp)?;
    encode_compact_sdp(&compact, kind)
}

/// Convenience helper: decode a `JC1:`/`JA1:` string and reconstruct a full RFC 8866 SDP.
pub fn decompress_qr_to_sdp(encoded: &str) -> Result<(CompactSdpKind, String), SdpCodecError> {
    let (kind, compact) = decode_compact_sdp(encoded)?;
    let sdp = compact_to_sdp(&compact)?;
    Ok((kind, sdp))
}

fn validate_compact_sdp(sdp: &CompactSdp) -> Result<(), SdpCodecError> {
    validate_ice_cred("ice-ufrag", &sdp.ufrag)?;
    validate_ice_cred("ice-pwd", &sdp.pwd)?;

    if sdp.setup > SETUP_PASSIVE {
        return Err(SdpCodecError::InvalidField {
            field: "setup",
            detail: format!("expected 0..=2, got {}", sdp.setup),
        });
    }

    if sdp.candidates.len() > MAX_COMPACT_CANDIDATES {
        return Err(SdpCodecError::InvalidField {
            field: "candidates",
            detail: format!(
                "expected at most {MAX_COMPACT_CANDIDATES} candidates, got {}",
                sdp.candidates.len()
            ),
        });
    }

    for cand in &sdp.candidates {
        if cand.port == 0 {
            return Err(SdpCodecError::InvalidField {
                field: "port",
                detail: "candidate port must be non-zero".to_string(),
            });
        }
        if cand.cand_type > CAND_TYPE_RELAY {
            return Err(SdpCodecError::InvalidField {
                field: "cand_type",
                detail: format!("expected 0..=2, got {}", cand.cand_type),
            });
        }
    }

    Ok(())
}

fn validate_ice_cred(field: &'static str, value: &str) -> Result<(), SdpCodecError> {
    if value.is_empty() || value.len() > MAX_ICE_CRED_LEN {
        return Err(SdpCodecError::InvalidField {
            field,
            detail: format!("length must be 1..={MAX_ICE_CRED_LEN}, got {}", value.len()),
        });
    }
    if value
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return Err(SdpCodecError::InvalidField {
            field,
            detail: "must not contain whitespace or control characters".to_string(),
        });
    }
    Ok(())
}

fn parse_setup(value: &str) -> Result<u8, SdpCodecError> {
    if value.eq_ignore_ascii_case("actpass") {
        Ok(SETUP_ACTPASS)
    } else if value.eq_ignore_ascii_case("active") {
        Ok(SETUP_ACTIVE)
    } else if value.eq_ignore_ascii_case("passive") {
        Ok(SETUP_PASSIVE)
    } else {
        Err(SdpCodecError::InvalidField {
            field: "setup",
            detail: format!("unsupported setup value '{value}'"),
        })
    }
}

fn parse_sha256_fingerprint(value: &str) -> Result<[u8; 32], SdpCodecError> {
    let mut parts = value.split_whitespace();
    let algo = parts.next().ok_or_else(|| SdpCodecError::InvalidField {
        field: "fingerprint",
        detail: "missing hash algorithm".to_string(),
    })?;
    if !algo.eq_ignore_ascii_case("sha-256") {
        return Err(SdpCodecError::InvalidField {
            field: "fingerprint",
            detail: format!("only sha-256 is supported, got '{algo}'"),
        });
    }
    let hex_str = parts.next().ok_or_else(|| SdpCodecError::InvalidField {
        field: "fingerprint",
        detail: "missing hex digest".to_string(),
    })?;

    let mut out = [0u8; 32];
    let mut count = 0usize;
    for byte_hex in hex_str.split(':') {
        if count >= 32 || byte_hex.len() != 2 {
            return Err(SdpCodecError::InvalidField {
                field: "fingerprint",
                detail: "expected 32 colon-separated hex bytes".to_string(),
            });
        }
        out[count] = u8::from_str_radix(byte_hex, 16).map_err(|_| SdpCodecError::InvalidField {
            field: "fingerprint",
            detail: format!("invalid hex byte '{byte_hex}'"),
        })?;
        count += 1;
    }

    if count != 32 {
        return Err(SdpCodecError::InvalidField {
            field: "fingerprint",
            detail: format!("expected 32 bytes, got {count}"),
        });
    }

    Ok(out)
}

fn format_sha256_fingerprint(bytes: &[u8; 32]) -> String {
    let mut out = String::with_capacity(32 * 3 - 1);
    for (i, byte) in bytes.iter().enumerate() {
        if i > 0 {
            out.push(':');
        }
        out.push_str(&format!("{byte:02X}"));
    }
    out
}

fn parse_candidate_line(value: &str) -> Option<CompactCandidate> {
    // RFC 8839: <foundation> <component-id> <transport> <priority> <address> <port> typ <type> [...]
    let mut tokens = value.split_whitespace();
    let _foundation = tokens.next()?;
    let component_id: u16 = tokens.next()?.parse().ok()?;
    if component_id != 1 {
        return None;
    }

    let transport = tokens.next()?;
    if !transport.eq_ignore_ascii_case("udp") {
        return None;
    }

    let priority: u32 = tokens.next()?.parse().ok()?;
    let host_str = tokens.next()?;
    let port: u16 = tokens.next()?.parse().ok()?;
    if port == 0 {
        return None;
    }

    let typ_keyword = tokens.next()?;
    if !typ_keyword.eq_ignore_ascii_case("typ") {
        return None;
    }

    let cand_type_str = tokens.next()?;
    let cand_type = if cand_type_str.eq_ignore_ascii_case("host") {
        CAND_TYPE_HOST
    } else if cand_type_str.eq_ignore_ascii_case("srflx") {
        CAND_TYPE_SRFLX
    } else if cand_type_str.eq_ignore_ascii_case("relay") {
        CAND_TYPE_RELAY
    } else {
        return None;
    };

    let address = CompactAddress::parse_sdp_host(host_str)?;

    Some(CompactCandidate {
        address,
        port,
        priority,
        cand_type,
    })
}

fn filter_and_prioritize_candidates(candidates: Vec<CompactCandidate>) -> Vec<CompactCandidate> {
    // Deduplicate by (address, port, cand_type), retaining the highest priority entry.
    let mut deduped: Vec<CompactCandidate> = Vec::with_capacity(candidates.len());
    for cand in candidates {
        if let Some(existing) = deduped.iter_mut().find(|e| {
            e.address == cand.address && e.port == cand.port && e.cand_type == cand.cand_type
        }) {
            if cand.priority > existing.priority {
                existing.priority = cand.priority;
            }
        } else {
            deduped.push(cand);
        }
    }

    deduped.sort_by_key(|c| (candidate_rank_tier(c), Reverse(c.priority)));
    if deduped.len() <= MAX_COMPACT_CANDIDATES {
        return deduped;
    }

    // Reserve at least one best candidate per high-value connectivity class so multi-NIC
    // virtual adapters (WSL/Docker/VPN/mDNS) cannot evict `srflx`, global IPv6, or `relay`.
    let mut selected_indices: Vec<usize> = Vec::with_capacity(MAX_COMPACT_CANDIDATES);
    let mut reserve_first = |predicate: &dyn Fn(&CompactCandidate) -> bool| {
        if selected_indices.len() >= MAX_COMPACT_CANDIDATES {
            return;
        }
        if let Some(idx) = deduped
            .iter()
            .enumerate()
            .find(|(idx, c)| !selected_indices.contains(idx) && predicate(c))
            .map(|(idx, _)| idx)
        {
            selected_indices.push(idx);
        }
    };

    // 1. Best local IPv4 or mDNS host candidate
    reserve_first(&|c| matches!(candidate_rank_tier(c), 0..=2));
    // 2. Best STUN server-reflexive candidate (IPv4 preferred over IPv6 due to sort order)
    reserve_first(&|c| c.cand_type == CAND_TYPE_SRFLX);
    // 3. Best globally routable IPv6 host candidate
    reserve_first(&|c| candidate_rank_tier(c) == 4);
    // 4. Best TURN relay candidate
    reserve_first(&|c| c.cand_type == CAND_TYPE_RELAY);

    // Fill remaining slots strictly in canonical priority order.
    for idx in 0..deduped.len() {
        if selected_indices.len() >= MAX_COMPACT_CANDIDATES {
            break;
        }
        if !selected_indices.contains(&idx) {
            selected_indices.push(idx);
        }
    }

    selected_indices.sort_unstable();
    selected_indices
        .into_iter()
        .map(|idx| deduped[idx].clone())
        .collect()
}

fn candidate_rank_tier(c: &CompactCandidate) -> u8 {
    match (&c.address, c.cand_type) {
        (CompactAddress::V4(octets), CAND_TYPE_HOST) => {
            let ip = Ipv4Addr::from(*octets);
            if ip.is_loopback() {
                8
            } else if ip.is_private() {
                0
            } else {
                1
            }
        }
        (CompactAddress::MdnsUuid(_), CAND_TYPE_HOST) => 2,
        (CompactAddress::V4(_), CAND_TYPE_SRFLX) => 3,
        (CompactAddress::V6(octets), CAND_TYPE_HOST) => {
            let ip = Ipv6Addr::from(*octets);
            if ip.is_loopback() {
                8
            } else if is_ipv6_local_ula(ip) {
                // Demote private `fd00::/8` ULA below global IPv6 and `relay`.
                7
            } else {
                4
            }
        }
        (CompactAddress::V6(_), CAND_TYPE_SRFLX) => 5,
        (CompactAddress::MdnsUuid(_), CAND_TYPE_SRFLX) => 5,
        (_, CAND_TYPE_RELAY) => 6,
        _ => 9,
    }
}

const fn is_ipv6_link_local(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xffc0) == 0xfe80
}

/// RFC 4193 §3.1 leaves `fc00::/8` (L=0) undefined; mobile OSes (e.g., Android internal
/// interfaces) emit unroutable `fc00:` addresses that waste candidate slots and can stall ICE.
const fn is_ipv6_undefined_ula(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xff00) == 0xfc00
}

/// RFC 4193 §3.1 locally assigned Unique Local Addresses (`fd00::/8`, L=1).
const fn is_ipv6_local_ula(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xff00) == 0xfd00
}

/// Parse `<8>-<4>-<4>-<4>-<12>.local` (case-insensitive) into 16 raw UUID bytes.
fn parse_mdns_uuid_host(host: &str) -> Option<[u8; 16]> {
    let suffix_len = ".local".len();
    if host.len() <= suffix_len {
        return None;
    }
    let (uuid_part, suffix) = host.split_at(host.len() - suffix_len);
    if !suffix.eq_ignore_ascii_case(".local") {
        return None;
    }

    let b = uuid_part.as_bytes();
    if b.len() != 36 || b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
        return None;
    }

    let mut out = [0u8; 16];
    let mut out_idx = 0usize;
    let mut i = 0usize;
    while i < 36 {
        if i == 8 || i == 13 || i == 18 || i == 23 {
            i += 1;
            continue;
        }
        let hi = hex_nibble(b[i])?;
        let lo = hex_nibble(b[i + 1])?;
        out[out_idx] = (hi << 4) | lo;
        out_idx += 1;
        i += 2;
    }
    Some(out)
}

const fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}
