//! Deterministic virtual-clock network simulator for `jamconnector-core`.

use jamconnector_core::LIVENESS_TIMEOUT_US;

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
