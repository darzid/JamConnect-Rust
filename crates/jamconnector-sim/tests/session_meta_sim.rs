use jamconnector_core::{
    AppEvent, ChannelKind, CoreInput, ErrorCode, GuestConfig, HOST_PEER_ID, HostConfig,
    LocalCommand, PROTOCOL_VERSION, PeerConfig, SessionMetadata, WireEnvelope, WireMessage,
    encode_envelope,
};
use jamconnector_sim::{LinkProfile, SimNetwork};

fn default_host_config(session_id: &str, session_name: &str) -> HostConfig {
    let mut cfg = HostConfig::new(PeerConfig::new("Pete", "jam303", "1.0.0"));
    cfg.session_meta = SessionMetadata {
        session_id: session_id.to_string(),
        session_name: session_name.to_string(),
    };
    cfg
}

#[test]
fn guest_adopts_host_session_meta_on_welcome_and_live_update_and_late_join() {
    let mut net = SimNetwork::new(
        default_host_config("sess-mon-1", "Jam Session 2026-12-25 21:30"),
        1_000_000,
        42,
    )
    .expect("host init");

    let g1 = net.connect_guest(
        GuestConfig::new(PeerConfig::new("Sam", "jam909", "1.0.0")),
        0,
        LinkProfile::fixed(10_000),
    );
    net.advance_us(200_000, 20_000);

    let g1_meta = net.guest(g1).expect("g1").session_meta();
    assert_eq!(g1_meta.session_id, "sess-mon-1");
    assert_eq!(g1_meta.session_name, "Jam Session 2026-12-25 21:30");

    assert!(net.drain_guest_events(g1).iter().any(|ev| matches!(
        ev,
        AppEvent::SessionMetaChanged(m)
            if m.session_id == "sess-mon-1"
                && m.session_name == "Jam Session 2026-12-25 21:30"
    )));

    // Host renames session live -> propagates to connected Guest g1.
    net.host_command(LocalCommand::SetSessionMeta(SessionMetadata {
        session_id: "sess-mon-1".to_string(),
        session_name: "Monday Acid Jam".to_string(),
    }));
    net.advance_us(100_000, 20_000);

    assert_eq!(net.host().session_meta().session_name, "Monday Acid Jam");
    assert_eq!(
        net.guest(g1).expect("g1").session_meta().session_name,
        "Monday Acid Jam"
    );
    assert!(net.drain_guest_events(g1).iter().any(|ev| matches!(
        ev,
        AppEvent::SessionMetaChanged(m)
            if m.session_id == "sess-mon-1" && m.session_name == "Monday Acid Jam"
    )));

    // Late-joining Guest g2 receives the updated session metadata inside Welcome.
    let g2 = net.connect_guest(
        GuestConfig::new(PeerConfig::new("Tom", "jam-fm", "1.0.0")),
        0,
        LinkProfile::fixed(10_000),
    );
    net.advance_us(200_000, 20_000);

    let g2_meta = net.guest(g2).expect("g2").session_meta();
    assert_eq!(g2_meta.session_id, "sess-mon-1");
    assert_eq!(g2_meta.session_name, "Monday Acid Jam");
}

#[test]
fn guest_cannot_overwrite_session_meta_via_command_or_spoofed_packet() {
    let mut net = SimNetwork::new(
        default_host_config("sess-auth-1", "Original Name"),
        1_000_000,
        77,
    )
    .expect("host init");

    let g1 = net.connect_guest(
        GuestConfig::new(PeerConfig::new("Sam", "jam909", "1.0.0")),
        0,
        LinkProfile::fixed(5_000),
    );
    net.advance_us(200_000, 20_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);

    // LocalCommand::SetSessionMeta on Guest emits PermissionDenied and does not mutate state.
    net.guest_command(
        g1,
        LocalCommand::SetSessionMeta(SessionMetadata {
            session_id: "evil-id".to_string(),
            session_name: "Hijacked".to_string(),
        }),
    );
    assert!(net.drain_guest_events(g1).iter().any(|ev| matches!(
        ev,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
    )));
    assert_eq!(
        net.guest(g1).expect("g1").session_meta().session_name,
        "Original Name"
    );

    // Spoofed WireMessage::SessionMetaUpdate sent from Guest to Host is rejected.
    let spoof = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g1,
        message: WireMessage::SessionMetaUpdate(SessionMetadata {
            session_id: "evil-id".to_string(),
            session_name: "Spoofed".to_string(),
        }),
    })
    .expect("encode spoof");
    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, spoof.clone());
    net.advance_us(50_000, 10_000);

    assert_eq!(net.host().session_meta().session_id, "sess-auth-1");
    assert_eq!(net.host().session_meta().session_name, "Original Name");
    assert!(net.drain_guest_events(g1).iter().any(|ev| matches!(
        ev,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
    )));

    // GuestCore directly ignores SessionMetaUpdate not claiming HOST_PEER_ID.
    let mut direct_guest = jamconnector_core::GuestCore::new(GuestConfig::new(PeerConfig::new(
        "Sam", "jam909", "1.0.0",
    )));
    let _ = direct_guest.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 0,
    });
    let welcome = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: HOST_PEER_ID,
        message: WireMessage::Welcome(jamconnector_core::Welcome {
            assigned_peer_id: 2,
            permissions: jamconnector_core::Permissions::DEFAULT_GUEST,
            transport: jamconnector_core::initial_transport_state(120.0, 4, 0).expect("tx"),
            host_time_us: 0,
            roster: Vec::new(),
            audio_routing: jamconnector_core::AudioRoutingState::default(),
            session_meta: SessionMetadata {
                session_id: "sess-auth-1".to_string(),
                session_name: "Original Name".to_string(),
            },
        }),
    })
    .expect("welcome");
    let _ = direct_guest.handle_input(CoreInput::PacketReceived {
        peer_id: HOST_PEER_ID,
        channel: ChannelKind::Reliable,
        now_us: 1_000,
        bytes: welcome,
    });
    let _ = direct_guest.handle_input(CoreInput::PacketReceived {
        peer_id: HOST_PEER_ID,
        channel: ChannelKind::Reliable,
        now_us: 2_000,
        bytes: spoof,
    });
    assert_eq!(direct_guest.session_meta().session_name, "Original Name");
}
