//! Host-side LAN discovery advertiser and unicast Offer/Answer signaling responder.

use std::collections::VecDeque;
use std::io::ErrorKind;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use jamconnector_core::{PROTOCOL_VERSION, ServerlessQrSignaling, SignalingProvider};

use crate::protocol::{
    DEFAULT_BEACON_INTERVAL_MS, DEFAULT_MULTICAST_ADDR, HostBeacon, LAN_PROTOCOL_VERSION,
    LanMessage, LanSignalingError, MAX_APP_KIND_BYTES, MAX_LABEL_BYTES, MAX_LAN_PACKET_BYTES,
    MAX_REASON_BYTES, decode_lan_message, encode_lan_message, now_unix_ms, truncate_utf8,
};

/// Maximum number of queued guest answers held by [`LanHostAdvertiser`].
const MAX_QUEUED_ANSWERS: usize = 32;

/// Maximum number of recently accepted answer keys remembered for retransmit deduplication.
const MAX_RECENT_ACCEPTED: usize = 64;

type AcceptedAnswerKey = (u64, u64, SocketAddr);

/// Configuration for [`LanHostAdvertiser`].
#[derive(Debug, Clone)]
pub struct LanHostConfig {
    /// Local bind address for the unicast signaling socket (`0.0.0.0:0` or `127.0.0.1:0`).
    pub signal_bind_addr: SocketAddr,
    /// Destination addresses where discovery beacons are transmitted (multicast, broadcast, or unicast loopback).
    pub beacon_targets: Vec<SocketAddr>,
    /// Optional IPv4 multicast interface passed to `set_multicast_loop_v4(true)`.
    pub multicast_loopback: bool,
    /// Enable `SO_BROADCAST` on the discovery socket (required for `255.255.255.255` targets).
    pub enable_broadcast: bool,
    /// Interval between automatic beacons when running the background advertiser thread.
    pub beacon_interval: Duration,
    /// Unique identifier for the hosted JamConnect session.
    pub session_id: u64,
    /// Human-readable session name advertised in beacons.
    pub session_name: String,
    /// Host display name advertised in beacons.
    pub host_name: String,
    /// Application identifier (e.g. `"jam303"`, `"android-kotlin"`, `"windows"`).
    pub app_kind: String,
}

impl LanHostConfig {
    /// Create a default LAN Host configuration advertising on [`DEFAULT_MULTICAST_ADDR`].
    pub fn new(
        session_id: u64,
        session_name: impl Into<String>,
        host_name: impl Into<String>,
        app_kind: impl Into<String>,
    ) -> Self {
        Self {
            signal_bind_addr: SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0)),
            beacon_targets: vec![DEFAULT_MULTICAST_ADDR],
            multicast_loopback: true,
            enable_broadcast: false,
            beacon_interval: Duration::from_millis(DEFAULT_BEACON_INTERVAL_MS),
            session_id,
            session_name: truncate_utf8(&session_name.into(), MAX_LABEL_BYTES),
            host_name: truncate_utf8(&host_name.into(), MAX_LABEL_BYTES),
            app_kind: truncate_utf8(&app_kind.into(), MAX_APP_KIND_BYTES),
        }
    }

    /// Add an additional beacon target (e.g. `DEFAULT_BROADCAST_ADDR` or a loopback test socket).
    #[must_use]
    pub fn with_beacon_target(mut self, target: SocketAddr) -> Self {
        if !self.beacon_targets.contains(&target) {
            self.beacon_targets.push(target);
        }
        self
    }

    /// Replace all beacon targets.
    #[must_use]
    pub fn with_beacon_targets(mut self, targets: Vec<SocketAddr>) -> Self {
        self.beacon_targets = targets;
        self
    }

    /// Set the local unicast signaling bind address.
    #[must_use]
    pub fn with_signal_bind_addr(mut self, addr: SocketAddr) -> Self {
        self.signal_bind_addr = addr;
        self
    }

    /// Enable or disable `SO_BROADCAST`.
    #[must_use]
    pub fn with_broadcast(mut self, enabled: bool) -> Self {
        self.enable_broadcast = enabled;
        self
    }

    /// Override the beacon broadcast interval.
    #[must_use]
    pub fn with_beacon_interval(mut self, interval: Duration) -> Self {
        self.beacon_interval = interval;
        self
    }
}

/// Guest SDP Answer received by [`LanHostAdvertiser`] via unicast UDP.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReceivedAnswer {
    pub request_id: u64,
    pub session_id: u64,
    pub guest_name: String,
    pub compact_answer: String,
    pub source_addr: SocketAddr,
}

struct SharedState {
    config: LanHostConfig,
    peer_count: AtomicU16,
    pending_offer: Mutex<Option<String>>,
    answers: Mutex<VecDeque<ReceivedAnswer>>,
    recent_accepted: Mutex<VecDeque<AcceptedAnswerKey>>,
    stop_flag: AtomicBool,
}

/// Broadcasts discoverable LAN beacons and answers unicast Guest Offer/Answer exchanges.
pub struct LanHostAdvertiser {
    socket: UdpSocket,
    signal_addr: SocketAddr,
    state: Arc<SharedState>,
    worker: Option<JoinHandle<()>>,
}

impl LanHostAdvertiser {
    /// Bind the Host UDP signaling socket and initialize the advertiser.
    pub fn bind(config: LanHostConfig) -> Result<Self, LanSignalingError> {
        let socket = UdpSocket::bind(config.signal_bind_addr)?;
        socket.set_read_timeout(Some(Duration::from_millis(50)))?;
        if config.enable_broadcast {
            socket.set_broadcast(true)?;
        }
        if config.multicast_loopback {
            let _ = socket.set_multicast_loop_v4(true);
        }
        let signal_addr = socket.local_addr()?;

        let state = Arc::new(SharedState {
            config,
            peer_count: AtomicU16::new(0),
            pending_offer: Mutex::new(None),
            answers: Mutex::new(VecDeque::new()),
            recent_accepted: Mutex::new(VecDeque::new()),
            stop_flag: AtomicBool::new(false),
        });

        Ok(Self {
            socket,
            signal_addr,
            state,
            worker: None,
        })
    }

    /// Return the bound local unicast signaling address.
    pub fn signal_addr(&self) -> SocketAddr {
        self.signal_addr
    }

    /// Return the session ID advertised by this Host.
    pub fn session_id(&self) -> u64 {
        self.state.config.session_id
    }

    /// Update the advertised peer count.
    pub fn set_peer_count(&self, count: u16) {
        self.state.peer_count.store(count, Ordering::Relaxed);
    }

    /// Stage the compact `JC1:` SDP Offer served to Guests sending `OfferRequest`.
    pub fn set_pending_offer(
        &self,
        compact_offer: impl Into<String>,
    ) -> Result<(), LanSignalingError> {
        let offer = compact_offer.into();
        ServerlessQrSignaling.decode_invite(&offer)?;
        if let Ok(mut slot) = self.state.pending_offer.lock() {
            *slot = Some(offer);
        }
        Ok(())
    }

    /// Clear any staged `JC1:` SDP Offer.
    pub fn clear_pending_offer(&self) {
        if let Ok(mut slot) = self.state.pending_offer.lock() {
            *slot = None;
        }
    }

    /// Build a snapshot of the current [`HostBeacon`].
    pub fn current_beacon(&self) -> HostBeacon {
        build_beacon(&self.state, self.signal_addr.port())
    }

    /// Transmit a single discovery beacon immediately to all configured `beacon_targets`.
    pub fn advertise_once(&self) -> Result<(), LanSignalingError> {
        send_beacon(&self.socket, &self.state, self.signal_addr.port())
    }

    /// Start the background thread that periodically emits beacons and answers unicast requests.
    pub fn start(&mut self) -> Result<(), LanSignalingError> {
        if self.worker.is_some() {
            return Ok(());
        }
        let socket = self.socket.try_clone()?;
        let state = Arc::clone(&self.state);
        let signal_port = self.signal_addr.port();
        state.stop_flag.store(false, Ordering::Release);

        let handle = thread::Builder::new()
            .name("jamconnect-lan-host".to_string())
            .spawn(move || {
                let mut next_beacon = Instant::now();
                let mut buf = [0u8; MAX_LAN_PACKET_BYTES + 1];
                while !state.stop_flag.load(Ordering::Acquire) {
                    let now = Instant::now();
                    if now >= next_beacon {
                        let _ = send_beacon(&socket, &state, signal_port);
                        next_beacon = now + state.config.beacon_interval;
                    }
                    let _ = poll_once(&socket, &state, &mut buf);
                }
            })?;
        self.worker = Some(handle);
        Ok(())
    }

    /// Stop the background thread if running.
    pub fn stop(&mut self) {
        self.state.stop_flag.store(true, Ordering::Release);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }

    /// Process at most one incoming unicast signaling datagram (useful for single-threaded loops/tests).
    pub fn serve_once(&self) -> Result<bool, LanSignalingError> {
        let mut buf = [0u8; MAX_LAN_PACKET_BYTES + 1];
        poll_once(&self.socket, &self.state, &mut buf)
    }

    /// Pop the next queued Guest answer if available.
    pub fn pop_answer(&self) -> Option<ReceivedAnswer> {
        self.state.answers.lock().ok()?.pop_front()
    }

    /// Wait up to `timeout` for a queued Guest answer.
    pub fn recv_answer(&self, timeout: Duration) -> Result<ReceivedAnswer, LanSignalingError> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(answer) = self.pop_answer() {
                return Ok(answer);
            }
            if Instant::now() >= deadline {
                return Err(LanSignalingError::Timeout);
            }
            if self.worker.is_none() {
                let _ = self.serve_once();
            } else {
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

impl Drop for LanHostAdvertiser {
    fn drop(&mut self) {
        self.stop();
    }
}

fn build_beacon(state: &SharedState, signal_port: u16) -> HostBeacon {
    HostBeacon {
        lan_version: LAN_PROTOCOL_VERSION,
        protocol_version: PROTOCOL_VERSION,
        session_id: state.config.session_id,
        session_name: truncate_utf8(&state.config.session_name, MAX_LABEL_BYTES),
        host_name: truncate_utf8(&state.config.host_name, MAX_LABEL_BYTES),
        app_kind: truncate_utf8(&state.config.app_kind, MAX_APP_KIND_BYTES),
        signal_port,
        peer_count: state.peer_count.load(Ordering::Relaxed),
        timestamp_ms: now_unix_ms(),
    }
}

fn send_beacon(
    socket: &UdpSocket,
    state: &SharedState,
    signal_port: u16,
) -> Result<(), LanSignalingError> {
    let beacon = build_beacon(state, signal_port);
    let bytes = encode_lan_message(&LanMessage::Beacon(beacon))?;
    let mut first_err: Option<LanSignalingError> = None;
    for target in &state.config.beacon_targets {
        if let Err(err) = socket.send_to(&bytes, target)
            && first_err.is_none()
        {
            first_err = Some(LanSignalingError::Io(err));
        }
    }
    if let Some(err) = first_err {
        return Err(err);
    }
    Ok(())
}

fn poll_once(
    socket: &UdpSocket,
    state: &SharedState,
    buf: &mut [u8],
) -> Result<bool, LanSignalingError> {
    let (len, src) = match socket.recv_from(buf) {
        Ok(pair) => pair,
        Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
            return Ok(false);
        }
        Err(err) => return Err(LanSignalingError::Io(err)),
    };

    let msg = match decode_lan_message(&buf[..len]) {
        Ok(m) => m,
        Err(_) => return Ok(true),
    };

    match msg {
        LanMessage::OfferRequest { request_id, .. } => {
            let maybe_offer = state
                .pending_offer
                .lock()
                .ok()
                .and_then(|guard| guard.clone());
            if let Some(compact_offer) = maybe_offer {
                let response = LanMessage::OfferResponse {
                    request_id,
                    session_id: state.config.session_id,
                    compact_offer,
                };
                if let Ok(bytes) = encode_lan_message(&response) {
                    let _ = socket.send_to(&bytes, src);
                }
            }
        }
        LanMessage::AnswerSubmit {
            request_id,
            session_id,
            guest_name,
            compact_answer,
        } => {
            let (accepted, reason) = if session_id != state.config.session_id {
                (false, Some("session_id mismatch".to_string()))
            } else if let Err(err) = ServerlessQrSignaling.decode_answer(&compact_answer) {
                (
                    false,
                    Some(truncate_utf8(
                        &format!("invalid answer SDP: {err}"),
                        MAX_REASON_BYTES,
                    )),
                )
            } else {
                let key = (session_id, request_id, src);
                let is_duplicate = state
                    .recent_accepted
                    .lock()
                    .ok()
                    .is_some_and(|recent| recent.contains(&key));
                if !is_duplicate {
                    if let Ok(mut queue) = state.answers.lock() {
                        if queue.len() >= MAX_QUEUED_ANSWERS {
                            queue.pop_front();
                        }
                        queue.push_back(ReceivedAnswer {
                            request_id,
                            session_id,
                            guest_name,
                            compact_answer,
                            source_addr: src,
                        });
                    }
                    if let Ok(mut recent) = state.recent_accepted.lock() {
                        if recent.len() >= MAX_RECENT_ACCEPTED {
                            recent.pop_front();
                        }
                        recent.push_back(key);
                    }
                }
                (true, None)
            };

            let ack = LanMessage::AnswerAck {
                request_id,
                accepted,
                reason,
            };
            if let Ok(bytes) = encode_lan_message(&ack) {
                let _ = socket.send_to(&bytes, src);
            }
        }
        _ => {}
    }

    Ok(true)
}
