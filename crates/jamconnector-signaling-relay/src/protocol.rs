//! Wire DTOs, session code generation, CSPRNG tokens, constant-time verification,
//! and payload validation shared by the relay server and client.

use jamconnector_core::{SdpCodecError, ServerlessQrSignaling, SignalingProvider};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::str::FromStr;
use subtle::ConstantTimeEq;

/// Unambiguous 30-character alphabet for 6-character human-typeable session codes
/// (omits `0/O`, `1/I/L`, and `U`).
pub const SESSION_CODE_ALPHABET: &[u8; 30] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";

/// Fixed character length for generated short session codes.
pub const SESSION_CODE_LEN: usize = 6;

/// CSPRNG byte length for session access tokens and host secrets (192 bits >= 128 bits).
pub const TOKEN_ENTROPY_BYTES: usize = 24;

/// Default ephemeral session TTL (60 seconds per Technical Specification Section 3).
pub const DEFAULT_TTL_SECS: u64 = 60;

/// Default maximum HTTP request body size in bytes (`<= 2048` bytes).
pub const DEFAULT_MAX_PAYLOAD_BYTES: usize = 2_048;

/// Default maximum active sessions held concurrently in relay memory.
pub const DEFAULT_MAX_SESSIONS: usize = 4_096;

/// Default maximum queued guest answers retained per session before draining.
pub const DEFAULT_MAX_ANSWERS_PER_SESSION: usize = 32;

/// Default upper bound for `?wait_ms=...` long-polling requests (25 seconds).
pub const DEFAULT_MAX_POLL_WAIT_MS: u64 = 25_000;

/// Request header carrying the session guest/access token.
pub const HEADER_TOKEN: &str = "X-JamConnect-Token";

/// Request header carrying the host-only secret for answer polling and session deletion.
pub const HEADER_HOST_SECRET: &str = "X-JamConnect-Host-Secret";

const BASE64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Errors returned by the JamConnect signaling relay server, client, or provider.
#[derive(Debug, PartialEq, Eq)]
pub enum RelayError {
    /// Underlying `jamconnector-core` compact SDP codec or prefix error.
    SdpCodec(SdpCodecError),
    /// Session code did not match the expected 6-character unambiguous format.
    InvalidSessionCode(String),
    /// Relay endpoint URL was malformed or used an unsupported scheme.
    InvalidEndpoint(String),
    /// Required session credentials (`code`, `token`, or `host_secret`) were missing.
    MissingCredentials(&'static str),
    /// Relay rejected the provided token or host secret (`401` / `403`).
    Unauthorized { status: u16, detail: String },
    /// Session was not found or expired (`404` / `410`).
    SessionNotFoundOrExpired { status: u16, detail: String },
    /// Request body exceeded the server's payload byte limit (`413`).
    PayloadTooLarge { status: u16, detail: String },
    /// Client exceeded the server's per-IP sliding-window rate limit (`429`).
    RateLimited {
        retry_after_secs: Option<u64>,
        detail: String,
    },
    /// Server rejected malformed JSON or invalid `JC1:` / `JA1:` payload (`400`).
    BadRequest { detail: String },
    /// Server capacity was temporarily exhausted (`503`).
    CapacityExceeded(String),
    /// Long-poll completed with no answer available yet.
    NoAnswerAvailable,
    /// Unexpected HTTP error status from the relay server.
    HttpStatus { status: u16, detail: String },
    /// Socket I/O, HTTP framing, timeout, or JSON serialization error.
    Transport(String),
    /// System CSPRNG or internal server failure.
    Internal(String),
}

impl fmt::Display for RelayError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SdpCodec(err) => write!(f, "SDP codec error: {err}"),
            Self::InvalidSessionCode(msg) => write!(f, "invalid relay session code: {msg}"),
            Self::InvalidEndpoint(msg) => write!(f, "invalid relay endpoint: {msg}"),
            Self::MissingCredentials(msg) => write!(f, "missing relay credentials: {msg}"),
            Self::Unauthorized { status, detail } => {
                write!(f, "relay authorization failed (HTTP {status}): {detail}")
            }
            Self::SessionNotFoundOrExpired { status, detail } => {
                write!(
                    f,
                    "relay session missing or expired (HTTP {status}): {detail}"
                )
            }
            Self::PayloadTooLarge { status, detail } => {
                write!(f, "relay payload too large (HTTP {status}): {detail}")
            }
            Self::RateLimited {
                retry_after_secs,
                detail,
            } => match retry_after_secs {
                Some(secs) => write!(f, "relay rate limited (retry after {secs}s): {detail}"),
                None => write!(f, "relay rate limited: {detail}"),
            },
            Self::BadRequest { detail } => write!(f, "relay rejected request (HTTP 400): {detail}"),
            Self::CapacityExceeded(detail) => write!(f, "relay capacity exceeded: {detail}"),
            Self::NoAnswerAvailable => write!(f, "no guest answer available within poll window"),
            Self::HttpStatus { status, detail } => {
                write!(f, "unexpected relay HTTP status {status}: {detail}")
            }
            Self::Transport(msg) => write!(f, "relay transport error: {msg}"),
            Self::Internal(msg) => write!(f, "relay internal error: {msg}"),
        }
    }
}

impl std::error::Error for RelayError {}

impl From<SdpCodecError> for RelayError {
    fn from(err: SdpCodecError) -> Self {
        Self::SdpCodec(err)
    }
}

/// Strongly typed 6-character unambiguous human-typeable relay session code.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RelaySessionCode(String);

impl RelaySessionCode {
    /// Parse and normalize a 6-character session code (trimmed and ASCII-uppercased),
    /// ensuring every character belongs to [`SESSION_CODE_ALPHABET`].
    pub fn parse(raw: &str) -> Result<Self, RelayError> {
        let normalized = raw.trim().to_ascii_uppercase();
        if normalized.len() != SESSION_CODE_LEN {
            return Err(RelayError::InvalidSessionCode(format!(
                "expected {SESSION_CODE_LEN} characters, got {}",
                normalized.len()
            )));
        }
        if !normalized
            .as_bytes()
            .iter()
            .all(|b| SESSION_CODE_ALPHABET.contains(b))
        {
            return Err(RelayError::InvalidSessionCode(format!(
                "code '{normalized}' contains characters outside unambiguous alphabet"
            )));
        }
        Ok(Self(normalized))
    }

    /// Return the canonical uppercase 6-character code slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Consume the wrapper and return the owned string.
    pub fn into_inner(self) -> String {
        self.0
    }
}

impl fmt::Display for RelaySessionCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for RelaySessionCode {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl FromStr for RelaySessionCode {
    type Err = RelayError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl TryFrom<&str> for RelaySessionCode {
    type Error = RelayError;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

/// Generate a random 6-character [`RelaySessionCode`] using OS CSPRNG bytes
/// with unbiased rejection sampling (`< 240`, an exact multiple of 30).
pub fn generate_session_code() -> Result<RelaySessionCode, RelayError> {
    let mut out = Vec::with_capacity(SESSION_CODE_LEN);
    let mut buf = [0u8; 16];
    let alphabet_len = SESSION_CODE_ALPHABET.len();
    let limit = (256 - (256 % alphabet_len)) as u8;
    // 256 / 30 = 8, 8 * 30 = 240 -> bytes in 0..240 map uniformly mod 30.
    debug_assert_eq!(limit, 240);

    while out.len() < SESSION_CODE_LEN {
        getrandom::fill(&mut buf)
            .map_err(|e| RelayError::Internal(format!("CSPRNG error: {e}")))?;
        for &byte in &buf {
            if byte < limit {
                let idx = (byte as usize) % SESSION_CODE_ALPHABET.len();
                out.push(SESSION_CODE_ALPHABET[idx]);
                if out.len() == SESSION_CODE_LEN {
                    break;
                }
            }
        }
    }

    let code = String::from_utf8(out)
        .map_err(|e| RelayError::Internal(format!("generated non-UTF8 session code: {e}")))?;
    Ok(RelaySessionCode(code))
}

/// Generate a high-entropy (192-bit) URL-safe base64 token or host secret.
pub fn generate_secret_token() -> Result<String, RelayError> {
    let mut raw = [0u8; TOKEN_ENTROPY_BYTES];
    getrandom::fill(&mut raw).map_err(|e| RelayError::Internal(format!("CSPRNG error: {e}")))?;
    Ok(encode_base64url_unpadded(&raw))
}

/// Constant-time comparison of two secret strings using [`subtle::ConstantTimeEq`].
pub fn constant_time_eq(expected: &str, provided: &str) -> bool {
    let expected_bytes = expected.as_bytes();
    let provided_bytes = provided.as_bytes();
    if expected_bytes.len() != provided_bytes.len() {
        let _ = expected_bytes.ct_eq(expected_bytes);
        return false;
    }
    bool::from(expected_bytes.ct_eq(provided_bytes))
}

/// Validate a compact `JC1:...` Offer string using [`ServerlessQrSignaling`]
/// and return the trimmed canonical payload without keeping raw SDP text.
pub fn validate_compact_invite(invite: &str) -> Result<String, RelayError> {
    let trimmed = invite.trim().to_string();
    let _decoded_sdp = ServerlessQrSignaling.decode_invite(&trimmed)?;
    Ok(trimmed)
}

/// Validate a compact `JA1:...` Answer string using [`ServerlessQrSignaling`]
/// and return the trimmed canonical payload without keeping raw SDP text.
pub fn validate_compact_answer(answer: &str) -> Result<String, RelayError> {
    let trimmed = answer.trim().to_string();
    let _decoded_sdp = ServerlessQrSignaling.decode_answer(&trimmed)?;
    Ok(trimmed)
}

fn encode_base64url_unpadded(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 4).div_ceil(3));
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };

        out.push(BASE64URL_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(BASE64URL_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64URL_ALPHABET[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(BASE64URL_ALPHABET[(b2 & 0x3F) as usize] as char);
        }
    }
    out
}

/// Request payload for `POST /v1/sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateSessionRequest {
    pub invite: String,
}

/// Response payload for `POST /v1/sessions` (`201 Created`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateSessionResponse {
    pub code: String,
    pub token: String,
    pub host_secret: String,
    pub expires_in_secs: u64,
}

/// Response payload for `GET /v1/sessions/{code}` (`200 OK`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GetSessionResponse {
    pub invite: String,
}

/// Request payload for `POST /v1/sessions/{code}/answers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmitAnswerRequest {
    pub answer: String,
}

/// Response payload for `POST /v1/sessions/{code}/answers` (`202 Accepted`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmitAnswerResponse {
    pub status: String,
}

/// Response payload for `GET /v1/sessions/{code}/answers` (`200 OK`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollAnswersResponse {
    pub answers: Vec<String>,
}

/// Response payload for `DELETE /v1/sessions/{code}` (`200 OK`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteSessionResponse {
    pub deleted: bool,
}

/// Response payload for `GET /healthz` (`200 OK`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub active_sessions: usize,
}

/// Structured JSON error body returned by the relay server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ErrorResponse {
    pub error: String,
    pub code: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_codes_and_tokens_meet_alphabet_and_entropy_requirements() {
        for _ in 0..32 {
            let code = generate_session_code().expect("generate code");
            assert_eq!(code.as_str().len(), SESSION_CODE_LEN);
            assert!(
                code.as_str()
                    .bytes()
                    .all(|b| SESSION_CODE_ALPHABET.contains(&b))
            );
            assert!(!code.as_str().contains(['0', 'O', '1', 'I', 'L', 'U']));
            assert_eq!(
                RelaySessionCode::parse(&code.as_str().to_lowercase()),
                Ok(code)
            );
        }

        let t1 = generate_secret_token().expect("token 1");
        let t2 = generate_secret_token().expect("token 2");
        assert_eq!(t1.len(), 32); // 24 bytes * 4 / 3 = 32 base64url chars (192 bits)
        assert_ne!(t1, t2);
        assert!(constant_time_eq(&t1, &t1));
        assert!(!constant_time_eq(&t1, &t2));
        assert!(!constant_time_eq(&t1, "short"));
    }

    #[test]
    fn session_code_parser_rejects_ambiguous_or_wrong_length_codes() {
        assert!(RelaySessionCode::parse(" ab29jk ").is_ok());
        assert!(RelaySessionCode::parse("ABC0EF").is_err());
        assert!(RelaySessionCode::parse("ABCOEF").is_err());
        assert!(RelaySessionCode::parse("ABC1EF").is_err());
        assert!(RelaySessionCode::parse("ABCIEF").is_err());
        assert!(RelaySessionCode::parse("ABCLEF").is_err());
        assert!(RelaySessionCode::parse("ABCDE").is_err());
        assert!(RelaySessionCode::parse("ABCDEFG").is_err());
    }
}
