use jamconnector_core::{
    AppEvent, DisconnectReason, GuestConfig, HostConfig, MidiCC, MidiConsumer, MidiNote,
    PatternChange, PeerConfig, Permissions, QuantizeGrid, ScheduledMidiPayload, TargetPeer,
};
use jamconnector_transport_native::{
    MIDI_RING_BUFFER_CAPACITY, NativeJamConnector, NativeTransportConfig,
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;
use tokio::sync::mpsc;

const EVENT_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

fn loopback_transport_config() -> NativeTransportConfig {
    NativeTransportConfig {
        ice_servers: Vec::new(),
        ice_gather_timeout_ms: 1_500,
    }
}

async fn recv_until<F>(
    rx: &mut mpsc::UnboundedReceiver<AppEvent>,
    timeout: Duration,
    mut predicate: F,
) -> AppEvent
where
    F: FnMut(&AppEvent) -> bool,
{
    tokio::time::timeout(timeout, async {
        loop {
            match rx.recv().await {
                Some(ev) if predicate(&ev) => return ev,
                Some(_) => continue,
                None => panic!("event stream closed before matching expected event"),
            }
        }
    })
    .await
    .expect("timed out waiting for expected AppEvent")
}

async fn wait_for_condition<F>(timeout: Duration, mut predicate: F)
where
    F: FnMut() -> bool,
{
    tokio::time::timeout(timeout, async {
        loop {
            if predicate() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("timed out waiting for condition");
}

fn pop_midi_matching<F>(
    consumer: &mut MidiConsumer<MIDI_RING_BUFFER_CAPACITY>,
    mut predicate: F,
) -> Option<ScheduledMidiPayload>
where
    F: FnMut(&ScheduledMidiPayload) -> bool,
{
    while let Some(ev) = consumer.pop() {
        if predicate(&ev.payload) {
            return Some(ev.payload);
        }
    }
    None
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loopback_host_guest_full_session_lifecycle() {
    let initial_guest_perms =
        Permissions::CAN_TRANSPORT | Permissions::CAN_SEND_NOTES | Permissions::CAN_SEND_CC;
    let mut host_peer = PeerConfig::new("LoopHost", "daw-a", "1.0.0");
    host_peer.pattern_schema = Some("1.0".to_owned());
    let mut host_cfg = HostConfig::new(host_peer);
    host_cfg.default_guest_permissions = initial_guest_perms;

    let host = NativeJamConnector::create_host(host_cfg, loopback_transport_config())
        .expect("create host");
    let mut guest_peer = PeerConfig::new("LoopGuest", "synth-b", "1.0.0");
    guest_peer.pattern_schema = Some("1.0".to_owned());
    let guest =
        NativeJamConnector::create_guest(GuestConfig::new(guest_peer), loopback_transport_config())
            .expect("create guest");

    let mut host_events = host.subscribe_events_unbounded();
    let mut guest_events = guest.subscribe_events_unbounded();
    let mut guest_broadcast = guest.subscribe_events();

    let mut host_midi = host.take_midi_consumer().expect("host midi consumer");
    let mut guest_midi = guest.take_midi_consumer().expect("guest midi consumer");

    // 1. Serverless QR Offer/Answer handshake over real webrtc-rs ICE/DTLS/SCTP loopback.
    let (guest_peer_id, invite_jc1) = host.create_invite().await.expect("create invite");
    assert!(
        invite_jc1.starts_with("JC1:"),
        "expected JC1 invite, got {invite_jc1}"
    );
    assert!(
        invite_jc1.len() < 600,
        "JC1 invite exceeded 600 chars: {}",
        invite_jc1.len()
    );

    let answer_ja1 = guest
        .accept_invite(&invite_jc1)
        .await
        .expect("accept invite");
    assert!(
        answer_ja1.starts_with("JA1:"),
        "expected JA1 answer, got {answer_ja1}"
    );
    assert!(
        answer_ja1.len() < 600,
        "JA1 answer exceeded 600 chars: {}",
        answer_ja1.len()
    );

    host.complete_handshake(guest_peer_id, &answer_ja1)
        .await
        .expect("complete handshake");

    // 2. Verify WelcomeReceived and PeerJoined.
    let welcome = recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::WelcomeReceived { .. })
    })
    .await;
    match welcome {
        AppEvent::WelcomeReceived {
            assigned_peer_id,
            permissions,
            ..
        } => {
            assert_eq!(assigned_peer_id, guest_peer_id);
            assert_eq!(permissions, initial_guest_perms);
        }
        other => unreachable!("unexpected event: {other:?}"),
    }

    let joined = recv_until(&mut host_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::PeerJoined(_))
    })
    .await;
    match joined {
        AppEvent::PeerJoined(peer) => {
            assert_eq!(peer.peer_id, guest_peer_id);
            assert_eq!(peer.display_name, "LoopGuest");
        }
        other => unreachable!("unexpected event: {other:?}"),
    }

    // Broadcast channel should also have received WelcomeReceived without missing it.
    let mut saw_broadcast_welcome = false;
    while let Ok(ev) =
        tokio::time::timeout(Duration::from_millis(500), guest_broadcast.recv()).await
    {
        if let Ok(AppEvent::WelcomeReceived { .. }) = ev {
            saw_broadcast_welcome = true;
            break;
        }
    }
    assert!(
        saw_broadcast_welcome,
        "broadcast subscriber missed WelcomeReceived"
    );

    // 3. Wait for NTP-style clock sync lock on Guest.
    recv_until(
        &mut guest_events,
        EVENT_WAIT_TIMEOUT,
        |ev| matches!(ev, AppEvent::SyncQualityChanged(q) if q.locked),
    )
    .await;

    // 4. Quantized transport control: play, set_bpm, pause, stop reflected in ClockReader.
    host.play(QuantizeGrid::Immediate).expect("host play");
    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        let h_snap = host.clock_reader().get_clock_state();
        let g_snap = guest.clock_reader().get_clock_state();
        let h_read = h_snap.read_at(host.now_us());
        let g_read = g_snap.read_at(guest.now_us());
        h_snap.transport.is_playing
            && g_snap.transport.is_playing
            && h_read.is_playing
            && g_read.is_playing
    })
    .await;

    let beat_t0 = guest.get_clock_reading().beat;
    tokio::time::sleep(Duration::from_millis(120)).await;
    let beat_t1 = guest.get_clock_reading().beat;
    assert!(
        beat_t1 > beat_t0,
        "expected guest beat to advance while playing ({beat_t0} -> {beat_t1})"
    );

    host.set_bpm(140.0, QuantizeGrid::NextBeat)
        .expect("host quantized set_bpm");
    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        (host.get_clock_reading().bpm - 140.0).abs() < 0.01
            && (guest.get_clock_reading().bpm - 140.0).abs() < 0.01
    })
    .await;

    guest
        .set_audio_latency_comp_us(5_000)
        .expect("guest set latency comp");
    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        guest.get_clock_state().audio_latency_comp_us == 5_000
    })
    .await;

    host.pause(QuantizeGrid::Immediate).expect("host pause");
    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        let h = host.get_clock_state().transport;
        let g = guest.get_clock_state().transport;
        !host.get_clock_reading().is_playing
            && !guest.get_clock_reading().is_playing
            && !h.is_playing
            && !g.is_playing
            && h.anchor_beat > 0.0
            && g.anchor_beat > 0.0
    })
    .await;

    host.stop(QuantizeGrid::Immediate).expect("host stop");
    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        let h = host.get_clock_state().transport;
        let g = guest.get_clock_state().transport;
        !h.is_playing && !g.is_playing && h.anchor_beat == 0.0 && g.anchor_beat == 0.0
    })
    .await;

    // 5. Bidirectional MIDI Note & CC -> AppEvent::MidiReceived AND lock-free MidiConsumer.
    host.send_midi_note(MidiNote {
        target: TargetPeer::Broadcast,
        channel: 0,
        note: 60,
        velocity: 100,
        is_on: true,
        scheduled_beat: None,
    })
    .expect("host send midi note");

    host.send_midi_cc(MidiCC {
        target: TargetPeer::Broadcast,
        channel: 1,
        cc: 74,
        value: 96,
        is_14bit: false,
    })
    .expect("host send midi cc");

    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::MidiReceived(m)
                if matches!(
                    m.payload,
                    ScheduledMidiPayload::Note {
                        note: 60,
                        velocity: 100,
                        is_on: true,
                        ..
                    }
                )
        )
    })
    .await;
    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::MidiReceived(m)
                if matches!(
                    m.payload,
                    ScheduledMidiPayload::ControlChange {
                        cc: 74,
                        value: 96,
                        is_targeted: false,
                        ..
                    }
                )
        )
    })
    .await;

    let mut got_note = false;
    let mut got_cc = false;
    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        if !got_note {
            got_note = pop_midi_matching(&mut guest_midi, |p| {
                matches!(p, ScheduledMidiPayload::Note { note: 60, .. })
            })
            .is_some();
        }
        if !got_cc {
            got_cc = pop_midi_matching(&mut guest_midi, |p| {
                matches!(
                    p,
                    ScheduledMidiPayload::ControlChange {
                        cc: 74,
                        is_targeted: false,
                        ..
                    }
                )
            })
            .is_some();
        }
        got_note && got_cc
    })
    .await;

    guest
        .send_midi_note(MidiNote {
            target: TargetPeer::Host,
            channel: 2,
            note: 67,
            velocity: 110,
            is_on: true,
            scheduled_beat: None,
        })
        .expect("guest send midi note");

    recv_until(&mut host_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::MidiReceived(m)
                if m.sender == guest_peer_id
                    && matches!(
                        m.payload,
                        ScheduledMidiPayload::Note {
                            channel: 2,
                            note: 67,
                            ..
                        }
                    )
        )
    })
    .await;
    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        pop_midi_matching(&mut host_midi, |p| {
            matches!(p, ScheduledMidiPayload::Note { note: 67, .. })
        })
        .is_some()
    })
    .await;

    // 6. Permissions enforcement & update -> pattern sync.
    guest
        .send_pattern(PatternChange {
            target: TargetPeer::Broadcast,
            app_type: "stepseq".to_owned(),
            schema_version: "1.0".to_owned(),
            apply_at_beat: None,
            payload: vec![1, 2, 3, 4],
        })
        .expect("guest send pattern before permission");

    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::ProtocolError { .. })
    })
    .await;

    let granted = initial_guest_perms | Permissions::CAN_SEND_PATTERN;
    host.set_peer_permissions(guest_peer_id, granted)
        .expect("grant pattern sync");

    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::PermissionsChanged {
                peer_id,
                permissions,
            } if *peer_id == guest_peer_id && *permissions == granted
        )
    })
    .await;

    guest
        .send_pattern(PatternChange {
            target: TargetPeer::Broadcast,
            app_type: "stepseq".to_owned(),
            schema_version: "1.0".to_owned(),
            apply_at_beat: None,
            payload: vec![9, 8, 7, 6],
        })
        .expect("guest send pattern after permission");

    let pattern_ev = recv_until(&mut host_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::PatternReceived { .. })
    })
    .await;
    match pattern_ev {
        AppEvent::PatternReceived { sender, pattern } => {
            assert_eq!(sender, guest_peer_id);
            assert_eq!(pattern.app_type, "stepseq");
            assert_eq!(pattern.schema_version, "1.0");
            assert_eq!(pattern.payload, vec![9, 8, 7, 6]);
        }
        other => unreachable!("unexpected event: {other:?}"),
    }

    // 7. Host kicks Guest cleanly.
    host.kick_peer(guest_peer_id, "test complete")
        .expect("host kick peer");

    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::HostDisconnected {
                reason: DisconnectReason::Kicked(msg),
            } if msg == "test complete"
        )
    })
    .await;

    recv_until(
        &mut host_events,
        EVENT_WAIT_TIMEOUT,
        |ev| matches!(ev, AppEvent::PeerLeft { peer_id, .. } if *peer_id == guest_peer_id),
    )
    .await;

    host.shutdown().await;
    guest.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn guest_graceful_disconnect_notifies_host_and_event_callback() {
    let host = NativeJamConnector::create_host(
        HostConfig::new(PeerConfig::new("CallbackHost", "daw", "1.0.0")),
        loopback_transport_config(),
    )
    .expect("create host");
    let guest = NativeJamConnector::create_guest(
        GuestConfig::new(PeerConfig::new("CallbackGuest", "keys", "1.0.0")),
        loopback_transport_config(),
    )
    .expect("create guest");

    let callback_count = Arc::new(AtomicUsize::new(0));
    let callback_count_ref = Arc::clone(&callback_count);
    host.set_event_callback(move |_ev| {
        callback_count_ref.fetch_add(1, Ordering::Relaxed);
    });

    let mut host_events = host.subscribe_events_unbounded();
    let mut guest_events = guest.subscribe_events_unbounded();

    let (guest_peer_id, invite_jc1) = host.create_invite().await.expect("create invite");
    let answer_ja1 = guest
        .accept_invite(&invite_jc1)
        .await
        .expect("accept invite");
    host.complete_handshake(guest_peer_id, &answer_ja1)
        .await
        .expect("complete handshake");

    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::WelcomeReceived { .. })
    })
    .await;
    recv_until(
        &mut host_events,
        EVENT_WAIT_TIMEOUT,
        |ev| matches!(ev, AppEvent::PeerJoined(p) if p.peer_id == guest_peer_id),
    )
    .await;

    guest.disconnect().expect("guest disconnect");

    recv_until(&mut host_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::PeerLeft {
                peer_id,
                reason: DisconnectReason::Goodbye,
            } if *peer_id == guest_peer_id
        )
    })
    .await;

    assert!(
        callback_count.load(Ordering::Relaxed) >= 2,
        "expected synchronous event callback to observe session events"
    );

    host.clear_event_callback();
    host.shutdown().await;
    guest.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loopback_multi_guest_routing_and_permissions() {
    let mut host_cfg = HostConfig::new(PeerConfig::new("MultiHost", "mixer", "1.0.0"));
    host_cfg.default_guest_permissions = Permissions::CAN_SEND_NOTES;

    let host = NativeJamConnector::create_host(host_cfg, loopback_transport_config())
        .expect("create host");
    let guest_a = NativeJamConnector::create_guest(
        GuestConfig::new(PeerConfig::new("GuestA", "jam303", "1.0.0")),
        loopback_transport_config(),
    )
    .expect("create guest A");
    let guest_b = NativeJamConnector::create_guest(
        GuestConfig::new(PeerConfig::new("GuestB", "jam909", "1.0.0")),
        loopback_transport_config(),
    )
    .expect("create guest B");

    let mut host_events = host.subscribe_events_unbounded();
    let mut guest_a_events = guest_a.subscribe_events_unbounded();
    let mut guest_b_events = guest_b.subscribe_events_unbounded();
    let mut guest_b_midi = guest_b.take_midi_consumer().expect("guest B midi");

    let (peer_a, invite_a) = host.create_invite().await.expect("invite A");
    let answer_a = guest_a.accept_invite(&invite_a).await.expect("accept A");
    host.complete_handshake(peer_a, &answer_a)
        .await
        .expect("handshake A");

    let (peer_b, invite_b) = host.create_invite().await.expect("invite B");
    let answer_b = guest_b.accept_invite(&invite_b).await.expect("accept B");
    host.complete_handshake(peer_b, &answer_b)
        .await
        .expect("handshake B");

    assert_ne!(peer_a, peer_b);

    recv_until(&mut guest_a_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::WelcomeReceived { assigned_peer_id, .. } if *assigned_peer_id == peer_a)
    })
    .await;
    recv_until(&mut guest_b_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::WelcomeReceived { assigned_peer_id, .. } if *assigned_peer_id == peer_b)
    })
    .await;

    // Wait until both guests appear in the roster on Guest B.
    recv_until(&mut guest_b_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::RosterUpdated(peers)
                if peers.iter().any(|p| p.peer_id == peer_a)
                    && peers.iter().any(|p| p.peer_id == peer_b)
                    && peers.len() == 3
        )
    })
    .await;
    recv_until(&mut host_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::RosterUpdated(peers)
                if peers.iter().any(|p| p.peer_id == peer_a)
                    && peers.iter().any(|p| p.peer_id == peer_b)
                    && peers.len() == 3
        )
    })
    .await;

    // Guest A -> Guest B unicast MIDI note routed via Host.
    guest_a
        .send_midi_note(MidiNote {
            target: TargetPeer::Peer(peer_b),
            channel: 3,
            note: 48,
            velocity: 120,
            is_on: true,
            scheduled_beat: None,
        })
        .expect("guest A send unicast note");

    recv_until(&mut guest_b_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::MidiReceived(m)
                if m.sender == peer_a
                    && matches!(
                        m.payload,
                        ScheduledMidiPayload::Note {
                            channel: 3,
                            note: 48,
                            velocity: 120,
                            is_on: true,
                            ..
                        }
                    )
        )
    })
    .await;

    wait_for_condition(EVENT_WAIT_TIMEOUT, || {
        pop_midi_matching(&mut guest_b_midi, |p| {
            matches!(
                p,
                ScheduledMidiPayload::Note {
                    channel: 3,
                    note: 48,
                    ..
                }
            )
        })
        .is_some()
    })
    .await;

    // Guest A lacks CAN_SEND_CC -> rejected locally / by Host with ProtocolError.
    guest_a
        .send_midi_cc(MidiCC {
            target: TargetPeer::Peer(peer_b),
            channel: 0,
            cc: 74,
            value: 64,
            is_14bit: false,
        })
        .expect("dispatch denied CC");

    recv_until(&mut guest_a_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::ProtocolError { .. })
    })
    .await;

    // Revoke CAN_SEND_NOTES for Guest A and verify subsequent notes are rejected.
    host.set_peer_permissions(peer_a, Permissions::NONE)
        .expect("revoke notes permission");
    recv_until(&mut guest_a_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::PermissionsChanged {
                peer_id,
                permissions,
            } if *peer_id == peer_a && *permissions == Permissions::NONE
        )
    })
    .await;

    guest_a
        .send_midi_note(MidiNote {
            target: TargetPeer::Broadcast,
            channel: 0,
            note: 60,
            velocity: 100,
            is_on: true,
            scheduled_beat: None,
        })
        .expect("dispatch denied note");

    recv_until(&mut guest_a_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(ev, AppEvent::ProtocolError { .. })
    })
    .await;

    guest_a.shutdown().await;
    guest_b.shutdown().await;
    host.shutdown().await;
}
