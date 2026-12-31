//! Browser `web-sys` [`WebRtcTransport`] implementation for JamConnect.
//!
//! Opens two WebRTC DataChannels per peer:
//! * `jam-realtime`: `ordered: false`, `maxRetransmits: 0` (clock pings/pongs, MIDI)
//! * `jam-reliable`: `ordered: true`, reliable (handshake, transport, patterns, permissions, roster)
//!
//! ICE gathering waits for completion up to [`DEFAULT_ICE_GATHER_TIMEOUT_MS`] (3,000 ms) so
//! serverless QR Offers and Answers contain gathered candidates (including STUN `srflx` on
//! mobile/Android networks) without stalling.

use jamconnector_core::{
    ChannelKind, HOST_PEER_ID, PeerId, WebRtcTransport, prefer_musical_opus_sdp,
};
use js_sys::{Array, ArrayBuffer, Object, Promise, Reflect, Uint8Array};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::fmt;
use std::rc::Rc;
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen::closure::Closure;
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    MediaStream, MediaStreamTrack, MessageEvent, RtcConfiguration, RtcDataChannel,
    RtcDataChannelEvent, RtcDataChannelInit, RtcDataChannelState, RtcDataChannelType,
    RtcIceCandidateInit, RtcIceConnectionState, RtcIceGatheringState, RtcPeerConnection,
    RtcPeerConnectionIceEvent, RtcPeerConnectionState, RtcSdpType, RtcSessionDescriptionInit,
    RtcTrackEvent,
};

/// DataChannel label for unordered, zero-retransmit real-time packets.
pub const REALTIME_CHANNEL_LABEL: &str = "jam-realtime";
/// DataChannel label for ordered, reliable session and transport packets.
pub const RELIABLE_CHANNEL_LABEL: &str = "jam-reliable";
/// Default ICE gathering timeout before returning the local SDP (3,000 ms; resolves early on `Complete`).
pub const DEFAULT_ICE_GATHER_TIMEOUT_MS: u32 = 3_000;
/// Default public STUN servers used when callers do not pass custom `iceServers`.
pub const DEFAULT_STUN_SERVERS: &[&str] = &[
    "stun:stun.l.google.com:19302",
    "stun:stun1.l.google.com:19302",
    "stun:stun2.l.google.com:19302",
];

/// Return the default STUN server list as owned `String`s.
pub fn default_ice_servers() -> Vec<String> {
    DEFAULT_STUN_SERVERS
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

/// Configuration for [`WasmWebRtcTransport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WasmTransportConfig {
    /// STUN/TURN server URLs passed to `RTCPeerConnection` (e.g., `"stun:stun.l.google.com:19302"`).
    pub ice_servers: Vec<String>,
    /// Maximum time (milliseconds) to wait for ICE candidate gathering before returning SDP.
    pub ice_gather_timeout_ms: u32,
}

impl Default for WasmTransportConfig {
    fn default() -> Self {
        Self {
            ice_servers: default_ice_servers(),
            ice_gather_timeout_ms: DEFAULT_ICE_GATHER_TIMEOUT_MS,
        }
    }
}

/// Asynchronous browser WebRTC events forwarded to the JamConnect driver loop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WasmTransportEvent {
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
    /// Underlying `RTCPeerConnection` ICE or connection state changed (diagnostics / failure surfacing).
    ConnectionStateChanged {
        peer_id: PeerId,
        ice_state: String,
        connection_state: String,
    },
}

/// Asynchronous browser `jam-audio` events forwarded to `WasmJamConnector`.
#[derive(Debug, Clone)]
pub enum WasmAudioEvent {
    /// Local ICE candidate gathered on a `jam-audio` connection.
    IceCandidate {
        peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    },
    /// Remote Opus audio stream arrived from `peer_id` (Mixer side).
    RemoteStream {
        peer_id: PeerId,
        stream: MediaStream,
    },
    /// Remote audio stream from `peer_id` closed cleanly.
    RemoteStreamRemoved { peer_id: PeerId },
}

/// Errors produced by [`WasmWebRtcTransport`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WasmTransportError {
    JsError(String),
    UnknownPeer(PeerId),
    ChannelNotOpen {
        peer_id: PeerId,
        channel: ChannelKind,
    },
    MissingLocalDescription,
}

impl fmt::Display for WasmTransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::JsError(msg) => write!(f, "WebRTC JS error: {msg}"),
            Self::UnknownPeer(id) => write!(f, "unknown WebRTC peer {id}"),
            Self::ChannelNotOpen { peer_id, channel } => {
                write!(f, "DataChannel {channel:?} for peer {peer_id} is not open")
            }
            Self::MissingLocalDescription => {
                write!(f, "RTCPeerConnection has no local SDP description")
            }
        }
    }
}

impl std::error::Error for WasmTransportError {}

fn js_err(val: JsValue) -> WasmTransportError {
    let msg = val
        .as_string()
        .or_else(|| {
            js_sys::JSON::stringify(&val)
                .ok()
                .and_then(|s| s.as_string())
        })
        .unwrap_or_else(|| format!("{val:?}"));
    WasmTransportError::JsError(msg)
}

/// Read monotonic browser `performance.now()` in microseconds (`0` if unavailable).
pub fn browser_now_us() -> u64 {
    web_sys::window()
        .and_then(|w| w.performance())
        .map(|p| (p.now().max(0.0) * 1_000.0).round() as u64)
        .unwrap_or(0)
}

/// Maximum number of packets buffered on one DataChannel while waiting for the sibling
/// DataChannel to finish opening.
const MAX_PENDING_PRECONNECT_PACKETS: usize = 64;

/// Tracks dual-channel readiness so `PeerConnected` fires once both `jam-realtime` and
/// `jam-reliable` are open, pre-ready packets are buffered and flushed strictly after
/// `PeerConnected`, and `PeerDisconnected` fires at most once.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct DualChannelReadiness {
    realtime_open: bool,
    reliable_open: bool,
    connected_emitted: bool,
    disconnected_emitted: bool,
    pending_packets: Vec<WasmTransportEvent>,
}

impl DualChannelReadiness {
    fn mark_open(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
    ) -> Vec<WasmTransportEvent> {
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
            events.push(WasmTransportEvent::PeerConnected { peer_id, now_us });
            events.append(&mut self.pending_packets);
            events
        } else {
            Vec::new()
        }
    }

    fn on_packet(&mut self, event: WasmTransportEvent) -> Option<WasmTransportEvent> {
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

type EventHandler = Rc<dyn Fn(WasmTransportEvent)>;

struct ChannelHandles {
    channel: RtcDataChannel,
    _on_open: Closure<dyn FnMut()>,
    _on_message: Closure<dyn FnMut(MessageEvent)>,
    _on_close: Closure<dyn FnMut()>,
}

struct PeerHandle {
    generation: u64,
    pc: RtcPeerConnection,
    realtime: Option<ChannelHandles>,
    reliable: Option<ChannelHandles>,
    readiness: Rc<RefCell<DualChannelReadiness>>,
    _on_data_channel: Option<Closure<dyn FnMut(RtcDataChannelEvent)>>,
    _on_ice_connection_state_change: Option<StateChangeClosure>,
    _on_connection_state_change: Option<StateChangeClosure>,
}

type StateChangeClosure = Closure<dyn FnMut()>;
type ConnectionStateClosures = (StateChangeClosure, StateChangeClosure);

impl PeerHandle {
    fn close_and_detach(&mut self) {
        self.readiness.borrow_mut().mark_closed();
        if let Some(ch) = self.realtime.take() {
            ch.channel.set_onopen(None);
            ch.channel.set_onmessage(None);
            ch.channel.set_onclose(None);
            ch.channel.close();
        }
        if let Some(ch) = self.reliable.take() {
            ch.channel.set_onopen(None);
            ch.channel.set_onmessage(None);
            ch.channel.set_onclose(None);
            ch.channel.close();
        }
        self.pc.set_ondatachannel(None);
        self.pc.set_onicecandidate(None);
        self.pc.set_onicegatheringstatechange(None);
        self.pc.set_oniceconnectionstatechange(None);
        self.pc.set_onconnectionstatechange(None);
        self.pc.close();
        self._on_data_channel = None;
        self._on_ice_connection_state_change = None;
        self._on_connection_state_change = None;
    }
}

type AudioEventHandler = Rc<dyn Fn(WasmAudioEvent)>;

#[derive(Debug, Clone)]
struct PendingAudioIce {
    candidate: String,
    sdp_mid: Option<String>,
    sdp_mline_index: Option<u16>,
}

struct AudioPeerHandle {
    generation: u64,
    pc: RtcPeerConnection,
    remote_desc_set: bool,
    pending_ice: Vec<PendingAudioIce>,
    has_remote_stream: bool,
    _on_ice: Option<Closure<dyn FnMut(RtcPeerConnectionIceEvent)>>,
    _on_track: Option<Closure<dyn FnMut(RtcTrackEvent)>>,
}

impl AudioPeerHandle {
    fn close_and_detach(&mut self) -> bool {
        self.pc.set_onicecandidate(None);
        self.pc.set_ontrack(None);
        self.pc.close();
        self._on_ice = None;
        self._on_track = None;
        std::mem::take(&mut self.has_remote_stream)
    }
}

/// Browser `RTCPeerConnection` transport implementing [`WebRtcTransport`].
///
/// Cloning shares the underlying peer table so async handshake operations can run
/// without holding any outer `RefCell` borrow across `.await` points.
#[derive(Clone)]
pub struct WasmWebRtcTransport {
    config: WasmTransportConfig,
    peers: Rc<RefCell<BTreeMap<PeerId, PeerHandle>>>,
    next_peer_id: Rc<Cell<PeerId>>,
    next_peer_gen: Rc<Cell<u64>>,
    transport_gen: Rc<Cell<u64>>,
    on_event: EventHandler,
    audio_peers: Rc<RefCell<BTreeMap<PeerId, AudioPeerHandle>>>,
    early_audio_ice: Rc<RefCell<BTreeMap<PeerId, Vec<PendingAudioIce>>>>,
    next_audio_gen: Rc<Cell<u64>>,
    on_audio_event: Rc<RefCell<Option<AudioEventHandler>>>,
}

impl WasmWebRtcTransport {
    /// Construct a new browser WebRTC transport forwarding channel events to `on_event`.
    pub fn new<F>(config: WasmTransportConfig, on_event: F) -> Self
    where
        F: Fn(WasmTransportEvent) + 'static,
    {
        Self {
            config,
            peers: Rc::new(RefCell::new(BTreeMap::new())),
            next_peer_id: Rc::new(Cell::new(1)),
            next_peer_gen: Rc::new(Cell::new(1)),
            transport_gen: Rc::new(Cell::new(1)),
            on_event: Rc::new(on_event),
            audio_peers: Rc::new(RefCell::new(BTreeMap::new())),
            early_audio_ice: Rc::new(RefCell::new(BTreeMap::new())),
            next_audio_gen: Rc::new(Cell::new(1)),
            on_audio_event: Rc::new(RefCell::new(None)),
        }
    }

    /// Close all active peer connections and detach JS callbacks.
    pub fn close_all(&mut self) {
        self.transport_gen
            .set(self.transport_gen.get().wrapping_add(1));
        let mut peers = self.peers.borrow_mut();
        for handle in peers.values_mut() {
            handle.close_and_detach();
        }
        peers.clear();
    }

    fn build_peer_connection(&self) -> Result<RtcPeerConnection, WasmTransportError> {
        let rtc_config = RtcConfiguration::new();
        if !self.config.ice_servers.is_empty() {
            let servers = Array::new();
            for url in &self.config.ice_servers {
                let server = Object::new();
                Reflect::set(&server, &JsValue::from_str("urls"), &JsValue::from_str(url))
                    .map_err(js_err)?;
                servers.push(&server);
            }
            rtc_config.set_ice_servers(&servers);
        }
        RtcPeerConnection::new_with_configuration(&rtc_config).map_err(js_err)
    }

    fn attach_channel(
        dc: RtcDataChannel,
        peer_id: PeerId,
        kind: ChannelKind,
        readiness: Rc<RefCell<DualChannelReadiness>>,
        on_event: EventHandler,
    ) -> (ChannelHandles, bool) {
        dc.set_binary_type(RtcDataChannelType::Arraybuffer);

        let on_open_readiness = Rc::clone(&readiness);
        let on_open_cb = Rc::clone(&on_event);
        let on_open = Closure::<dyn FnMut()>::new(move || {
            let events = on_open_readiness
                .borrow_mut()
                .mark_open(peer_id, kind, browser_now_us());
            for ev in events {
                on_open_cb(ev);
            }
        });
        dc.set_onopen(Some(on_open.as_ref().unchecked_ref()));

        let on_msg_readiness = Rc::clone(&readiness);
        let on_msg_cb = Rc::clone(&on_event);
        let on_message = Closure::<dyn FnMut(MessageEvent)>::new(move |ev: MessageEvent| {
            let data = ev.data();
            let bytes = if let Ok(buf) = data.clone().dyn_into::<ArrayBuffer>() {
                Uint8Array::new(&buf).to_vec()
            } else if let Ok(arr) = data.dyn_into::<Uint8Array>() {
                arr.to_vec()
            } else {
                return;
            };
            let packet_ev = WasmTransportEvent::PacketReceived {
                peer_id,
                channel: kind,
                now_us: browser_now_us(),
                bytes,
            };
            let to_emit = on_msg_readiness.borrow_mut().on_packet(packet_ev);
            if let Some(ev) = to_emit {
                on_msg_cb(ev);
            }
        });
        dc.set_onmessage(Some(on_message.as_ref().unchecked_ref()));

        let on_close_readiness = Rc::clone(&readiness);
        let on_close_cb = Rc::clone(&on_event);
        let on_close = Closure::<dyn FnMut()>::new(move || {
            if on_close_readiness.borrow_mut().mark_closed() {
                on_close_cb(WasmTransportEvent::PeerDisconnected {
                    peer_id,
                    now_us: browser_now_us(),
                });
            }
        });
        dc.set_onclose(Some(on_close.as_ref().unchecked_ref()));

        // Report whether the channel is already open so the caller can store the handle
        // in `self.peers` *before* emitting `PeerConnected` (otherwise immediate sends
        // such as `PeerHello` would fail with `ChannelNotOpen`).
        let already_open = dc.ready_state() == RtcDataChannelState::Open;

        (
            ChannelHandles {
                channel: dc,
                _on_open: on_open,
                _on_message: on_message,
                _on_close: on_close,
            },
            already_open,
        )
    }

    fn attach_connection_state_listeners(
        pc: &RtcPeerConnection,
        peer_id: PeerId,
        on_event: EventHandler,
    ) -> ConnectionStateClosures {
        let last_state: Rc<RefCell<Option<(&'static str, &'static str)>>> =
            Rc::new(RefCell::new(None));

        fn emit_if_changed(
            peer_id: PeerId,
            pc: &RtcPeerConnection,
            last: &Rc<RefCell<Option<(&'static str, &'static str)>>>,
            cb: &EventHandler,
        ) {
            let ice = ice_connection_state_str(pc.ice_connection_state());
            let conn = peer_connection_state_str(pc.connection_state());
            let mut prev = last.borrow_mut();
            if *prev == Some((ice, conn)) {
                return;
            }
            *prev = Some((ice, conn));
            drop(prev);
            cb(WasmTransportEvent::ConnectionStateChanged {
                peer_id,
                ice_state: ice.to_string(),
                connection_state: conn.to_string(),
            });
        }

        let pc_ice = pc.clone();
        let last_ice = Rc::clone(&last_state);
        let cb_ice = Rc::clone(&on_event);
        let on_ice_state = Closure::<dyn FnMut()>::new(move || {
            emit_if_changed(peer_id, &pc_ice, &last_ice, &cb_ice);
        });
        pc.set_oniceconnectionstatechange(Some(on_ice_state.as_ref().unchecked_ref()));

        let pc_conn = pc.clone();
        let last_conn = Rc::clone(&last_state);
        let cb_conn = Rc::clone(&on_event);
        let on_conn_state = Closure::<dyn FnMut()>::new(move || {
            emit_if_changed(peer_id, &pc_conn, &last_conn, &cb_conn);
        });
        pc.set_onconnectionstatechange(Some(on_conn_state.as_ref().unchecked_ref()));

        (on_ice_state, on_conn_state)
    }
}

fn ice_connection_state_str(state: RtcIceConnectionState) -> &'static str {
    match state {
        RtcIceConnectionState::New => "new",
        RtcIceConnectionState::Checking => "checking",
        RtcIceConnectionState::Connected => "connected",
        RtcIceConnectionState::Completed => "completed",
        RtcIceConnectionState::Failed => "failed",
        RtcIceConnectionState::Disconnected => "disconnected",
        RtcIceConnectionState::Closed => "closed",
        _ => "unknown",
    }
}

fn peer_connection_state_str(state: RtcPeerConnectionState) -> &'static str {
    match state {
        RtcPeerConnectionState::New => "new",
        RtcPeerConnectionState::Connecting => "connecting",
        RtcPeerConnectionState::Connected => "connected",
        RtcPeerConnectionState::Disconnected => "disconnected",
        RtcPeerConnectionState::Failed => "failed",
        RtcPeerConnectionState::Closed => "closed",
        _ => "unknown",
    }
}

impl WebRtcTransport for WasmWebRtcTransport {
    type Error = WasmTransportError;

    async fn create_offer(&mut self) -> Result<(PeerId, String), Self::Error> {
        let transport_gen = self.transport_gen.get();
        let peer_id = self.next_peer_id.get();
        self.next_peer_id.set(peer_id.saturating_add(1));
        let peer_gen = self.next_peer_gen.get();
        self.next_peer_gen.set(peer_gen.wrapping_add(1));

        let pc = self.build_peer_connection()?;
        let readiness = Rc::new(RefCell::new(DualChannelReadiness::default()));
        let (on_ice_state, on_conn_state) =
            Self::attach_connection_state_listeners(&pc, peer_id, Rc::clone(&self.on_event));

        // Create `jam-realtime`: ordered = false, maxRetransmits = 0
        let rt_init = RtcDataChannelInit::new();
        rt_init.set_ordered(false);
        rt_init.set_max_retransmits(0);
        let rt_dc = pc.create_data_channel_with_data_channel_dict(REALTIME_CHANNEL_LABEL, &rt_init);
        let (realtime, rt_open) = Self::attach_channel(
            rt_dc,
            peer_id,
            ChannelKind::Realtime,
            Rc::clone(&readiness),
            Rc::clone(&self.on_event),
        );

        // Create `jam-reliable`: ordered = true, reliable
        let rel_init = RtcDataChannelInit::new();
        rel_init.set_ordered(true);
        let rel_dc =
            pc.create_data_channel_with_data_channel_dict(RELIABLE_CHANNEL_LABEL, &rel_init);
        let (reliable, rel_open) = Self::attach_channel(
            rel_dc,
            peer_id,
            ChannelKind::Reliable,
            Rc::clone(&readiness),
            Rc::clone(&self.on_event),
        );

        let mut handle = PeerHandle {
            generation: peer_gen,
            pc: pc.clone(),
            realtime: Some(realtime),
            reliable: Some(reliable),
            readiness: Rc::clone(&readiness),
            _on_data_channel: None,
            _on_ice_connection_state_change: Some(on_ice_state),
            _on_connection_state_change: Some(on_conn_state),
        };

        let offer_val = match JsFuture::from(pc.create_offer()).await {
            Ok(v) => v,
            Err(e) => {
                handle.close_and_detach();
                return Err(js_err(e));
            }
        };
        let offer_sdp = match Reflect::get(&offer_val, &JsValue::from_str("sdp"))
            .map_err(js_err)
            .and_then(|v| {
                v.as_string()
                    .ok_or(WasmTransportError::MissingLocalDescription)
            }) {
            Ok(sdp) => sdp,
            Err(e) => {
                handle.close_and_detach();
                return Err(e);
            }
        };

        let desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
        desc.set_sdp(&offer_sdp);
        if let Err(e) = JsFuture::from(pc.set_local_description(&desc)).await {
            handle.close_and_detach();
            return Err(js_err(e));
        }

        if let Err(e) = wait_for_ice_gathering(&pc, self.config.ice_gather_timeout_ms).await {
            handle.close_and_detach();
            return Err(e);
        }

        // If `close_all()` ran while awaiting ICE gathering, discard this orphaned PC cleanly.
        if self.transport_gen.get() != transport_gen {
            handle.close_and_detach();
            return Err(WasmTransportError::JsError(
                "transport closed while gathering invite ICE candidates".to_string(),
            ));
        }

        let Some(local_desc) = pc.local_description() else {
            handle.close_and_detach();
            return Err(WasmTransportError::MissingLocalDescription);
        };
        let gathered_sdp = local_desc.sdp();

        let readiness_check = Rc::clone(&readiness);
        self.peers.borrow_mut().insert(peer_id, handle);

        let mut ready_events = Vec::new();
        if rt_open {
            ready_events.extend(readiness_check.borrow_mut().mark_open(
                peer_id,
                ChannelKind::Realtime,
                browser_now_us(),
            ));
        }
        if rel_open {
            ready_events.extend(readiness_check.borrow_mut().mark_open(
                peer_id,
                ChannelKind::Reliable,
                browser_now_us(),
            ));
        }
        for ev in ready_events {
            (self.on_event)(ev);
        }

        Ok((peer_id, gathered_sdp))
    }

    async fn accept_offer(&mut self, remote_sdp: &str) -> Result<(PeerId, String), Self::Error> {
        let transport_gen = self.transport_gen.get();
        let peer_id = HOST_PEER_ID;
        self.close(peer_id);
        let peer_gen = self.next_peer_gen.get();
        self.next_peer_gen.set(peer_gen.wrapping_add(1));

        let pc = self.build_peer_connection()?;
        let readiness = Rc::new(RefCell::new(DualChannelReadiness::default()));
        let (on_ice_state, on_conn_state) =
            Self::attach_connection_state_listeners(&pc, peer_id, Rc::clone(&self.on_event));

        let peers_ref = Rc::clone(&self.peers);
        let readiness_ref = Rc::clone(&readiness);
        let on_event_ref = Rc::clone(&self.on_event);

        let on_dc =
            Closure::<dyn FnMut(RtcDataChannelEvent)>::new(move |ev: RtcDataChannelEvent| {
                let dc = ev.channel();
                let label = dc.label();
                let kind = if label == REALTIME_CHANNEL_LABEL {
                    ChannelKind::Realtime
                } else if label == RELIABLE_CHANNEL_LABEL {
                    ChannelKind::Reliable
                } else {
                    return;
                };

                let (handles, already_open) = Self::attach_channel(
                    dc,
                    peer_id,
                    kind,
                    Rc::clone(&readiness_ref),
                    Rc::clone(&on_event_ref),
                );
                let stored = if let Some(peer) = peers_ref
                    .borrow_mut()
                    .get_mut(&peer_id)
                    .filter(|p| p.generation == peer_gen)
                {
                    match kind {
                        ChannelKind::Realtime => peer.realtime = Some(handles),
                        ChannelKind::Reliable => peer.reliable = Some(handles),
                    }
                    true
                } else {
                    false
                };

                // Emit `PeerConnected` (plus any buffered pre-ready packets) only after the
                // channel handle has been stored and the `peers_ref` borrow is released.
                if stored && already_open {
                    let events =
                        readiness_ref
                            .borrow_mut()
                            .mark_open(peer_id, kind, browser_now_us());
                    for ev in events {
                        on_event_ref(ev);
                    }
                }
            });
        pc.set_ondatachannel(Some(on_dc.as_ref().unchecked_ref()));

        // Register peer slot before setting remote description so early `ondatachannel` events attach cleanly.
        self.peers.borrow_mut().insert(
            peer_id,
            PeerHandle {
                generation: peer_gen,
                pc: pc.clone(),
                realtime: None,
                reliable: None,
                readiness,
                _on_data_channel: Some(on_dc),
                _on_ice_connection_state_change: Some(on_ice_state),
                _on_connection_state_change: Some(on_conn_state),
            },
        );

        let is_still_active = || {
            self.transport_gen.get() == transport_gen
                && self
                    .peers
                    .borrow()
                    .get(&peer_id)
                    .is_some_and(|h| h.generation == peer_gen)
        };

        let remote_desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
        remote_desc.set_sdp(remote_sdp);
        if let Err(e) = JsFuture::from(pc.set_remote_description(&remote_desc)).await {
            if is_still_active() {
                self.close(peer_id);
            }
            return Err(js_err(e));
        }
        if !is_still_active() {
            return Err(WasmTransportError::JsError(
                "offer acceptance superseded or closed".to_string(),
            ));
        }

        let answer_val = match JsFuture::from(pc.create_answer()).await {
            Ok(v) => v,
            Err(e) => {
                if is_still_active() {
                    self.close(peer_id);
                }
                return Err(js_err(e));
            }
        };
        let answer_sdp = match Reflect::get(&answer_val, &JsValue::from_str("sdp"))
            .map_err(js_err)
            .and_then(|v| {
                v.as_string()
                    .ok_or(WasmTransportError::MissingLocalDescription)
            }) {
            Ok(sdp) => sdp,
            Err(e) => {
                if is_still_active() {
                    self.close(peer_id);
                }
                return Err(e);
            }
        };

        let local_desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
        local_desc.set_sdp(&answer_sdp);
        if let Err(e) = JsFuture::from(pc.set_local_description(&local_desc)).await {
            if is_still_active() {
                self.close(peer_id);
            }
            return Err(js_err(e));
        }

        wait_for_ice_gathering(&pc, self.config.ice_gather_timeout_ms).await?;

        if !is_still_active() {
            return Err(WasmTransportError::JsError(
                "offer acceptance superseded or closed while gathering ICE candidates".to_string(),
            ));
        }

        let gathered_sdp = pc
            .local_description()
            .ok_or(WasmTransportError::MissingLocalDescription)?
            .sdp();

        Ok((peer_id, gathered_sdp))
    }

    async fn apply_answer(&mut self, peer_id: PeerId, remote_sdp: &str) -> Result<(), Self::Error> {
        let pc = self
            .peers
            .borrow()
            .get(&peer_id)
            .map(|h| h.pc.clone())
            .ok_or(WasmTransportError::UnknownPeer(peer_id))?;

        let desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
        desc.set_sdp(remote_sdp);
        JsFuture::from(pc.set_remote_description(&desc))
            .await
            .map_err(js_err)?;
        Ok(())
    }

    fn send(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: &[u8],
    ) -> Result<(), Self::Error> {
        let peers = self.peers.borrow();
        let peer = peers
            .get(&peer_id)
            .ok_or(WasmTransportError::UnknownPeer(peer_id))?;
        let dc_opt = match channel {
            ChannelKind::Realtime => peer.realtime.as_ref(),
            ChannelKind::Reliable => peer.reliable.as_ref(),
        };
        let dc = dc_opt.ok_or(WasmTransportError::ChannelNotOpen { peer_id, channel })?;
        if dc.channel.ready_state() != RtcDataChannelState::Open {
            return Err(WasmTransportError::ChannelNotOpen { peer_id, channel });
        }
        dc.channel.send_with_u8_array(bytes).map_err(js_err)
    }

    fn close(&mut self, peer_id: PeerId) {
        if let Some(mut handle) = self.peers.borrow_mut().remove(&peer_id) {
            handle.close_and_detach();
        }
    }
}

impl WasmWebRtcTransport {
    /// Register the callback invoked for browser `jam-audio` ICE candidates and remote streams.
    pub fn set_audio_event_handler<F>(&self, handler: F)
    where
        F: Fn(WasmAudioEvent) + 'static,
    {
        *self.on_audio_event.borrow_mut() = Some(Rc::new(handler));
    }

    /// Clear any registered `jam-audio` callback.
    pub fn clear_audio_event_handler(&self) {
        *self.on_audio_event.borrow_mut() = None;
    }

    /// Return the sorted list of remote peer IDs with an active `jam-audio` connection.
    pub fn active_audio_peer_ids(&self) -> Vec<PeerId> {
        self.audio_peers.borrow().keys().copied().collect()
    }

    fn emit_audio_event(&self, event: WasmAudioEvent) {
        let handler = self.on_audio_event.borrow().clone();
        if let Some(cb) = handler {
            cb(event);
        }
    }

    fn next_audio_generation(&self) -> u64 {
        let generation = self.next_audio_gen.get();
        self.next_audio_gen.set(generation.wrapping_add(1));
        generation
    }

    fn is_audio_generation_active(&self, peer_id: PeerId, generation: u64) -> bool {
        self.audio_peers
            .borrow()
            .get(&peer_id)
            .is_some_and(|entry| entry.generation == generation)
    }

    fn remove_audio_if_generation(&self, peer_id: PeerId, generation: u64) {
        let removed = {
            let mut peers = self.audio_peers.borrow_mut();
            if peers
                .get(&peer_id)
                .is_some_and(|entry| entry.generation == generation)
            {
                peers.remove(&peer_id)
            } else {
                None
            }
        };
        if let Some(mut handle) = removed
            && handle.close_and_detach()
        {
            self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved { peer_id });
        }
    }

    fn install_audio_ice_callback(
        &self,
        pc: &RtcPeerConnection,
        remote_peer_id: PeerId,
        generation: u64,
    ) -> Closure<dyn FnMut(RtcPeerConnectionIceEvent)> {
        let transport = self.clone();
        let on_ice = Closure::<dyn FnMut(RtcPeerConnectionIceEvent)>::new(
            move |ev: RtcPeerConnectionIceEvent| {
                let Some(candidate) = ev.candidate() else {
                    return;
                };
                if !transport.is_audio_generation_active(remote_peer_id, generation) {
                    return;
                }
                transport.emit_audio_event(WasmAudioEvent::IceCandidate {
                    peer_id: remote_peer_id,
                    candidate: candidate.candidate(),
                    sdp_mid: candidate.sdp_mid(),
                    sdp_mline_index: candidate.sdp_m_line_index(),
                });
            },
        );
        pc.set_onicecandidate(Some(on_ice.as_ref().unchecked_ref()));
        on_ice
    }

    /// Sender side: open an audio-only `RTCPeerConnection` for `stream`, apply musical Opus SDP
    /// tuning, and return the local Offer SDP.
    pub async fn start_audio_offer(
        &self,
        remote_peer_id: PeerId,
        stream: &MediaStream,
    ) -> Result<String, WasmTransportError> {
        self.close_audio_peer(remote_peer_id);

        let tracks = stream.get_audio_tracks();
        let mut added_tracks = 0u32;
        let pc = self.build_peer_connection()?;
        for idx in 0..tracks.length() {
            if let Ok(track) = tracks.get(idx).dyn_into::<MediaStreamTrack>() {
                let _ = pc.add_track_0(&track, stream);
                added_tracks += 1;
            }
        }
        if added_tracks == 0 {
            pc.close();
            return Err(WasmTransportError::JsError(
                "MediaStream has no audio tracks".to_string(),
            ));
        }

        let generation = self.next_audio_generation();
        let on_ice = self.install_audio_ice_callback(&pc, remote_peer_id, generation);
        let early = self
            .early_audio_ice
            .borrow_mut()
            .remove(&remote_peer_id)
            .unwrap_or_default();

        self.audio_peers.borrow_mut().insert(
            remote_peer_id,
            AudioPeerHandle {
                generation,
                pc: pc.clone(),
                remote_desc_set: false,
                pending_ice: early,
                has_remote_stream: false,
                _on_ice: Some(on_ice),
                _on_track: None,
            },
        );

        let offer_result = async {
            let offer_val = JsFuture::from(pc.create_offer()).await.map_err(js_err)?;
            let raw_sdp = Reflect::get(&offer_val, &JsValue::from_str("sdp"))
                .map_err(js_err)?
                .as_string()
                .ok_or(WasmTransportError::MissingLocalDescription)?;

            let desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
            desc.set_sdp(&raw_sdp);
            JsFuture::from(pc.set_local_description(&desc))
                .await
                .map_err(js_err)?;
            Ok::<String, WasmTransportError>(prefer_musical_opus_sdp(&raw_sdp))
        }
        .await;

        if offer_result.is_err() {
            self.remove_audio_if_generation(remote_peer_id, generation);
        }
        offer_result
    }

    /// Mixer side: accept an audio Offer SDP, emit [`WasmAudioEvent::RemoteStream`] when the
    /// remote track arrives, and return the tuned Answer SDP.
    pub async fn accept_audio_offer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<String, WasmTransportError> {
        let previous = self.audio_peers.borrow_mut().remove(&remote_peer_id);
        if let Some(mut old) = previous
            && old.close_and_detach()
        {
            self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved {
                peer_id: remote_peer_id,
            });
        }

        let pc = self.build_peer_connection()?;
        let generation = self.next_audio_generation();
        let on_ice = self.install_audio_ice_callback(&pc, remote_peer_id, generation);

        let track_transport = self.clone();
        let on_track = Closure::<dyn FnMut(RtcTrackEvent)>::new(move |ev: RtcTrackEvent| {
            let stream = if let Some(first) = ev
                .streams()
                .get(0)
                .dyn_into::<MediaStream>()
                .ok()
                .filter(|_| ev.streams().length() > 0)
            {
                first
            } else {
                let tracks = Array::of1(&ev.track());
                let Ok(fallback) = MediaStream::new_with_tracks(&tracks) else {
                    return;
                };
                fallback
            };

            let should_emit = {
                let mut peers = track_transport.audio_peers.borrow_mut();
                if let Some(entry) = peers
                    .get_mut(&remote_peer_id)
                    .filter(|e| e.generation == generation)
                {
                    entry.has_remote_stream = true;
                    true
                } else {
                    false
                }
            };

            if should_emit {
                track_transport.emit_audio_event(WasmAudioEvent::RemoteStream {
                    peer_id: remote_peer_id,
                    stream,
                });
            }
        });
        pc.set_ontrack(Some(on_track.as_ref().unchecked_ref()));

        let early = self
            .early_audio_ice
            .borrow_mut()
            .remove(&remote_peer_id)
            .unwrap_or_default();
        self.audio_peers.borrow_mut().insert(
            remote_peer_id,
            AudioPeerHandle {
                generation,
                pc: pc.clone(),
                remote_desc_set: false,
                pending_ice: early,
                has_remote_stream: false,
                _on_ice: Some(on_ice),
                _on_track: Some(on_track),
            },
        );

        let answer_result = async {
            let tuned_remote = prefer_musical_opus_sdp(remote_sdp);
            let remote_desc = RtcSessionDescriptionInit::new(RtcSdpType::Offer);
            remote_desc.set_sdp(&tuned_remote);
            JsFuture::from(pc.set_remote_description(&remote_desc))
                .await
                .map_err(js_err)?;

            let buffered_ice = {
                let mut early_more = self
                    .early_audio_ice
                    .borrow_mut()
                    .remove(&remote_peer_id)
                    .unwrap_or_default();
                let mut peers = self.audio_peers.borrow_mut();
                if let Some(entry) = peers
                    .get_mut(&remote_peer_id)
                    .filter(|e| e.generation == generation)
                {
                    entry.remote_desc_set = true;
                    let mut all = std::mem::take(&mut entry.pending_ice);
                    all.append(&mut early_more);
                    all
                } else {
                    Vec::new()
                }
            };

            for ice in buffered_ice {
                let _ = apply_audio_ice(&pc, ice).await;
            }

            let answer_val = JsFuture::from(pc.create_answer()).await.map_err(js_err)?;
            let raw_sdp = Reflect::get(&answer_val, &JsValue::from_str("sdp"))
                .map_err(js_err)?
                .as_string()
                .ok_or(WasmTransportError::MissingLocalDescription)?;

            let local_desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
            local_desc.set_sdp(&raw_sdp);
            JsFuture::from(pc.set_local_description(&local_desc))
                .await
                .map_err(js_err)?;
            Ok::<String, WasmTransportError>(prefer_musical_opus_sdp(&raw_sdp))
        }
        .await;

        if answer_result.is_err() {
            self.remove_audio_if_generation(remote_peer_id, generation);
        }
        answer_result
    }

    /// Sender side: apply the Mixer's Answer SDP and flush buffered ICE candidates.
    pub async fn apply_audio_answer(
        &self,
        remote_peer_id: PeerId,
        remote_sdp: &str,
    ) -> Result<(), WasmTransportError> {
        let (pc, generation) = {
            let peers = self.audio_peers.borrow();
            let entry = peers
                .get(&remote_peer_id)
                .ok_or(WasmTransportError::UnknownPeer(remote_peer_id))?;
            (entry.pc.clone(), entry.generation)
        };

        let tuned_remote = prefer_musical_opus_sdp(remote_sdp);
        let desc = RtcSessionDescriptionInit::new(RtcSdpType::Answer);
        desc.set_sdp(&tuned_remote);
        JsFuture::from(pc.set_remote_description(&desc))
            .await
            .map_err(js_err)?;

        let buffered_ice = {
            let mut early_more = self
                .early_audio_ice
                .borrow_mut()
                .remove(&remote_peer_id)
                .unwrap_or_default();
            let mut peers = self.audio_peers.borrow_mut();
            if let Some(entry) = peers
                .get_mut(&remote_peer_id)
                .filter(|e| e.generation == generation)
            {
                entry.remote_desc_set = true;
                let mut all = std::mem::take(&mut entry.pending_ice);
                all.append(&mut early_more);
                all
            } else {
                Vec::new()
            }
        };

        for ice in buffered_ice {
            let _ = apply_audio_ice(&pc, ice).await;
        }
        Ok(())
    }

    /// Apply or buffer a trickled ICE candidate on a `jam-audio` connection.
    pub async fn add_audio_ice_candidate(
        &self,
        remote_peer_id: PeerId,
        candidate: String,
        sdp_mid: Option<String>,
        sdp_mline_index: Option<u16>,
    ) -> Result<(), WasmTransportError> {
        let ice = PendingAudioIce {
            candidate,
            sdp_mid,
            sdp_mline_index,
        };
        let ready_pc = {
            let mut peers = self.audio_peers.borrow_mut();
            if let Some(entry) = peers.get_mut(&remote_peer_id) {
                if entry.remote_desc_set {
                    Some(entry.pc.clone())
                } else {
                    entry.pending_ice.push(ice);
                    return Ok(());
                }
            } else {
                None
            }
        };

        if let Some(pc) = ready_pc {
            apply_audio_ice(&pc, ice).await?;
        } else {
            self.early_audio_ice
                .borrow_mut()
                .entry(remote_peer_id)
                .or_default()
                .push(ice);
        }
        Ok(())
    }

    /// Close a specific `jam-audio` peer connection and notify if it held a remote stream.
    pub fn close_audio_peer(&self, peer_id: PeerId) {
        self.early_audio_ice.borrow_mut().remove(&peer_id);
        let removed = self.audio_peers.borrow_mut().remove(&peer_id);
        if let Some(mut handle) = removed
            && handle.close_and_detach()
        {
            self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved { peer_id });
        }
    }

    /// Close all active `jam-audio` peer connections and emit `RemoteStreamRemoved` where needed.
    pub fn close_all_audio(&self) {
        self.early_audio_ice.borrow_mut().clear();
        let removed: Vec<(PeerId, AudioPeerHandle)> = {
            let mut peers = self.audio_peers.borrow_mut();
            let keys: Vec<PeerId> = peers.keys().copied().collect();
            let mut out = Vec::with_capacity(keys.len());
            for id in keys {
                if let Some(handle) = peers.remove(&id) {
                    out.push((id, handle));
                }
            }
            out
        };
        for (peer_id, mut handle) in removed {
            if handle.close_and_detach() {
                self.emit_audio_event(WasmAudioEvent::RemoteStreamRemoved { peer_id });
            }
        }
    }
}

async fn apply_audio_ice(
    pc: &RtcPeerConnection,
    ice: PendingAudioIce,
) -> Result<(), WasmTransportError> {
    let init = RtcIceCandidateInit::new(&ice.candidate);
    init.set_sdp_mid(ice.sdp_mid.as_deref());
    init.set_sdp_m_line_index(ice.sdp_mline_index);
    JsFuture::from(pc.add_ice_candidate_with_opt_rtc_ice_candidate_init(Some(&init)))
        .await
        .map_err(js_err)?;
    Ok(())
}

/// Wait until ICE gathering reaches `Complete`, receives a `null` or empty end-of-candidates
/// event (including Firefox's empty `candidate: ""` sentinel), or hits `timeout_ms`
/// (default 3,000 ms).
async fn wait_for_ice_gathering(
    pc: &RtcPeerConnection,
    timeout_ms: u32,
) -> Result<(), WasmTransportError> {
    if pc.ice_gathering_state() == RtcIceGatheringState::Complete {
        return Ok(());
    }

    let timeout_handle: Rc<Cell<Option<i32>>> = Rc::new(Cell::new(None));
    let timeout_handle_clear = Rc::clone(&timeout_handle);

    let pc_clone = pc.clone();
    let promise = Promise::new(&mut |resolve, _reject| {
        let settled = Rc::new(RefCell::new(false));
        let resolve_rc = Rc::new(resolve);

        let pc_state = pc_clone.clone();
        let settled_state = Rc::clone(&settled);
        let resolve_state = Rc::clone(&resolve_rc);
        let on_state = Closure::<dyn FnMut()>::new(move || {
            if pc_state.ice_gathering_state() == RtcIceGatheringState::Complete
                && !*settled_state.borrow()
            {
                *settled_state.borrow_mut() = true;
                let _ = resolve_state.call0(&JsValue::NULL);
            }
        });
        pc_clone.set_onicegatheringstatechange(Some(on_state.as_ref().unchecked_ref()));
        on_state.forget();

        let settled_cand = Rc::clone(&settled);
        let resolve_cand = Rc::clone(&resolve_rc);
        let on_cand = Closure::<dyn FnMut(RtcPeerConnectionIceEvent)>::new(
            move |ev: RtcPeerConnectionIceEvent| {
                let is_end_of_candidates = ev.candidate().is_none_or(|c| c.candidate().is_empty());
                if is_end_of_candidates && !*settled_cand.borrow() {
                    *settled_cand.borrow_mut() = true;
                    let _ = resolve_cand.call0(&JsValue::NULL);
                }
            },
        );
        pc_clone.set_onicecandidate(Some(on_cand.as_ref().unchecked_ref()));
        on_cand.forget();

        if pc_clone.ice_gathering_state() == RtcIceGatheringState::Complete && !*settled.borrow() {
            *settled.borrow_mut() = true;
            let _ = resolve_rc.call0(&JsValue::NULL);
            return;
        }

        if let Some(window) = web_sys::window() {
            let settled_timer = Rc::clone(&settled);
            let resolve_timer = Rc::clone(&resolve_rc);
            let on_timeout = Closure::<dyn FnMut()>::new(move || {
                if !*settled_timer.borrow() {
                    *settled_timer.borrow_mut() = true;
                    let _ = resolve_timer.call0(&JsValue::NULL);
                }
            });
            if let Ok(id) = window.set_timeout_with_callback_and_timeout_and_arguments_0(
                on_timeout.as_ref().unchecked_ref(),
                timeout_ms as i32,
            ) {
                timeout_handle.set(Some(id));
            }
            on_timeout.forget();
        }
    });

    let _ = JsFuture::from(promise).await;
    if let Some(id) = timeout_handle_clear.take()
        && let Some(window) = web_sys::window()
    {
        window.clear_timeout_with_handle(id);
    }
    pc.set_onicegatheringstatechange(None);
    pc.set_onicecandidate(None);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_uses_3000ms_ice_timeout_and_redundant_stun_servers() {
        let cfg = WasmTransportConfig::default();
        assert_eq!(cfg.ice_gather_timeout_ms, 3_000);
        assert_eq!(cfg.ice_servers.len(), 3);
        assert_eq!(cfg.ice_servers[0], "stun:stun.l.google.com:19302");
        assert_eq!(cfg.ice_servers[1], "stun:stun1.l.google.com:19302");
        assert_eq!(cfg.ice_servers[2], "stun:stun2.l.google.com:19302");
    }

    #[test]
    fn dual_channel_readiness_emits_connected_once_when_both_channels_open() {
        let mut r = DualChannelReadiness::default();
        assert!(r.mark_open(1, ChannelKind::Reliable, 100).is_empty());
        assert!(r.mark_open(1, ChannelKind::Reliable, 110).is_empty());
        assert_eq!(
            r.mark_open(1, ChannelKind::Realtime, 200),
            vec![WasmTransportEvent::PeerConnected {
                peer_id: 1,
                now_us: 200,
            }]
        );
        assert!(r.mark_open(1, ChannelKind::Realtime, 210).is_empty());
        assert!(r.mark_closed());
        assert!(!r.mark_closed());
    }

    #[test]
    fn dual_channel_readiness_buffers_early_packets_until_both_channels_open() {
        let mut r = DualChannelReadiness::default();
        assert!(r.mark_open(2, ChannelKind::Reliable, 1_000).is_empty());

        // PeerHello arrives on jam-reliable before jam-realtime finishes opening.
        let hello_pkt = WasmTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Reliable,
            now_us: 1_500,
            bytes: vec![0xAA, 0xBB],
        };
        assert!(r.on_packet(hello_pkt.clone()).is_none());

        // Once jam-realtime opens, PeerConnected is emitted first, followed immediately
        // by the buffered PeerHello packet in arrival order.
        let flushed = r.mark_open(2, ChannelKind::Realtime, 2_000);
        assert_eq!(
            flushed,
            vec![
                WasmTransportEvent::PeerConnected {
                    peer_id: 2,
                    now_us: 2_000,
                },
                hello_pkt,
            ]
        );

        // Subsequent packets deliver immediately.
        let ping_pkt = WasmTransportEvent::PacketReceived {
            peer_id: 2,
            channel: ChannelKind::Realtime,
            now_us: 3_000,
            bytes: vec![0x01],
        };
        assert_eq!(r.on_packet(ping_pkt.clone()), Some(ping_pkt));

        // After close, packets are ignored.
        assert!(r.mark_closed());
        let late_pkt = WasmTransportEvent::PacketReceived {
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
            let pkt = WasmTransportEvent::PacketReceived {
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
}
