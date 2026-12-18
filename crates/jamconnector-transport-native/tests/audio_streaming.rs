use bytes::Bytes;
use jamconnector_core::{
    AppEvent, AudioRoutingState, AudioSignalKind, GuestConfig, HOST_PEER_ID, HostConfig,
    PeerConfig, PeerId, Permissions, ServerlessQrSignaling, SignalingProvider,
};
use jamconnector_transport_native::{NativeJamConnector, NativeTransportConfig};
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

async fn connect_guest_loopback(
    host: &NativeJamConnector,
    host_events: &mut mpsc::UnboundedReceiver<AppEvent>,
    guest_name: &str,
    app_type: &str,
) -> (
    PeerId,
    NativeJamConnector,
    mpsc::UnboundedReceiver<AppEvent>,
) {
    let guest = NativeJamConnector::create_guest(
        GuestConfig::new(PeerConfig::new(guest_name, app_type, "1.0.0")),
        loopback_transport_config(),
    )
    .expect("create guest");
    let mut guest_events = guest.subscribe_events_unbounded();

    let (peer_id, invite_jc1) = host.create_invite().await.expect("create invite");
    assert!(
        invite_jc1.len() < 600,
        "initial JC1 invite must remain under 600 chars, got {}",
        invite_jc1.len()
    );
    let raw_invite = ServerlessQrSignaling
        .decode_invite(&invite_jc1)
        .expect("decode JC1");
    assert!(
        !raw_invite.contains("m=audio"),
        "initial invite must remain DataChannel-only"
    );

    let answer_ja1 = guest
        .accept_invite(&invite_jc1)
        .await
        .expect("accept invite");
    assert!(
        answer_ja1.len() < 600,
        "initial JA1 answer must remain under 600 chars, got {}",
        answer_ja1.len()
    );
    let raw_answer = ServerlessQrSignaling
        .decode_answer(&answer_ja1)
        .expect("decode JA1");
    assert!(
        !raw_answer.contains("m=audio"),
        "initial answer must remain DataChannel-only"
    );

    host.complete_handshake(peer_id, &answer_ja1)
        .await
        .expect("complete handshake");

    recv_until(
        host_events,
        EVENT_WAIT_TIMEOUT,
        |ev| matches!(ev, AppEvent::PeerJoined(info) if info.peer_id == peer_id),
    )
    .await;
    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::WelcomeReceived {
                assigned_peer_id,
                ..
            } if *assigned_peer_id == peer_id
        )
    })
    .await;

    (peer_id, guest, guest_events)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_host_as_mixer_opus_loopback_and_revocation() {
    let host = NativeJamConnector::create_host(
        HostConfig::new(PeerConfig::new("HostMixer", "jam303", "1.0.0")),
        loopback_transport_config(),
    )
    .expect("create host");
    let mut host_events = host.subscribe_events_unbounded();
    let mut host_audio = host.subscribe_audio_packets();

    let (guest_id, guest, mut guest_events) =
        connect_guest_loopback(&host, &mut host_events, "Drum909", "jam909").await;

    host.set_peer_permissions(
        guest_id,
        Permissions::DEFAULT_GUEST | Permissions::CAN_STREAM_AUDIO,
    )
    .expect("grant CAN_STREAM_AUDIO");
    host.set_audio_routing(true, Some(HOST_PEER_ID))
        .expect("enable host mixer routing");

    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::PermissionsChanged {
                peer_id,
                permissions,
            } if *peer_id == guest_id && permissions.contains(Permissions::CAN_STREAM_AUDIO)
        )
    })
    .await;
    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::AudioRoutingChanged(AudioRoutingState {
                enabled: true,
                mixer_peer_id: Some(HOST_PEER_ID),
            })
        )
    })
    .await;

    let track = guest
        .start_audio_stream(None)
        .await
        .expect("start audio stream from guest");

    let opus_frame = Bytes::from_static(&[0xF8, 0xFF, 0xFE, 0x11, 0x22, 0x33]);
    let received_packet = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let _ = track
                .write_opus_frame(opus_frame.clone(), Duration::from_millis(20))
                .await;
            match tokio::time::timeout(Duration::from_millis(20), host_audio.recv()).await {
                Ok(Some(pkt)) if pkt.sender == guest_id => return pkt,
                Ok(Some(_)) => continue,
                Ok(None) => panic!("audio subscriber closed"),
                Err(_) => continue,
            }
        }
    })
    .await
    .expect("host mixer should receive Opus RTP payload from guest");

    assert_eq!(received_packet.sender, guest_id);
    assert_eq!(received_packet.payload, opus_frame.as_ref());

    // Revoke CAN_STREAM_AUDIO -> Stop arrives on both Host and Guest.
    host.set_peer_permissions(guest_id, Permissions::DEFAULT_GUEST)
        .expect("revoke CAN_STREAM_AUDIO");

    recv_until(&mut host_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::AudioSignalReceived {
                sender,
                signal: AudioSignalKind::Stop
            } if *sender == guest_id
        )
    })
    .await;
    recv_until(&mut guest_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::AudioSignalReceived {
                sender,
                signal: AudioSignalKind::Stop
            } if *sender == HOST_PEER_ID
        )
    })
    .await;

    guest.shutdown().await;
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_guest_as_mixer_three_peer_opus_streaming() {
    let host = NativeJamConnector::create_host(
        HostConfig::new(PeerConfig::new("Host303", "jam303", "1.0.0")),
        loopback_transport_config(),
    )
    .expect("create host");
    let mut host_events = host.subscribe_events_unbounded();

    let (performer_id, performer, mut performer_events) =
        connect_guest_loopback(&host, &mut host_events, "Drum909", "jam909").await;
    let (viz_id, visualizer, mut viz_events) =
        connect_guest_loopback(&host, &mut host_events, "TvVisualizer", "visualizer").await;
    let mut viz_audio = visualizer.subscribe_audio_packets();

    host.set_peer_permissions(
        performer_id,
        Permissions::DEFAULT_GUEST | Permissions::CAN_STREAM_AUDIO,
    )
    .expect("grant CAN_STREAM_AUDIO to performer");
    host.set_audio_routing(true, Some(viz_id))
        .expect("assign visualizer guest as mixer");

    recv_until(&mut performer_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::PermissionsChanged {
                peer_id,
                permissions,
            } if *peer_id == performer_id && permissions.contains(Permissions::CAN_STREAM_AUDIO)
        )
    })
    .await;
    recv_until(&mut performer_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::AudioRoutingChanged(AudioRoutingState {
                enabled: true,
                mixer_peer_id,
            }) if *mixer_peer_id == Some(viz_id)
        )
    })
    .await;
    recv_until(&mut viz_events, EVENT_WAIT_TIMEOUT, |ev| {
        matches!(
            ev,
            AppEvent::AudioRoutingChanged(AudioRoutingState {
                enabled: true,
                mixer_peer_id,
            }) if *mixer_peer_id == Some(viz_id)
        )
    })
    .await;

    let host_track = host
        .start_audio_stream(None)
        .await
        .expect("host start audio stream");
    let performer_track = performer
        .start_audio_stream(None)
        .await
        .expect("performer start audio stream");

    let host_opus = Bytes::from_static(&[0xF8, 0x01, 0x02, 0x03]);
    let perf_opus = Bytes::from_static(&[0xF8, 0x0A, 0x0B, 0x0C]);
    let mut got_host = false;
    let mut got_perf = false;

    tokio::time::timeout(Duration::from_secs(10), async {
        while !(got_host && got_perf) {
            let _ = host_track
                .write_opus_frame(host_opus.clone(), Duration::from_millis(20))
                .await;
            let _ = performer_track
                .write_opus_frame(perf_opus.clone(), Duration::from_millis(20))
                .await;

            match tokio::time::timeout(Duration::from_millis(20), viz_audio.recv()).await {
                Ok(Some(pkt))
                    if pkt.sender == HOST_PEER_ID && pkt.payload == host_opus.as_ref() =>
                {
                    got_host = true;
                }
                Ok(Some(pkt))
                    if pkt.sender == performer_id && pkt.payload == perf_opus.as_ref() =>
                {
                    got_perf = true;
                }
                Ok(Some(_)) => continue,
                Ok(None) => panic!("visualizer audio stream closed"),
                Err(_) => continue,
            }
        }
    })
    .await
    .expect("visualizer mixer should receive Opus RTP streams from both Host and Performer");

    performer.shutdown().await;
    visualizer.shutdown().await;
    host.shutdown().await;
}
