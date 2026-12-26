use jamconnector_core::{
    AppEvent, CcParameterSpec, ChannelKind, CoreInput, CoreOutput, ErrorCode, GuestConfig,
    GuestCore, GuestPhase, HOST_PEER_ID, HostConfig, HostCore, LIVENESS_TIMEOUT_US, LocalCommand,
    MAX_RELIABLE_MESSAGE_BYTES, PROTOCOL_VERSION, PeerConfig, PeerHello, PeerProfileUpdate,
    WireEnvelope, WireMessage, decode_envelope, encode_envelope,
};
use jamconnector_sim::{LinkProfile, SimNetwork};
use std::collections::BTreeSet;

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

    // Zero-width/BiDi-only strings fall back identically to whitespace-only strings.
    net.host_command(LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
        display_name: "\u{200B}\u{200C}\u{200D}\u{2060}\u{FEFF}".to_string(),
        app_type: "\u{200B}\u{202E}".to_string(),
        supported_cc: vec![cc_spec(74, "\u{200B}\u{FEFF}", 0, 127, false)],
        pattern_schema: Some("\u{200B}\u{200E}\u{FEFF}".to_string()),
    }));
    net.advance_us(50_000, 10_000);
    let zw_host = &net.host().roster()[0];
    assert_eq!(zw_host.display_name, "Jammer");
    assert_eq!(zw_host.app_type, "unknown");
    assert_eq!(zw_host.pattern_schema, None);
    assert_eq!(zw_host.supported_cc[0].name, "CC");

    // Control, newline, null, ANSI ESC, and BiDi override codepoints are stripped while
    // emoji, CJK, and combining marks remain intact.
    net.host_command(LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
        display_name: "🎛音e\u{0301}\0\n\r\x1b\u{202E}Mix".to_string(),
        app_type: "jam\n\r\x00303\x1b".to_string(),
        supported_cc: vec![cc_spec(74, "Cut\0off\n\r\x1b\u{202E}!", 0, 127, false)],
        pattern_schema: Some("v\x001\n\u{202E}".to_string()),
    }));
    net.advance_us(50_000, 10_000);
    let ctrl_host = &net.host().roster()[0];
    assert_eq!(ctrl_host.display_name, "🎛音e\u{0301}Mix");
    assert_eq!(ctrl_host.app_type, "jam303");
    assert_eq!(ctrl_host.pattern_schema.as_deref(), Some("v1"));
    assert_eq!(ctrl_host.supported_cc[0].name, "Cutoff!");

    // Build oversized strings (UTF-8 multibyte chars) + >128 CCs + cc > 127 + duplicates + out-of-range bounds.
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
    let unique_ccs: BTreeSet<u8> = g1_entry.supported_cc.iter().map(|c| c.cc).collect();
    assert_eq!(unique_ccs.len(), 128, "supported_cc must be deduplicated");
    assert!(g1_entry.supported_cc.iter().all(|c| c.cc <= 127));
    // First-wins dedup keeps initial entries for CC 74, 76, 71 before the trailing loop's "Param".
    assert_eq!(g1_entry.supported_cc[0], cc_spec(74, "CC", 127, 127, false));
    assert_eq!(
        g1_entry.supported_cc[1],
        cc_spec(76, &"é".repeat(64), 16_383, 16_383, true)
    );
    assert_eq!(
        g1_entry.supported_cc[2],
        cc_spec(71, "Inverted", 100, 100, false)
    );
    assert!(
        g1_entry.supported_cc[3..]
            .iter()
            .all(|c| c.name == "Param" && !matches!(c.cc, 71 | 74 | 76))
    );

    // Verify HostCore::handle_peer_hello applies the exact same manifest sanitization.
    let mut host = net.host().roster();
    assert_eq!(host.len(), 2);
    host.clear();

    let mut host_core = HostCore::new(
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
    let p9_unique_ccs: BTreeSet<u8> = p9.supported_cc.iter().map(|c| c.cc).collect();
    assert_eq!(p9_unique_ccs.len(), 128);
    assert!(p9.supported_cc.iter().all(|c| c.cc <= 127));
    assert_eq!(p9.supported_cc[0], cc_spec(74, "CC", 127, 127, false));
}

#[test]
fn duplicate_cc_entries_deduplicate_first_wins() {
    let mut host = HostCore::new(
        HostConfig::new(peer_cfg(
            "Host",
            "jam303",
            Some("jam303.v1"),
            vec![
                cc_spec(74, "First", 10, 120, false),
                cc_spec(74, "Second", 0, 127, false),
                cc_spec(71, "Resonance", 0, 127, false),
                cc_spec(74, "Third", 0, 127, false),
                cc_spec(71, "ResonanceDup", 20, 90, false),
            ],
        )),
        0,
    )
    .expect("host init");

    assert_eq!(
        host.roster()[0].supported_cc,
        vec![
            cc_spec(74, "First", 10, 120, false),
            cc_spec(71, "Resonance", 0, 127, false),
        ]
    );

    let _ = host.handle_input(CoreInput::LocalCommand {
        now_us: 1_000,
        command: LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "Host".to_string(),
            app_type: "jam909".to_string(),
            supported_cc: vec![
                cc_spec(10, "PanA", 0, 127, false),
                cc_spec(10, "PanB", 0, 127, false),
                cc_spec(74, "ToneA", 0, 127, false),
                cc_spec(74, "ToneB", 0, 127, false),
            ],
            pattern_schema: Some("jam909.v1".to_string()),
        }),
    });
    assert_eq!(
        host.roster()[0].supported_cc,
        vec![
            cc_spec(10, "PanA", 0, 127, false),
            cc_spec(74, "ToneA", 0, 127, false),
        ]
    );
}

#[test]
fn noop_profile_update_suppresses_roster_update_broadcasts() {
    let initial_ccs = vec![cc_spec(74, "Cutoff", 0, 127, false)];
    let mut host = HostCore::new(
        HostConfig::new(peer_cfg(
            "Host",
            "jam303",
            Some("jam303.v1"),
            initial_ccs.clone(),
        )),
        0,
    )
    .expect("host init");

    for peer_id in [1, 2] {
        let _ = host.handle_input(CoreInput::PeerConnected {
            peer_id,
            now_us: 1_000,
        });
        let hello = encode_envelope(&WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: peer_id,
            message: WireMessage::PeerHello(PeerHello {
                display_name: format!("Guest{peer_id}"),
                app_type: "jam303".to_string(),
                app_version: "1.0.0".to_string(),
                supported_cc: initial_ccs.clone(),
                pattern_schema: Some("jam303.v1".to_string()),
            }),
        })
        .expect("encode hello");
        let _ = host.handle_input(CoreInput::PacketReceived {
            peer_id,
            channel: ChannelKind::Reliable,
            now_us: 2_000,
            bytes: hello,
        });
    }

    let count_roster_outputs = |outputs: &[CoreOutput]| -> usize {
        outputs
            .iter()
            .filter(|out| match out {
                CoreOutput::SendPacket { bytes, .. } => matches!(
                    decode_envelope(bytes).map(|e| e.message),
                    Ok(WireMessage::RosterUpdate(_))
                ),
                CoreOutput::AppEvent(AppEvent::RosterUpdated(_)) => true,
                _ => false,
            })
            .count()
    };

    // Repeated identical Guest updates (including duplicates/stripped chars that sanitize equal)
    // emit zero RosterUpdate broadcasts or RosterUpdated events.
    for i in 0..5u64 {
        let update = encode_envelope(&WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: 1,
            message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
                display_name: if i == 4 {
                    "  Guest1\u{200B}\n  ".to_string()
                } else {
                    "Guest1".to_string()
                },
                app_type: "jam303".to_string(),
                supported_cc: if i == 4 {
                    vec![
                        cc_spec(74, "Cutoff", 0, 127, false),
                        cc_spec(74, "IgnoredDup", 0, 127, false),
                    ]
                } else {
                    initial_ccs.clone()
                },
                pattern_schema: Some("jam303.v1".to_string()),
            }),
        })
        .expect("encode noop guest update");
        let out = host.handle_input(CoreInput::PacketReceived {
            peer_id: 1,
            channel: ChannelKind::Reliable,
            now_us: 3_000,
            bytes: update,
        });
        assert_eq!(
            count_roster_outputs(&out),
            0,
            "identical guest update #{i} must not broadcast RosterUpdate"
        );
    }

    // Repeated identical Host self-updates emit zero RosterUpdate broadcasts.
    for i in 0..3 {
        let out = host.handle_input(CoreInput::LocalCommand {
            now_us: 3_000,
            command: LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
                display_name: "Host".to_string(),
                app_type: "jam303".to_string(),
                supported_cc: initial_ccs.clone(),
                pattern_schema: Some("jam303.v1".to_string()),
            }),
        });
        assert_eq!(
            count_roster_outputs(&out),
            0,
            "identical host update #{i} must not broadcast RosterUpdate"
        );
    }

    // A genuine change still broadcasts RosterUpdate to both Guests + local RosterUpdated.
    let real_change = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: 1,
        message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
            display_name: "Guest1Renamed".to_string(),
            app_type: "jam303".to_string(),
            supported_cc: initial_ccs,
            pattern_schema: Some("jam303.v1".to_string()),
        }),
    })
    .expect("encode real change");
    let out = host.handle_input(CoreInput::PacketReceived {
        peer_id: 1,
        channel: ChannelKind::Reliable,
        now_us: 3_000,
        bytes: real_change,
    });
    assert_eq!(count_roster_outputs(&out), 3);
}

#[test]
fn oversized_reliable_message_is_rejected_pre_decode() {
    let mut host = HostCore::new(
        HostConfig::new(peer_cfg("Host", "jam303", None, Vec::new())),
        0,
    )
    .expect("host init");
    let _ = host.handle_input(CoreInput::PeerConnected {
        peer_id: 1,
        now_us: 1_000,
    });
    let hello = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: 1,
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
        peer_id: 1,
        channel: ChannelKind::Reliable,
        now_us: 2_000,
        bytes: hello,
    });

    // 10,000-CC bomb (> MAX_RELIABLE_MESSAGE_BYTES) must be rejected with MalformedPacket pre-decode.
    let bomb_ccs: Vec<CcParameterSpec> = (0..10_000u32)
        .map(|i| cc_spec((i % 128) as u8, &"🎛".repeat(16), 0, 127, false))
        .collect();
    let bomb_bytes = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: 1,
        message: WireMessage::PeerProfileUpdate(PeerProfileUpdate {
            display_name: "Bomber".to_string(),
            app_type: "jam909".to_string(),
            supported_cc: bomb_ccs,
            pattern_schema: None,
        }),
    })
    .expect("encode bomb");
    assert!(bomb_bytes.len() > MAX_RELIABLE_MESSAGE_BYTES);

    let bomb_out = host.handle_input(CoreInput::PacketReceived {
        peer_id: 1,
        channel: ChannelKind::Reliable,
        now_us: 3_000,
        bytes: bomb_bytes,
    });
    assert!(bomb_out.iter().any(|out| match out {
        CoreOutput::SendPacket { bytes, .. } => matches!(
            decode_envelope(bytes).map(|e| e.message),
            Ok(WireMessage::ProtocolError(err))
                if err.code == ErrorCode::MalformedPacket
                    && err.detail.contains("MAX_RELIABLE_MESSAGE_BYTES")
        ),
        _ => false,
    }));
    assert_eq!(
        host.roster()
            .iter()
            .find(|p| p.peer_id == 1)
            .unwrap()
            .display_name,
        "Legit"
    );

    // Raw non-CBOR payload at MAX_RELIABLE_MESSAGE_BYTES + 1 hits the pre-decode guard directly.
    let raw_over = vec![0xFFu8; MAX_RELIABLE_MESSAGE_BYTES + 1];
    let raw_out = host.handle_input(CoreInput::PacketReceived {
        peer_id: 1,
        channel: ChannelKind::Reliable,
        now_us: 4_000,
        bytes: raw_over.clone(),
    });
    assert!(raw_out.iter().any(|out| match out {
        CoreOutput::SendPacket { bytes, .. } => matches!(
            decode_envelope(bytes).map(|e| e.message),
            Ok(WireMessage::ProtocolError(err))
                if err.code == ErrorCode::MalformedPacket
                    && err.detail.contains("MAX_RELIABLE_MESSAGE_BYTES")
        ),
        _ => false,
    }));

    // GuestCore drops oversized jam-reliable payloads pre-decode without state mutation.
    let mut guest = GuestCore::new(GuestConfig::new(peer_cfg("G", "jam303", None, Vec::new())));
    let _ = guest.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 1_000,
    });
    let guest_out = guest.handle_input(CoreInput::PacketReceived {
        peer_id: HOST_PEER_ID,
        channel: ChannelKind::Reliable,
        now_us: 2_000,
        bytes: raw_over,
    });
    assert!(guest_out.is_empty());
    assert_eq!(guest.phase(), GuestPhase::Handshaking);
}

#[test]
fn unauthenticated_and_wrong_channel_profile_updates_are_rejected() {
    let mut host = HostCore::new(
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
                decode_envelope(bytes).map(|e| e.message),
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
                decode_envelope(bytes).map(|e| e.message),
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
        CoreOutput::SendPacket { bytes, .. } => match decode_envelope(bytes).ok()?.message {
            WireMessage::PeerHello(hello) => Some(hello),
            _ => None,
        },
        _ => None,
    });
    let hello = sent_hello.expect("PeerHello emitted on connect");
    assert_eq!(hello.display_name, "NewName");
    assert_eq!(hello.app_type, "jam909");
    assert_eq!(hello.pattern_schema.as_deref(), Some("jam909.pattern.v1"));
    assert_eq!(hello.supported_cc, vec![cc_spec(74, "Tone", 0, 127, false)]);
}

#[test]
fn guest_profile_update_during_handshaking_flushes_on_welcome() {
    let mut host = HostCore::new(
        HostConfig::new(peer_cfg("Host", "controller", None, Vec::new())),
        1_000,
    )
    .expect("host init");
    let mut g1 = GuestCore::new(GuestConfig::new(peer_cfg(
        "Observer",
        "visualizer",
        None,
        Vec::new(),
    )));
    let mut g2 = GuestCore::new(GuestConfig::new(peer_cfg(
        "PreConnect",
        "jam303",
        Some("jam303.pattern.v1"),
        vec![cc_spec(74, "Cutoff", 0, 127, false)],
    )));

    // Connect Guest 1 completely so we can verify convergence across other Guests too.
    let _ = host.handle_input(CoreInput::PeerConnected {
        peer_id: 1,
        now_us: 1_000,
    });
    let g1_conn = g1.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 1_000,
    });
    for out in g1_conn {
        if let CoreOutput::SendPacket { channel, bytes, .. } = out {
            let h_out = host.handle_input(CoreInput::PacketReceived {
                peer_id: 1,
                channel,
                now_us: 2_000,
                bytes,
            });
            for ho in h_out {
                if let CoreOutput::SendPacket {
                    peer_id: 1,
                    channel,
                    bytes,
                } = ho
                {
                    let _ = g1.handle_input(CoreInput::PacketReceived {
                        peer_id: HOST_PEER_ID,
                        channel,
                        now_us: 3_000,
                        bytes,
                    });
                }
            }
        }
    }
    assert_eq!(g1.phase(), GuestPhase::Connected);

    // Begin Guest 2 handshake, holding Host's Welcome + RosterUpdate in flight.
    let _ = host.handle_input(CoreInput::PeerConnected {
        peer_id: 2,
        now_us: 4_000,
    });
    let g2_conn = g2.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 4_000,
    });
    assert_eq!(g2.phase(), GuestPhase::Handshaking);
    let mut host_replies_for_g2 = Vec::new();
    for out in g2_conn {
        if let CoreOutput::SendPacket { channel, bytes, .. } = out {
            for ho in host.handle_input(CoreInput::PacketReceived {
                peer_id: 2,
                channel,
                now_us: 5_000,
                bytes,
            }) {
                if let CoreOutput::SendPacket {
                    peer_id,
                    channel,
                    bytes,
                } = ho
                {
                    if peer_id == 2 {
                        host_replies_for_g2.push((channel, bytes));
                    } else if peer_id == 1 {
                        let _ = g1.handle_input(CoreInput::PacketReceived {
                            peer_id: HOST_PEER_ID,
                            channel,
                            now_us: 5_500,
                            bytes,
                        });
                    }
                }
            }
        }
    }
    assert!(!host_replies_for_g2.is_empty());

    // Two edits during Handshaking: zero packets emitted before Welcome; latest edit wins.
    let first_out = g2.handle_input(CoreInput::LocalCommand {
        now_us: 6_000,
        command: LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "FirstEdit".to_string(),
            app_type: "jam909".to_string(),
            supported_cc: vec![cc_spec(74, "Tone", 0, 127, false)],
            pattern_schema: Some("jam909.pattern.v1".to_string()),
        }),
    });
    assert!(
        first_out
            .iter()
            .all(|o| !matches!(o, CoreOutput::SendPacket { .. })),
        "must not emit packets during Handshaking"
    );

    let updated_ccs = vec![
        cc_spec(74, "FM Index", 0, 127, false),
        cc_spec(76, "Detune", 0, 16_383, true),
    ];
    let second_out = g2.handle_input(CoreInput::LocalCommand {
        now_us: 6_500,
        command: LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "DuringHandshake".to_string(),
            app_type: "jam-fm".to_string(),
            supported_cc: updated_ccs.clone(),
            pattern_schema: Some("jam-fm.pattern.v1".to_string()),
        }),
    });
    assert!(
        second_out
            .iter()
            .all(|o| !matches!(o, CoreOutput::SendPacket { .. })),
        "must not emit packets during Handshaking"
    );

    // Deliver Welcome (+ initial RosterUpdate) to Guest 2; PeerProfileUpdate must flush now.
    let mut flushed_packets = Vec::new();
    for (channel, bytes) in host_replies_for_g2 {
        for out in g2.handle_input(CoreInput::PacketReceived {
            peer_id: HOST_PEER_ID,
            channel,
            now_us: 7_000,
            bytes,
        }) {
            if let CoreOutput::SendPacket { channel, bytes, .. } = out {
                flushed_packets.push((channel, bytes));
            }
        }
    }
    assert_eq!(g2.phase(), GuestPhase::Connected);
    let sent_profile = flushed_packets.iter().find_map(|(ch, bytes)| {
        if *ch != ChannelKind::Reliable {
            return None;
        }
        match decode_envelope(bytes).ok()?.message {
            WireMessage::PeerProfileUpdate(profile) => Some(profile),
            _ => None,
        }
    });
    let sent_profile = sent_profile.expect("PeerProfileUpdate flushed on Welcome");
    assert_eq!(sent_profile.display_name, "DuringHandshake");
    assert_eq!(sent_profile.app_type, "jam-fm");
    assert_eq!(
        sent_profile.pattern_schema.as_deref(),
        Some("jam-fm.pattern.v1")
    );
    assert_eq!(sent_profile.supported_cc, updated_ccs);

    // Forward flushed packet to Host and propagate RosterUpdate to both Guests.
    for (channel, bytes) in flushed_packets {
        for ho in host.handle_input(CoreInput::PacketReceived {
            peer_id: 2,
            channel,
            now_us: 8_000,
            bytes,
        }) {
            if let CoreOutput::SendPacket {
                peer_id,
                channel,
                bytes,
            } = ho
            {
                let target = if peer_id == 1 { &mut g1 } else { &mut g2 };
                let _ = target.handle_input(CoreInput::PacketReceived {
                    peer_id: HOST_PEER_ID,
                    channel,
                    now_us: 9_000,
                    bytes,
                });
            }
        }
    }

    for roster in [host.roster(), g1.roster().to_vec(), g2.roster().to_vec()] {
        let entry = roster
            .iter()
            .find(|p| p.peer_id == 2)
            .expect("g2 in converged roster");
        assert_eq!(entry.display_name, "DuringHandshake");
        assert_eq!(entry.app_type, "jam-fm");
        assert_eq!(entry.pattern_schema.as_deref(), Some("jam-fm.pattern.v1"));
        assert_eq!(entry.supported_cc, updated_ccs);
    }

    // Verify all disconnect/reset paths clear pending_profile_update so reconnecting sends
    // the latest profile via PeerHello without emitting a redundant PeerProfileUpdate on Welcome.
    let reset_events = [
        CoreInput::PeerDisconnected {
            peer_id: HOST_PEER_ID,
            now_us: 2_000,
        },
        CoreInput::Tick {
            now_us: 1_000 + LIVENESS_TIMEOUT_US,
        },
        CoreInput::PacketReceived {
            peer_id: HOST_PEER_ID,
            channel: ChannelKind::Reliable,
            now_us: 2_000,
            bytes: encode_envelope(&WireEnvelope {
                version: PROTOCOL_VERSION,
                sender: HOST_PEER_ID,
                message: WireMessage::KickPeer(jamconnector_core::KickPeer {
                    reason: "bye".to_string(),
                }),
            })
            .expect("encode kick"),
        },
        CoreInput::PacketReceived {
            peer_id: HOST_PEER_ID,
            channel: ChannelKind::Reliable,
            now_us: 2_000,
            bytes: encode_envelope(&WireEnvelope {
                version: PROTOCOL_VERSION,
                sender: HOST_PEER_ID,
                message: WireMessage::Goodbye,
            })
            .expect("encode goodbye"),
        },
        CoreInput::LocalCommand {
            now_us: 2_000,
            command: LocalCommand::Disconnect,
        },
    ];
    for reset_input in reset_events {
        let mut g = GuestCore::new(GuestConfig::new(peer_cfg(
            "Init",
            "jam303",
            None,
            Vec::new(),
        )));
        let _ = g.handle_input(CoreInput::PeerConnected {
            peer_id: HOST_PEER_ID,
            now_us: 1_000,
        });
        let _ = g.handle_input(CoreInput::LocalCommand {
            now_us: 1_500,
            command: LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
                display_name: "UpdatedBeforeReset".to_string(),
                app_type: "jam909".to_string(),
                supported_cc: Vec::new(),
                pattern_schema: None,
            }),
        });
        let _ = g.handle_input(reset_input);
        assert_eq!(g.phase(), GuestPhase::Disconnected);

        let reconn = g.handle_input(CoreInput::PeerConnected {
            peer_id: HOST_PEER_ID,
            now_us: 10_000,
        });
        let hello = reconn
            .iter()
            .find_map(|o| match o {
                CoreOutput::SendPacket { bytes, .. } => {
                    match decode_envelope(bytes).ok()?.message {
                        WireMessage::PeerHello(h) => Some(h),
                        _ => None,
                    }
                }
                _ => None,
            })
            .expect("PeerHello on reconnect");
        assert_eq!(hello.display_name, "UpdatedBeforeReset");
        assert_eq!(hello.app_type, "jam909");

        let welcome_bytes = encode_envelope(&WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: HOST_PEER_ID,
            message: WireMessage::Welcome(jamconnector_core::Welcome {
                assigned_peer_id: 3,
                permissions: jamconnector_core::Permissions::DEFAULT_GUEST,
                transport: jamconnector_core::initial_transport_state(120.0, 4, 10_000)
                    .expect("transport"),
                host_time_us: 10_000,
                roster: Vec::new(),
                audio_routing: jamconnector_core::AudioRoutingState::default(),
                session_meta: jamconnector_core::SessionMetadata::default(),
            }),
        })
        .expect("encode welcome");
        let after_welcome = g.handle_input(CoreInput::PacketReceived {
            peer_id: HOST_PEER_ID,
            channel: ChannelKind::Reliable,
            now_us: 11_000,
            bytes: welcome_bytes,
        });
        assert!(
            !after_welcome.iter().any(|o| match o {
                CoreOutput::SendPacket { bytes, .. } => matches!(
                    decode_envelope(bytes).map(|e| e.message),
                    Ok(WireMessage::PeerProfileUpdate(_))
                ),
                _ => false,
            }),
            "pending_profile_update must be cleared across reset and reconnect"
        );
    }
}
