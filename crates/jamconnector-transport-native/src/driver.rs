//! High-level Tokio driver [`NativeJamConnector`] wrapping `JamCore`,
//! [`NativeWebRtcTransport`], [`ServerlessQrSignaling`], lock-free [`ClockReader`] /
//! [`ClockWriter`], and lock-free [`MidiProducer`] / [`MidiConsumer`].

use crate::transport::{
    MonotonicClock, NativeTransportConfig, NativeTransportError, NativeTransportEvent,
    NativeWebRtcTransport,
};
use jamconnector_core::{
    AppEvent, ClockError, ClockReader, ClockReading, ClockSnapshot, CoreInput, CoreOutput,
    GuestConfig, GuestCore, HostConfig, HostCore, JamCore, LocalCommand, MidiCC, MidiConsumer,
    MidiNote, MidiProducer, PatternChange, PeerId, Permissions, QuantizeGrid, SdpCodecError,
    ServerlessQrSignaling, SignalingProvider, WebRtcTransport, clock_channel, connector_version,
    midi_ring_buffer,
};
use std::fmt;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::runtime::{Handle, Runtime};
use tokio::sync::{broadcast, mpsc, watch};
use tokio::task::JoinHandle;

/// Capacity of the lock-free SPSC MIDI ring buffer exposed to the audio thread.
pub const MIDI_RING_BUFFER_CAPACITY: usize = 1024;
/// Capacity of the `tokio::sync::broadcast` event channel returned by [`NativeJamConnector::subscribe_events`].
const EVENT_BROADCAST_CAPACITY: usize = 2048;

type EventCallback = Arc<dyn Fn(AppEvent) + Send + Sync>;

/// Errors returned by [`NativeJamConnector`].
#[derive(Debug)]
pub enum NativeConnectorError {
    Clock(ClockError),
    Transport(NativeTransportError),
    Sdp(SdpCodecError),
    Runtime(String),
    InvalidRole {
        expected: &'static str,
        actual: &'static str,
    },
    Shutdown,
}

impl fmt::Display for NativeConnectorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Clock(err) => write!(f, "clock error: {err}"),
            Self::Transport(err) => write!(f, "transport error: {err}"),
            Self::Sdp(err) => write!(f, "SDP signaling error: {err}"),
            Self::Runtime(msg) => write!(f, "Tokio runtime error: {msg}"),
            Self::InvalidRole { expected, actual } => {
                write!(
                    f,
                    "invalid connector role: expected {expected}, got {actual}"
                )
            }
            Self::Shutdown => write!(f, "connector has been shut down"),
        }
    }
}

impl std::error::Error for NativeConnectorError {}

impl From<ClockError> for NativeConnectorError {
    fn from(err: ClockError) -> Self {
        Self::Clock(err)
    }
}

impl From<NativeTransportError> for NativeConnectorError {
    fn from(err: NativeTransportError) -> Self {
        Self::Transport(err)
    }
}

impl From<SdpCodecError> for NativeConnectorError {
    fn from(err: SdpCodecError) -> Self {
        Self::Sdp(err)
    }
}

enum DriverCommand {
    Command { now_us: u64, command: LocalCommand },
    Shutdown,
}

enum RuntimeBacking {
    External,
    Owned(Option<Runtime>),
}

struct AbortOnDrop<T>(JoinHandle<T>);

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl<T> AbortOnDrop<T> {
    async fn join(mut self) -> Result<T, tokio::task::JoinError> {
        // Disarm abort once awaited to completion by taking out via `std::future::poll_fn` or
        // waiting on `&mut self.0` before forgetting `self`.
        let res = (&mut self.0).await;
        std::mem::forget(self);
        res
    }
}

/// High-level, thread-safe Tokio runtime driver for JamConnect native sessions
/// (desktop, mobile, C-ABI, and UniFFI).
///
/// Manages [`JamCore`] (`HostCore` or `GuestCore`), [`NativeWebRtcTransport`],
/// [`ServerlessQrSignaling`], lock-free [`ClockWriter`]/[`ClockReader`], lock-free
/// [`MidiProducer`]/[`MidiConsumer`], monotonic microsecond timing, and scheduled wakeups.
pub struct NativeJamConnector {
    is_host: bool,
    clock: MonotonicClock,
    clock_reader: ClockReader,
    midi_consumer: Mutex<Option<MidiConsumer<MIDI_RING_BUFFER_CAPACITY>>>,
    transport: NativeWebRtcTransport,
    signaling: ServerlessQrSignaling,
    handle: Handle,
    cmd_tx: mpsc::UnboundedSender<DriverCommand>,
    broadcast_tx: broadcast::Sender<AppEvent>,
    unbounded_subscribers: Arc<Mutex<Vec<mpsc::UnboundedSender<AppEvent>>>>,
    event_callback: Arc<Mutex<Option<EventCallback>>>,
    closed: Arc<AtomicBool>,
    driver_done_rx: watch::Receiver<bool>,
    runtime_backing: Mutex<RuntimeBacking>,
}

impl NativeJamConnector {
    /// Return the `JamConnector` build version string (SemVer).
    ///
    /// **Audio-thread safe:** zero heap allocations, zero mutex locks.
    pub const fn version() -> &'static str {
        connector_version()
    }

    /// Return the `JamConnector` build version string (SemVer) on an instance.
    ///
    /// **Audio-thread safe:** zero heap allocations, zero mutex locks.
    pub const fn get_version(&self) -> &'static str {
        connector_version()
    }

    /// Returns `true` if this connector is running a Host session, or `false` for a Guest.
    pub const fn is_host(&self) -> bool {
        self.is_host
    }

    /// Create and start a Host session driver backed by [`HostCore`] and [`NativeWebRtcTransport`].
    ///
    /// Attaches to the current Tokio runtime if called inside one, or creates a dedicated
    /// background multi-thread Tokio runtime if called from a non-Tokio thread (e.g., C-ABI / FFI).
    pub fn create_host(
        host_config: HostConfig,
        transport_config: NativeTransportConfig,
    ) -> Result<Self, NativeConnectorError> {
        let clock = MonotonicClock::new();
        let start_time_us = clock.now_us();
        let (clock_writer, clock_reader) = clock_channel(ClockSnapshot::default_stopped());
        let host = HostCore::new(host_config, start_time_us)?.with_clock_writer(clock_writer);
        Self::from_core(
            JamCore::Host(host),
            true,
            clock,
            clock_reader,
            transport_config,
        )
    }

    /// Create and start a Guest session driver backed by [`GuestCore`] and [`NativeWebRtcTransport`].
    ///
    /// Attaches to the current Tokio runtime if called inside one, or creates a dedicated
    /// background multi-thread Tokio runtime if called from a non-Tokio thread (e.g., C-ABI / FFI).
    pub fn create_guest(
        guest_config: GuestConfig,
        transport_config: NativeTransportConfig,
    ) -> Result<Self, NativeConnectorError> {
        let clock = MonotonicClock::new();
        let (clock_writer, clock_reader) = clock_channel(ClockSnapshot::default_stopped());
        let guest = GuestCore::new(guest_config).with_clock_writer(clock_writer);
        Self::from_core(
            JamCore::Guest(guest),
            false,
            clock,
            clock_reader,
            transport_config,
        )
    }

    fn from_core(
        core: JamCore,
        is_host: bool,
        clock: MonotonicClock,
        clock_reader: ClockReader,
        transport_config: NativeTransportConfig,
    ) -> Result<Self, NativeConnectorError> {
        let (handle, runtime_backing) = match Handle::try_current() {
            Ok(h) => (h, RuntimeBacking::External),
            Err(_) => {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .enable_all()
                    .thread_name("jamconnect-driver")
                    .build()
                    .map_err(|e| NativeConnectorError::Runtime(e.to_string()))?;
                let h = rt.handle().clone();
                (h, RuntimeBacking::Owned(Some(rt)))
            }
        };

        let (midi_producer, midi_consumer) = midi_ring_buffer::<MIDI_RING_BUFFER_CAPACITY>();
        let (transport_tx, transport_rx) = mpsc::unbounded_channel::<NativeTransportEvent>();
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<DriverCommand>();
        let (broadcast_tx, _) = broadcast::channel::<AppEvent>(EVENT_BROADCAST_CAPACITY);
        let unbounded_subscribers: Arc<Mutex<Vec<mpsc::UnboundedSender<AppEvent>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let event_callback: Arc<Mutex<Option<EventCallback>>> = Arc::new(Mutex::new(None));
        let (driver_done_tx, driver_done_rx) = watch::channel(false);

        let transport = NativeWebRtcTransport::with_handle(
            transport_config,
            handle.clone(),
            clock,
            move |ev| {
                let _ = transport_tx.send(ev);
            },
        );

        let driver_transport = transport.clone();
        let driver_broadcast = broadcast_tx.clone();
        let driver_unbounded = Arc::clone(&unbounded_subscribers);
        let driver_callback = Arc::clone(&event_callback);

        handle.spawn(async move {
            run_driver_loop(
                core,
                driver_transport,
                clock,
                midi_producer,
                cmd_rx,
                transport_rx,
                driver_broadcast,
                driver_unbounded,
                driver_callback,
            )
            .await;
            let _ = driver_done_tx.send(true);
        });

        Ok(Self {
            is_host,
            clock,
            clock_reader,
            midi_consumer: Mutex::new(Some(midi_consumer)),
            transport,
            signaling: ServerlessQrSignaling,
            handle,
            cmd_tx,
            broadcast_tx,
            unbounded_subscribers,
            event_callback,
            closed: Arc::new(AtomicBool::new(false)),
            driver_done_rx,
            runtime_backing: Mutex::new(runtime_backing),
        })
    }

    /// Current monotonic timestamp in microseconds relative to this driver's `Instant` epoch.
    ///
    /// Matches the exact epoch used by `HostCore` / `GuestCore`, `ClockReader`, and incoming
    /// `ScheduledMidiEvent::scheduled_local_time_us`.
    ///
    /// **Audio-thread safe:** zero heap allocations, zero mutex locks.
    pub fn now_us(&self) -> u64 {
        self.clock.now_us()
    }

    /// Clone a lock-free, zero-allocation [`ClockReader`] handle for the audio thread.
    pub fn clock_reader(&self) -> ClockReader {
        self.clock_reader.clone()
    }

    /// Read the latest [`ClockSnapshot`] directly from the lock-free SeqLock.
    ///
    /// **Audio-thread safe:** lock-free, zero heap allocations.
    pub fn get_clock_state(&self) -> ClockSnapshot {
        self.clock_reader.get_clock_state()
    }

    /// Evaluate the instantaneous musical [`ClockReading`] at [`Self::now_us()`].
    ///
    /// **Audio-thread safe:** lock-free, zero heap allocations.
    pub fn get_clock_reading(&self) -> ClockReading {
        self.clock_reader.get_clock_state().read_at(self.now_us())
    }

    /// Take ownership of the lock-free SPSC [`MidiConsumer<1024>`] for the audio thread.
    ///
    /// Returns `Some` on the first call and `None` thereafter.
    pub fn take_midi_consumer(&self) -> Option<MidiConsumer<MIDI_RING_BUFFER_CAPACITY>> {
        self.midi_consumer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// Subscribe to the `AppEvent` broadcast stream.
    ///
    /// Call before starting handshakes so `WelcomeReceived`, `PeerJoined`, `RosterUpdated`,
    /// `MidiReceived`, and `PatternReceived` are delivered from the start of the session.
    pub fn subscribe_events(&self) -> broadcast::Receiver<AppEvent> {
        self.broadcast_tx.subscribe()
    }

    /// Subscribe to a lossless unbounded `mpsc` `AppEvent` stream (never lags or drops under bursts).
    pub fn subscribe_events_unbounded(&self) -> mpsc::UnboundedReceiver<AppEvent> {
        let (tx, rx) = mpsc::unbounded_channel();
        self.unbounded_subscribers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(tx);
        rx
    }

    /// Register (or replace) a synchronous callback invoked for every [`AppEvent`].
    ///
    /// Useful for FFI bindings (`jamconnector-bindings-cabi`, `jamconnector-bindings-uniffi`).
    pub fn set_event_callback<F>(&self, callback: F)
    where
        F: Fn(AppEvent) + Send + Sync + 'static,
    {
        *self
            .event_callback
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(callback));
    }

    /// Remove any registered synchronous [`AppEvent`] callback.
    pub fn clear_event_callback(&self) {
        *self
            .event_callback
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Host: create a new WebRTC peer connection and encode its Offer as a `JC1:...` string.
    pub async fn create_invite(&self) -> Result<(PeerId, String), NativeConnectorError> {
        self.ensure_open()?;
        if !self.is_host {
            return Err(NativeConnectorError::InvalidRole {
                expected: "host",
                actual: "guest",
            });
        }
        let mut transport = self.transport.clone();
        let signaling = self.signaling;
        self.run_on_driver_runtime(async move {
            let (peer_id, raw_offer) = transport.create_offer().await?;
            let invite_jc1 = signaling.encode_invite(&raw_offer)?;
            Ok((peer_id, invite_jc1))
        })
        .await
    }

    /// Guest: accept a Host `JC1:...` invite, create a WebRTC Answer, and encode it as `JA1:...`.
    pub async fn accept_invite(&self, invite_jc1: &str) -> Result<String, NativeConnectorError> {
        self.ensure_open()?;
        if self.is_host {
            return Err(NativeConnectorError::InvalidRole {
                expected: "guest",
                actual: "host",
            });
        }
        let raw_offer = self.signaling.decode_invite(&invite_jc1.to_owned())?;
        let mut transport = self.transport.clone();
        let signaling = self.signaling;
        self.run_on_driver_runtime(async move {
            let (_host_id, raw_answer) = transport.accept_offer(&raw_offer).await?;
            let answer_ja1 = signaling.encode_answer(&raw_answer)?;
            Ok(answer_ja1)
        })
        .await
    }

    /// Host: apply a Guest's `JA1:...` Answer payload to complete the WebRTC handshake for `peer_id`.
    pub async fn complete_handshake(
        &self,
        peer_id: PeerId,
        answer_ja1: &str,
    ) -> Result<(), NativeConnectorError> {
        self.ensure_open()?;
        if !self.is_host {
            return Err(NativeConnectorError::InvalidRole {
                expected: "host",
                actual: "guest",
            });
        }
        let raw_answer = self.signaling.decode_answer(&answer_ja1.to_owned())?;
        let mut transport = self.transport.clone();
        self.run_on_driver_runtime(async move {
            transport.apply_answer(peer_id, &raw_answer).await?;
            Ok(())
        })
        .await
    }

    /// Start global playback using `quantize` scheduling.
    pub fn play(&self, quantize: QuantizeGrid) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::Play { quantize })
    }

    /// Pause global playback (preserving current beat position) using `quantize` scheduling.
    pub fn pause(&self, quantize: QuantizeGrid) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::Pause { quantize })
    }

    /// Stop global playback (resetting `anchor_beat` to `0.0`) using `quantize` scheduling.
    pub fn stop(&self, quantize: QuantizeGrid) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::Stop { quantize })
    }

    /// Update global tempo (BPM) using `quantize` scheduling.
    pub fn set_bpm(&self, bpm: f64, quantize: QuantizeGrid) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::SetBpm { bpm, quantize })
    }

    /// Update local audio latency compensation in microseconds (clamped to `-200 ms..=+200 ms`).
    pub fn set_audio_latency_comp_us(&self, comp_us: i64) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::SetAudioLatencyComp { comp_us })
    }

    /// Send a MIDI Note On/Off message through the JamConnect session.
    pub fn send_midi_note(&self, note: MidiNote) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::SendMidiNote(note))
    }

    /// Send a MIDI Control Change message through the JamConnect session.
    pub fn send_midi_cc(&self, cc: MidiCC) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::SendMidiCC(cc))
    }

    /// Send a schema-tagged pattern payload through the JamConnect session.
    pub fn send_pattern(&self, pattern: PatternChange) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::SendPattern(pattern))
    }

    /// Host-only: update the permissions bitmask for a specific Guest.
    pub fn set_peer_permissions(
        &self,
        peer_id: PeerId,
        permissions: Permissions,
    ) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::SetPeerPermissions {
            peer_id,
            permissions,
        })
    }

    /// Host-only: update default permissions assigned to newly joining Guests.
    pub fn set_default_guest_permissions(
        &self,
        permissions: Permissions,
    ) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::SetDefaultGuestPermissions { permissions })
    }

    /// Host-only: kick a specific Guest with an explanatory reason string.
    pub fn kick_peer(
        &self,
        peer_id: PeerId,
        reason: impl Into<String>,
    ) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::KickPeer {
            peer_id,
            reason: reason.into(),
        })
    }

    /// Orderly disconnect from the session (`Goodbye` + close peer connections).
    pub fn disconnect(&self) -> Result<(), NativeConnectorError> {
        self.dispatch_command(LocalCommand::Disconnect)
    }

    /// Cleanly close all WebRTC peer connections and stop the background driver task.
    pub async fn shutdown(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let _ = self.cmd_tx.send(DriverCommand::Shutdown);
        }
        let mut transport = self.transport.clone();
        transport.close_all();

        let mut rx = self.driver_done_rx.clone();
        let wait_guard = AbortOnDrop(self.handle.spawn(async move {
            let _ =
                tokio::time::timeout(Duration::from_millis(500), rx.wait_for(|&done| done)).await;
        }));
        let _ = wait_guard.join().await;
    }

    fn ensure_open(&self) -> Result<(), NativeConnectorError> {
        if self.closed.load(Ordering::Acquire) {
            Err(NativeConnectorError::Shutdown)
        } else {
            Ok(())
        }
    }

    fn dispatch_command(&self, command: LocalCommand) -> Result<(), NativeConnectorError> {
        self.ensure_open()?;
        let now_us = self.clock.now_us();
        self.cmd_tx
            .send(DriverCommand::Command { now_us, command })
            .map_err(|_| NativeConnectorError::Shutdown)
    }

    async fn run_on_driver_runtime<F, T>(&self, fut: F) -> Result<T, NativeConnectorError>
    where
        F: Future<Output = Result<T, NativeConnectorError>> + Send + 'static,
        T: Send + 'static,
    {
        let guard = AbortOnDrop(self.handle.spawn(fut));
        guard
            .join()
            .await
            .map_err(|_| NativeConnectorError::Shutdown)?
    }
}

impl Drop for NativeJamConnector {
    fn drop(&mut self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let _ = self.cmd_tx.send(DriverCommand::Shutdown);
        }
        let mut transport = self.transport.clone();
        transport.close_all();

        if let Ok(mut backing) = self.runtime_backing.lock()
            && let RuntimeBacking::Owned(ref mut rt_opt) = *backing
            && let Some(rt) = rt_opt.take()
        {
            if Handle::try_current().is_ok() {
                rt.shutdown_background();
            } else {
                rt.shutdown_timeout(Duration::from_millis(150));
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_driver_loop(
    mut core: JamCore,
    mut transport: NativeWebRtcTransport,
    clock: MonotonicClock,
    mut midi_producer: MidiProducer<MIDI_RING_BUFFER_CAPACITY>,
    mut cmd_rx: mpsc::UnboundedReceiver<DriverCommand>,
    mut transport_rx: mpsc::UnboundedReceiver<NativeTransportEvent>,
    broadcast_tx: broadcast::Sender<AppEvent>,
    unbounded_subscribers: Arc<Mutex<Vec<mpsc::UnboundedSender<AppEvent>>>>,
    event_callback: Arc<Mutex<Option<EventCallback>>>,
) {
    let mut next_wakeup_us: Option<u64> = None;

    loop {
        tokio::select! {
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(DriverCommand::Command { now_us, command }) => {
                        let outputs = core.handle_input(CoreInput::LocalCommand { now_us, command });
                        handle_outputs(
                            outputs,
                            &mut transport,
                            &mut midi_producer,
                            &broadcast_tx,
                            &unbounded_subscribers,
                            &event_callback,
                            &mut next_wakeup_us,
                        );
                    }
                    Some(DriverCommand::Shutdown) | None => {
                        transport.close_all();
                        break;
                    }
                }
            }

            ev = transport_rx.recv() => {
                let Some(ev) = ev else {
                    break;
                };
                let input = match ev {
                    NativeTransportEvent::PeerConnected { peer_id, now_us } => {
                        CoreInput::PeerConnected { peer_id, now_us }
                    }
                    NativeTransportEvent::PacketReceived {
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
                    NativeTransportEvent::PeerDisconnected { peer_id, now_us } => {
                        CoreInput::PeerDisconnected { peer_id, now_us }
                    }
                };
                let outputs = core.handle_input(input);
                handle_outputs(
                    outputs,
                    &mut transport,
                    &mut midi_producer,
                    &broadcast_tx,
                    &unbounded_subscribers,
                    &event_callback,
                    &mut next_wakeup_us,
                );
            }

            _ = wait_until_wakeup(clock, next_wakeup_us) => {
                next_wakeup_us = None;
                let now_us = clock.now_us();
                let outputs = core.handle_input(CoreInput::Tick { now_us });
                handle_outputs(
                    outputs,
                    &mut transport,
                    &mut midi_producer,
                    &broadcast_tx,
                    &unbounded_subscribers,
                    &event_callback,
                    &mut next_wakeup_us,
                );
            }
        }
    }
}

async fn wait_until_wakeup(clock: MonotonicClock, next_wakeup_us: Option<u64>) {
    match next_wakeup_us {
        Some(target_us) => {
            let deadline = clock.tokio_deadline_for_us(target_us);
            tokio::time::sleep_until(deadline).await;
        }
        None => std::future::pending::<()>().await,
    }
}

fn handle_outputs(
    outputs: Vec<CoreOutput>,
    transport: &mut NativeWebRtcTransport,
    midi_producer: &mut MidiProducer<MIDI_RING_BUFFER_CAPACITY>,
    broadcast_tx: &broadcast::Sender<AppEvent>,
    unbounded_subscribers: &Arc<Mutex<Vec<mpsc::UnboundedSender<AppEvent>>>>,
    event_callback: &Arc<Mutex<Option<EventCallback>>>,
    next_wakeup_us: &mut Option<u64>,
) {
    let mut batch_wakeup: Option<u64> = None;

    for output in outputs {
        match output {
            CoreOutput::SendPacket {
                peer_id,
                channel,
                bytes,
            } => {
                let _ = transport.send(peer_id, channel, &bytes);
            }
            CoreOutput::ClosePeer { peer_id } => {
                transport.close(peer_id);
            }
            CoreOutput::AppEvent(ev) => {
                if let AppEvent::MidiReceived(midi_ev) = ev {
                    let _ = midi_producer.push(midi_ev);
                }

                let _ = broadcast_tx.send(ev.clone());

                {
                    let mut subs = unbounded_subscribers
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    subs.retain(|tx| tx.send(ev.clone()).is_ok());
                }

                let cb = event_callback
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                if let Some(callback) = cb {
                    callback(ev);
                }
            }
            CoreOutput::ScheduleWakeup { next_wakeup_us } => {
                batch_wakeup = Some(match batch_wakeup {
                    Some(existing) => existing.min(next_wakeup_us),
                    None => next_wakeup_us,
                });
            }
        }
    }

    if let Some(wakeup_us) = batch_wakeup {
        *next_wakeup_us = Some(wakeup_us);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use jamconnector_core::PeerConfig;

    #[test]
    fn native_connector_is_send_and_sync_and_exposes_version() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<NativeJamConnector>();
        assert_eq!(
            NativeJamConnector::version(),
            jamconnector_core::JAMCONNECTOR_VERSION
        );
    }

    #[test]
    fn sync_create_host_and_guest_work_outside_tokio_runtime_and_drop_cleanly() {
        let transport_cfg = NativeTransportConfig {
            ice_servers: Vec::new(),
            ice_gather_timeout_ms: 500,
        };
        let host = NativeJamConnector::create_host(
            HostConfig::new(PeerConfig::new("SyncHost", "jam303", "1.0.0")),
            transport_cfg.clone(),
        )
        .expect("create host outside tokio");
        assert!(host.is_host());
        assert_eq!(host.get_version(), jamconnector_core::JAMCONNECTOR_VERSION);
        let _reader = host.clock_reader();
        assert!(host.take_midi_consumer().is_some());
        assert!(host.take_midi_consumer().is_none());
        let _snap = host.get_clock_state();
        let _reading = host.get_clock_reading();
        host.play(QuantizeGrid::Immediate).expect("queue play");

        let guest = NativeJamConnector::create_guest(
            GuestConfig::new(PeerConfig::new("SyncGuest", "jam909", "1.0.0")),
            transport_cfg,
        )
        .expect("create guest outside tokio");
        assert!(!guest.is_host());
        assert!(guest.take_midi_consumer().is_some());
    }
}
