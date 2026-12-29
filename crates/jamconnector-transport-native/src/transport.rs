//! Native `webrtc-rs` + Tokio [`WebRtcTransport`] implementation for JamConnect.
//!
//! Opens two WebRTC DataChannels per peer:
//! * `jam-realtime`: `ordered: false`, `maxRetransmits: 0` (clock pings/pongs, MIDI)
//! * `jam-reliable`: `ordered: true`, reliable (handshake, transport, patterns, permissions, roster)
//!
//! ICE gathering waits for completion up to [`DEFAULT_ICE_GATHER_TIMEOUT_MS`] (3,000 ms) so
//! serverless QR Offers and Answers (`JC1:`/`JA1:`) contain gathered candidates without stalling.

use bytes::Bytes;
use jamconnector_core::{ChannelKind, HOST_PEER_ID, PeerId, WebRtcTransport};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::runtime::Handle;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use webrtc::api::APIBuilder;
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::setting_engine::SettingEngine;
use webrtc::data_channel::RTCDataChannel;
use webrtc::data_channel::data_channel_init::RTCDataChannelInit;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::data_channel_state::RTCDataChannelState;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;

/// DataChannel label for unordered, zero-retransmit real-time packets.
pub const REALTIME_CHANNEL_LABEL: &str = "jam-realtime";
/// DataChannel label for ordered, reliable session and transport packets.
pub const RELIABLE_CHANNEL_LABEL: &str = "jam-reliable";
/// Default ICE gathering timeout before returning the local SDP (3,000 ms; resolves early on complete).
pub const DEFAULT_ICE_GATHER_TIMEOUT_MS: u32 = 3_000;

/// Maximum number of packets buffered on one DataChannel while waiting for the sibling
/// DataChannel to finish opening.
const MAX_PENDING_PRECONNECT_PACKETS: usize = 64;
/// Bounded per-channel send queue capacity so synchronous `WebRtcTransport::send` never blocks.
const SEND_QUEUE_CAPACITY: usize = 1_024;
/// Graceful drain timeout when closing a peer after `Goodbye` / `KickPeer`.
const GRACEFUL_DRAIN_TIMEOUT: Duration = Duration::from_millis(100);
/// Brief post-send flush pause before tearing down the SCTP association on graceful close.
const GRACEFUL_SCTP_FLUSH_DELAY: Duration = Duration::from_millis(50);

/// Monotonic microsecond clock anchored to a shared [`Instant`] epoch.
///
/// Using a single [`MonotonicClock`] across [`NativeWebRtcTransport`], `JamCore`,
/// `ClockReader`, and `NativeJamConnector` ensures `now_us()` and packet arrival
/// timestamps stay on the exact same monotonic timeline.
#[derive(Debug, Clone, Copy)]
pub struct MonotonicClock {
    epoch: Instant,
}

impl Default for MonotonicClock {
    fn default() -> Self {
        Self::new()
    }
}

impl MonotonicClock {
    /// Capture a new monotonic clock epoch at `Instant::now()`.
    pub fn new() -> Self {
        Self {
            epoch: Instant::now(),
        }
    }

    /// Wrap an explicit [`Instant`] epoch.
    pub const fn with_epoch(epoch: Instant) -> Self {
        Self { epoch }
    }

    /// Return the underlying [`Instant`] epoch.
    pub const fn epoch(self) -> Instant {
        self.epoch
    }

    /// Elapsed monotonic microseconds since `epoch` (zero heap allocations, zero locks).
    pub fn now_us(self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_micros()).unwrap_or(u64::MAX)
    }

    /// Convert a microsecond timestamp relative to `epoch` into a [`tokio::time::Instant`],
    /// saturating cleanly without panicking on far-future deadlines.
    pub(crate) fn tokio_deadline_for_us(self, target_us: u64) -> tokio::time::Instant {
        let now_us = self.now_us();
        let delay_us = target_us.saturating_sub(now_us).min(60_000_000);
        tokio::time::Instant::now() + Duration::from_micros(delay_us)
    }
}

/// Configuration for [`NativeWebRtcTransport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeTransportConfig {
    /// STUN/TURN server URLs passed to `RTCPeerConnection` (e.g., `"stun:stun.l.google.com:19302"`).
    /// Leave empty (`vec![]`) for offline LAN / loopback tests without external STUN queries.
    pub ice_servers: Vec<String>,
    /// Maximum time (milliseconds) to wait for ICE candidate gathering before returning SDP.
    pub ice_gather_timeout_ms: u32,
}

impl Default for NativeTransportConfig {
    fn default() -> Self {
        Self {
            ice_servers: vec![
                "stun:stun.l.google.com:19302".to_string(),
                "stun:stun1.l.google.com:19302".to_string(),
                "stun:stun2.l.google.com:19302".to_string(),
            ],
            ice_gather_timeout_ms: DEFAULT_ICE_GATHER_TIMEOUT_MS,
        }
    }
}

/// Asynchronous native WebRTC events forwarded to the JamConnect driver loop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeTransportEvent {
    /// Both `jam-realtime` and `jam-reliable` DataChannels for `peer_id` are now open.
    PeerConnected { peer_id: PeerId, now_us: u64 },
    /// Binary packet received on a peer's DataChannel.
    PacketReceived {
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
        bytes: Vec<u8>,
    },
    /// Peer connection or DataChannel closed.
    PeerDisconnected { peer_id: PeerId, now_us: u64 },
}

/// Errors produced by [`NativeWebRtcTransport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeTransportError {
    WebRtc(String),
    UnknownPeer(PeerId),
    ChannelNotOpen {
        peer_id: PeerId,
        channel: ChannelKind,
    },
    SendQueueFull {
        peer_id: PeerId,
        channel: ChannelKind,
    },
    MissingLocalDescription,
    InvalidSdp(String),
    RuntimeUnavailable,
}

impl fmt::Display for NativeTransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WebRtc(msg) => write!(f, "WebRTC error: {msg}"),
            Self::UnknownPeer(id) => write!(f, "unknown WebRTC peer {id}"),
            Self::ChannelNotOpen { peer_id, channel } => {
                write!(f, "DataChannel {channel:?} for peer {peer_id} is not open")
            }
            Self::SendQueueFull { peer_id, channel } => {
                write!(
                    f,
                    "DataChannel {channel:?} send queue for peer {peer_id} is full"
                )
            }
            Self::MissingLocalDescription => {
                write!(f, "RTCPeerConnection has no local SDP description")
            }
            Self::InvalidSdp(msg) => write!(f, "invalid SDP description: {msg}"),
            Self::RuntimeUnavailable => write!(f, "no active Tokio runtime handle available"),
        }
    }
}

impl std::error::Error for NativeTransportError {}

impl From<webrtc::Error> for NativeTransportError {
    fn from(err: webrtc::Error) -> Self {
        Self::WebRtc(err.to_string())
    }
}

/// Tracks dual-channel readiness so `PeerConnected` fires once both `jam-realtime` and
/// `jam-reliable` are open, pre-ready packets are buffered and flushed strictly after
/// `PeerConnected`, and `PeerDisconnected` fires at most once.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct DualChannelReadiness {
    realtime_open: bool,
    reliable_open: bool,
    connected_emitted: bool,
    disconnected_emitted: bool,
    pending_packets: Vec<NativeTransportEvent>,
}

impl DualChannelReadiness {
    fn mark_open(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
    ) -> Vec<NativeTransportEvent> {
        match channel {
            ChannelKind::Realtime => self.realtime_open = true,
            ChannelKind::Reliable => self.reliable_open = true,
        }
        if self.realtime_open
            && self.reliable_open
            && !self.connected_emitted
            && !self.disconnected_emitted
        {
            self.connected_emitted = true;
            let mut events = Vec::with_capacity(1 + self.pending_packets.len());
            events.push(NativeTransportEvent::PeerConnected { peer_id, now_us });
            events.append(&mut self.pending_packets);
            events
        } else {
            Vec::new()
        }
    }

    fn on_packet(&mut self, event: NativeTransportEvent) -> Option<NativeTransportEvent> {
        if self.disconnected_emitted {
            return None;
        }
        if self.connected_emitted {
            return Some(event);
        }
        if self.pending_packets.len() < MAX_PENDING_PRECONNECT_PACKETS {
            self.pending_packets.push(event);
        }
        None
    }

    fn mark_closed(&mut self) -> bool {
        if !self.disconnected_emitted {
            self.disconnected_emitted = true;
            self.pending_packets.clear();
            true
        } else {
            false
        }
    }
}

type EventHandler = Arc<dyn Fn(NativeTransportEvent) + Send + Sync>;

struct ChannelWriter {
    tx: Option<mpsc::Sender<Bytes>>,
    dc: Arc<RTCDataChannel>,
    task: Option<JoinHandle<()>>,
}

impl ChannelWriter {
    fn spawn(dc: Arc<RTCDataChannel>, handle: &Handle) -> Self {
        let (tx, mut rx) = mpsc::channel::<Bytes>(SEND_QUEUE_CAPACITY);
        let dc_writer = Arc::clone(&dc);
        let task = handle.spawn(async move {
            while let Some(bytes) = rx.recv().await {
                if dc_writer.send(&bytes).await.is_err() {
                    break;
                }
            }
        });
        Self {
            tx: Some(tx),
            dc,
            task: Some(task),
        }
    }

    fn enqueue(
        &self,
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: &[u8],
    ) -> Result<(), NativeTransportError> {
        if self.dc.ready_state() != RTCDataChannelState::Open {
            return Err(NativeTransportError::ChannelNotOpen { peer_id, channel });
        }
        let Some(tx) = &self.tx else {
            return Err(NativeTransportError::ChannelNotOpen { peer_id, channel });
        };
        match tx.try_send(Bytes::copy_from_slice(bytes)) {
            Ok(()) => Ok(()),
            Err(mpsc::error::TrySendError::Full(_)) => {
                Err(NativeTransportError::SendQueueFull { peer_id, channel })
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                Err(NativeTransportError::ChannelNotOpen { peer_id, channel })
            }
        }
    }

    fn take_parts(&mut self) -> (Arc<RTCDataChannel>, Option<JoinHandle<()>>) {
        // Dropping `tx` signals the background writer loop to drain remaining messages and exit.
        let _ = self.tx.take();
        (Arc::clone(&self.dc), self.task.take())
    }
}

struct PeerHandle {
    pc: Arc<RTCPeerConnection>,
    realtime: Option<ChannelWriter>,
    reliable: Option<ChannelWriter>,
    readiness: Arc<Mutex<DualChannelReadiness>>,
}

impl PeerHandle {
    fn close_and_detach(&mut self, handle: &Handle, graceful_flush: bool) {
        if let Ok(mut readiness) = self.readiness.lock() {
            readiness.mark_closed();
        }
        // Drain `jam-reliable` first so `Goodbye` / `KickPeer` completes before tearing down SCTP.
        let mut writers = Vec::with_capacity(2);
        if let Some(mut ch) = self.reliable.take() {
            writers.push(ch.take_parts());
        }
        if let Some(mut ch) = self.realtime.take() {
            writers.push(ch.take_parts());
        }
        let pc = Arc::clone(&self.pc);
        drop(handle.spawn(async move {
            let mut dcs = Vec::with_capacity(writers.len());
            for (dc, task_opt) in writers {
                if let Some(task) = task_opt {
                    if graceful_flush {
                        let _ = tokio::time::timeout(GRACEFUL_DRAIN_TIMEOUT, task).await;
                    } else {
                        task.abort();
                    }
                }
                dcs.push(dc);
            }
            if graceful_flush {
                tokio::time::sleep(GRACEFUL_SCTP_FLUSH_DELAY).await;
            }
            for dc in dcs {
                let _ = dc.close().await;
            }
            let _ = pc.close().await;
        }));
    }
}

/// Native `webrtc-rs` + Tokio [`WebRtcTransport`] implementation.
///
/// Cloning shares the underlying peer table so async handshake operations (`create_offer`,
/// `accept_offer`, `apply_answer`) can run concurrently without blocking the driver loop.
#[derive(Clone)]
pub struct NativeWebRtcTransport {
    config: NativeTransportConfig,
    handle: Handle,
    clock: MonotonicClock,
    peers: Arc<Mutex<BTreeMap<PeerId, PeerHandle>>>,
    next_peer_id: Arc<AtomicU32>,
    dispatch_lock: Arc<Mutex<()>>,
    on_event: EventHandler,
}

impl NativeWebRtcTransport {
    /// Construct a new native WebRTC transport using the current Tokio runtime handle
    /// and a fresh [`MonotonicClock`].
    pub fn new<F>(config: NativeTransportConfig, on_event: F) -> Result<Self, NativeTransportError>
    where
        F: Fn(NativeTransportEvent) + Send + Sync + 'static,
    {
        Self::with_clock(config, MonotonicClock::new(), on_event)
    }

    /// Construct a new native WebRTC transport sharing an explicit [`MonotonicClock`]
    /// and capturing the current Tokio runtime handle.
    pub fn with_clock<F>(
        config: NativeTransportConfig,
        clock: MonotonicClock,
        on_event: F,
    ) -> Result<Self, NativeTransportError>
    where
        F: Fn(NativeTransportEvent) + Send + Sync + 'static,
    {
        let handle = Handle::try_current().map_err(|_| NativeTransportError::RuntimeUnavailable)?;
        Ok(Self::with_handle(config, handle, clock, on_event))
    }

    /// Construct a new native WebRTC transport with an explicit Tokio [`Handle`] and [`MonotonicClock`].
    pub fn with_handle<F>(
        config: NativeTransportConfig,
        handle: Handle,
        clock: MonotonicClock,
        on_event: F,
    ) -> Self
    where
        F: Fn(NativeTransportEvent) + Send + Sync + 'static,
    {
        Self {
            config,
            handle,
            clock,
            peers: Arc::new(Mutex::new(BTreeMap::new())),
            next_peer_id: Arc::new(AtomicU32::new(1)),
            dispatch_lock: Arc::new(Mutex::new(())),
            on_event: Arc::new(on_event),
        }
    }

    /// Shared monotonic clock used to timestamp [`NativeTransportEvent`]s.
    pub const fn clock(&self) -> MonotonicClock {
        self.clock
    }

    /// Immediately close all active peer connections and tear down background channel tasks.
    pub fn close_all(&mut self) {
        let mut removed = Vec::new();
        if let Ok(mut peers) = self.peers.lock() {
            let keys: Vec<PeerId> = peers.keys().copied().collect();
            for peer_id in keys {
                if let Some(handle) = peers.remove(&peer_id) {
                    removed.push(handle);
                }
            }
        }
        for mut handle in removed {
            handle.close_and_detach(&self.handle, false);
        }
    }

    async fn build_peer_connection(&self) -> Result<Arc<RTCPeerConnection>, NativeTransportError> {
        let media_engine = MediaEngine::default();
        let mut setting_engine = SettingEngine::default();
        if self.config.ice_servers.is_empty() {
            // Allow loopback ICE candidates when STUN is omitted (offline CI / loopback sessions).
            setting_engine.set_include_loopback_candidate(true);
        }

        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_setting_engine(setting_engine)
            .build();

        let ice_servers = if self.config.ice_servers.is_empty() {
            Vec::new()
        } else {
            vec![RTCIceServer {
                urls: self.config.ice_servers.clone(),
                ..Default::default()
            }]
        };
        let rtc_config = RTCConfiguration {
            ice_servers,
            ..Default::default()
        };

        let pc = api.new_peer_connection(rtc_config).await?;
        Ok(Arc::new(pc))
    }

    fn install_connection_state_hook(
        &self,
        pc: &Arc<RTCPeerConnection>,
        peer_id: PeerId,
        readiness: Arc<Mutex<DualChannelReadiness>>,
    ) {
        let transport = self.clone();
        pc.on_peer_connection_state_change(Box::new(move |state: RTCPeerConnectionState| {
            let transport = transport.clone();
            let readiness = Arc::clone(&readiness);
            Box::pin(async move {
                if matches!(
                    state,
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed
                ) {
                    transport.emit_closed(peer_id, &readiness);
                }
            })
        }));
    }

    fn emit_closed(&self, peer_id: PeerId, readiness: &Arc<Mutex<DualChannelReadiness>>) {
        let should_emit = {
            let _dispatch_guard = self.dispatch_lock.lock().unwrap_or_else(|e| e.into_inner());
            let first_close = readiness
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .mark_closed();
            if first_close {
                (self.on_event)(NativeTransportEvent::PeerDisconnected {
                    peer_id,
                    now_us: self.clock.now_us(),
                });
            }
            first_close
        };

        if should_emit {
            let removed = self
                .peers
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&peer_id);
            if let Some(mut peer_handle) = removed {
                peer_handle.close_and_detach(&self.handle, false);
            }
        }
    }

    fn attach_channel_callbacks(
        &self,
        dc: &Arc<RTCDataChannel>,
        peer_id: PeerId,
        kind: ChannelKind,
        readiness: Arc<Mutex<DualChannelReadiness>>,
    ) -> bool {
        let open_readiness = Arc::clone(&readiness);
        let open_dispatch = Arc::clone(&self.dispatch_lock);
        let open_cb = Arc::clone(&self.on_event);
        let clock = self.clock;
        dc.on_open(Box::new(move || {
            let open_readiness = Arc::clone(&open_readiness);
            let open_dispatch = Arc::clone(&open_dispatch);
            let open_cb = Arc::clone(&open_cb);
            Box::pin(async move {
                let _dispatch_guard = open_dispatch.lock().unwrap_or_else(|e| e.into_inner());
                let events = open_readiness
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .mark_open(peer_id, kind, clock.now_us());
                for ev in events {
                    open_cb(ev);
                }
            })
        }));

        let msg_readiness = Arc::clone(&readiness);
        let msg_dispatch = Arc::clone(&self.dispatch_lock);
        let msg_cb = Arc::clone(&self.on_event);
        dc.on_message(Box::new(move |msg: DataChannelMessage| {
            let msg_readiness = Arc::clone(&msg_readiness);
            let msg_dispatch = Arc::clone(&msg_dispatch);
            let msg_cb = Arc::clone(&msg_cb);
            Box::pin(async move {
                let packet_ev = NativeTransportEvent::PacketReceived {
                    peer_id,
                    channel: kind,
                    now_us: clock.now_us(),
                    bytes: msg.data.to_vec(),
                };
                let _dispatch_guard = msg_dispatch.lock().unwrap_or_else(|e| e.into_inner());
                let to_emit = msg_readiness
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .on_packet(packet_ev);
                if let Some(ev) = to_emit {
                    msg_cb(ev);
                }
            })
        }));

        let close_transport = self.clone();
        let close_readiness = Arc::clone(&readiness);
        dc.on_close(Box::new(move || {
            let close_transport = close_transport.clone();
            let close_readiness = Arc::clone(&close_readiness);
            Box::pin(async move {
                close_transport.emit_closed(peer_id, &close_readiness);
            })
        }));

        dc.ready_state() == RTCDataChannelState::Open
    }

    fn allocate_peer_id(&self) -> PeerId {
        let id = self.next_peer_id.fetch_add(1, Ordering::Relaxed);
        if id == HOST_PEER_ID {
            self.next_peer_id.fetch_add(1, Ordering::Relaxed)
        } else {
            id
        }
    }
}

impl WebRtcTransport for NativeWebRtcTransport {
    type Error = NativeTransportError;

    async fn create_offer(&mut self) -> Result<(PeerId, String), Self::Error> {
        let peer_id = self.allocate_peer_id();
        let pc = self.build_peer_connection().await?;
        let readiness = Arc::new(Mutex::new(DualChannelReadiness::default()));

        self.install_connection_state_hook(&pc, peer_id, Arc::clone(&readiness));

        let rt_init = RTCDataChannelInit {
            ordered: Some(false),
            max_retransmits: Some(0),
            ..Default::default()
        };
        let rt_dc = pc
            .create_data_channel(REALTIME_CHANNEL_LABEL, Some(rt_init))
            .await?;
        let realtime = ChannelWriter::spawn(Arc::clone(&rt_dc), &self.handle);

        let rel_init = RTCDataChannelInit {
            ordered: Some(true),
            ..Default::default()
        };
        let rel_dc = pc
            .create_data_channel(RELIABLE_CHANNEL_LABEL, Some(rel_init))
            .await?;
        let reliable = ChannelWriter::spawn(Arc::clone(&rel_dc), &self.handle);

        // Register peer + both channel writers BEFORE attaching callbacks or applying the answer
        // so `PeerConnected` and immediate sends never observe a half-populated `PeerHandle`.
        self.peers.lock().unwrap_or_else(|e| e.into_inner()).insert(
            peer_id,
            PeerHandle {
                pc: Arc::clone(&pc),
                realtime: Some(realtime),
                reliable: Some(reliable),
                readiness: Arc::clone(&readiness),
            },
        );

        let rt_open = self.attach_channel_callbacks(
            &rt_dc,
            peer_id,
            ChannelKind::Realtime,
            Arc::clone(&readiness),
        );
        let rel_open = self.attach_channel_callbacks(
            &rel_dc,
            peer_id,
            ChannelKind::Reliable,
            Arc::clone(&readiness),
        );

        let offer_result = async {
            let offer = pc.create_offer(None).await?;
            let mut gather_rx = pc.gathering_complete_promise().await;
            pc.set_local_description(offer).await?;
            let timeout = Duration::from_millis(u64::from(self.config.ice_gather_timeout_ms));
            let _ = tokio::time::timeout(timeout, gather_rx.recv()).await;
            let gathered_sdp = pc
                .local_description()
                .await
                .ok_or(NativeTransportError::MissingLocalDescription)?
                .sdp;
            Ok::<String, NativeTransportError>(gathered_sdp)
        }
        .await;

        let gathered_sdp = match offer_result {
            Ok(sdp) => sdp,
            Err(err) => {
                self.close(peer_id);
                return Err(err);
            }
        };

        if rt_open || rel_open {
            let _dispatch_guard = self.dispatch_lock.lock().unwrap_or_else(|e| e.into_inner());
            let mut ready_events = Vec::new();
            let mut guard = readiness.lock().unwrap_or_else(|e| e.into_inner());
            if rt_open {
                ready_events.extend(guard.mark_open(
                    peer_id,
                    ChannelKind::Realtime,
                    self.clock.now_us(),
                ));
            }
            if rel_open {
                ready_events.extend(guard.mark_open(
                    peer_id,
                    ChannelKind::Reliable,
                    self.clock.now_us(),
                ));
            }
            drop(guard);
            for ev in ready_events {
                (self.on_event)(ev);
            }
        }

        Ok((peer_id, gathered_sdp))
    }

    async fn accept_offer(&mut self, remote_sdp: &str) -> Result<(PeerId, String), Self::Error> {
        let peer_id = HOST_PEER_ID;
        self.close(peer_id);

        let pc = self.build_peer_connection().await?;
        let readiness = Arc::new(Mutex::new(DualChannelReadiness::default()));

        self.install_connection_state_hook(&pc, peer_id, Arc::clone(&readiness));

        let transport_ctx = self.clone();
        let readiness_ref = Arc::clone(&readiness);

        pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
            let label = dc.label();
            let kind = if label == REALTIME_CHANNEL_LABEL {
                ChannelKind::Realtime
            } else if label == RELIABLE_CHANNEL_LABEL {
                ChannelKind::Reliable
            } else {
                return Box::pin(async {});
            };

            let writer = ChannelWriter::spawn(Arc::clone(&dc), &transport_ctx.handle);
            let orphan = {
                let mut peers = transport_ctx
                    .peers
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(peer) = peers.get_mut(&peer_id) {
                    match kind {
                        ChannelKind::Realtime => peer.realtime = Some(writer),
                        ChannelKind::Reliable => peer.reliable = Some(writer),
                    }
                    None
                } else {
                    Some(writer)
                }
            };

            if let Some(mut orphan) = orphan {
                let (dc, task_opt) = orphan.take_parts();
                drop(transport_ctx.handle.spawn(async move {
                    if let Some(task) = task_opt {
                        task.abort();
                    }
                    let _ = dc.close().await;
                }));
                return Box::pin(async {});
            }

            // Only attach callbacks & emit `PeerConnected` AFTER `writer` is registered in
            // `peers` so `GuestCore::on_host_connected` can immediately send `PeerHello`.
            let already_open = transport_ctx.attach_channel_callbacks(
                &dc,
                peer_id,
                kind,
                Arc::clone(&readiness_ref),
            );

            if already_open {
                let _dispatch_guard = transport_ctx
                    .dispatch_lock
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let events = readiness_ref
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .mark_open(peer_id, kind, transport_ctx.clock.now_us());
                for ev in events {
                    (transport_ctx.on_event)(ev);
                }
            }

            Box::pin(async {})
        }));

        // Register peer slot before setting remote description so early `on_data_channel` events attach cleanly.
        self.peers.lock().unwrap_or_else(|e| e.into_inner()).insert(
            peer_id,
            PeerHandle {
                pc: Arc::clone(&pc),
                realtime: None,
                reliable: None,
                readiness,
            },
        );

        let answer_result = async {
            let remote_desc = RTCSessionDescription::offer(remote_sdp.to_owned())
                .map_err(|e| NativeTransportError::InvalidSdp(e.to_string()))?;
            pc.set_remote_description(remote_desc).await?;
            let answer = pc.create_answer(None).await?;
            let mut gather_rx = pc.gathering_complete_promise().await;
            pc.set_local_description(answer).await?;
            let timeout = Duration::from_millis(u64::from(self.config.ice_gather_timeout_ms));
            let _ = tokio::time::timeout(timeout, gather_rx.recv()).await;
            let gathered_sdp = pc
                .local_description()
                .await
                .ok_or(NativeTransportError::MissingLocalDescription)?
                .sdp;
            Ok::<String, NativeTransportError>(gathered_sdp)
        }
        .await;

        match answer_result {
            Ok(sdp) => Ok((peer_id, sdp)),
            Err(err) => {
                self.close(peer_id);
                Err(err)
            }
        }
    }

    async fn apply_answer(&mut self, peer_id: PeerId, remote_sdp: &str) -> Result<(), Self::Error> {
        let pc = self
            .peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&peer_id)
            .map(|h| Arc::clone(&h.pc))
            .ok_or(NativeTransportError::UnknownPeer(peer_id))?;

        let remote_desc = RTCSessionDescription::answer(remote_sdp.to_owned())
            .map_err(|e| NativeTransportError::InvalidSdp(e.to_string()))?;
        pc.set_remote_description(remote_desc).await?;
        Ok(())
    }

    fn send(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: &[u8],
    ) -> Result<(), Self::Error> {
        let peers = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        let peer = peers
            .get(&peer_id)
            .ok_or(NativeTransportError::UnknownPeer(peer_id))?;
        let writer = match channel {
            ChannelKind::Realtime => peer.realtime.as_ref(),
            ChannelKind::Reliable => peer.reliable.as_ref(),
        }
        .ok_or(NativeTransportError::ChannelNotOpen { peer_id, channel })?;

        writer.enqueue(peer_id, channel, bytes)
    }

    fn close(&mut self, peer_id: PeerId) {
        let removed = self
            .peers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&peer_id);
        if let Some(mut handle) = removed {
            handle.close_and_detach(&self.handle, true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jamconnector_core::{
        ANSWER_PREFIX, CompactSdpKind, MAX_QR_PAYLOAD_CHARS, OFFER_PREFIX, compress_sdp_to_qr,
        decompress_qr_to_sdp,
    };

    #[test]
    fn default_config_uses_3000ms_ice_timeout_and_redundant_stun_servers() {
        let cfg = NativeTransportConfig::default();
        assert_eq!(cfg.ice_gather_timeout_ms, 3_000);
        assert_eq!(cfg.ice_servers.len(), 3);
    }

    #[test]
    fn dual_channel_readiness_emits_connected_once_when_both_channels_open_in_either_order() {
        // Reliable opens first, then Realtime
        let mut r = DualChannelReadiness::default();
        assert!(r.mark_open(1, ChannelKind::Reliable, 100).is_empty());
        assert!(r.mark_open(1, ChannelKind::Reliable, 110).is_empty());
        assert_eq!(
            r.mark_open(1, ChannelKind::Realtime, 200),
            vec![NativeTransportEvent::PeerConnected {
                peer_id: 1,
                now_us: 200,
            }]
        );
        assert!(r.mark_open(1, ChannelKind::Realtime, 210).is_empty());
        assert!(r.mark_closed());
        assert!(!r.mark_closed());

        // Realtime opens first, then Reliable
        let mut r2 = DualChannelReadiness::default();
        assert!(r2.mark_open(2, ChannelKind::Realtime, 100).is_empty());
        assert_eq!(
            r2.mark_open(2, ChannelKind::Reliable, 200),
            vec![NativeTransportEvent::PeerConnected {
                peer_id: 2,
                now_us: 200,
            }]
        );
    }

    #[test]
    fn dual_channel_readiness_buffers_early_packets_until_both_channels_open() {
        let mut r = DualChannelReadiness::default();
        assert!(r.mark_open(2, ChannelKind::Reliable, 1_000).is_empty());

        let hello_pkt = NativeTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Reliable,
            now_us: 1_500,
            bytes: vec![0xAA, 0xBB],
        };
        assert!(r.on_packet(hello_pkt.clone()).is_none());

        let flushed = r.mark_open(2, ChannelKind::Realtime, 2_000);
        assert_eq!(
            flushed,
            vec![
                NativeTransportEvent::PeerConnected {
                    peer_id: 2,
                    now_us: 2_000,
                },
                hello_pkt,
            ]
        );

        let ping_pkt = NativeTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Realtime,
            now_us: 3_000,
            bytes: vec![0x01],
        };
        assert_eq!(r.on_packet(ping_pkt.clone()), Some(ping_pkt));

        assert!(r.mark_closed());
        let late_pkt = NativeTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Reliable,
            now_us: 4_000,
            bytes: vec![0x02],
        };
        assert!(r.on_packet(late_pkt).is_none());
    }

    #[test]
    fn dual_channel_readiness_caps_pre_connect_buffer_and_clears_on_close() {
        let mut r = DualChannelReadiness::default();
        for i in 0..(MAX_PENDING_PRECONNECT_PACKETS + 10) {
            let pkt = NativeTransportEvent::PacketReceived {
                peer_id: 3,
                channel: ChannelKind::Reliable,
                now_us: i as u64,
                bytes: vec![i as u8],
            };
            assert!(r.on_packet(pkt).is_none());
        }
        assert_eq!(r.pending_packets.len(), MAX_PENDING_PRECONNECT_PACKETS);

        assert!(r.mark_closed());
        assert!(r.pending_packets.is_empty());
        assert!(r.mark_open(3, ChannelKind::Reliable, 999).is_empty());
        assert!(r.mark_open(3, ChannelKind::Realtime, 1_000).is_empty());
    }

    #[tokio::test]
    async fn webrtc_offer_answer_round_trips_compact_sdp_under_600_chars() {
        let cfg = NativeTransportConfig {
            ice_servers: Vec::new(),
            ice_gather_timeout_ms: DEFAULT_ICE_GATHER_TIMEOUT_MS,
        };
        let mut host = NativeWebRtcTransport::new(cfg.clone(), |_| {}).expect("host transport");
        let mut guest = NativeWebRtcTransport::new(cfg, |_| {}).expect("guest transport");

        let (peer_id, raw_offer) = host.create_offer().await.expect("create offer");
        assert!(peer_id >= 1);

        let offer_qr =
            compress_sdp_to_qr(&raw_offer, CompactSdpKind::Offer).expect("compress offer");
        assert!(offer_qr.starts_with(OFFER_PREFIX));
        assert!(
            offer_qr.len() < MAX_QR_PAYLOAD_CHARS,
            "JC1 payload exceeded {MAX_QR_PAYLOAD_CHARS} chars: {}",
            offer_qr.len()
        );

        let (offer_kind, reconstructed_offer) =
            decompress_qr_to_sdp(&offer_qr).expect("decompress offer");
        assert_eq!(offer_kind, CompactSdpKind::Offer);
        assert!(
            RTCSessionDescription::offer(reconstructed_offer.clone()).is_ok(),
            "reconstructed offer must parse as RTCSessionDescription"
        );

        let (host_id, raw_answer) = guest
            .accept_offer(&reconstructed_offer)
            .await
            .expect("accept reconstructed offer");
        assert_eq!(host_id, HOST_PEER_ID);

        let answer_qr =
            compress_sdp_to_qr(&raw_answer, CompactSdpKind::Answer).expect("compress answer");
        assert!(answer_qr.starts_with(ANSWER_PREFIX));
        assert!(
            answer_qr.len() < MAX_QR_PAYLOAD_CHARS,
            "JA1 payload exceeded {MAX_QR_PAYLOAD_CHARS} chars: {}",
            answer_qr.len()
        );

        let (answer_kind, reconstructed_answer) =
            decompress_qr_to_sdp(&answer_qr).expect("decompress answer");
        assert_eq!(answer_kind, CompactSdpKind::Answer);
        assert!(
            RTCSessionDescription::answer(reconstructed_answer.clone()).is_ok(),
            "reconstructed answer must parse as RTCSessionDescription"
        );

        host.apply_answer(peer_id, &reconstructed_answer)
            .await
            .expect("apply reconstructed answer");

        host.close_all();
        guest.close_all();
    }
}
