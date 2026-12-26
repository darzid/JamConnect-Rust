use jamconnector_bindings_uniffi::{
    JamConnector, JamEventListener, UniffiAppEvent, UniffiGuestConfig, UniffiHostConfig,
    UniffiQuantizeGrid, UniffiScheduledMidiPayload, UniffiTargetPeer, permission_flags,
};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

struct RecordingListener {
    tx: mpsc::UnboundedSender<UniffiAppEvent>,
    events: Arc<Mutex<Vec<UniffiAppEvent>>>,
}

impl JamEventListener for RecordingListener {
    fn on_event(&self, event: UniffiAppEvent) {
        self.events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(event.clone());
        let _ = self.tx.send(event);
    }
}

async fn wait_for_event<F>(
    rx: &mut mpsc::UnboundedReceiver<UniffiAppEvent>,
    timeout: Duration,
    mut predicate: F,
) -> UniffiAppEvent
where
    F: FnMut(&UniffiAppEvent) -> bool,
{
    tokio::time::timeout(timeout, async {
        loop {
            match rx.recv().await {
                Some(ev) if predicate(&ev) => return ev,
                Some(_) => continue,
                None => panic!("event channel closed before expected event arrived"),
            }
        }
    })
    .await
    .expect("timed out waiting for expected UniffiAppEvent")
}

#[tokio::test]
async fn uniffi_host_guest_loopback_lifecycle_and_clock_handle() {
    let flags = permission_flags();
    let host_perms = flags.all;

    let host = JamConnector::create_host(UniffiHostConfig {
        display_name: "AndroidHost".into(),
        app_type: "jam303".into(),
        app_version: "0.1.0".into(),
        supported_cc: vec![],
        pattern_schema: Some("jam303.full.v1".into()),
        initial_bpm: 120.0,
        quantum: 4,
        default_guest_permissions: host_perms,
        audio_latency_comp_ms: 0.0,
        session_id: Some("sess-uniffi".into()),
        session_name: Some("Android Session".into()),
        ice_servers: vec![],
        ice_gather_timeout_ms: 500,
    })
    .expect("host creation should succeed");

    let guest = JamConnector::create_guest(UniffiGuestConfig {
        display_name: "AndroidGuest".into(),
        app_type: "jam303".into(),
        app_version: "0.1.0".into(),
        supported_cc: vec![],
        pattern_schema: Some("jam303.full.v1".into()),
        audio_latency_comp_ms: 0.0,
        ice_servers: vec![],
        ice_gather_timeout_ms: 500,
    })
    .expect("guest creation should succeed");

    let (host_tx, mut host_rx) = mpsc::unbounded_channel();
    let (guest_tx, mut guest_rx) = mpsc::unbounded_channel();
    let host_events = Arc::new(Mutex::new(Vec::new()));
    let guest_events = Arc::new(Mutex::new(Vec::new()));

    host.set_event_listener(Some(Arc::new(RecordingListener {
        tx: host_tx,
        events: Arc::clone(&host_events),
    })));
    guest.set_event_listener(Some(Arc::new(RecordingListener {
        tx: guest_tx,
        events: Arc::clone(&guest_events),
    })));

    // Serverless JC1:/JA1: WebRTC handshake
    let invite = host.create_invite().await.expect("create_invite");
    assert!(invite.payload.starts_with("JC1:"));
    assert!(invite.qr_svg.starts_with("<svg"));

    let answer = guest
        .accept_invite(invite.payload)
        .await
        .expect("accept_invite");
    assert!(answer.payload.starts_with("JA1:"));
    assert!(answer.qr_svg.starts_with("<svg"));

    host.complete_handshake(invite.peer_id, answer.payload)
        .await
        .expect("complete_handshake");

    let timeout = Duration::from_secs(5);
    let welcome = wait_for_event(&mut guest_rx, timeout, |e| {
        matches!(e, UniffiAppEvent::WelcomeReceived { .. })
    })
    .await;
    let guest_peer_id = match welcome {
        UniffiAppEvent::WelcomeReceived {
            assigned_peer_id, ..
        } => assigned_peer_id,
        _ => unreachable!(),
    };

    wait_for_event(
        &mut host_rx,
        timeout,
        |e| matches!(e, UniffiAppEvent::PeerJoined { peer } if peer.peer_id == guest_peer_id),
    )
    .await;

    // Session metadata update propagates to Guest
    host.set_session_meta("sess-uniffi".into(), "Renamed Session".into())
        .expect("set_session_meta");
    wait_for_event(&mut guest_rx, timeout, |e| {
        matches!(e, UniffiAppEvent::SessionMetaChanged { session_name, .. } if session_name == "Renamed Session")
    })
    .await;

    // Audio routing change propagates to Guest
    host.set_audio_routing(true, Some(guest_peer_id))
        .expect("set_audio_routing");
    wait_for_event(&mut guest_rx, timeout, |e| {
        matches!(e, UniffiAppEvent::AudioRoutingChanged { routing } if routing.enabled && routing.mixer_peer_id == Some(guest_peer_id))
    })
    .await;
    assert_eq!(host.get_audio_routing().mixer_peer_id, Some(guest_peer_id));

    // Transport play/stop + JamClockHandle progression
    let host_clock = host.clock_handle();
    assert!(!host_clock.get_clock_reading().is_playing);
    host.play(UniffiQuantizeGrid::Immediate).expect("play");
    wait_for_event(
        &mut guest_rx,
        timeout,
        |e| matches!(e, UniffiAppEvent::TransportChanged { transport } if transport.is_playing),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(350)).await;
    let reading_playing = host_clock.get_clock_reading();
    assert!(reading_playing.is_playing);
    assert!(reading_playing.beat > 0.0);

    // Parameter control consent lifecycle
    host.request_param_control(UniffiTargetPeer::Peer {
        peer_id: guest_peer_id,
    })
    .expect("request_param_control");
    wait_for_event(
        &mut guest_rx,
        timeout,
        |e| matches!(e, UniffiAppEvent::ParamControlRequested { requester } if *requester == 0),
    )
    .await;
    guest
        .respond_param_control(0, true)
        .expect("respond_param_control");
    wait_for_event(&mut host_rx, timeout, |e| {
        matches!(
            e,
            UniffiAppEvent::ParamControlResponded {
                requester: 0,
                accepted: true,
                ..
            }
        )
    })
    .await;

    // MIDI Note delivery + SPSC ring-buffer polling
    host.send_midi_note(
        UniffiTargetPeer::Peer {
            peer_id: guest_peer_id,
        },
        0,
        36,
        112,
        true,
        None,
    )
    .expect("send_midi_note");
    wait_for_event(&mut guest_rx, timeout, |e| {
        matches!(
            e,
            UniffiAppEvent::MidiReceived { event }
                if matches!(event.payload, UniffiScheduledMidiPayload::Note { note: 36, velocity: 112, is_on: true, .. })
        )
    })
    .await;
    let polled = guest.poll_midi_events(16);
    assert!(polled.iter().any(|ev| matches!(
        ev.payload,
        UniffiScheduledMidiPayload::Note {
            note: 36,
            velocity: 112,
            is_on: true,
            ..
        }
    )));

    // Pattern delivery
    let pat_bytes = vec![1, 2, 3, 4];
    host.send_pattern(
        UniffiTargetPeer::Peer {
            peer_id: guest_peer_id,
        },
        "jam303".into(),
        "jam303.full.v1".into(),
        pat_bytes.clone(),
        None,
    )
    .expect("send_pattern");
    wait_for_event(
        &mut guest_rx,
        timeout,
        |e| matches!(e, UniffiAppEvent::PatternReceived { payload, .. } if payload == &pat_bytes),
    )
    .await;

    // Stop resets beat to 0.0
    host.stop(UniffiQuantizeGrid::Immediate).expect("stop");
    wait_for_event(
        &mut guest_rx,
        timeout,
        |e| matches!(e, UniffiAppEvent::TransportChanged { transport } if !transport.is_playing),
    )
    .await;

    guest.shutdown().await;
    host.shutdown().await;
}
