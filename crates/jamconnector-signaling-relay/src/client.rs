//! Minimal async Tokio HTTP/1.1 client for the JamConnect Rendezvous signaling relay.

use crate::protocol::{
    CreateSessionRequest, CreateSessionResponse, ErrorResponse, GetSessionResponse,
    HEADER_HOST_SECRET, HEADER_TOKEN, HealthResponse, PollAnswersResponse, RelayError,
    RelaySessionCode, SubmitAnswerRequest,
};
use jamconnector_core::{ServerlessQrSignaling, SignalingProvider};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const MAX_RESPONSE_BYTES: usize = 65_536;

/// Client configuration for [`RelaySignalingClient`] and [`crate::RelaySignalingProvider`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelaySignalingConfig {
    /// Base HTTP URL of the relay server (e.g., `"http://127.0.0.1:8787"`).
    pub base_url: String,
    /// Timeout for individual HTTP requests.
    pub request_timeout: Duration,
    /// Default long-poll wait duration when fetching Guest answers via `SignalingProvider`.
    pub poll_wait: Duration,
}

impl RelaySignalingConfig {
    /// Create a new client configuration targeting `base_url` with sensible defaults.
    pub fn new(base_url: impl Into<String>) -> Self {
        Self {
            base_url: base_url.into(),
            request_timeout: Duration::from_secs(10),
            poll_wait: Duration::from_secs(5),
        }
    }

    /// Override the per-request HTTP timeout.
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Override the default long-poll wait duration used by `SignalingProvider::decode_answer`.
    pub fn with_poll_wait(mut self, wait: Duration) -> Self {
        self.poll_wait = wait;
        self
    }
}

/// Metadata returned when a Host publishes an ephemeral invite session on the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishedSession {
    pub code: RelaySessionCode,
    pub token: String,
    pub host_secret: String,
    pub compact_invite: String,
    pub expires_in_secs: u64,
}

/// Strongly typed invite payload exchanged via [`crate::RelaySignalingProvider`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayInvite {
    pub code: RelaySessionCode,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_invite: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in_secs: Option<u64>,
}

impl RelayInvite {
    /// Build a Guest-side invite handle from only the short session code and shared token.
    pub fn from_credentials(code: RelaySessionCode, token: impl Into<String>) -> Self {
        Self {
            code,
            token: token.into(),
            host_secret: None,
            compact_invite: None,
            expires_in_secs: None,
        }
    }

    /// Parse a raw code string and build a Guest-side [`RelayInvite`].
    pub fn parse(code: &str, token: impl Into<String>) -> Result<Self, RelayError> {
        Ok(Self::from_credentials(
            RelaySessionCode::parse(code)?,
            token,
        ))
    }

    /// Return the `(code, token)` pair that a Host shares with Guests.
    pub fn share_credentials(&self) -> (&RelaySessionCode, &str) {
        (&self.code, &self.token)
    }
}

impl PublishedSession {
    /// Convert this published session into a [`RelayInvite`] payload.
    pub fn to_invite(&self) -> RelayInvite {
        RelayInvite {
            code: self.code.clone(),
            token: self.token.clone(),
            host_secret: Some(self.host_secret.clone()),
            compact_invite: Some(self.compact_invite.clone()),
            expires_in_secs: Some(self.expires_in_secs),
        }
    }
}

/// Strongly typed answer payload produced/consumed by [`crate::RelaySignalingProvider`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayAnswer {
    pub code: RelaySessionCode,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_answer: Option<String>,
}

impl RelayAnswer {
    /// Construct a Host-side poll handle from an existing [`RelayInvite`] without
    /// requiring any out-of-band `JA1:` string.
    pub fn poll_for(invite: &RelayInvite) -> Self {
        Self {
            code: invite.code.clone(),
            token: invite.token.clone(),
            compact_answer: None,
        }
    }
}

#[derive(Debug, Clone)]
struct ParsedEndpoint {
    raw_base_url: String,
    host: String,
    port: u16,
    host_header: String,
    base_path: String,
}

impl ParsedEndpoint {
    fn parse(raw: &str) -> Result<Self, RelayError> {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            return Err(RelayError::InvalidEndpoint(
                "relay base URL cannot be empty".to_string(),
            ));
        }
        if trimmed.starts_with("https://") {
            return Err(RelayError::InvalidEndpoint(
                "https:// requires a TLS-capable transport or reverse proxy; built-in minimal client supports http://"
                    .to_string(),
            ));
        }
        let rest = trimmed.strip_prefix("http://").ok_or_else(|| {
            RelayError::InvalidEndpoint(format!("relay URL '{trimmed}' must start with 'http://'"))
        })?;
        if rest.is_empty()
            || rest
                .bytes()
                .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        {
            return Err(RelayError::InvalidEndpoint(format!(
                "malformed relay URL '{trimmed}'"
            )));
        }

        let (authority, base_path) = match rest.find('/') {
            Some(idx) => {
                let (auth, path) = rest.split_at(idx);
                if path.contains('?') || path.contains('#') {
                    return Err(RelayError::InvalidEndpoint(
                        "relay base URL must not contain query or fragment".to_string(),
                    ));
                }
                (auth, path.trim_end_matches('/').to_string())
            }
            None => (rest, String::new()),
        };

        if authority.is_empty() || authority.contains('@') {
            return Err(RelayError::InvalidEndpoint(format!(
                "invalid authority in relay URL '{trimmed}'"
            )));
        }

        let (host, port, host_header) = if let Some(after_open) = authority.strip_prefix('[') {
            let Some((v6_host, tail)) = after_open.split_once(']') else {
                return Err(RelayError::InvalidEndpoint(format!(
                    "unclosed IPv6 host in '{trimmed}'"
                )));
            };
            if v6_host.is_empty() {
                return Err(RelayError::InvalidEndpoint(format!(
                    "empty IPv6 host in '{trimmed}'"
                )));
            }
            let port = if tail.is_empty() {
                80
            } else if let Some(port_str) = tail.strip_prefix(':') {
                port_str.parse::<u16>().map_err(|_| {
                    RelayError::InvalidEndpoint(format!("invalid port in '{trimmed}'"))
                })?
            } else {
                return Err(RelayError::InvalidEndpoint(format!(
                    "invalid authority '{authority}' in '{trimmed}'"
                )));
            };
            let host_header = if tail.is_empty() {
                format!("[{v6_host}]")
            } else {
                format!("[{v6_host}]:{port}")
            };
            (v6_host.to_string(), port, host_header)
        } else if let Some((h, port_str)) = authority.split_once(':') {
            if h.is_empty() {
                return Err(RelayError::InvalidEndpoint(format!(
                    "missing host in '{trimmed}'"
                )));
            }
            let port = port_str
                .parse::<u16>()
                .map_err(|_| RelayError::InvalidEndpoint(format!("invalid port in '{trimmed}'")))?;
            (h.to_string(), port, format!("{h}:{port}"))
        } else {
            (authority.to_string(), 80, authority.to_string())
        };

        Ok(Self {
            raw_base_url: trimmed.to_string(),
            host,
            port,
            host_header,
            base_path,
        })
    }

    fn full_path(&self, suffix: &str) -> String {
        if self.base_path.is_empty() {
            suffix.to_string()
        } else {
            format!("{}{}", self.base_path, suffix)
        }
    }
}

/// Async Tokio HTTP/1.1 client for publishing and exchanging signaling payloads via [`crate::RelayServer`].
#[derive(Debug, Clone)]
pub struct RelaySignalingClient {
    endpoint: ParsedEndpoint,
    config: RelaySignalingConfig,
}

impl RelaySignalingClient {
    /// Construct a client targeting `base_url` (e.g., `"http://127.0.0.1:8787"`).
    pub fn new(base_url: impl Into<String>) -> Result<Self, RelayError> {
        Self::with_config(RelaySignalingConfig::new(base_url))
    }

    /// Construct a client using full [`RelaySignalingConfig`].
    pub fn with_config(config: RelaySignalingConfig) -> Result<Self, RelayError> {
        let endpoint = ParsedEndpoint::parse(&config.base_url)?;
        Ok(Self { endpoint, config })
    }

    /// Return the normalized relay base URL.
    pub fn base_url(&self) -> &str {
        &self.endpoint.raw_base_url
    }

    /// Compress `raw_offer_sdp` into a compact `JC1:` payload and publish an ephemeral relay session.
    pub async fn publish_invite(
        &self,
        raw_offer_sdp: &str,
    ) -> Result<PublishedSession, RelayError> {
        let compact_invite = ServerlessQrSignaling.encode_invite(raw_offer_sdp)?;
        self.publish_compact_invite(&compact_invite).await
    }

    /// Publish an already-compressed `JC1:` invite string to the relay server.
    pub async fn publish_compact_invite(
        &self,
        compact_invite: &str,
    ) -> Result<PublishedSession, RelayError> {
        let payload = serde_json::to_vec(&CreateSessionRequest {
            invite: compact_invite.to_string(),
        })
        .map_err(|e| RelayError::Transport(format!("failed to encode create request: {e}")))?;

        let resp = self
            .send_request(
                "POST",
                "/v1/sessions",
                &[],
                Some(&payload),
                self.config.request_timeout,
            )
            .await?;
        let created: CreateSessionResponse = serde_json::from_slice(&resp.body)
            .map_err(|e| RelayError::Transport(format!("invalid create session JSON: {e}")))?;

        let code = RelaySessionCode::parse(&created.code)?;
        if created.token.is_empty() || created.host_secret.is_empty() {
            return Err(RelayError::Transport(
                "relay returned empty token or host_secret".to_string(),
            ));
        }

        Ok(PublishedSession {
            code,
            token: created.token,
            host_secret: created.host_secret,
            compact_invite: compact_invite.trim().to_string(),
            expires_in_secs: created.expires_in_secs,
        })
    }

    /// Fetch the compact `JC1:` invite for `code` + `token` and reconstruct raw Offer SDP
    /// ready for `WebRtcTransport::accept_offer`.
    pub async fn fetch_invite(
        &self,
        code: impl AsRef<str>,
        token: impl AsRef<str>,
    ) -> Result<String, RelayError> {
        let compact = self.fetch_compact_invite(code, token).await?;
        Ok(ServerlessQrSignaling.decode_invite(&compact)?)
    }

    /// Fetch the raw compact `JC1:` string for `code` + `token` without reconstructing SDP.
    pub async fn fetch_compact_invite(
        &self,
        code: impl AsRef<str>,
        token: impl AsRef<str>,
    ) -> Result<String, RelayError> {
        let path_code = sanitize_code_path_segment(code.as_ref())?;
        let token_val = validate_header_value(HEADER_TOKEN, token.as_ref())?;

        let path = format!("/v1/sessions/{path_code}");
        let resp = self
            .send_request(
                "GET",
                &path,
                &[(HEADER_TOKEN, token_val)],
                None,
                self.config.request_timeout,
            )
            .await?;

        let parsed: GetSessionResponse = serde_json::from_slice(&resp.body)
            .map_err(|e| RelayError::Transport(format!("invalid get session JSON: {e}")))?;
        Ok(parsed.invite)
    }

    /// Compress `raw_answer_sdp` into `JA1:` and submit it to the relay for `code` + `token`.
    pub async fn submit_answer(
        &self,
        code: impl AsRef<str>,
        token: impl AsRef<str>,
        raw_answer_sdp: &str,
    ) -> Result<(), RelayError> {
        let compact_answer = ServerlessQrSignaling.encode_answer(raw_answer_sdp)?;
        self.submit_compact_answer(code, token, &compact_answer)
            .await
    }

    /// Submit an already-compressed `JA1:` answer string to the relay for `code` + `token`.
    pub async fn submit_compact_answer(
        &self,
        code: impl AsRef<str>,
        token: impl AsRef<str>,
        compact_answer: &str,
    ) -> Result<(), RelayError> {
        let path_code = sanitize_code_path_segment(code.as_ref())?;
        let token_val = validate_header_value(HEADER_TOKEN, token.as_ref())?;
        let payload = serde_json::to_vec(&SubmitAnswerRequest {
            answer: compact_answer.to_string(),
        })
        .map_err(|e| RelayError::Transport(format!("failed to encode answer request: {e}")))?;

        let path = format!("/v1/sessions/{path_code}/answers");
        let _resp = self
            .send_request(
                "POST",
                &path,
                &[(HEADER_TOKEN, token_val)],
                Some(&payload),
                self.config.request_timeout,
            )
            .await?;
        Ok(())
    }

    /// Poll and drain queued Guest answers for `code` + `host_secret`, returning reconstructed
    /// raw Answer SDPs ready for `WebRtcTransport::apply_answer`.
    pub async fn poll_answers(
        &self,
        code: impl AsRef<str>,
        host_secret: impl AsRef<str>,
        wait: Duration,
    ) -> Result<Vec<String>, RelayError> {
        let compact_answers = self.poll_answers_compact(code, host_secret, wait).await?;
        let mut sdps = Vec::with_capacity(compact_answers.len());
        for compact in compact_answers {
            sdps.push(ServerlessQrSignaling.decode_answer(&compact)?);
        }
        Ok(sdps)
    }

    /// Poll and drain raw `JA1:` answer strings for `code` + `host_secret`.
    pub async fn poll_answers_compact(
        &self,
        code: impl AsRef<str>,
        host_secret: impl AsRef<str>,
        wait: Duration,
    ) -> Result<Vec<String>, RelayError> {
        let path_code = sanitize_code_path_segment(code.as_ref())?;
        let secret_val = validate_header_value(HEADER_HOST_SECRET, host_secret.as_ref())?;

        let path = if wait.is_zero() {
            format!("/v1/sessions/{path_code}/answers")
        } else {
            format!(
                "/v1/sessions/{path_code}/answers?wait_ms={}",
                wait.as_millis()
            )
        };
        let timeout = self
            .config
            .request_timeout
            .max(wait.saturating_add(Duration::from_secs(5)));

        let resp = self
            .send_request(
                "GET",
                &path,
                &[(HEADER_HOST_SECRET, secret_val)],
                None,
                timeout,
            )
            .await?;

        let parsed: PollAnswersResponse = serde_json::from_slice(&resp.body)
            .map_err(|e| RelayError::Transport(format!("invalid poll answers JSON: {e}")))?;
        Ok(parsed.answers)
    }

    /// Immediately tear down the ephemeral session using `host_secret`.
    pub async fn delete_session(
        &self,
        code: impl AsRef<str>,
        host_secret: impl AsRef<str>,
    ) -> Result<(), RelayError> {
        let path_code = sanitize_code_path_segment(code.as_ref())?;
        let secret_val = validate_header_value(HEADER_HOST_SECRET, host_secret.as_ref())?;
        let path = format!("/v1/sessions/{path_code}");
        let _resp = self
            .send_request(
                "DELETE",
                &path,
                &[(HEADER_HOST_SECRET, secret_val)],
                None,
                self.config.request_timeout,
            )
            .await?;
        Ok(())
    }

    /// Query `GET /healthz` on the relay server.
    pub async fn health(&self) -> Result<HealthResponse, RelayError> {
        let resp = self
            .send_request("GET", "/healthz", &[], None, self.config.request_timeout)
            .await?;
        serde_json::from_slice(&resp.body)
            .map_err(|e| RelayError::Transport(format!("invalid health JSON: {e}")))
    }

    async fn send_request(
        &self,
        method: &str,
        suffix_and_query: &str,
        extra_headers: &[(&str, &str)],
        body: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<RawHttpResponse, RelayError> {
        let full_path = self.endpoint.full_path(suffix_and_query);
        let mut req_bytes = Vec::with_capacity(256 + body.map_or(0, <[u8]>::len));
        let header_line = format!(
            "{method} {full_path} HTTP/1.1\r\n\
             Host: {}\r\n\
             Connection: close\r\n\
             Accept: application/json\r\n",
            self.endpoint.host_header
        );
        req_bytes.extend_from_slice(header_line.as_bytes());
        for &(name, value) in extra_headers {
            req_bytes.extend_from_slice(name.as_bytes());
            req_bytes.extend_from_slice(b": ");
            req_bytes.extend_from_slice(value.as_bytes());
            req_bytes.extend_from_slice(b"\r\n");
        }
        if let Some(payload) = body {
            req_bytes.extend_from_slice(b"Content-Type: application/json\r\n");
            req_bytes
                .extend_from_slice(format!("Content-Length: {}\r\n", payload.len()).as_bytes());
        }
        req_bytes.extend_from_slice(b"\r\n");
        if let Some(payload) = body {
            req_bytes.extend_from_slice(payload);
        }

        let raw_response = tokio::time::timeout(timeout, async {
            let mut stream = TcpStream::connect((self.endpoint.host.as_str(), self.endpoint.port))
                .await
                .map_err(|e| RelayError::Transport(format!("connect failed: {e}")))?;
            stream
                .write_all(&req_bytes)
                .await
                .map_err(|e| RelayError::Transport(format!("write failed: {e}")))?;
            stream
                .flush()
                .await
                .map_err(|e| RelayError::Transport(format!("flush failed: {e}")))?;

            let mut buf = Vec::with_capacity(1024);
            let mut chunk = [0u8; 2048];
            loop {
                let n = stream
                    .read(&mut chunk)
                    .await
                    .map_err(|e| RelayError::Transport(format!("read failed: {e}")))?;
                if n == 0 {
                    break;
                }
                if buf.len().saturating_add(n) > MAX_RESPONSE_BYTES {
                    return Err(RelayError::Transport(
                        "relay HTTP response exceeded 64 KiB cap".to_string(),
                    ));
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Ok(buf)
        })
        .await
        .map_err(|_| RelayError::Transport("relay HTTP request timed out".to_string()))??;

        let parsed = parse_http_response(&raw_response)?;
        if (200..300).contains(&parsed.status) {
            return Ok(parsed);
        }
        Err(map_error_status(&parsed))
    }
}

struct RawHttpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl RawHttpResponse {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

fn parse_http_response(raw: &[u8]) -> Result<RawHttpResponse, RelayError> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| RelayError::Transport("incomplete HTTP response headers".to_string()))?;

    let header_str = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| RelayError::Transport("non-UTF8 HTTP response headers".to_string()))?;
    let mut lines = header_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| RelayError::Transport("missing HTTP status line".to_string()))?;
    let mut status_parts = status_line.split_whitespace();
    let version = status_parts
        .next()
        .ok_or_else(|| RelayError::Transport("missing HTTP version".to_string()))?;
    if !version.starts_with("HTTP/1.") {
        return Err(RelayError::Transport(format!(
            "unexpected HTTP response version '{version}'"
        )));
    }
    let status = status_parts
        .next()
        .ok_or_else(|| RelayError::Transport("missing HTTP status code".to_string()))?
        .parse::<u16>()
        .map_err(|_| RelayError::Transport("invalid HTTP status code".to_string()))?;

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }

    let raw_body = &raw[header_end + 4..];
    let is_chunked = headers
        .iter()
        .any(|(k, v)| k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked"));
    let content_length = headers
        .iter()
        .find(|(k, _)| k == "content-length")
        .and_then(|(_, v)| v.parse::<usize>().ok());

    let body = if status == 204 {
        Vec::new()
    } else if is_chunked {
        decode_chunked_response(raw_body)?
    } else if let Some(len) = content_length {
        if raw_body.len() < len {
            return Err(RelayError::Transport(
                "truncated HTTP response body before Content-Length".to_string(),
            ));
        }
        raw_body[..len].to_vec()
    } else {
        raw_body.to_vec()
    };

    Ok(RawHttpResponse {
        status,
        headers,
        body,
    })
}

fn decode_chunked_response(mut raw: &[u8]) -> Result<Vec<u8>, RelayError> {
    let mut out = Vec::new();
    loop {
        let Some(pos) = raw.windows(2).position(|w| w == b"\r\n") else {
            return Err(RelayError::Transport(
                "incomplete chunked HTTP response".to_string(),
            ));
        };
        let size_line = std::str::from_utf8(&raw[..pos])
            .map_err(|_| RelayError::Transport("invalid chunk size UTF-8".to_string()))?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let len = usize::from_str_radix(hex_part, 16)
            .map_err(|_| RelayError::Transport("invalid chunk size hex".to_string()))?;
        raw = &raw[pos + 2..];
        if len == 0 {
            return Ok(out);
        }
        if raw.len() < len + 2 {
            return Err(RelayError::Transport(
                "truncated chunked HTTP response body".to_string(),
            ));
        }
        out.extend_from_slice(&raw[..len]);
        raw = &raw[len + 2..];
    }
}

fn map_error_status(resp: &RawHttpResponse) -> RelayError {
    let detail = serde_json::from_slice::<ErrorResponse>(&resp.body)
        .map(|e| e.error)
        .unwrap_or_else(|_| {
            let text = String::from_utf8_lossy(&resp.body).trim().to_string();
            if text.is_empty() {
                format!("HTTP {}", resp.status)
            } else {
                text
            }
        });

    match resp.status {
        400 => RelayError::BadRequest { detail },
        401 | 403 => RelayError::Unauthorized {
            status: resp.status,
            detail,
        },
        404 | 410 => RelayError::SessionNotFoundOrExpired {
            status: resp.status,
            detail,
        },
        413 => RelayError::PayloadTooLarge {
            status: resp.status,
            detail,
        },
        429 => {
            let retry_after_secs = resp
                .header("retry-after")
                .and_then(|v| v.parse::<u64>().ok());
            RelayError::RateLimited {
                retry_after_secs,
                detail,
            }
        }
        503 => RelayError::CapacityExceeded(detail),
        other => RelayError::HttpStatus {
            status: other,
            detail,
        },
    }
}

fn sanitize_code_path_segment(raw: &str) -> Result<String, RelayError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 32
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(RelayError::InvalidSessionCode(format!(
            "session code '{trimmed}' contains invalid path characters"
        )));
    }
    Ok(trimmed.to_ascii_uppercase())
}

fn validate_header_value<'a>(name: &'static str, raw: &'a str) -> Result<&'a str, RelayError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(RelayError::MissingCredentials(name));
    }
    if trimmed.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        return Err(RelayError::InvalidEndpoint(format!(
            "header {name} must not contain control characters"
        )));
    }
    Ok(trimmed)
}
