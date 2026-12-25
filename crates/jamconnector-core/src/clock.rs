//! Deterministic NTP-style clock synchronization, smooth clock slewing, quantized
//! transport timeline math, and lock-free audio-thread primitives (`SeqLock` + SPSC
//! MIDI ring buffer).
//!
//! All primitives in this module are 100% safe Rust (zero `unsafe`), platform-independent
//! (including `wasm32-unknown-unknown`), and perform zero heap allocations or mutex locks
//! on the audio thread.

use crate::protocol::{
    MidiCC, MidiNote, PeerId, QuantizeGrid, SyncPing, SyncPong, TargetPeer, TransportRequest,
    TransportState,
};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering, fence};

/// Duration of the rapid-acquisition ping phase after connecting (5 seconds).
pub const ACQUISITION_PHASE_DURATION_US: u64 = 5_000_000;
/// Ping interval during the acquisition phase (250 ms).
pub const ACQUISITION_PING_INTERVAL_US: u64 = 250_000;
/// Ping interval during steady-state drift tracking (2,000 ms).
pub const STEADY_PING_INTERVAL_US: u64 = 2_000_000;

/// Maximum acceptable round-trip time for a sync sample (250 ms).
pub const MAX_VALID_RTT_US: u64 = 250_000;
/// Sliding window capacity `N` for valid RTT/offset samples.
pub const SAMPLE_WINDOW_LEN: usize = 16;
/// Number of lowest-RTT samples `K` used to compute the median target offset.
pub const FASTEST_SAMPLE_COUNT: usize = 5;
/// Number of initial valid samples that snap `current_offset_us` immediately for fast lock.
pub const INITIAL_LOCK_SAMPLES: u32 = 3;
/// Discontinuity threshold above which `current_offset_us` snaps immediately (50 ms).
pub const DISCONTINUITY_THRESHOLD_US: i64 = 50_000;
/// Maximum steady-state slew rate in microseconds per second (`±1.5 ms/s`, i.e. 0.15%).
pub const MAX_SLEW_RATE_US_PER_SEC: f64 = 1_500.0;

/// Default future lead time for `QuantizeGrid::Immediate` transport changes (150 ms).
pub const DEFAULT_SCHEDULE_LEAD_TIME_US: u64 = 150_000;
/// Minimum local audio latency compensation (-200 ms).
pub const MIN_AUDIO_LATENCY_COMP_US: i64 = -200_000;
/// Maximum local audio latency compensation (+200 ms).
pub const MAX_AUDIO_LATENCY_COMP_US: i64 = 200_000;

/// Minimum allowed musical tempo (BPM).
pub const MIN_BPM: f64 = 20.0;
/// Maximum allowed musical tempo (BPM).
pub const MAX_BPM: f64 = 400.0;

const US_PER_MINUTE: f64 = 60_000_000.0;

/// Error returned by clock or transport timeline validation.
#[derive(Debug, Clone, PartialEq)]
pub enum ClockError {
    InvalidBpm(f64),
    InvalidQuantum(u8),
}

impl fmt::Display for ClockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidBpm(bpm) => {
                write!(
                    f,
                    "invalid BPM {bpm}: must be finite and in {MIN_BPM}..={MAX_BPM}"
                )
            }
            Self::InvalidQuantum(q) => write!(f, "invalid quantum {q}: must be >= 1"),
        }
    }
}

impl std::error::Error for ClockError {}

/// Single validated NTP-style clock measurement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClockSample {
    pub rtt_us: u64,
    pub offset_us: i64,
}

/// Summary of the current clock synchronization quality.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SyncQuality {
    /// `true` once at least one valid sample has established a clock lock.
    pub locked: bool,
    /// Most recent valid RTT measurement in microseconds.
    pub rtt_us: u32,
    /// RTT spread across the fastest `K` samples in microseconds.
    pub jitter_us: u32,
    /// Current slewed clock offset (`t_host ≈ t_local + offset_us`).
    pub offset_us: i64,
    /// Remaining phase error between `target_offset_us` and `current_offset_us`.
    pub drift_remaining_us: i64,
}

/// Outcome returned by [`ClockSync::handle_pong`] when a valid sample is accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyncUpdate {
    pub sample: ClockSample,
    /// `true` if `current_offset_us` snapped directly to `target_offset_us`.
    pub snapped: bool,
    /// `true` if the snap was caused by a large discontinuity (`> 50 ms`) after lock.
    pub discontinuity: bool,
    pub quality: SyncQuality,
}

/// Guest-side NTP clock filter, ping scheduler, and smooth slewing controller.
#[derive(Debug, Clone)]
pub struct ClockSync {
    connected_at_us: u64,
    next_ping_at_us: u64,
    next_seq: u32,
    last_accepted_seq: Option<u32>,
    last_rtt_us: u32,

    samples: [ClockSample; SAMPLE_WINDOW_LEN],
    sample_len: usize,
    sample_cursor: usize,
    valid_sample_count: u32,

    target_offset_us: i64,
    current_offset_us: i64,
    slew_frac_us: f64,
    last_tick_us: Option<u64>,
    jitter_us: u32,
}

impl ClockSync {
    /// Create a new [`ClockSync`] starting at monotonic timestamp `connected_at_us`.
    pub const fn new(connected_at_us: u64) -> Self {
        Self {
            connected_at_us,
            next_ping_at_us: connected_at_us,
            next_seq: 1,
            last_accepted_seq: None,
            last_rtt_us: 0,
            samples: [ClockSample {
                rtt_us: 0,
                offset_us: 0,
            }; SAMPLE_WINDOW_LEN],
            sample_len: 0,
            sample_cursor: 0,
            valid_sample_count: 0,
            target_offset_us: 0,
            current_offset_us: 0,
            slew_frac_us: 0.0,
            last_tick_us: None,
            jitter_us: 0,
        }
    }

    /// Return the active ping interval (250 ms during first 5 s acquisition, 2,000 ms steady-state).
    pub const fn ping_interval_us(&self, now_us: u64) -> u64 {
        if now_us.saturating_sub(self.connected_at_us) < ACQUISITION_PHASE_DURATION_US {
            ACQUISITION_PING_INTERVAL_US
        } else {
            STEADY_PING_INTERVAL_US
        }
    }

    /// Monotonic timestamp (microseconds) when the next `SyncPing` is due.
    pub const fn next_ping_at_us(&self) -> u64 {
        self.next_ping_at_us
    }

    /// Emit a [`SyncPing`] if `now_us >= next_ping_at_us`, advancing the next ping deadline.
    pub fn poll_ping(&mut self, now_us: u64) -> Option<SyncPing> {
        if now_us < self.next_ping_at_us {
            return None;
        }
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1).max(1);
        let interval = self.ping_interval_us(now_us);
        self.next_ping_at_us = now_us.saturating_add(interval);

        Some(SyncPing {
            seq,
            t_client_send_us: now_us,
            last_rtt_us: self.last_rtt_us,
        })
    }

    /// Process an incoming [`SyncPong`] received at local monotonic timestamp `local_recv_us` ($t_4$).
    ///
    /// Returns `None` if `seq` is out of order, timestamps are inconsistent, or `RTT > 250 ms`.
    pub fn handle_pong(&mut self, pong: SyncPong, local_recv_us: u64) -> Option<SyncUpdate> {
        if let Some(prev_seq) = self.last_accepted_seq
            && pong.seq <= prev_seq
        {
            return None;
        }

        let t1 = pong.t_client_send_us;
        let t2 = pong.t_host_recv_us;
        let t3 = pong.t_host_send_us;
        let t4 = local_recv_us;

        if t4 < t1 || t3 < t2 {
            return None;
        }
        let total_elapsed = t4 - t1;
        let host_proc = t3 - t2;
        if total_elapsed < host_proc {
            return None;
        }

        let rtt_us = total_elapsed - host_proc;
        if rtt_us > MAX_VALID_RTT_US {
            return None;
        }

        let d1 = i128::from(t2) - i128::from(t1);
        let d2 = i128::from(t3) - i128::from(t4);
        let offset_us = i64::try_from((d1 + d2) / 2).ok()?;

        let sample = ClockSample { rtt_us, offset_us };
        self.last_accepted_seq = Some(pong.seq);
        self.last_rtt_us = rtt_us.min(u64::from(u32::MAX)) as u32;

        self.samples[self.sample_cursor] = sample;
        self.sample_cursor = (self.sample_cursor + 1) % SAMPLE_WINDOW_LEN;
        if self.sample_len < SAMPLE_WINDOW_LEN {
            self.sample_len += 1;
        }
        self.valid_sample_count = self.valid_sample_count.saturating_add(1);

        let (median_offset, jitter_us) = self.compute_filtered_target();
        self.target_offset_us = median_offset;
        self.jitter_us = jitter_us;

        let (snapped, discontinuity) = if self.valid_sample_count <= INITIAL_LOCK_SAMPLES {
            self.current_offset_us = self.target_offset_us;
            self.slew_frac_us = 0.0;
            (true, false)
        } else if (i128::from(self.target_offset_us) - i128::from(self.current_offset_us)).abs()
            > i128::from(DISCONTINUITY_THRESHOLD_US)
        {
            self.current_offset_us = self.target_offset_us;
            self.slew_frac_us = 0.0;
            (true, true)
        } else {
            (false, false)
        };

        Some(SyncUpdate {
            sample,
            snapped,
            discontinuity,
            quality: self.quality(),
        })
    }

    /// Advance smooth clock slewing to monotonic timestamp `now_us`, moving `current_offset_us`
    /// toward `target_offset_us` at most [`MAX_SLEW_RATE_US_PER_SEC`] (`±1,500 µs/s`).
    pub fn tick(&mut self, now_us: u64) -> i64 {
        if let Some(prev_us) = self.last_tick_us
            && now_us > prev_us
            && self.valid_sample_count > 0
        {
            let dt_us = now_us - prev_us;
            let max_step = (dt_us as f64) * (MAX_SLEW_RATE_US_PER_SEC / 1_000_000.0);
            let current_exact = (self.current_offset_us as f64) + self.slew_frac_us;
            let diff = (self.target_offset_us as f64) - current_exact;

            if diff.abs() <= max_step {
                self.current_offset_us = self.target_offset_us;
                self.slew_frac_us = 0.0;
            } else {
                let next = current_exact + diff.signum() * max_step;
                let whole = next.trunc();
                self.current_offset_us = whole as i64;
                self.slew_frac_us = next - whole;
            }
        }
        self.last_tick_us = Some(now_us);
        self.current_offset_us
    }

    /// Current slewed clock offset in microseconds (`t_host ≈ t_local + current_offset_us`).
    pub const fn current_offset_us(&self) -> i64 {
        self.current_offset_us
    }

    /// Filtered target clock offset in microseconds (median of fastest `K = 5` samples).
    pub const fn target_offset_us(&self) -> i64 {
        self.target_offset_us
    }

    /// Most recent valid RTT measurement in microseconds (`0` before first valid sample).
    pub const fn last_rtt_us(&self) -> u32 {
        self.last_rtt_us
    }

    /// Number of valid samples accepted so far.
    pub const fn valid_sample_count(&self) -> u32 {
        self.valid_sample_count
    }

    /// Current sync quality metrics.
    pub fn quality(&self) -> SyncQuality {
        SyncQuality {
            locked: self.valid_sample_count > 0,
            rtt_us: self.last_rtt_us,
            jitter_us: self.jitter_us,
            offset_us: self.current_offset_us,
            drift_remaining_us: self.target_offset_us.saturating_sub(self.current_offset_us),
        }
    }

    fn compute_filtered_target(&self) -> (i64, u32) {
        let len = self.sample_len;
        if len == 0 {
            return (0, 0);
        }

        let mut sorted = [ClockSample::default(); SAMPLE_WINDOW_LEN];
        sorted[..len].copy_from_slice(&self.samples[..len]);
        sorted[..len].sort_unstable_by_key(|s| (s.rtt_us, s.offset_us));

        let k = len.min(FASTEST_SAMPLE_COUNT);
        let jitter_us = sorted[k - 1]
            .rtt_us
            .saturating_sub(sorted[0].rtt_us)
            .min(u64::from(u32::MAX)) as u32;

        let mut offsets = [0i64; FASTEST_SAMPLE_COUNT];
        for (slot, sample) in offsets[..k].iter_mut().zip(&sorted[..k]) {
            *slot = sample.offset_us;
        }
        offsets[..k].sort_unstable();

        let median = if k % 2 == 1 {
            offsets[k / 2]
        } else {
            ((i128::from(offsets[k / 2 - 1]) + i128::from(offsets[k / 2])) / 2) as i64
        };

        (median, jitter_us)
    }
}

/// Clamp local audio latency compensation into the spec range (`-200 ms ..= +200 ms`).
pub const fn clamp_audio_latency_comp_us(comp_us: i64) -> i64 {
    if comp_us < MIN_AUDIO_LATENCY_COMP_US {
        MIN_AUDIO_LATENCY_COMP_US
    } else if comp_us > MAX_AUDIO_LATENCY_COMP_US {
        MAX_AUDIO_LATENCY_COMP_US
    } else {
        comp_us
    }
}

/// Create a stopped initial [`TransportState`] anchored at beat `0.0`.
pub fn initial_transport_state(
    bpm: f64,
    quantum: u8,
    host_time_us: u64,
) -> Result<TransportState, ClockError> {
    validate_bpm(bpm)?;
    if quantum == 0 {
        return Err(ClockError::InvalidQuantum(quantum));
    }
    Ok(TransportState {
        revision: 0,
        is_playing: false,
        bpm,
        anchor_host_time_us: host_time_us,
        anchor_beat: 0.0,
        quantum,
    })
}

/// Evaluate the beat position of a single [`TransportState`] at Host monotonic time `host_time_us`.
pub fn beat_at_host_time(state: &TransportState, host_time_us: u64) -> f64 {
    if !state.is_playing || !state.bpm.is_finite() || state.bpm <= 0.0 {
        return state.anchor_beat;
    }
    let delta_us = i128::from(host_time_us) - i128::from(state.anchor_host_time_us);
    let us_per_beat = US_PER_MINUTE / state.bpm;
    state.anchor_beat + (delta_us as f64) / us_per_beat
}

/// Convert a target beat position on a playing [`TransportState`] into a Host monotonic timestamp.
pub fn host_time_for_beat(state: &TransportState, target_beat: f64) -> Option<u64> {
    if !state.is_playing || !state.bpm.is_finite() || state.bpm <= 0.0 || !target_beat.is_finite() {
        return None;
    }
    let us_per_beat = US_PER_MINUTE / state.bpm;
    let delta_us = ((target_beat - state.anchor_beat) * us_per_beat).round() as i128;
    let host_time = i128::from(state.anchor_host_time_us) + delta_us;
    u64::try_from(host_time).ok()
}

/// Compute the next authoritative [`TransportState`] on the Host for a [`TransportRequest`].
///
/// * `Play`: sets `is_playing = true`, preserving `anchor_beat` at the quantized transition instant.
/// * `Pause`: sets `is_playing = false`, freezing `anchor_beat` at the quantized transition beat.
/// * `Stop`: sets `is_playing = false`, resetting `anchor_beat` to `0.0`.
/// * `SetBpm`: updates `bpm` while re-anchoring `anchor_beat` so phase stays continuous.
pub fn schedule_transport_request(
    current: &TransportState,
    host_now_us: u64,
    lead_time_us: u64,
    request: TransportRequest,
) -> Result<TransportState, ClockError> {
    if let TransportRequest::SetBpm { bpm, .. } = request {
        validate_bpm(bpm)?;
    }

    let quantize = match request {
        TransportRequest::Play { quantize }
        | TransportRequest::Pause { quantize }
        | TransportRequest::Stop { quantize }
        | TransportRequest::SetBpm { quantize, .. } => quantize,
    };

    let min_time_us = host_now_us.saturating_add(lead_time_us);
    let (anchor_host_time_us, beat_at_anchor) = if current.is_playing {
        let beat_at_min = beat_at_host_time(current, min_time_us);
        match quantize {
            QuantizeGrid::Immediate => (min_time_us, beat_at_min),
            QuantizeGrid::NextBeat => {
                let target_beat = beat_at_min.ceil();
                let anchor_time = host_time_for_beat(current, target_beat)
                    .unwrap_or(min_time_us)
                    .max(min_time_us);
                (anchor_time, target_beat)
            }
            QuantizeGrid::NextBar => {
                let quantum = f64::from(current.quantum.max(1));
                let target_beat = (beat_at_min / quantum).ceil() * quantum;
                let anchor_time = host_time_for_beat(current, target_beat)
                    .unwrap_or(min_time_us)
                    .max(min_time_us);
                (anchor_time, target_beat)
            }
        }
    } else {
        (min_time_us, current.anchor_beat)
    };

    let mut next = *current;
    next.revision = current.revision.saturating_add(1);
    next.anchor_host_time_us = anchor_host_time_us;

    match request {
        TransportRequest::Play { .. } => {
            next.is_playing = true;
            next.anchor_beat = beat_at_anchor;
        }
        TransportRequest::Pause { .. } => {
            next.is_playing = false;
            next.anchor_beat = beat_at_anchor;
        }
        TransportRequest::Stop { .. } => {
            next.is_playing = false;
            next.anchor_beat = 0.0;
        }
        TransportRequest::SetBpm { bpm, .. } => {
            next.bpm = bpm;
            next.anchor_beat = beat_at_anchor;
        }
    }

    Ok(next)
}

fn validate_bpm(bpm: f64) -> Result<(), ClockError> {
    if !bpm.is_finite() || !(MIN_BPM..=MAX_BPM).contains(&bpm) {
        return Err(ClockError::InvalidBpm(bpm));
    }
    Ok(())
}

/// Immutable snapshot of synchronized clock and transport state published to the audio thread.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClockSnapshot {
    /// Current slewed clock offset in microseconds (`t_host ≈ t_local + current_offset_us`).
    pub current_offset_us: i64,
    /// Local user-configured audio latency compensation (`-200 ms ..= +200 ms`).
    pub audio_latency_comp_us: i64,
    /// Latest authoritative [`TransportState`].
    pub transport: TransportState,
    /// Optional previous [`TransportState`] used before a future-scheduled `transport.anchor_host_time_us`.
    pub previous_transport: Option<TransportState>,
}

/// Instantaneous musical clock reading computed on the audio thread with zero allocations.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClockReading {
    /// Effective Host monotonic time (including clock offset and audio latency compensation).
    pub effective_host_time_us: u64,
    pub is_playing: bool,
    pub beat: f64,
    /// Position within the current bar (`0.0 .. quantum`).
    pub phase: f64,
    pub bpm: f64,
    pub quantum: u8,
}

impl ClockSnapshot {
    /// Create a default stopped snapshot at `120.0` BPM in 4/4 time.
    pub const fn default_stopped() -> Self {
        Self {
            current_offset_us: 0,
            audio_latency_comp_us: 0,
            transport: TransportState {
                revision: 0,
                is_playing: false,
                bpm: 120.0,
                anchor_host_time_us: 0,
                anchor_beat: 0.0,
                quantum: 4,
            },
            previous_transport: None,
        }
    }

    /// Evaluate the exact musical beat and bar phase at local monotonic time `local_time_us`.
    ///
    /// **Audio-thread safe:** O(1), lock-free, zero heap allocations.
    pub fn read_at(&self, local_time_us: u64) -> ClockReading {
        let comp = clamp_audio_latency_comp_us(self.audio_latency_comp_us);
        let eff_host_i128 =
            i128::from(local_time_us) + i128::from(self.current_offset_us) + i128::from(comp);
        let effective_host_time_us = eff_host_i128.max(0) as u64;

        let active = if effective_host_time_us >= self.transport.anchor_host_time_us {
            Some(self.transport)
        } else {
            self.previous_transport
        };

        let (is_playing, beat, bpm, quantum) = match active {
            Some(state) => (
                state.is_playing,
                beat_at_host_time(&state, effective_host_time_us),
                state.bpm,
                state.quantum.max(1),
            ),
            None => (
                false,
                self.transport.anchor_beat,
                self.transport.bpm,
                self.transport.quantum.max(1),
            ),
        };

        let phase = beat.rem_euclid(f64::from(quantum));
        ClockReading {
            effective_host_time_us,
            is_playing,
            beat,
            phase,
            bpm,
            quantum,
        }
    }

    /// Convert a Host monotonic timestamp to local monotonic time (accounting for clock offset
    /// and local audio latency compensation).
    pub fn host_time_to_local_time_us(&self, host_time_us: u64) -> u64 {
        let comp = clamp_audio_latency_comp_us(self.audio_latency_comp_us);
        let local_i128 =
            i128::from(host_time_us) - i128::from(self.current_offset_us) - i128::from(comp);
        local_i128.max(0) as u64
    }

    /// Convert a scheduled musical beat (e.g., `MidiNote.scheduled_beat`) into a local monotonic
    /// execution timestamp (microseconds) for the audio thread.
    pub fn beat_to_local_time_us(&self, target_beat: f64) -> Option<u64> {
        let host_time = host_time_for_beat(&self.transport, target_beat)?;
        Some(self.host_time_to_local_time_us(host_time))
    }
}

struct AtomicTransportFields {
    revision: AtomicU64,
    bpm_bits: AtomicU64,
    anchor_host_time_us: AtomicU64,
    anchor_beat_bits: AtomicU64,
    flags_and_quantum: AtomicU64,
}

impl AtomicTransportFields {
    fn new(state: TransportState) -> Self {
        Self {
            revision: AtomicU64::new(state.revision),
            bpm_bits: AtomicU64::new(state.bpm.to_bits()),
            anchor_host_time_us: AtomicU64::new(state.anchor_host_time_us),
            anchor_beat_bits: AtomicU64::new(state.anchor_beat.to_bits()),
            flags_and_quantum: AtomicU64::new(pack_transport_flags(
                state.is_playing,
                state.quantum,
            )),
        }
    }

    fn store_relaxed(&self, state: TransportState) {
        self.revision.store(state.revision, Ordering::Relaxed);
        self.bpm_bits.store(state.bpm.to_bits(), Ordering::Relaxed);
        self.anchor_host_time_us
            .store(state.anchor_host_time_us, Ordering::Relaxed);
        self.anchor_beat_bits
            .store(state.anchor_beat.to_bits(), Ordering::Relaxed);
        self.flags_and_quantum.store(
            pack_transport_flags(state.is_playing, state.quantum),
            Ordering::Relaxed,
        );
    }

    fn load_relaxed(&self) -> TransportState {
        let (is_playing, quantum) =
            unpack_transport_flags(self.flags_and_quantum.load(Ordering::Relaxed));
        TransportState {
            revision: self.revision.load(Ordering::Relaxed),
            is_playing,
            bpm: f64::from_bits(self.bpm_bits.load(Ordering::Relaxed)),
            anchor_host_time_us: self.anchor_host_time_us.load(Ordering::Relaxed),
            anchor_beat: f64::from_bits(self.anchor_beat_bits.load(Ordering::Relaxed)),
            quantum,
        }
    }
}

const fn pack_transport_flags(is_playing: bool, quantum: u8) -> u64 {
    ((is_playing as u64) << 8) | (quantum as u64)
}

const fn unpack_transport_flags(bits: u64) -> (bool, u8) {
    (((bits >> 8) & 1) != 0, (bits & 0xFF) as u8)
}

/// Lock-free, data-race-free SeqLock backing [`ClockWriter`] and [`ClockReader`].
struct ClockSeqLock {
    /// Even = quiescent; odd = write in progress.
    seq: AtomicU64,
    current_offset_us: AtomicU64,
    audio_latency_comp_us: AtomicU64,
    has_previous: AtomicU64,
    transport: AtomicTransportFields,
    previous_transport: AtomicTransportFields,
}

impl ClockSeqLock {
    fn new(initial: ClockSnapshot) -> Self {
        let prev = initial
            .previous_transport
            .unwrap_or(ClockSnapshot::default_stopped().transport);
        Self {
            seq: AtomicU64::new(0),
            current_offset_us: AtomicU64::new(initial.current_offset_us as u64),
            audio_latency_comp_us: AtomicU64::new(clamp_audio_latency_comp_us(
                initial.audio_latency_comp_us,
            ) as u64),
            has_previous: AtomicU64::new(u64::from(initial.previous_transport.is_some())),
            transport: AtomicTransportFields::new(initial.transport),
            previous_transport: AtomicTransportFields::new(prev),
        }
    }

    /// Single-writer publish; enforced at compile time via [`ClockWriter`] (`&mut self`, `!Clone`).
    fn write(&self, snapshot: ClockSnapshot) {
        let seq = self.seq.load(Ordering::Relaxed);
        // Mark write in progress (odd sequence number).
        self.seq.store(seq.wrapping_add(1), Ordering::Relaxed);
        fence(Ordering::Release);

        self.current_offset_us
            .store(snapshot.current_offset_us as u64, Ordering::Relaxed);
        self.audio_latency_comp_us.store(
            clamp_audio_latency_comp_us(snapshot.audio_latency_comp_us) as u64,
            Ordering::Relaxed,
        );
        self.transport.store_relaxed(snapshot.transport);

        if let Some(prev) = snapshot.previous_transport {
            self.previous_transport.store_relaxed(prev);
            self.has_previous.store(1, Ordering::Relaxed);
        } else {
            self.has_previous.store(0, Ordering::Relaxed);
        }

        // Publish completed write (next even sequence number).
        self.seq.store(seq.wrapping_add(2), Ordering::Release);
    }

    /// Lock-free, zero-allocation snapshot read for the audio thread.
    fn read(&self) -> ClockSnapshot {
        loop {
            let s1 = self.seq.load(Ordering::Acquire);
            if s1 & 1 != 0 {
                core::hint::spin_loop();
                continue;
            }

            let current_offset_us = self.current_offset_us.load(Ordering::Relaxed) as i64;
            let audio_latency_comp_us = self.audio_latency_comp_us.load(Ordering::Relaxed) as i64;
            let transport = self.transport.load_relaxed();
            let has_prev = self.has_previous.load(Ordering::Relaxed) != 0;
            let previous_transport = if has_prev {
                Some(self.previous_transport.load_relaxed())
            } else {
                None
            };

            fence(Ordering::Acquire);
            let s2 = self.seq.load(Ordering::Relaxed);
            if s1 == s2 {
                return ClockSnapshot {
                    current_offset_us,
                    audio_latency_comp_us,
                    transport,
                    previous_transport,
                };
            }
            core::hint::spin_loop();
        }
    }
}

/// Single-writer handle for publishing [`ClockSnapshot`] updates from the network/core thread.
pub struct ClockWriter {
    inner: Arc<ClockSeqLock>,
}

impl ClockWriter {
    /// Publish a new [`ClockSnapshot`] atomically without blocking readers.
    pub fn publish(&mut self, snapshot: ClockSnapshot) {
        self.inner.write(snapshot);
    }
}

/// Multi-reader, audio-thread-safe handle for reading [`ClockSnapshot`] in O(1) time.
#[derive(Clone)]
pub struct ClockReader {
    inner: Arc<ClockSeqLock>,
}

impl ClockReader {
    /// Read the latest consistent [`ClockSnapshot`].
    ///
    /// **Audio-thread safe:** lock-free, zero heap allocations, typically `< 50 ns`.
    pub fn get_clock_state(&self) -> ClockSnapshot {
        self.inner.read()
    }
}

/// Create a paired lock-free `(ClockWriter, ClockReader)` backed by a SeqLock.
pub fn clock_channel(initial: ClockSnapshot) -> (ClockWriter, ClockReader) {
    let inner = Arc::new(ClockSeqLock::new(initial));
    (
        ClockWriter {
            inner: Arc::clone(&inner),
        },
        ClockReader { inner },
    )
}

/// Compact MIDI payload delivered over the lock-free SPSC audio queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScheduledMidiPayload {
    Note {
        channel: u8,
        note: u8,
        velocity: u8,
        is_on: bool,
    },
    ControlChange {
        channel: u8,
        cc: u8,
        value: u16,
        is_14bit: bool,
        is_targeted: bool,
    },
}

/// Incoming MIDI event paired with its pre-computed local execution timestamp (microseconds).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScheduledMidiEvent {
    pub sender: PeerId,
    pub scheduled_local_time_us: u64,
    pub payload: ScheduledMidiPayload,
}

impl ScheduledMidiEvent {
    /// Construct a scheduled Note event from a wire [`MidiNote`].
    pub const fn from_note(sender: PeerId, note: MidiNote, scheduled_local_time_us: u64) -> Self {
        Self {
            sender,
            scheduled_local_time_us,
            payload: ScheduledMidiPayload::Note {
                channel: note.channel & 0x0F,
                note: note.note & 0x7F,
                velocity: note.velocity & 0x7F,
                is_on: note.is_on,
            },
        }
    }

    /// Construct a scheduled Control Change event from a wire [`MidiCC`].
    pub const fn from_cc(sender: PeerId, cc: MidiCC, scheduled_local_time_us: u64) -> Self {
        let is_targeted = !matches!(cc.target, TargetPeer::Broadcast);
        Self::from_cc_targeted(sender, cc, is_targeted, scheduled_local_time_us)
    }

    /// Construct a scheduled Control Change event with an explicit `is_targeted` flag.
    pub const fn from_cc_targeted(
        sender: PeerId,
        cc: MidiCC,
        is_targeted: bool,
        scheduled_local_time_us: u64,
    ) -> Self {
        let masked_value = if cc.is_14bit {
            cc.value & 0x3FFF
        } else {
            cc.value & 0x007F
        };
        Self {
            sender,
            scheduled_local_time_us,
            payload: ScheduledMidiPayload::ControlChange {
                channel: cc.channel & 0x0F,
                cc: cc.cc & 0x7F,
                value: masked_value,
                is_14bit: cc.is_14bit,
                is_targeted,
            },
        }
    }

    const fn pack(&self) -> (u64, u64) {
        let sender_bits = (self.sender as u64) << 32;
        let meta = match self.payload {
            ScheduledMidiPayload::Note {
                channel,
                note,
                velocity,
                is_on,
            } => {
                (((channel & 0x0F) as u64) << 27)
                    | ((is_on as u64) << 26)
                    | (((note & 0x7F) as u64) << 19)
                    | (((velocity & 0x7F) as u64) << 12)
            }
            ScheduledMidiPayload::ControlChange {
                channel,
                cc,
                value,
                is_14bit,
                is_targeted,
            } => {
                (1u64 << 31)
                    | (((channel & 0x0F) as u64) << 27)
                    | ((is_14bit as u64) << 26)
                    | (((cc & 0x7F) as u64) << 19)
                    | (((value & 0x3FFF) as u64) << 5)
                    | ((is_targeted as u64) << 4)
            }
        };
        (self.scheduled_local_time_us, sender_bits | meta)
    }

    const fn unpack(word0: u64, word1: u64) -> Self {
        let sender = (word1 >> 32) as u32;
        let is_cc = ((word1 >> 31) & 1) != 0;
        let channel = ((word1 >> 27) & 0x0F) as u8;
        let flag = ((word1 >> 26) & 1) != 0;
        let byte1 = ((word1 >> 19) & 0x7F) as u8;

        let payload = if is_cc {
            let value = ((word1 >> 5) & 0x3FFF) as u16;
            let is_targeted = ((word1 >> 4) & 1) != 0;
            ScheduledMidiPayload::ControlChange {
                channel,
                cc: byte1,
                value,
                is_14bit: flag,
                is_targeted,
            }
        } else {
            let velocity = ((word1 >> 12) & 0x7F) as u8;
            ScheduledMidiPayload::Note {
                channel,
                note: byte1,
                velocity,
                is_on: flag,
            }
        };

        Self {
            sender,
            scheduled_local_time_us: word0,
            payload,
        }
    }
}

struct MidiRingInner<const N: usize> {
    head: AtomicUsize,
    tail: AtomicUsize,
    slots: Box<[(AtomicU64, AtomicU64)]>,
}

impl<const N: usize> MidiRingInner<N> {
    fn new() -> Self {
        const {
            assert!(
                N >= 2 && N.is_power_of_two(),
                "MidiRingBuffer capacity N must be a power of two >= 2"
            );
        }
        let mut slots = Vec::with_capacity(N);
        for _ in 0..N {
            slots.push((AtomicU64::new(0), AtomicU64::new(0)));
        }
        Self {
            head: AtomicUsize::new(0),
            tail: AtomicUsize::new(0),
            slots: slots.into_boxed_slice(),
        }
    }
}

/// Producer half of a lock-free SPSC ring buffer for incoming scheduled MIDI events.
pub struct MidiProducer<const N: usize> {
    inner: Arc<MidiRingInner<N>>,
}

impl<const N: usize> MidiProducer<N> {
    /// Push a [`ScheduledMidiEvent`] without blocking or allocating.
    ///
    /// Returns `Err(event)` if the ring buffer is full.
    pub fn push(&mut self, event: ScheduledMidiEvent) -> Result<(), ScheduledMidiEvent> {
        let tail = self.inner.tail.load(Ordering::Relaxed);
        let head = self.inner.head.load(Ordering::Acquire);
        if tail.wrapping_sub(head) >= N {
            return Err(event);
        }

        let (w0, w1) = event.pack();
        let slot = &self.inner.slots[tail & (N - 1)];
        slot.0.store(w0, Ordering::Relaxed);
        slot.1.store(w1, Ordering::Relaxed);
        self.inner
            .tail
            .store(tail.wrapping_add(1), Ordering::Release);
        Ok(())
    }

    /// Approximate number of queued events.
    pub fn len(&self) -> usize {
        let tail = self.inner.tail.load(Ordering::Relaxed);
        let head = self.inner.head.load(Ordering::Acquire);
        tail.wrapping_sub(head)
    }

    /// Returns `true` if no events are currently queued.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Fixed capacity of this ring buffer.
    pub const fn capacity(&self) -> usize {
        N
    }
}

/// Consumer half of a lock-free SPSC ring buffer intended for the real-time audio thread.
pub struct MidiConsumer<const N: usize> {
    inner: Arc<MidiRingInner<N>>,
}

impl<const N: usize> MidiConsumer<N> {
    /// Pop the next [`ScheduledMidiEvent`] if available.
    ///
    /// **Audio-thread safe:** wait-free, O(1), zero heap allocations.
    pub fn pop(&mut self) -> Option<ScheduledMidiEvent> {
        let head = self.inner.head.load(Ordering::Relaxed);
        let tail = self.inner.tail.load(Ordering::Acquire);
        if head == tail {
            return None;
        }

        let slot = &self.inner.slots[head & (N - 1)];
        let w0 = slot.0.load(Ordering::Relaxed);
        let w1 = slot.1.load(Ordering::Relaxed);
        self.inner
            .head
            .store(head.wrapping_add(1), Ordering::Release);
        Some(ScheduledMidiEvent::unpack(w0, w1))
    }

    /// Approximate number of queued events ready to pop.
    pub fn len(&self) -> usize {
        let tail = self.inner.tail.load(Ordering::Acquire);
        let head = self.inner.head.load(Ordering::Relaxed);
        tail.wrapping_sub(head)
    }

    /// Returns `true` if no events are currently queued.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Fixed capacity of this ring buffer.
    pub const fn capacity(&self) -> usize {
        N
    }
}

/// Create a paired lock-free SPSC `(MidiProducer<N>, MidiConsumer<N>)` with capacity `N`
/// (must be a power of two `>= 2`).
pub fn midi_ring_buffer<const N: usize>() -> (MidiProducer<N>, MidiConsumer<N>) {
    let inner = Arc::new(MidiRingInner::<N>::new());
    (
        MidiProducer {
            inner: Arc::clone(&inner),
        },
        MidiConsumer { inner },
    )
}
