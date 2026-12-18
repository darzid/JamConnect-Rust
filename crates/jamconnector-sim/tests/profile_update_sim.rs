use jamconnector_core::{
    AppEvent, CcParameterSpec, ChannelKind, CoreInput, CoreOutput, ErrorCode, GuestConfig,
    GuestCore, GuestPhase, HOST_PEER_ID, HostConfig, LocalCommand, PROTOCOL_VERSION, PeerConfig,
    PeerHello, PeerProfileUpdate, WireEnvelope, WireMessage, encode_envelope,
};
use jamconnector_sim::{LinkProfile, SimNetwork};

fn cc_spec(cc: u8, name: &str, min: u16, max: u16, is_14bit: bool) -> CcParameterSpec {
    CcParameterSpec {
        cc,
        name: name.to_string(),
        min,
        max,
        is_14bit,
    }
}

fn peer_cfg(
    name: &str,
    app_type: &str,
    schema: Option<&str>,
    supported_cc: Vec<CcParameterSpec>,
) -> PeerConfig {
    let mut cfg = PeerConfig::new(name, app_type, "1.0.0");
    cfg.pattern_schema = schema.map(str::to_string);
    cfg.supported_cc = supported_cc;
    cfg
}

#[test]
fn host_profile_update_propagates_display_name_app_type_and_replaces_manifest() {
    let initial_ccs = vec![
        cc_spec(74, "Cutoff", 0, 127, false),
        cc_spec(71, "Resonance", 0, 127, false),
    ];
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg(
            "Host303",
            "jam303",
            Some("jam303.pattern.v1"),
            initial_ccs,
        )),
        1_000_000,
        1,
    )
    .expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg(
            "Drum909",
            "jam909",
            Some("jam909.pattern.v1"),
            vec![cc_spec(74, "Tone", 0, 127, false)],
        )),
        0,
        LinkProfile::fixed(5_000),
    );
    let g2 = net.connect_guest(
        GuestConfig::new(peer_cfg("Viz", "visualizer", None, Vec::new())),
        0,
        LinkProfile::fixed(5_000),
    );
    net.advance_us(200_000, 10_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);
    let _ = net.drain_guest_events(g2);

    let fm_ccs = vec![
        cc_spec(74, "FM Index", 0, 127, false),
        cc_spec(76, "Mod Detune", 0, 16_383, true),
    ];
    net.host_command(LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
        display_name: "SynthBoss".to_string(),
        app_type: "jam-fm".to_string(),
        supported_cc: fm_ccs.clone(),
        pattern_schema: Some("jam-fm.pattern.v1".to_string()),
    }));
    net.advance_us(100_000, 10_000);

    for roster in [
        net.host().roster(),
        net.guest(g1).unwrap().roster().to_vec(),
        net.guest(g2).unwrap().roster().to_vec(),
    ] {
        let host_entry = roster
            .iter()
            .find(|p| p.peer_id == HOST_PEER_ID)
            .expect("host entry in roster");
        assert_eq!(host_entry.display_name, "SynthBoss");
        assert_eq!(host_entry.app_type, "jam-fm");
        assert_eq!(
            host_entry.pattern_schema.as_deref(),
            Some("jam-fm.pattern.v1")
        );
        assert_eq!(host_entry.supported_cc, fm_ccs);
        assert!(
            host_entry.supported_cc.iter().all(|c| c.name != "Cutoff"),
            "old jam303 CC entries must be replaced"
        );
    }

    assert!(
        net.drain_host_events()
            .iter()
            .any(|ev| matches!(ev, AppEvent::RosterUpdated(_)))
    );
    assert!(
        net.drain_guest_events(g1)
            .iter()
            .any(|ev| matches!(ev, AppEvent::RosterUpdated(_)))
    );
    assert!(
        net.drain_guest_events(g2)
            .iter()
            .any(|ev| matches!(ev, AppEvent::RosterUpdated(_)))
    );

    // Switching Host to controller clears supported_cc and pattern_schema on all peers.
    net.host_command(LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
        display_name: "ControllerHost".to_string(),
        app_type: "controller".to_string(),
        supported_cc: Vec::new(),
        pattern_schema: None,
    }));
    net.advance_us(100_000, 10_000);

    let g1_host = net
        .guest(g1)
        .unwrap()
        .roster()
        .iter()
        .find(|p| p.peer_id == HOST_PEER_ID)
        .expect("host in g1 roster");
    assert_eq!(g1_host.display_name, "ControllerHost");
    assert_eq!(g1_host.app_type, "controller");
    assert_eq!(g1_host.pattern_schema, None);
    assert!(g1_host.supported_cc.is_empty());
}

#[test]
fn guest_profile_update_propagates_to_host_and_other_guests_without_spoofing() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host", "controller", None, Vec::new())),
        1_000_000,
        2,
    )
    .expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg(
            "PlayerOne",
            "jam909",
            Some("jam909.pattern.v1"),
            vec![cc_spec(74, "Tone", 0, 127, false)],
        )),
        0,
        LinkProfile::fixed(5_000),
    );
    let g2 = net.connect_guest(
        GuestConfig::new(peer_cfg("Observer", "visualizer", None, Vec::new())),
        0,
        LinkProfile::fixed(5_000),
    );
    net.advance_us(200_000, 10_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);
    let _ = net.drain_guest_events(g2);

    let new_ccs = vec![
        cc_spec(74, "Cutoff", 0, 127, false),
        cc_spec(71, "Resonance", 0, 127, false),
        cc_spec(75, "Decay", 0, 127, false),
    ];
    net.guest_command(
        g1,
        LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "AcidAlice".to_string(),
            app_type: "jam303".to_string(),
            supported_cc: new_ccs.clone(),
            pattern_schema: Some("jam303.pattern.v1".to_string()),
        }),
    );
    net.advance_us(100_000, 10_000);

    for roster in [
        net.host().roster(),
        net.guest(g1).unwrap().roster().to_vec(),
        net.guest(g2).unwrap().roster().to_vec(),
    ] {
        let entry = roster
            .iter()
            .find(|p| p.peer_id == g1)
            .expect("g1 in roster");
        assert_eq!(entry.display_name, "AcidAlice");
        assert_eq!(entry.app_type, "jam303");
        assert_eq!(entry.pattern_schema.as_deref(), Some("jam303.pattern.v1"));
        assert_eq!(entry.supported_cc, new_ccs);
    }

    assert!(
        net.drain_guest_events(g2)
            .iter()
            .any(|ev| matches!(ev, AppEvent::RosterUpdated(_)))
    );

    // Anti-spoofing: raw envelope claiming sender=HOST_PEER_ID from g1 only updates g1.
    let spoof = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: HOST_PEER_ID,
        message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
            display_name: "SpoofedName".to_string(),
            app_type: "jam909".to_string(),
            supported_cc: Vec::new(),
            pattern_schema: None,
        }),
    })
    .expect("encode spoof");
    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, spoof);
    net.advance_us(50_000, 10_000);

    let host_roster = net.host().roster();
    assert_eq!(
        host_roster
            .iter()
            .find(|p| p.peer_id == HOST_PEER_ID)
            .unwrap()
            .display_name,
        "Host"
    );
    assert_eq!(
        host_roster
            .iter()
            .find(|p| p.peer_id == g1)
            .unwrap()
            .display_name,
        "SpoofedName"
    );
}

#[test]
fn profile_update_and_peer_hello_sanitize_blank_oversized_and_invalid_cc_entries() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("   ", "   ", Some("   "), Vec::new())),
        1_000_000,
        3,
    )
    .expect("create sim");

    // HostCore::new preserves its initial "Host" fallback while sanitizing app_type and schema.
    let init_host = net.host().roster();
    assert_eq!(init_host[0].display_name, "Host");
    assert_eq!(init_host[0].app_type, "unknown");
    assert_eq!(init_host[0].pattern_schema, None);

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("InitialGuest", "jam303", None, Vec::new())),
        0,
        LinkProfile::fixed(5_000),
    );
    net.advance_us(150_000, 10_000);

    // Live Host update with blank display_name uses "Jammer" fallback per #46.
    net.host_command(LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
        display_name: "   \t  ".to_string(),
        app_type: "".to_string(),
        supported_cc: Vec::new(),
        pattern_schema: Some("   ".to_string()),
    }));
    net.advance_us(50_000, 10_000);
    let host_entry = &net.host().roster()[0];
    assert_eq!(host_entry.display_name, "Jammer");
    assert_eq!(host_entry.app_type, "unknown");
    assert_eq!(host_entry.pattern_schema, None);

    // Build oversized strings (UTF-8 multibyte chars) + >128 CCs + cc > 127 + out-of-range bounds.
    let long_name = "é".repeat(100);
    let long_app = "á".repeat(90);
    let long_schema = "ß".repeat(80);
    let mut noisy_ccs = vec![
        cc_spec(128, "InvalidHigh", 0, 127, false),
        cc_spec(255, "InvalidMax", 0, 127, false),
        cc_spec(74, "   ", 500, 900, false),
        cc_spec(76, &long_name, 20_000, 100, true),
        cc_spec(71, "  Inverted  ", 100, 50, false),
    ];
    for i in 0..140u8 {
        noisy_ccs.push(cc_spec(i % 128, "Param", 0, 127, false));
    }

    let raw_update = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g1,
        message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
            display_name: long_name.clone(),
            app_type: long_app.clone(),
            supported_cc: noisy_ccs.clone(),
            pattern_schema: Some(long_schema.clone()),
        }),
    })
    .expect("encode noisy profile update");
    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, raw_update);
    net.advance_us(50_000, 10_000);

    let g1_entry = net
        .host()
        .roster()
        .into_iter()
        .find(|p| p.peer_id == g1)
        .expect("g1 in roster");
    assert_eq!(g1_entry.display_name.chars().count(), 64);
    assert_eq!(g1_entry.app_type.chars().count(), 64);
    assert_eq!(
        g1_entry
            .pattern_schema
            .as_deref()
            .map(|s| s.chars().count()),
        Some(64)
    );
    assert_eq!(g1_entry.supported_cc.len(), 128);
    assert!(g1_entry.supported_cc.iter().all(|c| c.cc <= 127));
    assert_eq!(g1_entry.supported_cc[0], cc_spec(74, "CC", 127, 127, false));
    assert_eq!(
        g1_entry.supported_cc[1],
        cc_spec(76, &"é".repeat(64), 16_383, 16_383, true)
    );
    assert_eq!(
        g1_entry.supported_cc[2],
        cc_spec(71, "Inverted", 100, 100, false)
    );

    // Verify HostCore::handle_peer_hello applies the exact same manifest sanitization.
    let mut host = net.host().roster();
    assert_eq!(host.len(), 2);
    host.clear();

    let mut host_core = jamconnector_core::HostCore::new(
        HostConfig::new(peer_cfg("Host", "jam303", None, Vec::new())),
        0,
    )
    .expect("host init");
    let _ = host_core.handle_input(CoreInput::PeerConnected {
        peer_id: 9,
        now_us: 1_000,
    });
    let raw_hello = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: 9,
        message: WireMessage::PeerHello(PeerHello {
            display_name: "   ".to_string(),
            app_type: "  jam909  ".to_string(),
            app_version: "1.0.0".to_string(),
            supported_cc: noisy_ccs,
            pattern_schema: Some("   ".to_string()),
        }),
    })
    .expect("encode noisy hello");
    let _ = host_core.handle_input(CoreInput::PacketReceived {
        peer_id: 9,
        channel: ChannelKind::Reliable,
        now_us: 2_000,
        bytes: raw_hello,
    });
    let p9 = host_core
        .roster()
        .into_iter()
        .find(|p| p.peer_id == 9)
        .expect("peer 9 authenticated");
    assert_eq!(p9.display_name, "Jammer");
    assert_eq!(p9.app_type, "jam909");
    assert_eq!(p9.pattern_schema, None);
    assert_eq!(p9.supported_cc.len(), 128);
    assert!(p9.supported_cc.iter().all(|c| c.cc <= 127));
    assert_eq!(p9.supported_cc[0], cc_spec(74, "CC", 127, 127, false));
}

#[test]
fn unauthenticated_and_wrong_channel_profile_updates_are_rejected() {
    let mut host = jamconnector_core::HostCore::new(
        HostConfig::new(peer_cfg("Host", "jam303", None, Vec::new())),
        0,
    )
    .expect("host init");
    let _ = host.handle_input(CoreInput::PeerConnected {
        peer_id: 5,
        now_us: 1_000,
    });

    let profile_bytes = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: 5,
        message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
            display_name: "Intruder".to_string(),
            app_type: "jam909".to_string(),
            supported_cc: Vec::new(),
            pattern_schema: None,
        }),
    })
    .expect("encode profile");

    let outputs = host.handle_input(CoreInput::PacketReceived {
        peer_id: 5,
        channel: ChannelKind::Reliable,
        now_us: 2_000,
        bytes: profile_bytes.clone(),
    });
    assert!(outputs.iter().any(|out| match out {
        CoreOutput::SendPacket { bytes, .. } => {
            matches!(
                jamconnector_core::decode_envelope(bytes).map(|e| e.message),
                Ok(WireMessage::ProtocolError(err)) if err.code == ErrorCode::MalformedPacket
            )
        }
        _ => false,
    }));
    assert_eq!(host.roster().len(), 1);

    // Authenticate peer 5, then verify wrong-channel delivery on Realtime is rejected.
    let hello_bytes = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: 5,
        message: WireMessage::PeerHello(PeerHello {
            display_name: "Legit".to_string(),
            app_type: "jam303".to_string(),
            app_version: "1.0.0".to_string(),
            supported_cc: Vec::new(),
            pattern_schema: None,
        }),
    })
    .expect("encode hello");
    let _ = host.handle_input(CoreInput::PacketReceived {
        peer_id: 5,
        channel: ChannelKind::Reliable,
        now_us: 3_000,
        bytes: hello_bytes,
    });
    let wrong_ch_out = host.handle_input(CoreInput::PacketReceived {
        peer_id: 5,
        channel: ChannelKind::Realtime,
        now_us: 4_000,
        bytes: profile_bytes,
    });
    assert!(wrong_ch_out.iter().any(|out| match out {
        CoreOutput::SendPacket { bytes, .. } => {
            matches!(
                jamconnector_core::decode_envelope(bytes).map(|e| e.message),
                Ok(WireMessage::ProtocolError(err)) if err.code == ErrorCode::MalformedPacket
            )
        }
        _ => false,
    }));
    assert_eq!(
        host.roster()
            .iter()
            .find(|p| p.peer_id == 5)
            .unwrap()
            .display_name,
        "Legit"
    );
}

#[test]
fn guest_profile_update_while_disconnected_updates_initial_hello_without_sending() {
    let mut guest = GuestCore::new(GuestConfig::new(peer_cfg(
        "OldName",
        "jam303",
        Some("jam303.pattern.v1"),
        vec![cc_spec(74, "Cutoff", 0, 127, false)],
    )));
    assert_eq!(guest.phase(), GuestPhase::Disconnected);

    let pre_outputs = guest.handle_input(CoreInput::LocalCommand {
        now_us: 1_000,
        command: LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "NewName".to_string(),
            app_type: "jam909".to_string(),
            supported_cc: vec![cc_spec(74, "Tone", 0, 127, false)],
            pattern_schema: Some("jam909.pattern.v1".to_string()),
        }),
    });
    assert!(
        pre_outputs.is_empty(),
        "disconnected Guest must not emit network packets on profile update"
    );

    let connect_outputs = guest.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 2_000,
    });
    let sent_hello = connect_outputs.iter().find_map(|out| match out {
        CoreOutput::SendPacket { bytes, .. } => {
            match jamconnector_core::decode_envelope(bytes).ok()?.message {
                WireMessage::PeerHello(hello) => Some(hello),
                _ => None,
            }
        }
        _ => None,
    });
    let hello = sent_hello.expect("PeerHello emitted on connect");
    assert_eq!(hello.display_name, "NewName");
    assert_eq!(hello.app_type, "jam909");
    assert_eq!(hello.pattern_schema.as_deref(), Some("jam909.pattern.v1"));
    assert_eq!(hello.supported_cc, vec![cc_spec(74, "Tone", 0, 127, false)]);
}
