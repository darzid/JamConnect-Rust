//! Optional stateless Rendezvous signaling relay server and [`SignalingProvider`]
//! client for JamConnect.
//!
//! Enables short 6-character human-typeable session codes plus high-entropy tokens
//! (`>= 128` bits) backed by an ephemeral, zero-persistence HTTP/1.1 long-poll relay
//! with a 60-second default TTL while preserving 100% peer-to-peer WebRTC media/MIDI
//! traffic and leaving `jamconnector-core` free of sockets, threads, and Tokio.

pub mod client;
pub mod protocol;
pub mod provider;
pub mod server;

pub use client::{
    PublishedSession, RelayAnswer, RelayInvite, RelaySignalingClient, RelaySignalingConfig,
};
pub use protocol::{
    CreateSessionRequest, CreateSessionResponse, DEFAULT_MAX_ANSWERS_PER_SESSION,
    DEFAULT_MAX_PAYLOAD_BYTES, DEFAULT_MAX_POLL_WAIT_MS, DEFAULT_MAX_SESSIONS, DEFAULT_TTL_SECS,
    DeleteSessionResponse, ErrorResponse, GetSessionResponse, HEADER_HOST_SECRET, HEADER_TOKEN,
    HealthResponse, PollAnswersResponse, RelayError, RelaySessionCode, SESSION_CODE_ALPHABET,
    SESSION_CODE_LEN, SubmitAnswerRequest, SubmitAnswerResponse, TOKEN_ENTROPY_BYTES,
    constant_time_eq, generate_secret_token, generate_session_code, validate_compact_answer,
    validate_compact_invite,
};
pub use provider::RelaySignalingProvider;
pub use server::{RelayServer, RelayServerConfig, RelayServerHandle};
