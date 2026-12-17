//! Deterministic virtual-clock star-topology network simulator for `jamconnector-core`.
//!
//! Models one [`HostCore`] and any number of [`GuestCore`] peers with independent monotonic
//! clock epochs, per-link latency/jitter, unreliable `jam-realtime` packet loss, ordered
//! `jam-reliable` channels, network partitions, and raw adversarial packet injection.

use jamconnector_core::{
    AppEvent, ChannelKind, ClockError, CoreInput, CoreOutput, GuestConfig, GuestCore, HOST_PEER_ID,
    HostConfig, HostCore, LIVENESS_TIMEOUT_US, LocalCommand, PeerId,
};
use std::collections::BTreeMap;

/// Monotonic virtual clock measured in microseconds for deterministic simulation tests.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SimClock {
    now_us: u64,
}

impl SimClock {
    /// Create a new virtual clock initialized to `start_us`.
    pub const fn new(start_us: u64) -> Self {
        Self { now_us: start_us }
    }

    /// Return the current monotonic simulation timestamp in microseconds.
    pub const fn now_us(&self) -> u64 {
        self.now_us
    }

    /// Advance the virtual clock by `delta_us` microseconds (saturating on overflow).
    pub fn advance_us(&mut self, delta_us: u64) -> u64 {
        self.now_us = self.now_us.saturating_add(delta_us);
        self.now_us
    }

    /// Returns `true` if a peer whose last packet arrived at `last_packet_us` has exceeded
    /// [`LIVENESS_TIMEOUT_US`] (5 seconds).
    pub const fn is_liveness_timed_out(&self, last_packet_us: u64) -> bool {
        self.now_us.saturating_sub(last_packet_us) >= LIVENESS_TIMEOUT_US
    }
}

/// Network link characteristics between a Guest and the Host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinkProfile {
    /// Base one-way transit latency in microseconds.
    pub base_latency_us: u64,
    /// Maximum random one-way jitter added on top of `base_latency_us` (microseconds).
    pub jitter_us: u64,
    /// Packet drop probability (`0..=100`) applied to `ChannelKind::Realtime` packets.
    pub realtime_drop_percent: u8,
    /// When `true`, all packets on both channels are silently dropped (simulates Wi-Fi loss / crash).
    pub partitioned: bool,
}

impl LinkProfile {
    /// Typical fast local Wi-Fi link (4 ms one-way, 2 ms jitter, 0% drop).
    pub const fn lan_wifi() -> Self {
        Self {
            base_latency_us: 4_000,
            jitter_us: 2_000,
            realtime_drop_percent: 0,
            partitioned: false,
        }
    }

    /// Fixed-latency noiseless link for exact timing assertions.
    pub const fn fixed(one_way_us: u64) -> Self {
        Self {
            base_latency_us: one_way_us,
            jitter_us: 0,
            realtime_drop_percent: 0,
            partitioned: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PacketDirection {
    HostToGuest(PeerId),
    GuestToHost(PeerId),
}

struct InFlightPacket {
    deliver_at_us: u64,
    seq: u64,
    direction: PacketDirection,
    channel: ChannelKind,
    bytes: Vec<u8>,
}

struct SimGuest {
    core: GuestCore,
    /// True clock offset (`t_host = t_guest_local + clock_offset_us`).
    clock_offset_us: i64,
    link: LinkProfile,
    open: bool,
    last_reliable_to_guest_us: u64,
    last_reliable_to_host_us: u64,
    events: Vec<AppEvent>,
}

/// Deterministic multi-peer star-topology network harness for integration & adversarial tests.
pub struct SimNetwork {
    clock: SimClock,
    host: HostCore,
    host_events: Vec<AppEvent>,
    host_partitioned: bool,
    guests: BTreeMap<PeerId, SimGuest>,
    next_guest_id: PeerId,
    in_flight: Vec<InFlightPacket>,
    packet_seq: u64,
    rng_state: u64,
}

impl SimNetwork {
    /// Create a new simulation network with a single [`HostCore`] starting at `start_us`.
    pub fn new(host_config: HostConfig, start_us: u64, seed: u64) -> Result<Self, ClockError> {
        let host = HostCore::new(host_config, start_us)?;
        Ok(Self {
            clock: SimClock::new(start_us),
            host,
            host_events: Vec::new(),
            host_partitioned: false,
            guests: BTreeMap::new(),
            next_guest_id: 1,
            in_flight: Vec::new(),
            packet_seq: 0,
            rng_state: seed ^ 0x9E37_79B9_7F4A_7C15,
        })
    }

    /// Current Host monotonic simulation time (microseconds).
    pub const fn now_us(&self) -> u64 {
        self.clock.now_us()
    }

    /// Compute Guest `peer_id`'s local monotonic clock timestamp at the current simulation instant.
    pub fn guest_local_time_us(&self, peer_id: PeerId) -> Option<u64> {
        let guest = self.guests.get(&peer_id)?;
        let local = i128::from(self.clock.now_us()) - i128::from(guest.clock_offset_us);
        Some(local.max(0) as u64)
    }

    /// Borrow the Host state machine.
    pub const fn host(&self) -> &HostCore {
        &self.host
    }

    /// Borrow a Guest state machine by `PeerId`.
    pub fn guest(&self, peer_id: PeerId) -> Option<&GuestCore> {
        self.guests.get(&peer_id).map(|g| &g.core)
    }

    /// Inspect all recorded Host [`AppEvent`]s since the last drain.
    pub fn host_events(&self) -> &[AppEvent] {
        &self.host_events
    }

    /// Drain recorded Host [`AppEvent`]s.
    pub fn drain_host_events(&mut self) -> Vec<AppEvent> {
        std::mem::take(&mut self.host_events)
    }

    /// Inspect all recorded Guest [`AppEvent`]s since the last drain.
    pub fn guest_events(&self, peer_id: PeerId) -> &[AppEvent] {
        self.guests
            .get(&peer_id)
            .map_or(&[], |g| g.events.as_slice())
    }

    /// Drain recorded Guest [`AppEvent`]s.
    pub fn drain_guest_events(&mut self, peer_id: PeerId) -> Vec<AppEvent> {
        self.guests
            .get_mut(&peer_id)
            .map_or_else(Vec::new, |g| std::mem::take(&mut g.events))
    }

    /// Connect a new Guest to the Host with an independent monotonic clock offset
    /// (`t_host = t_guest_local + clock_offset_us`) and link profile.
    pub fn connect_guest(
        &mut self,
        guest_config: GuestConfig,
        clock_offset_us: i64,
        link: LinkProfile,
    ) -> PeerId {
        let peer_id = self.next_guest_id;
        self.next_guest_id = self.next_guest_id.saturating_add(1);

        let now = self.clock.now_us();
        let guest_local_now = (i128::from(now) - i128::from(clock_offset_us)).max(0) as u64;

        let mut core = GuestCore::new(guest_config);
        let guest_outputs = core.handle_input(CoreInput::PeerConnected {
            peer_id: HOST_PEER_ID,
            now_us: guest_local_now,
        });

        self.guests.insert(
            peer_id,
            SimGuest {
                core,
                clock_offset_us,
                link,
                open: true,
                last_reliable_to_guest_us: now,
                last_reliable_to_host_us: now,
                events: Vec::new(),
            },
        );

        let host_outputs = self.host.handle_input(CoreInput::PeerConnected {
            peer_id,
            now_us: now,
        });
        self.process_host_outputs(host_outputs);
        self.process_guest_outputs(peer_id, guest_outputs);

        peer_id
    }

    /// Update a Guest's simulated link characteristics.
    pub fn set_link_profile(&mut self, peer_id: PeerId, link: LinkProfile) {
        if let Some(guest) = self.guests.get_mut(&peer_id) {
            guest.link = link;
        }
    }

    /// Partition (silently blackhole) or restore a single Guest's link.
    pub fn partition_guest(&mut self, peer_id: PeerId, partitioned: bool) {
        if let Some(guest) = self.guests.get_mut(&peer_id) {
            guest.link.partitioned = partitioned;
        }
    }

    /// Partition (silently blackhole) or restore the Host across all Guests.
    pub fn partition_host(&mut self, partitioned: bool) {
        self.host_partitioned = partitioned;
    }

    /// Execute a [`LocalCommand`] on the Host at the current simulation time.
    pub fn host_command(&mut self, command: LocalCommand) {
        let now_us = self.clock.now_us();
        let outputs = self
            .host
            .handle_input(CoreInput::LocalCommand { now_us, command });
        self.process_host_outputs(outputs);
    }

    /// Execute a [`LocalCommand`] on a Guest at its current local clock time.
    pub fn guest_command(&mut self, peer_id: PeerId, command: LocalCommand) {
        let Some(local_now) = self.guest_local_time_us(peer_id) else {
            return;
        };
        let Some(guest) = self.guests.get_mut(&peer_id) else {
            return;
        };
        let outputs = guest.core.handle_input(CoreInput::LocalCommand {
            now_us: local_now,
            command,
        });
        self.process_guest_outputs(peer_id, outputs);
    }

    /// Directly inject raw bytes from a Guest into the simulated wire (bypassing [`GuestCore`]),
    /// useful for adversarial testing (spoofed sender, unauthorized commands, malformed CBOR).
    pub fn inject_raw_guest_packet(
        &mut self,
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: Vec<u8>,
    ) {
        self.enqueue_packet(PacketDirection::GuestToHost(peer_id), channel, bytes);
    }

    /// Advance the virtual clock by `delta_us`, stepping timers every `tick_step_us` and
    /// delivering all scheduled packets in chronological order.
    pub fn advance_us(&mut self, delta_us: u64, tick_step_us: u64) {
        let target_us = self.clock.now_us().saturating_add(delta_us);
        let step = tick_step_us.max(1);
        let mut next_tick_us = self.clock.now_us().saturating_add(step).min(target_us);

        loop {
            let next_packet_us = self.in_flight.iter().map(|p| p.deliver_at_us).min();
            let next_event_us = match next_packet_us {
                Some(pkt_t) if pkt_t <= target_us => pkt_t.min(next_tick_us),
                _ => next_tick_us,
            };

            if next_event_us > self.clock.now_us() {
                self.clock.advance_us(next_event_us - self.clock.now_us());
            }

            // Deliver all packets due at or before current clock.
            self.deliver_due_packets();

            if self.clock.now_us() >= next_tick_us {
                self.tick_all();
                if self.clock.now_us() >= target_us {
                    // Drain any zero-latency responses generated at target_us.
                    self.deliver_due_packets();
                    break;
                }
                next_tick_us = self.clock.now_us().saturating_add(step).min(target_us);
            }
        }
    }

    fn tick_all(&mut self) {
        let now_us = self.clock.now_us();
        let host_outputs = self.host.handle_input(CoreInput::Tick { now_us });
        self.process_host_outputs(host_outputs);

        let guest_ids: Vec<PeerId> = self.guests.keys().copied().collect();
        for peer_id in guest_ids {
            let Some(local_now) = self.guest_local_time_us(peer_id) else {
                continue;
            };
            let Some(guest) = self.guests.get_mut(&peer_id) else {
                continue;
            };
            let outputs = guest
                .core
                .handle_input(CoreInput::Tick { now_us: local_now });
            self.process_guest_outputs(peer_id, outputs);
        }
    }

    fn deliver_due_packets(&mut self) {
        let now_us = self.clock.now_us();
        loop {
            let next_idx = self
                .in_flight
                .iter()
                .enumerate()
                .filter(|(_, p)| p.deliver_at_us <= now_us)
                .min_by_key(|(_, p)| (p.deliver_at_us, p.seq))
                .map(|(i, _)| i);

            let Some(idx) = next_idx else {
                break;
            };
            let pkt = self.in_flight.swap_remove(idx);

            match pkt.direction {
                PacketDirection::GuestToHost(peer_id) => {
                    let is_open = self.guests.get(&peer_id).is_some_and(|g| g.open);
                    if !is_open && pkt.channel == ChannelKind::Realtime {
                        continue;
                    }
                    let outputs = self.host.handle_input(CoreInput::PacketReceived {
                        peer_id,
                        channel: pkt.channel,
                        now_us,
                        bytes: pkt.bytes,
                    });
                    self.process_host_outputs(outputs);
                }
                PacketDirection::HostToGuest(peer_id) => {
                    let Some(local_now) = self.guest_local_time_us(peer_id) else {
                        continue;
                    };
                    let Some(guest) = self.guests.get_mut(&peer_id) else {
                        continue;
                    };
                    if !guest.open && pkt.channel == ChannelKind::Realtime {
                        continue;
                    }
                    let outputs = guest.core.handle_input(CoreInput::PacketReceived {
                        peer_id: HOST_PEER_ID,
                        channel: pkt.channel,
                        now_us: local_now,
                        bytes: pkt.bytes,
                    });
                    self.process_guest_outputs(peer_id, outputs);
                }
            }
        }
    }

    fn process_host_outputs(&mut self, outputs: Vec<CoreOutput>) {
        for output in outputs {
            match output {
                CoreOutput::SendPacket {
                    peer_id,
                    channel,
                    bytes,
                } => {
                    self.enqueue_packet(PacketDirection::HostToGuest(peer_id), channel, bytes);
                }
                CoreOutput::ClosePeer { peer_id } => {
                    if let Some(guest) = self.guests.get_mut(&peer_id) {
                        guest.open = false;
                    }
                }
                CoreOutput::AppEvent(event) => {
                    self.host_events.push(event);
                }
                CoreOutput::ScheduleWakeup { .. } => {}
            }
        }
    }

    fn process_guest_outputs(&mut self, peer_id: PeerId, outputs: Vec<CoreOutput>) {
        for output in outputs {
            match output {
                CoreOutput::SendPacket {
                    peer_id: _,
                    channel,
                    bytes,
                } => {
                    self.enqueue_packet(PacketDirection::GuestToHost(peer_id), channel, bytes);
                }
                CoreOutput::ClosePeer { .. } => {
                    if let Some(guest) = self.guests.get_mut(&peer_id) {
                        guest.open = false;
                    }
                }
                CoreOutput::AppEvent(event) => {
                    if let Some(guest) = self.guests.get_mut(&peer_id) {
                        guest.events.push(event);
                    }
                }
                CoreOutput::ScheduleWakeup { .. } => {}
            }
        }
    }

    fn enqueue_packet(&mut self, direction: PacketDirection, channel: ChannelKind, bytes: Vec<u8>) {
        if self.host_partitioned {
            return;
        }
        let peer_id = match direction {
            PacketDirection::HostToGuest(id) | PacketDirection::GuestToHost(id) => id,
        };
        let Some(link) = self.guests.get(&peer_id).filter(|g| g.open).map(|g| g.link) else {
            return;
        };

        if link.partitioned {
            return;
        }
        if channel == ChannelKind::Realtime
            && link.realtime_drop_percent > 0
            && (self.next_rand() % 100) < u64::from(link.realtime_drop_percent)
        {
            return;
        }

        let jitter = if link.jitter_us > 0 {
            self.next_rand() % (link.jitter_us + 1)
        } else {
            0
        };
        let mut deliver_at_us = self
            .clock
            .now_us()
            .saturating_add(link.base_latency_us)
            .saturating_add(jitter);

        // Enforce strict FIFO ordering on `jam-reliable`.
        if channel == ChannelKind::Reliable
            && let Some(guest) = self.guests.get_mut(&peer_id)
        {
            match direction {
                PacketDirection::HostToGuest(_) => {
                    deliver_at_us = deliver_at_us.max(guest.last_reliable_to_guest_us);
                    guest.last_reliable_to_guest_us = deliver_at_us;
                }
                PacketDirection::GuestToHost(_) => {
                    deliver_at_us = deliver_at_us.max(guest.last_reliable_to_host_us);
                    guest.last_reliable_to_host_us = deliver_at_us;
                }
            }
        }

        self.packet_seq = self.packet_seq.saturating_add(1);
        self.in_flight.push(InFlightPacket {
            deliver_at_us,
            seq: self.packet_seq,
            direction,
            channel,
            bytes,
        });
    }

    fn next_rand(&mut self) -> u64 {
        self.rng_state = self
            .rng_state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.rng_state >> 33
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sim_clock_advances_and_detects_liveness_timeout() {
        let mut clock = SimClock::new(1_000);
        assert_eq!(clock.now_us(), 1_000);
        assert!(!clock.is_liveness_timed_out(1_000));

        clock.advance_us(LIVENESS_TIMEOUT_US - 1);
        assert!(!clock.is_liveness_timed_out(1_000));

        clock.advance_us(1);
        assert_eq!(clock.now_us(), 5_001_000);
        assert!(clock.is_liveness_timed_out(1_000));
    }
}
