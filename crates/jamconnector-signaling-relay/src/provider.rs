//! [`SignalingProvider`] implementation backed by [`RelaySignalingClient`] and
//! [`ServerlessQrSignaling`].

use crate::client::{RelayAnswer, RelayInvite, RelaySignalingClient, RelaySignalingConfig};
use crate::protocol::{RelayError, RelaySessionCode};
use jamconnector_core::{ServerlessQrSignaling, SignalingProvider};
use std::collections::VecDeque;
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::runtime::{Builder, Handle, Runtime, RuntimeFlavor};

#[derive(Default)]
struct ProviderState {
    active_code: Option<RelaySessionCode>,
    active_token: Option<String>,
    host_secret: Option<String>,
    pending_answers: VecDeque<String>,
}

struct OwnedRuntime(Option<Runtime>);

impl Drop for OwnedRuntime {
    fn drop(&mut self) {
        if let Some(rt) = self.0.take() {
            if Handle::try_current().is_ok() {
                rt.shutdown_background();
            } else {
                drop(rt);
            }
        }
    }
}

/// [`SignalingProvider`] backed by the stateless JamConnect Rendezvous HTTP relay.
///
/// Wraps [`ServerlessQrSignaling`] so only compact `JC1:` Offers and `JA1:` Answers
/// cross the relay while exposing the standard synchronous [`SignalingProvider`] trait
/// via a safe Tokio bridge.
///
/// Note: Because [`SignalingProvider`] methods are synchronous, calling them directly from
/// a single-threaded Tokio runtime (`current_thread`) when the relay server also lives on
/// that same single-threaded runtime would block the executor; use a `multi_thread` Tokio
/// runtime or [`RelaySignalingClient`] directly in async contexts.
pub struct RelaySignalingProvider {
    client: RelaySignalingClient,
    config: RelaySignalingConfig,
    state: Mutex<ProviderState>,
    fallback_runtime: OnceLock<OwnedRuntime>,
}

impl RelaySignalingProvider {
    /// Create a new provider configured with `config`.
    pub fn new(config: RelaySignalingConfig) -> Result<Self, RelayError> {
        let client = RelaySignalingClient::with_config(config.clone())?;
        Ok(Self {
            client,
            config,
            state: Mutex::new(ProviderState::default()),
            fallback_runtime: OnceLock::new(),
        })
    }

    /// Create a provider targeting `base_url` with default timeouts.
    pub fn from_url(base_url: impl Into<String>) -> Result<Self, RelayError> {
        Self::new(RelaySignalingConfig::new(base_url))
    }

    /// Create a Guest-bound provider pre-populated with `(code, token)`.
    pub fn for_guest_session(
        config: RelaySignalingConfig,
        code: RelaySessionCode,
        token: impl Into<String>,
    ) -> Result<Self, RelayError> {
        let provider = Self::new(config)?;
        provider.bind_guest_session(code, token);
        Ok(provider)
    }

    /// Create a Host-bound provider pre-populated with `(code, host_secret)`.
    pub fn for_host_session(
        config: RelaySignalingConfig,
        code: RelaySessionCode,
        host_secret: impl Into<String>,
    ) -> Result<Self, RelayError> {
        let provider = Self::new(config)?;
        provider.bind_host_session(code, host_secret);
        Ok(provider)
    }

    /// Bind or update Guest session credentials used by [`SignalingProvider::encode_answer`].
    pub fn bind_guest_session(&self, code: RelaySessionCode, token: impl Into<String>) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_code = Some(code);
        guard.active_token = Some(token.into());
    }

    /// Bind or update Host session credentials used by [`SignalingProvider::decode_answer`],
    /// [`Self::poll_answers`], and [`Self::delete_session`].
    pub fn bind_host_session(&self, code: RelaySessionCode, host_secret: impl Into<String>) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_code = Some(code);
        guard.host_secret = Some(host_secret.into());
        guard.pending_answers.clear();
    }

    /// Access the underlying async [`RelaySignalingClient`].
    pub fn client(&self) -> &RelaySignalingClient {
        &self.client
    }

    /// Poll all currently available Guest Answer SDPs for the active Host session.
    pub fn poll_answers(&self) -> Result<Vec<String>, RelayError> {
        let (code, host_secret, buffered) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let code = guard
                .active_code
                .clone()
                .ok_or(RelayError::MissingCredentials("active session code"))?;
            let secret = guard
                .host_secret
                .clone()
                .ok_or(RelayError::MissingCredentials("host_secret"))?;
            let buffered: Vec<String> = guard.pending_answers.drain(..).collect();
            (code, secret, buffered)
        };

        let mut sdps = Vec::with_capacity(buffered.len());
        for compact in buffered {
            sdps.push(ServerlessQrSignaling.decode_answer(&compact)?);
        }

        let wait = if sdps.is_empty() {
            self.config.poll_wait
        } else {
            Duration::ZERO
        };
        let remote = self.block_on(self.client.poll_answers(&code, &host_secret, wait))??;
        sdps.extend(remote);
        Ok(sdps)
    }

    /// Immediately tear down the active Host session on the relay server.
    pub fn delete_session(&self) -> Result<(), RelayError> {
        let (code, host_secret) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let code = guard
                .active_code
                .clone()
                .ok_or(RelayError::MissingCredentials("active session code"))?;
            let secret = guard
                .host_secret
                .clone()
                .ok_or(RelayError::MissingCredentials("host_secret"))?;
            guard.pending_answers.clear();
            (code, secret)
        };

        self.block_on(self.client.delete_session(&code, &host_secret))?
    }

    fn get_or_init_fallback_runtime(&self) -> Result<&Runtime, RelayError> {
        if let Some(owned) = self.fallback_runtime.get()
            && let Some(rt) = owned.0.as_ref()
        {
            return Ok(rt);
        }
        let rt = Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .thread_name("jamconnect-relay-client")
            .build()
            .map_err(|e| RelayError::Internal(format!("failed to create Tokio runtime: {e}")))?;
        let _ = self.fallback_runtime.set(OwnedRuntime(Some(rt)));
        self.fallback_runtime
            .get()
            .and_then(|owned| owned.0.as_ref())
            .ok_or_else(|| RelayError::Internal("fallback Tokio runtime unavailable".to_string()))
    }

    fn block_on<F>(&self, fut: F) -> Result<F::Output, RelayError>
    where
        F: Future + Send,
        F::Output: Send,
    {
        match Handle::try_current() {
            Err(_) => {
                let rt = self.get_or_init_fallback_runtime()?;
                Ok(rt.block_on(fut))
            }
            Ok(handle) => match handle.runtime_flavor() {
                RuntimeFlavor::MultiThread => {
                    Ok(tokio::task::block_in_place(|| handle.block_on(fut)))
                }
                _ => {
                    let rt = self.get_or_init_fallback_runtime()?;
                    std::thread::scope(|scope| {
                        let join = scope.spawn(move || rt.block_on(fut));
                        join.join().map_err(|_| {
                            RelayError::Internal(
                                "relay provider blocking bridge thread panicked".to_string(),
                            )
                        })
                    })
                }
            },
        }
    }
}

impl SignalingProvider for RelaySignalingProvider {
    type Error = RelayError;
    type InvitePayload = RelayInvite;
    type AnswerPayload = RelayAnswer;

    fn encode_invite(&self, raw_offer_sdp: &str) -> Result<Self::InvitePayload, Self::Error> {
        let published = self.block_on(self.client.publish_invite(raw_offer_sdp))??;
        let invite = published.to_invite();

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_code = Some(published.code);
        guard.active_token = Some(published.token);
        guard.host_secret = Some(published.host_secret);
        guard.pending_answers.clear();

        Ok(invite)
    }

    fn decode_invite(&self, invite: &Self::InvitePayload) -> Result<String, Self::Error> {
        let offer_sdp = self.block_on(self.client.fetch_invite(&invite.code, &invite.token))??;

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_code = Some(invite.code.clone());
        guard.active_token = Some(invite.token.clone());

        Ok(offer_sdp)
    }

    fn encode_answer(&self, raw_answer_sdp: &str) -> Result<Self::AnswerPayload, Self::Error> {
        let (code, token) = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let code = guard
                .active_code
                .clone()
                .ok_or(RelayError::MissingCredentials(
                    "active session code; call decode_invite or bind_guest_session first",
                ))?;
            let token = guard
                .active_token
                .clone()
                .ok_or(RelayError::MissingCredentials(
                    "active session token; call decode_invite or bind_guest_session first",
                ))?;
            (code, token)
        };

        let compact_answer = ServerlessQrSignaling.encode_answer(raw_answer_sdp)?;
        self.block_on(
            self.client
                .submit_compact_answer(&code, &token, &compact_answer),
        )??;

        Ok(RelayAnswer {
            code,
            token,
            compact_answer: Some(compact_answer),
        })
    }

    fn decode_answer(&self, answer: &Self::AnswerPayload) -> Result<String, Self::Error> {
        let host_secret = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let host_secret = guard
                .host_secret
                .clone()
                .ok_or(RelayError::MissingCredentials("host_secret"))?;

            if let Some(target) = answer.compact_answer.as_deref() {
                if let Some(pos) = guard.pending_answers.iter().position(|a| a == target)
                    && let Some(matched) = guard.pending_answers.remove(pos)
                {
                    drop(guard);
                    return Ok(ServerlessQrSignaling.decode_answer(&matched)?);
                }
            } else if let Some(next) = guard.pending_answers.pop_front() {
                drop(guard);
                return Ok(ServerlessQrSignaling.decode_answer(&next)?);
            }

            host_secret
        };

        let deadline = Instant::now() + self.config.poll_wait;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let batch = self.block_on(self.client.poll_answers_compact(
                &answer.code,
                &host_secret,
                remaining,
            ))??;

            if let Some(target) = answer.compact_answer.as_deref() {
                let mut matched: Option<String> = None;
                let mut extras = Vec::new();
                for item in batch {
                    if matched.is_none() && item == target {
                        matched = Some(item);
                    } else {
                        extras.push(item);
                    }
                }
                if !extras.is_empty() {
                    let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    for extra in extras {
                        guard.pending_answers.push_back(extra);
                    }
                }
                if let Some(found) = matched {
                    return Ok(ServerlessQrSignaling.decode_answer(&found)?);
                }
            } else if !batch.is_empty() {
                let mut iter = batch.into_iter();
                if let Some(first) = iter.next() {
                    let rest: Vec<String> = iter.collect();
                    if !rest.is_empty() {
                        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        for item in rest {
                            guard.pending_answers.push_back(item);
                        }
                    }
                    return Ok(ServerlessQrSignaling.decode_answer(&first)?);
                }
            }

            if Instant::now() >= deadline {
                return Err(RelayError::NoAnswerAvailable);
            }
        }
    }
}
