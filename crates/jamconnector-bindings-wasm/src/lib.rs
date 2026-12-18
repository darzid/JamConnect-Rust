//! `wasm-bindgen` bindings exposing [`JamCore`], [`WasmWebRtcTransport`],
//! [`ServerlessQrSignaling`], and Error-Correction-Level-L SVG QR code rendering
//! to JavaScript and TypeScript web applications.

use jamconnector_core::{
    AppEvent, AudioRoutingState, AudioSignal, AudioSignalKind, CcParameterSpec, ClockReader,
    ClockReading, ClockSnapshot, CoreInput, CoreOutput, DisconnectReason, GuestConfig, GuestCore,
    HOST_PEER_ID, HostConfig, HostCore, JamCore, LocalCommand, MidiCC, MidiNote, PatternChange,
    PeerConfig, PeerId, PeerInfo, Permissions, ProtocolError, QuantizeGrid, ScheduledMidiEvent,
    ScheduledMidiPayload, ServerlessQrSignaling, SignalingProvider, SyncQuality, TargetPeer,
    TransportState, WebRtcTransport, clock_channel,
};
use jamconnector_transport_wasm::{
    DEFAULT_ICE_GATHER_TIMEOUT_MS, WasmAudioEvent, WasmTransportConfig, WasmTransportEvent,
    WasmWebRtcTransport, browser_now_us,
};
use qrcode::{EcLevel, QrCode, render::svg};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::rc::{Rc, Weak};
use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::*;

/// Render a QR payload (e.g. `JC1:...` or `JA1:...`) into a crisp SVG string using
/// Error Correction Level L (matching Section 3.1).
pub fn render_qr_svg_str(payload: &str) -> Result<String, String> {
    let code = QrCode::with_error_correction_level(payload.as_bytes(), EcLevel::L)
        .map_err(|e| format!("QR encode error: {e}"))?;
    let raw_svg = code
        .render::<svg::Color<'_>>()
        .min_dimensions(200, 200)
        .dark_color(svg::Color("#0f172a"))
        .light_color(svg::Color("#ffffff"))
        .build();
    let svg_str = match raw_svg.find("<svg") {
        Some(idx) => raw_svg[idx..].to_string(),
        None => raw_svg,
    };
    Ok(svg_str)
}

/// Exported JS helper to render a compact QR SVG for an invite or answer string.
#[wasm_bindgen(js_name = renderQrSvg)]
pub fn render_qr_svg(payload: &str) -> Result<String, JsValue> {
    render_qr_svg_str(payload).map_err(|e| JsValue::from_str(&e))
}

/// Decode a QR code directly from an RGBA8 pixel buffer (such as Canvas `ImageData.data`).
///
/// Prefers JamConnect signaling payloads (`JC1:` / `JA1:`) if multiple QR codes appear in the
/// frame, otherwise returns the first decoded UTF-8 string.
pub fn decode_qr_rgba_bytes(rgba: &[u8], width: u32, height: u32) -> Option<String> {
    if width == 0 || height == 0 {
        return None;
    }
    let w = usize::try_from(width).ok()?;
    let h = usize::try_from(height).ok()?;
    let expected_len = w.checked_mul(h)?.checked_mul(4)?;
    if rgba.len() < expected_len {
        return None;
    }

    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(w, h, |x, y| {
        let idx = (y * w + x) * 4;
        let r = u32::from(rgba[idx]);
        let g = u32::from(rgba[idx + 1]);
        let b = u32::from(rgba[idx + 2]);
        ((77 * r + 150 * g + 29 * b) >> 8) as u8
    });

    let grids = prepared.detect_grids();
    let mut first_decoded: Option<String> = None;
    for grid in grids {
        if let Ok((_meta, content)) = grid.decode()
            && !content.is_empty()
        {
            if content.starts_with("JC1:") || content.starts_with("JA1:") {
                return Some(content);
            }
            if first_decoded.is_none() {
                first_decoded = Some(content);
            }
        }
    }
    first_decoded
}

/// Exported JS helper to decode a QR code from a Canvas RGBA8 `Uint8Array` frame.
///
/// Used as the built-in WASM fallback decoder in Firefox and Safari when native
/// `BarcodeDetector` is unavailable.
#[wasm_bindgen(js_name = decodeQrRgba)]
pub fn decode_qr_rgba(rgba: &[u8], width: u32, height: u32) -> Option<String> {
    decode_qr_rgba_bytes(rgba, width, height)
}

/// Return the `JamConnector` build version string (SemVer) embedded at compile time.
#[wasm_bindgen(js_name = getVersion)]
pub fn get_version() -> String {
    jamconnector_core::connector_version().to_string()
}

/// Parse a JS quantize grid name (`"immediate"`, `"nextBeat"`, `"nextBar"`).
pub fn parse_quantize(value: Option<&str>) -> Result<QuantizeGrid, String> {
    match value.unwrap_or("immediate").trim() {
        "immediate" | "Immediate" => Ok(QuantizeGrid::Immediate),
        "nextBeat" | "next_beat" | "NextBeat" => Ok(QuantizeGrid::NextBeat),
        "nextBar" | "next_bar" | "NextBar" => Ok(QuantizeGrid::NextBar),
        other => Err(format!(
            "invalid quantize grid '{other}': expected 'immediate', 'nextBeat', or 'nextBar'"
        )),
    }
}

/// JS-facing Host configuration DTO.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsHostConfig {
    pub display_name: String,
    pub app_type: String,
    #[serde(default = "default_app_version")]
    pub app_version: String,
    #[serde(default)]
    pub supported_cc: Vec<CcParameterSpec>,
    #[serde(default)]
    pub pattern_schema: Option<String>,
    #[serde(default = "default_bpm")]
    pub initial_bpm: f64,
    #[serde(default = "default_quantum")]
    pub quantum: u8,
    #[serde(default = "default_guest_permissions_bits")]
    pub default_guest_permissions: u32,
    #[serde(default)]
    pub audio_latency_comp_ms: f64,
    #[serde(default = "default_ice_servers")]
    pub ice_servers: Vec<String>,
    #[serde(default = "default_ice_timeout_ms")]
    pub ice_gather_timeout_ms: u32,
}

/// JS-facing Guest configuration DTO.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsGuestConfig {
    pub display_name: String,
    pub app_type: String,
    #[serde(default = "default_app_version")]
    pub app_version: String,
    #[serde(default)]
    pub supported_cc: Vec<CcParameterSpec>,
    #[serde(default)]
    pub pattern_schema: Option<String>,
    #[serde(default)]
    pub audio_latency_comp_ms: f64,
    #[serde(default = "default_ice_servers")]
    pub ice_servers: Vec<String>,
    #[serde(default = "default_ice_timeout_ms")]
    pub ice_gather_timeout_ms: u32,
}

/// JS-facing target peer selector (`"broadcast"`, `"host"`, or `{ peer: number }`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JsTargetPeer {
    Broadcast,
    Host,
    Peer(PeerId),
}

impl From<JsTargetPeer> for TargetPeer {
    fn from(value: JsTargetPeer) -> Self {
        match value {
            JsTargetPeer::Broadcast => Self::Broadcast,
            JsTargetPeer::Host => Self::Host,
            JsTargetPeer::Peer(id) => Self::Peer(id),
        }
    }
}

/// Returned by `createInvite()` on a Host connector.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsInvitePayload {
    pub peer_id: PeerId,
    pub payload: String,
    pub qr_svg: String,
}

/// Returned by `acceptInvite()` on a Guest connector.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsAnswerPayload {
    pub payload: String,
    pub qr_svg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsTransportState {
    pub revision: u64,
    pub is_playing: bool,
    pub bpm: f64,
    pub anchor_host_time_us: f64,
    pub anchor_beat: f64,
    pub quantum: u8,
}

impl From<TransportState> for JsTransportState {
    fn from(t: TransportState) -> Self {
        Self {
            revision: t.revision,
            is_playing: t.is_playing,
            bpm: t.bpm,
            anchor_host_time_us: t.anchor_host_time_us as f64,
            anchor_beat: t.anchor_beat,
            quantum: t.quantum,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsClockSnapshot {
    pub current_offset_us: f64,
    pub audio_latency_comp_us: f64,
    pub transport: JsTransportState,
}

impl From<ClockSnapshot> for JsClockSnapshot {
    fn from(s: ClockSnapshot) -> Self {
        Self {
            current_offset_us: s.current_offset_us as f64,
            audio_latency_comp_us: s.audio_latency_comp_us as f64,
            transport: s.transport.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsClockReading {
    pub effective_host_time_us: f64,
    pub is_playing: bool,
    pub beat: f64,
    pub phase: f64,
    pub bpm: f64,
    pub quantum: u8,
}

impl From<ClockReading> for JsClockReading {
    fn from(r: ClockReading) -> Self {
        Self {
            effective_host_time_us: r.effective_host_time_us as f64,
            is_playing: r.is_playing,
            beat: r.beat,
            phase: r.phase,
            bpm: r.bpm,
            quantum: r.quantum,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsPeerInfo {
    pub peer_id: PeerId,
    pub display_name: String,
    pub app_type: String,
    pub permissions: u32,
    pub rtt_us: u32,
    pub pattern_schema: Option<String>,
    pub supported_cc: Vec<CcParameterSpec>,
}

impl From<PeerInfo> for JsPeerInfo {
    fn from(p: PeerInfo) -> Self {
        Self {
            peer_id: p.peer_id,
            display_name: p.display_name,
            app_type: p.app_type,
            permissions: p.permissions.bits(),
            rtt_us: p.rtt_us,
            pattern_schema: p.pattern_schema,
            supported_cc: p.supported_cc,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsSyncQuality {
    pub locked: bool,
    pub rtt_us: u32,
    pub jitter_us: u32,
    pub offset_us: f64,
    pub drift_remaining_us: f64,
}

impl From<SyncQuality> for JsSyncQuality {
    fn from(q: SyncQuality) -> Self {
        Self {
            locked: q.locked,
            rtt_us: q.rtt_us,
            jitter_us: q.jitter_us,
            offset_us: q.offset_us as f64,
            drift_remaining_us: q.drift_remaining_us as f64,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JsMidiEvent {
    Note {
        sender: PeerId,
        scheduled_local_time_us: f64,
        channel: u8,
        note: u8,
        velocity: u8,
        is_on: bool,
    },
    ControlChange {
        sender: PeerId,
        scheduled_local_time_us: f64,
        channel: u8,
        cc: u8,
        value: u16,
        is_14bit: bool,
    },
}

impl From<ScheduledMidiEvent> for JsMidiEvent {
    fn from(ev: ScheduledMidiEvent) -> Self {
        match ev.payload {
            ScheduledMidiPayload::Note {
                channel,
                note,
                velocity,
                is_on,
            } => Self::Note {
                sender: ev.sender,
                scheduled_local_time_us: ev.scheduled_local_time_us as f64,
                channel,
                note,
                velocity,
                is_on,
            },
            ScheduledMidiPayload::ControlChange {
                channel,
                cc,
                value,
                is_14bit,
            } => Self::ControlChange {
                sender: ev.sender,
                scheduled_local_time_us: ev.scheduled_local_time_us as f64,
                channel,
                cc,
                value,
                is_14bit,
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum JsDisconnectReason {
    Closed,
    Goodbye,
    TimedOut,
    Kicked { reason: String },
}

impl From<DisconnectReason> for JsDisconnectReason {
    fn from(reason: DisconnectReason) -> Self {
        match reason {
            DisconnectReason::Closed => Self::Closed,
            DisconnectReason::Goodbye => Self::Goodbye,
            DisconnectReason::TimedOut => Self::TimedOut,
            DisconnectReason::Kicked(reason) => Self::Kicked { reason },
        }
    }
}

/// JS-facing Host-governed `jam-audio` routing configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsAudioRoutingState {
    pub enabled: bool,
    pub mixer_peer_id: Option<PeerId>,
}

impl From<AudioRoutingState> for JsAudioRoutingState {
    fn from(state: AudioRoutingState) -> Self {
        Self {
            enabled: state.enabled,
            mixer_peer_id: state.mixer_peer_id,
        }
    }
}

/// JS-facing `jam-audio` WebRTC signaling payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JsAudioSignalKind {
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    IceCandidate {
        candidate: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mline_index: Option<u16>,
    },
    Stop,
}

impl From<AudioSignalKind> for JsAudioSignalKind {
    fn from(signal: AudioSignalKind) -> Self {
        match signal {
            AudioSignalKind::Offer { sdp } => Self::Offer { sdp },
            AudioSignalKind::Answer { sdp } => Self::Answer { sdp },
            AudioSignalKind::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
            } => Self::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
            },
            AudioSignalKind::Stop => Self::Stop,
        }
    }
}

/// Tagged JS event stream delivered to `setEventCallback`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum JsAppEvent {
    WelcomeReceived {
        assigned_peer_id: PeerId,
        permissions: u32,
        transport: JsTransportState,
    },
    PeerJoined {
        peer: JsPeerInfo,
    },
    PeerLeft {
        peer_id: PeerId,
        reason: JsDisconnectReason,
    },
    HostDisconnected {
        reason: JsDisconnectReason,
    },
    RosterUpdated {
        peers: Vec<JsPeerInfo>,
    },
    TransportChanged {
        transport: JsTransportState,
    },
    PermissionsChanged {
        peer_id: PeerId,
        permissions: u32,
    },
    AudioRoutingChanged {
        routing: JsAudioRoutingState,
    },
    AudioSignalReceived {
        sender: PeerId,
        signal: JsAudioSignalKind,
    },
    MidiReceived {
        event: JsMidiEvent,
    },
    PatternReceived {
        sender: PeerId,
        app_type: String,
        schema_version: String,
        apply_at_beat: Option<f64>,
        payload: Vec<u8>,
    },
    SyncQualityChanged {
        quality: JsSyncQuality,
    },
    ProtocolError {
        peer_id: PeerId,
        code: String,
        detail: String,
    },
}

impl From<AppEvent> for JsAppEvent {
    fn from(event: AppEvent) -> Self {
        match event {
            AppEvent::WelcomeReceived {
                assigned_peer_id,
                permissions,
                transport,
            } => Self::WelcomeReceived {
                assigned_peer_id,
                permissions: permissions.bits(),
                transport: transport.into(),
            },
            AppEvent::PeerJoined(peer) => Self::PeerJoined { peer: peer.into() },
            AppEvent::PeerLeft { peer_id, reason } => Self::PeerLeft {
                peer_id,
                reason: reason.into(),
            },
            AppEvent::HostDisconnected { reason } => Self::HostDisconnected {
                reason: reason.into(),
            },
            AppEvent::RosterUpdated(peers) => Self::RosterUpdated {
                peers: peers.into_iter().map(Into::into).collect(),
            },
            AppEvent::TransportChanged(transport) => Self::TransportChanged {
                transport: transport.into(),
            },
            AppEvent::PermissionsChanged {
                peer_id,
                permissions,
            } => Self::PermissionsChanged {
                peer_id,
                permissions: permissions.bits(),
            },
            AppEvent::AudioRoutingChanged(routing) => Self::AudioRoutingChanged {
                routing: routing.into(),
            },
            AppEvent::AudioSignalReceived { sender, signal } => Self::AudioSignalReceived {
                sender,
                signal: signal.into(),
            },
            AppEvent::MidiReceived(event) => Self::MidiReceived {
                event: event.into(),
            },
            AppEvent::PatternReceived { sender, pattern } => Self::PatternReceived {
                sender,
                app_type: pattern.app_type,
                schema_version: pattern.schema_version,
                apply_at_beat: pattern.apply_at_beat,
                payload: pattern.payload,
            },
            AppEvent::SyncQualityChanged(quality) => Self::SyncQualityChanged {
                quality: quality.into(),
            },
            AppEvent::ProtocolError {
                peer_id,
                error: ProtocolError { code, detail },
            } => Self::ProtocolError {
                peer_id,
                code: format!("{code:?}"),
                detail,
            },
        }
    }
}

struct ConnectorInner {
    core: JamCore,
    transport: WasmWebRtcTransport,
    signaling: ServerlessQrSignaling,
    clock_reader: ClockReader,
    on_event: Option<js_sys::Function>,
    on_remote_audio: Option<js_sys::Function>,
    wakeup_timer: Option<i32>,
    _wakeup_closure: Option<Closure<dyn FnMut()>>,
}

impl ConnectorInner {
    fn clear_wakeup_timer(&mut self) {
        if let Some(id) = self.wakeup_timer.take()
            && let Some(window) = web_sys::window()
        {
            window.clear_timeout_with_handle(id);
        }
        self._wakeup_closure = None;
    }
}

fn drive_input(inner_rc: &Rc<RefCell<ConnectorInner>>, input: CoreInput) {
    let outputs = inner_rc.borrow_mut().core.handle_input(input);
    let mut events_to_emit: Vec<JsAppEvent> = Vec::new();
    let mut next_wakeup: Option<u64> = None;
    let mut audio_signals: Vec<(PeerId, AudioSignalKind)> = Vec::new();
    let mut close_audio_peers: Vec<PeerId> = Vec::new();
    let mut close_all_audio = false;

    let transport = {
        let mut inner = inner_rc.borrow_mut();
        let is_host = matches!(inner.core, JamCore::Host(_));
        for output in outputs {
            match output {
                CoreOutput::SendPacket {
                    peer_id,
                    channel,
                    bytes,
                } => {
                    let _ = inner.transport.send(peer_id, channel, &bytes);
                }
                CoreOutput::ClosePeer { peer_id } => {
                    inner.transport.close(peer_id);
                    if is_host {
                        close_audio_peers.push(peer_id);
                    } else if peer_id == HOST_PEER_ID {
                        close_all_audio = true;
                    }
                }
                CoreOutput::AppEvent(ev) => {
                    match &ev {
                        AppEvent::AudioRoutingChanged(routing) => {
                            if !routing.enabled {
                                close_all_audio = true;
                            }
                        }
                        AppEvent::AudioSignalReceived { sender, signal } => {
                            if matches!(signal, AudioSignalKind::Stop) {
                                close_audio_peers.push(*sender);
                            } else {
                                audio_signals.push((*sender, signal.clone()));
                            }
                        }
                        _ => {}
                    }
                    events_to_emit.push(ev.into());
                }
                CoreOutput::ScheduleWakeup { next_wakeup_us } => {
                    next_wakeup = Some(match next_wakeup {
                        Some(existing) => existing.min(next_wakeup_us),
                        None => next_wakeup_us,
                    });
                }
            }
        }
        inner.transport.clone()
    };

    if close_all_audio {
        transport.close_all_audio();
    } else {
        for peer_id in close_audio_peers {
            transport.close_audio_peer(peer_id);
        }
    }

    for (sender, signal) in audio_signals {
        let transport_task = transport.clone();
        let weak = Rc::downgrade(inner_rc);
        wasm_bindgen_futures::spawn_local(async move {
            match signal {
                AudioSignalKind::Offer { sdp } => {
                    if let Ok(answer_sdp) = transport_task.accept_audio_offer(sender, &sdp).await
                        && let Some(strong) = weak.upgrade()
                    {
                        drive_input(
                            &strong,
                            CoreInput::LocalCommand {
                                now_us: browser_now_us(),
                                command: LocalCommand::SendAudioSignal(AudioSignal {
                                    target: TargetPeer::Peer(sender),
                                    signal: AudioSignalKind::Answer { sdp: answer_sdp },
                                }),
                            },
                        );
                    }
                }
                AudioSignalKind::Answer { sdp } => {
                    let _ = transport_task.apply_audio_answer(sender, &sdp).await;
                }
                AudioSignalKind::IceCandidate {
                    candidate,
                    sdp_mid,
                    sdp_mline_index,
                } => {
                    let _ = transport_task
                        .add_audio_ice_candidate(sender, candidate, sdp_mid, sdp_mline_index)
                        .await;
                }
                AudioSignalKind::Stop => {}
            }
        });
    }

    if let Some(wakeup_us) = next_wakeup {
        schedule_wakeup(inner_rc, wakeup_us);
    }

    // Invoke JS callbacks without holding any RefCell borrow so callbacks may call back into JamConnector safely.
    let callback = inner_rc.borrow().on_event.clone();
    if let Some(cb) = callback {
        for ev in events_to_emit {
            if let Ok(js_val) = serde_wasm_bindgen::to_value(&ev) {
                let _ = cb.call1(&JsValue::NULL, &js_val);
            }
        }
    }
}

fn schedule_wakeup(inner_rc: &Rc<RefCell<ConnectorInner>>, next_wakeup_us: u64) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let delay_ms =
        (next_wakeup_us.saturating_sub(browser_now_us()) / 1_000).clamp(1, 60_000) as i32;
    let weak: Weak<RefCell<ConnectorInner>> = Rc::downgrade(inner_rc);
    let closure = Closure::<dyn FnMut()>::new(move || {
        if let Some(strong) = weak.upgrade() {
            strong.borrow_mut().wakeup_timer = None;
            drive_input(
                &strong,
                CoreInput::Tick {
                    now_us: browser_now_us(),
                },
            );
        }
    });

    let mut inner = inner_rc.borrow_mut();
    inner.clear_wakeup_timer();
    if let Ok(handle) = window.set_timeout_with_callback_and_timeout_and_arguments_0(
        closure.as_ref().unchecked_ref(),
        delay_ms,
    ) {
        inner.wakeup_timer = Some(handle);
        inner._wakeup_closure = Some(closure);
    }
}

/// High-level WebAssembly facade matching the JamConnect Section 7.1 API.
#[wasm_bindgen(js_name = JamConnector)]
pub struct WasmJamConnector {
    inner: Rc<RefCell<ConnectorInner>>,
}

impl Drop for WasmJamConnector {
    fn drop(&mut self) {
        let transport = {
            let mut inner = self.inner.borrow_mut();
            inner.clear_wakeup_timer();
            inner.transport.close_all();
            inner.transport.clone()
        };
        transport.close_all_audio();
    }
}

#[wasm_bindgen(js_class = JamConnector)]
impl WasmJamConnector {
    /// Create a Host session connector backed by `HostCore` + `WasmWebRtcTransport`.
    #[wasm_bindgen(js_name = createHost)]
    pub fn create_host(config: JsValue) -> Result<WasmJamConnector, JsValue> {
        let cfg: JsHostConfig = serde_wasm_bindgen::from_value(config)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let peer_cfg = PeerConfig {
            display_name: cfg.display_name,
            app_type: cfg.app_type,
            app_version: cfg.app_version,
            supported_cc: cfg.supported_cc,
            pattern_schema: cfg.pattern_schema,
        };
        let mut host_cfg = HostConfig::new(peer_cfg);
        host_cfg.initial_bpm = cfg.initial_bpm;
        host_cfg.quantum = cfg.quantum;
        host_cfg.default_guest_permissions =
            Permissions::from_bits_truncate(cfg.default_guest_permissions);
        host_cfg.audio_latency_comp_us = (cfg.audio_latency_comp_ms * 1_000.0).round() as i64;

        let now_us = browser_now_us();
        let (writer, reader) = clock_channel(ClockSnapshot::default_stopped());
        let host = HostCore::new(host_cfg, now_us)
            .map_err(|e| JsValue::from_str(&e.to_string()))?
            .with_clock_writer(writer);

        let transport_cfg = WasmTransportConfig {
            ice_servers: cfg.ice_servers,
            ice_gather_timeout_ms: cfg.ice_gather_timeout_ms,
        };
        Ok(Self::from_core(JamCore::Host(host), reader, transport_cfg))
    }

    /// Create a Guest session connector backed by `GuestCore` + `WasmWebRtcTransport`.
    #[wasm_bindgen(js_name = createGuest)]
    pub fn create_guest(config: JsValue) -> Result<WasmJamConnector, JsValue> {
        let cfg: JsGuestConfig = serde_wasm_bindgen::from_value(config)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let peer_cfg = PeerConfig {
            display_name: cfg.display_name,
            app_type: cfg.app_type,
            app_version: cfg.app_version,
            supported_cc: cfg.supported_cc,
            pattern_schema: cfg.pattern_schema,
        };
        let mut guest_cfg = GuestConfig::new(peer_cfg);
        guest_cfg.audio_latency_comp_us = (cfg.audio_latency_comp_ms * 1_000.0).round() as i64;

        let (writer, reader) = clock_channel(ClockSnapshot::default_stopped());
        let guest = GuestCore::new(guest_cfg).with_clock_writer(writer);

        let transport_cfg = WasmTransportConfig {
            ice_servers: cfg.ice_servers,
            ice_gather_timeout_ms: cfg.ice_gather_timeout_ms,
        };
        Ok(Self::from_core(
            JamCore::Guest(guest),
            reader,
            transport_cfg,
        ))
    }

    fn from_core(
        core: JamCore,
        clock_reader: ClockReader,
        transport_cfg: WasmTransportConfig,
    ) -> Self {
        let slot: Rc<RefCell<Option<Weak<RefCell<ConnectorInner>>>>> = Rc::new(RefCell::new(None));
        let slot_for_cb = Rc::clone(&slot);

        let transport = WasmWebRtcTransport::new(transport_cfg, move |ev| {
            let weak_opt = slot_for_cb.borrow().clone();
            if let Some(weak) = weak_opt
                && let Some(strong) = weak.upgrade()
            {
                let core_input = match ev {
                    WasmTransportEvent::PeerConnected { peer_id, now_us } => {
                        CoreInput::PeerConnected { peer_id, now_us }
                    }
                    WasmTransportEvent::PacketReceived {
                        peer_id,
                        channel,
                        now_us,
                        bytes,
                    } => CoreInput::PacketReceived {
                        peer_id,
                        channel,
                        now_us,
                        bytes,
                    },
                    WasmTransportEvent::PeerDisconnected { peer_id, now_us } => {
                        CoreInput::PeerDisconnected { peer_id, now_us }
                    }
                };
                drive_input(&strong, core_input);
            }
        });

        let slot_for_audio = Rc::clone(&slot);
        transport.set_audio_event_handler(move |ev| {
            let weak_opt = slot_for_audio.borrow().clone();
            let Some(weak) = weak_opt else {
                return;
            };
            let Some(strong) = weak.upgrade() else {
                return;
            };

            match ev {
                WasmAudioEvent::IceCandidate {
                    peer_id,
                    candidate,
                    sdp_mid,
                    sdp_mline_index,
                } => {
                    let enabled = strong.borrow().core.audio_routing().enabled;
                    if enabled {
                        drive_input(
                            &strong,
                            CoreInput::LocalCommand {
                                now_us: browser_now_us(),
                                command: LocalCommand::SendAudioSignal(AudioSignal {
                                    target: TargetPeer::Peer(peer_id),
                                    signal: AudioSignalKind::IceCandidate {
                                        candidate,
                                        sdp_mid,
                                        sdp_mline_index,
                                    },
                                }),
                            },
                        );
                    }
                }
                WasmAudioEvent::RemoteStream { peer_id, stream } => {
                    let cb = strong.borrow().on_remote_audio.clone();
                    if let Some(cb) = cb {
                        let obj = js_sys::Object::new();
                        let _ = js_sys::Reflect::set(
                            &obj,
                            &JsValue::from_str("type"),
                            &JsValue::from_str("added"),
                        );
                        let _ = js_sys::Reflect::set(
                            &obj,
                            &JsValue::from_str("peerId"),
                            &JsValue::from(peer_id),
                        );
                        let _ = js_sys::Reflect::set(&obj, &JsValue::from_str("stream"), &stream);
                        let _ = cb.call1(&JsValue::NULL, &obj);
                    }
                }
                WasmAudioEvent::RemoteStreamRemoved { peer_id } => {
                    let cb = strong.borrow().on_remote_audio.clone();
                    if let Some(cb) = cb {
                        let obj = js_sys::Object::new();
                        let _ = js_sys::Reflect::set(
                            &obj,
                            &JsValue::from_str("type"),
                            &JsValue::from_str("removed"),
                        );
                        let _ = js_sys::Reflect::set(
                            &obj,
                            &JsValue::from_str("peerId"),
                            &JsValue::from(peer_id),
                        );
                        let _ = cb.call1(&JsValue::NULL, &obj);
                    }
                }
            }
        });

        let inner = Rc::new(RefCell::new(ConnectorInner {
            core,
            transport,
            signaling: ServerlessQrSignaling,
            clock_reader,
            on_event: None,
            on_remote_audio: None,
            wakeup_timer: None,
            _wakeup_closure: None,
        }));
        *slot.borrow_mut() = Some(Rc::downgrade(&inner));

        Self { inner }
    }

    /// Register a callback invoked with every [`JsAppEvent`] emitted by the core.
    #[wasm_bindgen(js_name = setEventCallback)]
    pub fn set_event_callback(&self, callback: js_sys::Function) {
        self.inner.borrow_mut().on_event = Some(callback);
    }

    /// Return the `JamConnector` build version string (SemVer) embedded at compile time.
    #[wasm_bindgen(js_name = getVersion)]
    pub fn get_version(&self) -> String {
        self.inner.borrow().core.version().to_string()
    }

    /// Host: create a WebRTC Offer, compress it to `JC1:...`, and return `{ peerId, payload, qrSvg }`.
    #[wasm_bindgen(js_name = createInvite)]
    pub async fn create_invite(&self) -> Result<JsValue, JsValue> {
        let (mut transport, signaling) = {
            let inner = self.inner.borrow();
            (inner.transport.clone(), inner.signaling)
        };
        let (peer_id, raw_sdp) = transport
            .create_offer()
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let payload = signaling
            .encode_invite(&raw_sdp)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let qr_svg = render_qr_svg_str(&payload).map_err(|e| JsValue::from_str(&e))?;

        serde_wasm_bindgen::to_value(&JsInvitePayload {
            peer_id,
            payload,
            qr_svg,
        })
        .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Guest: accept a `JC1:...` invite, create a WebRTC Answer, and return `{ payload, qrSvg }` (`JA1:...`).
    #[wasm_bindgen(js_name = acceptInvite)]
    pub async fn accept_invite(&self, invite_payload: String) -> Result<JsValue, JsValue> {
        let (mut transport, signaling) = {
            let inner = self.inner.borrow();
            (inner.transport.clone(), inner.signaling)
        };
        let remote_sdp = signaling
            .decode_invite(&invite_payload)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let (_host_id, raw_answer) = transport
            .accept_offer(&remote_sdp)
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let payload = signaling
            .encode_answer(&raw_answer)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let qr_svg = render_qr_svg_str(&payload).map_err(|e| JsValue::from_str(&e))?;

        serde_wasm_bindgen::to_value(&JsAnswerPayload { payload, qr_svg })
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Host: apply a Guest's `JA1:...` Answer payload to complete the WebRTC handshake for `peerId`.
    #[wasm_bindgen(js_name = completeHandshake)]
    pub async fn complete_handshake(
        &self,
        peer_id: PeerId,
        answer_payload: String,
    ) -> Result<(), JsValue> {
        let (mut transport, signaling) = {
            let inner = self.inner.borrow();
            (inner.transport.clone(), inner.signaling)
        };
        let remote_sdp = signaling
            .decode_answer(&answer_payload)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        transport
            .apply_answer(peer_id, &remote_sdp)
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        Ok(())
    }

    #[wasm_bindgen]
    pub fn play(&self, quantize: Option<String>) -> Result<(), JsValue> {
        let quantize = parse_quantize(quantize.as_deref()).map_err(|e| JsValue::from_str(&e))?;
        self.dispatch_command(LocalCommand::Play { quantize });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn pause(&self, quantize: Option<String>) -> Result<(), JsValue> {
        let quantize = parse_quantize(quantize.as_deref()).map_err(|e| JsValue::from_str(&e))?;
        self.dispatch_command(LocalCommand::Pause { quantize });
        Ok(())
    }

    #[wasm_bindgen]
    pub fn stop(&self, quantize: Option<String>) -> Result<(), JsValue> {
        let quantize = parse_quantize(quantize.as_deref()).map_err(|e| JsValue::from_str(&e))?;
        self.dispatch_command(LocalCommand::Stop { quantize });
        Ok(())
    }

    #[wasm_bindgen(js_name = setBpm)]
    pub fn set_bpm(&self, bpm: f64, quantize: Option<String>) -> Result<(), JsValue> {
        let quantize = parse_quantize(quantize.as_deref()).map_err(|e| JsValue::from_str(&e))?;
        self.dispatch_command(LocalCommand::SetBpm { bpm, quantize });
        Ok(())
    }

    #[wasm_bindgen(js_name = setAudioLatencyCompMs)]
    pub fn set_audio_latency_comp_ms(&self, comp_ms: f64) {
        let comp_us = (comp_ms * 1_000.0).round() as i64;
        self.dispatch_command(LocalCommand::SetAudioLatencyComp { comp_us });
    }

    /// Lock-free read of the current [`ClockSnapshot`].
    #[wasm_bindgen(js_name = getClockState)]
    pub fn get_clock_state(&self) -> Result<JsValue, JsValue> {
        let snap: JsClockSnapshot = self.inner.borrow().clock_reader.get_clock_state().into();
        serde_wasm_bindgen::to_value(&snap).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Evaluate the exact beat & bar phase at `localTimeUs` (defaults to `performance.now()`).
    #[wasm_bindgen(js_name = getClockReading)]
    pub fn get_clock_reading(&self, local_time_us: Option<f64>) -> Result<JsValue, JsValue> {
        let now_us = local_time_us
            .map(|t| t.max(0.0).round() as u64)
            .unwrap_or_else(browser_now_us);
        let reading: JsClockReading = self
            .inner
            .borrow()
            .clock_reader
            .get_clock_state()
            .read_at(now_us)
            .into();
        serde_wasm_bindgen::to_value(&reading).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen(js_name = sendMidiNote)]
    pub fn send_midi_note(
        &self,
        target: JsValue,
        channel: u8,
        note: u8,
        velocity: u8,
        is_on: bool,
        scheduled_beat: Option<f64>,
    ) -> Result<(), JsValue> {
        let target: JsTargetPeer = serde_wasm_bindgen::from_value(target)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.dispatch_command(LocalCommand::SendMidiNote(MidiNote {
            target: target.into(),
            channel,
            note,
            velocity,
            is_on,
            scheduled_beat,
        }));
        Ok(())
    }

    #[wasm_bindgen(js_name = sendMidiCC)]
    pub fn send_midi_cc(
        &self,
        target: JsValue,
        channel: u8,
        cc: u8,
        value: u16,
        is_14bit: bool,
    ) -> Result<(), JsValue> {
        let target: JsTargetPeer = serde_wasm_bindgen::from_value(target)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.dispatch_command(LocalCommand::SendMidiCC(MidiCC {
            target: target.into(),
            channel,
            cc,
            value,
            is_14bit,
        }));
        Ok(())
    }

    #[wasm_bindgen(js_name = sendPattern)]
    pub fn send_pattern(
        &self,
        target: JsValue,
        app_type: String,
        schema_version: String,
        payload: Vec<u8>,
        apply_at_beat: Option<f64>,
    ) -> Result<(), JsValue> {
        let target: JsTargetPeer = serde_wasm_bindgen::from_value(target)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.dispatch_command(LocalCommand::SendPattern(PatternChange {
            target: target.into(),
            app_type,
            schema_version,
            apply_at_beat,
            payload,
        }));
        Ok(())
    }

    /// Host-only: enable/disable `jam-audio` streaming and designate the Mixer peer (`0` = Host, `>0` = Guest).
    #[wasm_bindgen(js_name = setAudioRouting)]
    pub fn set_audio_routing(&self, enabled: bool, mixer_peer_id: Option<PeerId>) {
        self.dispatch_command(LocalCommand::SetAudioRouting {
            enabled,
            mixer_peer_id,
        });
    }

    /// Return the current Host-governed `jam-audio` routing configuration.
    #[wasm_bindgen(js_name = getAudioRouting)]
    pub fn get_audio_routing(&self) -> Result<JsValue, JsValue> {
        let routing: JsAudioRoutingState = self.inner.borrow().core.audio_routing().into();
        serde_wasm_bindgen::to_value(&routing).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Register or clear the callback receiving `{ type: 'added', peerId, stream }` and `{ type: 'removed', peerId }`.
    #[wasm_bindgen(js_name = setRemoteAudioCallback)]
    pub fn set_remote_audio_callback(&self, callback: Option<js_sys::Function>) {
        self.inner.borrow_mut().on_remote_audio = callback;
    }

    /// Open an on-demand WebRTC `jam-audio` stream carrying `stream` to the designated Mixer (or `targetPeerId`).
    #[wasm_bindgen(js_name = startAudioStream)]
    pub async fn start_audio_stream(
        &self,
        stream: web_sys::MediaStream,
        target_peer_id: Option<PeerId>,
    ) -> Result<(), JsValue> {
        let (transport, routing, local_id, can_stream) = {
            let inner = self.inner.borrow();
            let routing = inner.core.audio_routing();
            let (local_id, can_stream) = match &inner.core {
                JamCore::Host(_) => (Some(HOST_PEER_ID), true),
                JamCore::Guest(guest) => (
                    guest.assigned_peer_id(),
                    guest.permissions().contains(Permissions::CAN_STREAM_AUDIO),
                ),
            };
            (inner.transport.clone(), routing, local_id, can_stream)
        };

        if !routing.enabled {
            return Err(JsValue::from_str("audio streaming is disabled"));
        }
        let target = target_peer_id
            .or(routing.mixer_peer_id)
            .ok_or_else(|| JsValue::from_str("no designated mixer peer"))?;
        if local_id == Some(target) {
            return Err(JsValue::from_str(
                "mixer peer cannot stream audio to itself",
            ));
        }
        if !can_stream {
            return Err(JsValue::from_str("missing CAN_STREAM_AUDIO permission"));
        }

        let offer_sdp = transport
            .start_audio_offer(target, &stream)
            .await
            .map_err(|e| JsValue::from_str(&e.to_string()))?;

        drive_input(
            &self.inner,
            CoreInput::LocalCommand {
                now_us: browser_now_us(),
                command: LocalCommand::SendAudioSignal(AudioSignal {
                    target: TargetPeer::Peer(target),
                    signal: AudioSignalKind::Offer { sdp: offer_sdp },
                }),
            },
        );
        Ok(())
    }

    /// Close an active `jam-audio` stream (or all streams if `targetPeerId` is omitted).
    #[wasm_bindgen(js_name = stopAudioStream)]
    pub fn stop_audio_stream(&self, target_peer_id: Option<PeerId>) {
        let (transport, routing) = {
            let inner = self.inner.borrow();
            (inner.transport.clone(), inner.core.audio_routing())
        };
        let targets: Vec<PeerId> = match target_peer_id {
            Some(peer_id) => {
                transport.close_audio_peer(peer_id);
                vec![peer_id]
            }
            None => {
                let active = transport.active_audio_peer_ids();
                transport.close_all_audio();
                if active.is_empty() {
                    routing.mixer_peer_id.into_iter().collect()
                } else {
                    active
                }
            }
        };

        if routing.enabled {
            for peer_id in targets {
                self.dispatch_command(LocalCommand::SendAudioSignal(AudioSignal {
                    target: TargetPeer::Peer(peer_id),
                    signal: AudioSignalKind::Stop,
                }));
            }
        }
    }

    #[wasm_bindgen(js_name = setPeerPermissions)]
    pub fn set_peer_permissions(&self, peer_id: PeerId, permissions_bits: u32) {
        self.dispatch_command(LocalCommand::SetPeerPermissions {
            peer_id,
            permissions: Permissions::from_bits_truncate(permissions_bits),
        });
    }

    #[wasm_bindgen(js_name = setDefaultGuestPermissions)]
    pub fn set_default_guest_permissions(&self, permissions_bits: u32) {
        self.dispatch_command(LocalCommand::SetDefaultGuestPermissions {
            permissions: Permissions::from_bits_truncate(permissions_bits),
        });
    }

    #[wasm_bindgen(js_name = kickPeer)]
    pub fn kick_peer(&self, peer_id: PeerId, reason: String) {
        self.dispatch_command(LocalCommand::KickPeer { peer_id, reason });
    }

    #[wasm_bindgen]
    pub fn disconnect(&self) {
        self.dispatch_command(LocalCommand::Disconnect);
        let transport = {
            let mut inner = self.inner.borrow_mut();
            inner.clear_wakeup_timer();
            inner.transport.close_all();
            inner.transport.clone()
        };
        transport.close_all_audio();
    }

    #[wasm_bindgen]
    pub fn tick(&self) {
        drive_input(
            &self.inner,
            CoreInput::Tick {
                now_us: browser_now_us(),
            },
        );
    }

    fn dispatch_command(&self, command: LocalCommand) {
        drive_input(
            &self.inner,
            CoreInput::LocalCommand {
                now_us: browser_now_us(),
                command,
            },
        );
    }
}

fn default_app_version() -> String {
    "1.0.0".to_string()
}

const fn default_bpm() -> f64 {
    120.0
}

const fn default_quantum() -> u8 {
    4
}

const fn default_guest_permissions_bits() -> u32 {
    Permissions::DEFAULT_GUEST.bits()
}

fn default_ice_servers() -> Vec<String> {
    vec!["stun:stun.l.google.com:19302".to_string()]
}

const fn default_ice_timeout_ms() -> u32 {
    DEFAULT_ICE_GATHER_TIMEOUT_MS
}

#[cfg(test)]
mod tests {
    use super::*;
    use jamconnector_core::{CompactSdpKind, compress_sdp_to_qr};

    #[test]
    fn render_qr_svg_encodes_real_compact_sdp_payload() {
        let sample_sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:abcd\r\n\
a=ice-pwd:superSecretIcePassword123456\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n\
a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host\r\n";

        let qr_payload = compress_sdp_to_qr(sample_sdp, CompactSdpKind::Offer).expect("compress");
        let svg = render_qr_svg_str(&qr_payload).expect("render QR SVG");
        assert!(svg.starts_with("<svg"));
        assert!(svg.contains("</svg>"));
        assert!(svg.contains("viewBox="));
    }

    #[test]
    fn parse_quantize_accepts_camel_and_pascal_case_and_rejects_unknown() {
        assert_eq!(parse_quantize(None), Ok(QuantizeGrid::Immediate));
        assert_eq!(
            parse_quantize(Some("immediate")),
            Ok(QuantizeGrid::Immediate)
        );
        assert_eq!(parse_quantize(Some("nextBeat")), Ok(QuantizeGrid::NextBeat));
        assert_eq!(parse_quantize(Some("nextBar")), Ok(QuantizeGrid::NextBar));
        assert!(parse_quantize(Some("nextDecade")).is_err());
    }

    #[test]
    fn target_peer_converts_cleanly() {
        assert_eq!(
            TargetPeer::from(JsTargetPeer::Broadcast),
            TargetPeer::Broadcast
        );
        assert_eq!(TargetPeer::from(JsTargetPeer::Host), TargetPeer::Host);
        assert_eq!(TargetPeer::from(JsTargetPeer::Peer(7)), TargetPeer::Peer(7));
    }

    #[test]
    fn get_version_matches_core_version() {
        assert_eq!(get_version(), jamconnector_core::JAMCONNECTOR_VERSION);
    }

    fn render_qr_to_rgba_moderate_lighting(payload: &str, module_px: usize) -> (Vec<u8>, u32, u32) {
        let code = QrCode::with_error_correction_level(payload.as_bytes(), EcLevel::L)
            .expect("encode QR Level L");
        let modules = code.width();
        let quiet = 4usize;
        let side = (modules + quiet * 2) * module_px;
        // Simulate moderate indoor lighting (reduced contrast, warm background tint).
        let bg = [208u8, 204, 196, 255];
        let fg = [48u8, 52, 58, 255];
        let mut rgba = vec![0u8; side * side * 4];
        for y in 0..side {
            let my = y / module_px;
            for x in 0..side {
                let mx = x / module_px;
                let is_dark = mx >= quiet
                    && my >= quiet
                    && mx < quiet + modules
                    && my < quiet + modules
                    && code[(mx - quiet, my - quiet)] == qrcode::Color::Dark;
                let px = if is_dark { fg } else { bg };
                let idx = (y * side + x) * 4;
                rgba[idx..idx + 4].copy_from_slice(&px);
            }
        }
        (rgba, side as u32, side as u32)
    }

    #[test]
    fn decode_qr_rgba_round_trips_real_jc1_and_ja1_level_l_payloads_fast() {
        let offer_sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:ufrg1234\r\n\
a=ice-pwd:superSecretIcePassword12345678\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n\
a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host\r\n\
a=candidate:2 1 udp 1686052607 203.0.113.9 41234 typ srflx raddr 192.168.1.42 rport 54321\r\n";

        let answer_sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:answ5678\r\n\
a=ice-pwd:answerSecretIcePassword98765432\r\n\
a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10\r\n\
a=setup:active\r\n\
a=candidate:1 1 udp 2122260223 192.168.1.99 61234 typ host\r\n";

        for (sdp, kind, prefix) in [
            (offer_sdp, CompactSdpKind::Offer, "JC1:"),
            (answer_sdp, CompactSdpKind::Answer, "JA1:"),
        ] {
            let payload = compress_sdp_to_qr(sdp, kind).expect("compress SDP");
            assert!(payload.starts_with(prefix));
            assert!(payload.len() <= 600);

            let (rgba, width, height) = render_qr_to_rgba_moderate_lighting(&payload, 4);
            let started = std::time::Instant::now();
            let decoded = decode_qr_rgba_bytes(&rgba, width, height);
            let elapsed = started.elapsed();

            assert_eq!(decoded.as_deref(), Some(payload.as_str()));
            assert!(
                elapsed < std::time::Duration::from_secs(1),
                "QR decode took {elapsed:?}, expected < 1s"
            );
        }
    }

    #[test]
    fn decode_qr_rgba_rejects_invalid_and_blank_frames_safely() {
        assert_eq!(decode_qr_rgba_bytes(&[], 0, 0), None);
        assert_eq!(decode_qr_rgba_bytes(&[255; 12], 4, 4), None);
        assert_eq!(decode_qr_rgba_bytes(&[240; 64 * 64 * 4], 64, 64), None);
    }

    #[test]
    fn js_app_event_serializes_audio_routing_and_signal_in_camel_case() {
        let routing_ev = JsAppEvent::from(AppEvent::AudioRoutingChanged(AudioRoutingState {
            enabled: true,
            mixer_peer_id: Some(2),
        }));
        match routing_ev {
            JsAppEvent::AudioRoutingChanged { routing } => {
                assert!(routing.enabled);
                assert_eq!(routing.mixer_peer_id, Some(2));
            }
            other => panic!("unexpected variant: {other:?}"),
        }

        let ice_ev = JsAppEvent::from(AppEvent::AudioSignalReceived {
            sender: 3,
            signal: AudioSignalKind::IceCandidate {
                candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host".to_string(),
                sdp_mid: Some("0".to_string()),
                sdp_mline_index: Some(0),
            },
        });
        match ice_ev {
            JsAppEvent::AudioSignalReceived { sender, signal } => {
                assert_eq!(sender, 3);
                assert_eq!(
                    signal,
                    JsAudioSignalKind::IceCandidate {
                        candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host".to_string(),
                        sdp_mid: Some("0".to_string()),
                        sdp_mline_index: Some(0),
                    }
                );
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}
