use jamconnector_core::{
    ACQUISITION_PHASE_DURATION_US, ACQUISITION_PING_INTERVAL_US, ClockError, ClockSnapshot,
    ClockSync, DEFAULT_SCHEDULE_LEAD_TIME_US, MAX_AUDIO_LATENCY_COMP_US, MAX_VALID_RTT_US,
    MIN_AUDIO_LATENCY_COMP_US, MidiCC, MidiNote, QuantizeGrid, STEADY_PING_INTERVAL_US,
    ScheduledMidiEvent, ScheduledMidiPayload, SyncPong, TargetPeer, TransportRequest,
    beat_at_host_time, clamp_audio_latency_comp_us, clock_channel, initial_transport_state,
    midi_ring_buffer, schedule_transport_request,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

fn make_pong(
    seq: u32,
    t1: u64,
    host_offset: i64,
    one_way_up: u64,
    proc_us: u64,
    one_way_down: u64,
) -> (SyncPong, u64) {
    let t2 = (i128::from(t1) + i128::from(one_way_up) + i128::from(host_offset)) as u64;
    let t3 = t2 + proc_us;
    let t4 = t1 + one_way_up + proc_us + one_way_down;
    (
        SyncPong {
            seq,
            t_client_send_us: t1,
            t_host_recv_us: t2,
            t_host_send_us: t3,
        },
        t4,
    )
}

#[test]
fn ping_scheduler_transitions_from_acquisition_to_steady_state_and_reports_last_rtt() {
    let mut sync = ClockSync::new(1_000_000);

    // First ping immediately at connected_at_us with last_rtt_us == 0
    let p1 = sync.poll_ping(1_000_000).expect("first ping");
    assert_eq!(p1.seq, 1);
    assert_eq!(p1.last_rtt_us, 0);
    assert!(sync.poll_ping(1_249_999).is_none());

    // Process pong with 12 ms RTT (6 ms each way + 1 ms host proc)
    let (pong1, t4) = make_pong(p1.seq, p1.t_client_send_us, 500_000, 6_000, 1_000, 6_000);
    let update = sync.handle_pong(pong1, t4).expect("valid pong");
    assert_eq!(update.sample.rtt_us, 12_000);
    assert_eq!(update.sample.offset_us, 500_000);

    // Second ping at +250 ms carries last_rtt_us == 12_000
    let p2 = sync
        .poll_ping(1_000_000 + ACQUISITION_PING_INTERVAL_US)
        .expect("second acquisition ping");
    assert_eq!(p2.seq, 2);
    assert_eq!(p2.last_rtt_us, 12_000);

    // After 5 s acquisition window, ping interval switches to 2,000 ms
    let steady_start = 1_000_000 + ACQUISITION_PHASE_DURATION_US;
    let p_steady = sync.poll_ping(steady_start).expect("steady ping");
    assert_eq!(
        sync.next_ping_at_us(),
        steady_start + STEADY_PING_INTERVAL_US
    );
    assert!(
        sync.poll_ping(steady_start + STEADY_PING_INTERVAL_US - 1)
            .is_none()
    );
    assert!(
        sync.poll_ping(steady_start + STEADY_PING_INTERVAL_US)
            .is_some()
    );
    assert_eq!(p_steady.seq, 3);
}

#[test]
fn ntp_math_handles_large_positive_and_negative_epoch_offsets() {
    let mut pos = ClockSync::new(100);
    let (pong, t4) = make_pong(1, 5_000, 12_345_678_901, 4_500, 800, 4_500);
    let u = pos.handle_pong(pong, t4).expect("positive offset");
    assert_eq!(u.sample.rtt_us, 9_000);
    assert_eq!(u.sample.offset_us, 12_345_678_901);

    let mut neg = ClockSync::new(20_000_000_000);
    let (pong_neg, t4_neg) = make_pong(1, 20_000_000_000, -9_876_543_210, 7_000, 500, 7_000);
    let u_neg = neg.handle_pong(pong_neg, t4_neg).expect("negative offset");
    assert_eq!(u_neg.sample.rtt_us, 14_000);
    assert_eq!(u_neg.sample.offset_us, -9_876_543_210);
}

#[test]
fn rejects_high_rtt_out_of_order_and_inconsistent_timestamps() {
    let mut sync = ClockSync::new(0);

    // RTT > 250 ms rejected
    let (slow_pong, slow_t4) = make_pong(1, 10_000, 1_000, 130_000, 0, 120_001);
    assert!(sync.handle_pong(slow_pong, slow_t4).is_none());
    assert_eq!(sync.valid_sample_count(), 0);

    // Exactly 250 ms accepted
    let (edge_pong, edge_t4) = make_pong(
        2,
        500_000,
        1_000,
        MAX_VALID_RTT_US / 2,
        0,
        MAX_VALID_RTT_US / 2,
    );
    assert!(sync.handle_pong(edge_pong, edge_t4).is_some());

    // Duplicate and out-of-order seq rejected
    let (dup_pong, dup_t4) = make_pong(2, 600_000, 1_000, 5_000, 0, 5_000);
    assert!(sync.handle_pong(dup_pong, dup_t4).is_none());
    let (old_pong, old_t4) = make_pong(1, 700_000, 1_000, 5_000, 0, 5_000);
    assert!(sync.handle_pong(old_pong, old_t4).is_none());

    // Corrupted timestamps rejected (t4 < t1 or t3 < t2 or host_proc > total)
    assert!(
        sync.handle_pong(
            SyncPong {
                seq: 3,
                t_client_send_us: 1_000,
                t_host_recv_us: 1_500,
                t_host_send_us: 1_600,
            },
            900
        )
        .is_none()
    );
    assert!(
        sync.handle_pong(
            SyncPong {
                seq: 4,
                t_client_send_us: 1_000,
                t_host_recv_us: 1_600,
                t_host_send_us: 1_500,
            },
            2_000
        )
        .is_none()
    );
    assert!(
        sync.handle_pong(
            SyncPong {
                seq: 5,
                t_client_send_us: 1_000,
                t_host_recv_us: 1_500,
                t_host_send_us: 3_000,
            },
            2_000
        )
        .is_none()
    );
}

#[test]
fn lowest_rtt_median_filter_rejects_asymmetric_wifi_spikes() {
    let mut sync = ClockSync::new(0);
    let true_offset = 50_000i64;

    // Feed 16 samples: 5 clean low-RTT paths + 11 heavily skewed asymmetric Wi-Fi spikes.
    for seq in 1..=16u32 {
        let t1 = u64::from(seq) * 250_000;
        let (up, down) = if seq % 3 == 0 {
            // Fast symmetric LAN path (~4..8 ms RTT)
            (2_500 + u64::from(seq) * 100, 2_500 + u64::from(seq) * 100)
        } else {
            // Severe asymmetric Wi-Fi queuing spike (60..140 ms one-way skew)
            (80_000 + u64::from(seq) * 2_000, 4_000)
        };
        let (pong, t4) = make_pong(seq, t1, true_offset, up, 200, down);
        sync.handle_pong(pong, t4).expect("sample accepted");
    }

    let err = (sync.target_offset_us() - true_offset).abs();
    assert!(
        err < 1_000,
        "Filtered target offset should stay within 1 ms of true offset, got error {err} us"
    );
}

#[test]
fn initial_lock_smooth_slewing_and_discontinuity_snap_follow_spec() {
    let mut sync = ClockSync::new(0);

    // First 3 valid samples snap immediately for fast lock
    for seq in 1..=3u32 {
        let t1 = u64::from(seq) * 250_000;
        let (pong, t4) = make_pong(seq, t1, 100_000, 4_000, 100, 4_000);
        let update = sync.handle_pong(pong, t4).expect("initial sample");
        assert!(update.snapped);
        assert!(!update.discontinuity);
    }
    assert_eq!(sync.current_offset_us(), 100_000);
    sync.tick(1_000_000);

    // Shift true offset by +6,000 us (6 ms, under 50 ms discontinuity threshold).
    // Feed enough fast samples so the K=5 median moves to 106_000 us.
    for seq in 4..=8u32 {
        let t1 = 1_000_000 + u64::from(seq) * 20_000;
        let (pong, t4) = make_pong(seq, t1, 106_000, 2_000, 50, 2_000);
        let update = sync.handle_pong(pong, t4).expect("slew sample");
        assert!(!update.snapped, "6 ms shift must slew, not snap");
        assert!(!update.discontinuity);
    }
    assert_eq!(sync.target_offset_us(), 106_000);
    assert_eq!(sync.current_offset_us(), 100_000);

    // Tick in fine 500 us increments for 1.0 second (2,000 ticks) — fractional slew accumulator
    // must still advance by exactly +1,500 us/s.
    let mut now = 1_000_000u64;
    for _ in 0..2_000 {
        now += 500;
        sync.tick(now);
    }
    assert_eq!(sync.current_offset_us(), 101_500);

    // Advance 3 more seconds -> converges cleanly to exact 106_000 us.
    sync.tick(now + 3_000_000);
    assert_eq!(sync.current_offset_us(), 106_000);

    // Simulate wake-from-sleep discontinuity (+80,000 us > 50 ms threshold) -> snaps immediately!
    let mut saw_discontinuity = false;
    for seq in 9..=13u32 {
        let t1 = now + 4_000_000 + u64::from(seq) * 20_000;
        let (pong, t4) = make_pong(seq, t1, 186_000, 1_500, 50, 1_500);
        let update = sync.handle_pong(pong, t4).expect("wake sample");
        if update.discontinuity {
            saw_discontinuity = true;
            assert!(update.snapped);
        }
    }
    assert!(
        saw_discontinuity,
        "80 ms jump must trigger discontinuity snap"
    );
    assert_eq!(sync.current_offset_us(), 186_000);
}

#[test]
fn thirty_minute_crystal_drift_with_wifi_jitter_stays_under_5ms() {
    // Acceptance criterion (Section 8): internal clock drift < 5 ms (95th percentile)
    // over 30 minutes of continuous playback.
    let mut sync = ClockSync::new(0);
    let base_offset: i64 = 42_000_000;
    let drift_ppm: f64 = 50.0; // Realistic 50 ppm quartz crystal drift (~50 us/s)

    let total_duration_us: u64 = 30 * 60 * 1_000_000; // 30 minutes
    let step_us: u64 = 100_000; // 100 ms tick step
    let mut lcg: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut next_rand = || {
        lcg = lcg
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        lcg >> 33
    };

    let mut errors_after_lock: Vec<i64> = Vec::new();
    let mut now = 0u64;
    while now <= total_duration_us {
        let true_offset = base_offset + ((now as f64) * drift_ppm / 1_000_000.0).round() as i64;

        if let Some(ping) = sync.poll_ping(now) {
            // Deterministic Wi-Fi latency: mostly 3..7 ms one-way, occasional 35..120 ms spikes.
            let r = next_rand() % 100;
            let (up, down) = if r < 75 {
                (3_000 + (next_rand() % 4_000), 3_000 + (next_rand() % 4_000))
            } else if r < 95 {
                (
                    40_000 + (next_rand() % 60_000),
                    4_000 + (next_rand() % 3_000),
                )
            } else {
                // Severe >250 ms RTT spike (should be dropped by filter)
                (160_000, 140_000)
            };
            let (pong, t4) = make_pong(ping.seq, ping.t_client_send_us, true_offset, up, 300, down);
            let _ = sync.handle_pong(pong, t4);
        }

        sync.tick(now);

        if now >= ACQUISITION_PHASE_DURATION_US {
            errors_after_lock.push((sync.current_offset_us() - true_offset).abs());
        }
        now += step_us;
    }

    errors_after_lock.sort_unstable();
    let p95 = errors_after_lock[(errors_after_lock.len() * 95) / 100];
    assert!(
        p95 < 5_000,
        "95th percentile drift over 30 min must be < 5,000 us, got {p95} us"
    );
}

#[test]
fn transport_quantization_pause_stop_bpm_and_latency_comp_work_seamlessly() {
    let t0 = 1_000_000u64;
    let stopped = initial_transport_state(120.0, 4, t0).expect("initial state");
    assert_eq!(beat_at_host_time(&stopped, t0 + 500_000), 0.0);

    // Play immediately with 150 ms lead time -> starts at t = 1_150_000 us
    let playing = schedule_transport_request(
        &stopped,
        t0,
        DEFAULT_SCHEDULE_LEAD_TIME_US,
        TransportRequest::Play {
            quantize: QuantizeGrid::Immediate,
        },
    )
    .expect("play");
    assert!(playing.is_playing);
    assert_eq!(playing.revision, 1);
    assert_eq!(playing.anchor_host_time_us, 1_150_000);
    assert_eq!(playing.anchor_beat, 0.0);

    // At 120 BPM (500,000 us / beat), 2.5 beats later is t = 2_400_000 us
    assert!((beat_at_host_time(&playing, 2_400_000) - 2.5).abs() < 1e-9);

    // Schedule BPM change to 150 BPM on NextBar (beat 4.0 -> t = 3_150_000 us)
    let bpm_changed = schedule_transport_request(
        &playing,
        2_400_000,
        DEFAULT_SCHEDULE_LEAD_TIME_US,
        TransportRequest::SetBpm {
            bpm: 150.0,
            quantize: QuantizeGrid::NextBar,
        },
    )
    .expect("set bpm");
    assert_eq!(bpm_changed.bpm, 150.0);
    assert_eq!(bpm_changed.anchor_beat, 4.0);
    assert_eq!(bpm_changed.anchor_host_time_us, 3_150_000);

    // Verify seamless phase continuity across the transition using ClockSnapshot
    let snap = ClockSnapshot {
        current_offset_us: 100_000,
        audio_latency_comp_us: clamp_audio_latency_comp_us(-500_000), // clamps to -200 ms
        transport: bpm_changed,
        previous_transport: Some(playing),
    };
    assert_eq!(snap.audio_latency_comp_us, MIN_AUDIO_LATENCY_COMP_US);
    assert_eq!(
        clamp_audio_latency_comp_us(999_999),
        MAX_AUDIO_LATENCY_COMP_US
    );

    // Local time whose effective_host_time == 3_150_000 us (offset +100ms, comp -200ms -> net -100ms)
    let transition_local = 3_250_000u64;
    let before = snap.read_at(transition_local - 10_000);
    let exact = snap.read_at(transition_local);
    let after = snap.read_at(transition_local + 400_000); // 1 beat at 150 BPM = 400,000 us
    assert_eq!(before.bpm, 120.0);
    assert!((before.beat - 3.98).abs() < 1e-6);
    assert_eq!(exact.bpm, 150.0);
    assert!((exact.beat - 4.0).abs() < 1e-9);
    assert!((exact.phase - 0.0).abs() < 1e-9);
    assert!((after.beat - 5.0).abs() < 1e-9);
    assert!((after.phase - 1.0).abs() < 1e-9);
    assert_eq!(
        snap.beat_to_local_time_us(5.0),
        Some(transition_local + 400_000)
    );

    // Pause on NextBeat freezes anchor_beat (at beat 6.0); Stop resets anchor_beat to 0.0
    let paused = schedule_transport_request(
        &bpm_changed,
        3_550_000, // beat 5.0; +150 ms = beat 5.375 -> NextBeat = 6.0
        DEFAULT_SCHEDULE_LEAD_TIME_US,
        TransportRequest::Pause {
            quantize: QuantizeGrid::NextBeat,
        },
    )
    .expect("pause");
    assert!(!paused.is_playing);
    assert_eq!(paused.anchor_beat, 6.0);

    let stopped_again = schedule_transport_request(
        &bpm_changed,
        3_550_000,
        DEFAULT_SCHEDULE_LEAD_TIME_US,
        TransportRequest::Stop {
            quantize: QuantizeGrid::Immediate,
        },
    )
    .expect("stop");
    assert!(!stopped_again.is_playing);
    assert_eq!(stopped_again.anchor_beat, 0.0);

    // Invalid BPM / quantum rejected
    assert!(matches!(
        schedule_transport_request(
            &stopped,
            0,
            0,
            TransportRequest::SetBpm {
                bpm: 500.0,
                quantize: QuantizeGrid::Immediate,
            }
        ),
        Err(ClockError::InvalidBpm(_))
    ));
    assert!(matches!(
        initial_transport_state(120.0, 0, 0),
        Err(ClockError::InvalidQuantum(0))
    ));
}

#[test]
fn seqlock_clock_channel_never_produces_torn_reads_under_concurrency() {
    let (mut writer, reader1) = clock_channel(ClockSnapshot::default_stopped());
    let reader2 = reader1.clone();
    let done = Arc::new(AtomicBool::new(false));
    let done1 = Arc::clone(&done);
    let done2 = Arc::clone(&done);

    let verify_consistency = |snap: ClockSnapshot| {
        let rev = snap.transport.revision;
        if rev == 0 {
            return;
        }
        assert_eq!(snap.current_offset_us, (rev as i64) * 7 - 10_000);
        assert_eq!(snap.transport.anchor_host_time_us, rev * 1_000);
        assert_eq!(snap.transport.anchor_beat, rev as f64 * 0.25);
        assert_eq!(snap.transport.bpm, 100.0 + (rev % 100) as f64);
        assert_eq!(snap.transport.is_playing, rev % 2 == 1);
    };

    let h1 = thread::spawn(move || {
        let mut last_rev = 0u64;
        while !done1.load(Ordering::Relaxed) {
            let snap = reader1.get_clock_state();
            assert!(snap.transport.revision >= last_rev);
            last_rev = snap.transport.revision;
            verify_consistency(snap);
        }
    });

    let h2 = thread::spawn(move || {
        let mut last_rev = 0u64;
        while !done2.load(Ordering::Relaxed) {
            let snap = reader2.get_clock_state();
            assert!(snap.transport.revision >= last_rev);
            last_rev = snap.transport.revision;
            verify_consistency(snap);
        }
    });

    for rev in 1..=25_000u64 {
        let mut snap = ClockSnapshot::default_stopped();
        snap.current_offset_us = (rev as i64) * 7 - 10_000;
        snap.transport.revision = rev;
        snap.transport.anchor_host_time_us = rev * 1_000;
        snap.transport.anchor_beat = rev as f64 * 0.25;
        snap.transport.bpm = 100.0 + (rev % 100) as f64;
        snap.transport.is_playing = rev % 2 == 1;
        writer.publish(snap);
    }

    done.store(true, Ordering::Relaxed);
    h1.join().expect("reader 1");
    h2.join().expect("reader 2");
}

#[test]
fn spsc_midi_ring_buffer_is_fifo_lossless_and_bounded() {
    // Single-thread full/empty boundary checks
    let (mut prod, mut cons) = midi_ring_buffer::<4>();
    assert_eq!(prod.capacity(), 4);
    assert!(cons.is_empty());
    assert!(cons.pop().is_none());

    for i in 0..4u8 {
        let ev = ScheduledMidiEvent::from_note(
            7,
            MidiNote {
                target: TargetPeer::Broadcast,
                channel: i,
                note: 36 + i,
                velocity: 100 + i,
                is_on: i % 2 == 0,
                scheduled_beat: None,
            },
            10_000 + u64::from(i),
        );
        assert!(prod.push(ev).is_ok());
    }
    // 5th push must fail cleanly without overwriting
    let overflow = ScheduledMidiEvent::from_cc(
        9,
        MidiCC {
            target: TargetPeer::Host,
            channel: 15,
            cc: 74,
            value: 16_383,
            is_14bit: true,
        },
        99_999,
    );
    assert_eq!(prod.push(overflow), Err(overflow));
    assert_eq!(cons.len(), 4);
    for i in 0..4u8 {
        let popped = cons.pop().expect("popped note");
        assert_eq!(popped.sender, 7);
        assert_eq!(popped.scheduled_local_time_us, 10_000 + u64::from(i));
        assert_eq!(
            popped.payload,
            ScheduledMidiPayload::Note {
                channel: i,
                note: 36 + i,
                velocity: 100 + i,
                is_on: i % 2 == 0,
            }
        );
    }
    assert!(cons.pop().is_none());

    // Multi-threaded SPSC stress test (20,000 alternating Note & 14-bit CC events)
    let (mut producer, mut consumer) = midi_ring_buffer::<64>();
    let total = 20_000u32;

    let prod_thread = thread::spawn(move || {
        for i in 0..total {
            let ev = if i % 2 == 0 {
                ScheduledMidiEvent::from_note(
                    i,
                    MidiNote {
                        target: TargetPeer::Broadcast,
                        channel: (i % 16) as u8,
                        note: (i % 128) as u8,
                        velocity: ((i * 3) % 128) as u8,
                        is_on: (i / 2) % 2 == 0,
                        scheduled_beat: None,
                    },
                    u64::from(i) * 1_000,
                )
            } else {
                ScheduledMidiEvent::from_cc(
                    i,
                    MidiCC {
                        target: TargetPeer::Peer(1),
                        channel: (i % 16) as u8,
                        cc: (i % 128) as u8,
                        value: (i % 16_384) as u16,
                        is_14bit: true,
                    },
                    u64::from(i) * 1_000,
                )
            };
            while producer.push(ev).is_err() {
                thread::yield_now();
            }
        }
    });

    for i in 0..total {
        let ev = loop {
            if let Some(ev) = consumer.pop() {
                break ev;
            }
            thread::yield_now();
        };
        assert_eq!(ev.sender, i);
        assert_eq!(ev.scheduled_local_time_us, u64::from(i) * 1_000);
        if i % 2 == 0 {
            assert_eq!(
                ev.payload,
                ScheduledMidiPayload::Note {
                    channel: (i % 16) as u8,
                    note: (i % 128) as u8,
                    velocity: ((i * 3) % 128) as u8,
                    is_on: (i / 2) % 2 == 0,
                }
            );
        } else {
            assert_eq!(
                ev.payload,
                ScheduledMidiPayload::ControlChange {
                    channel: (i % 16) as u8,
                    cc: (i % 128) as u8,
                    value: (i % 16_384) as u16,
                    is_14bit: true,
                    is_targeted: true,
                }
            );
        }
    }

    prod_thread.join().expect("producer thread");
    assert!(consumer.is_empty());

    // Verify bit 4 (is_targeted) does not collide with bit 5 (value LSB) across boundary values.
    let boundary_cases = [
        (TargetPeer::Broadcast, 0u16, false, false),
        (TargetPeer::Broadcast, 16_383u16, true, false),
        (TargetPeer::Broadcast, 127u16, false, false),
        (TargetPeer::Host, 0u16, false, true),
        (TargetPeer::Peer(42), 16_383u16, true, true),
        (TargetPeer::Peer(42), 127u16, false, true),
    ];
    for (target, value, is_14bit, expected_targeted) in boundary_cases {
        let ev = ScheduledMidiEvent::from_cc(
            12,
            MidiCC {
                target,
                channel: 15,
                cc: 127,
                value,
                is_14bit,
            },
            777_777,
        );
        assert!(prod.push(ev).is_ok());
        let popped = cons.pop().expect("pop boundary CC");
        assert_eq!(popped, ev);
        assert_eq!(
            popped.payload,
            ScheduledMidiPayload::ControlChange {
                channel: 15,
                cc: 127,
                value,
                is_14bit,
                is_targeted: expected_targeted,
            }
        );
    }

    // Verify explicit override via from_cc_targeted (used by GuestCore).
    let overridden = ScheduledMidiEvent::from_cc_targeted(
        5,
        MidiCC {
            target: TargetPeer::Peer(99),
            channel: 2,
            cc: 71,
            value: 65,
            is_14bit: false,
        },
        false,
        888_888,
    );
    assert!(prod.push(overridden).is_ok());
    assert_eq!(
        cons.pop().expect("pop overridden CC").payload,
        ScheduledMidiPayload::ControlChange {
            channel: 2,
            cc: 71,
            value: 65,
            is_14bit: false,
            is_targeted: false,
        }
    );
}
