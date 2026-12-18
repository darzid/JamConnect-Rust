use jamconnector_core::{
    AppEvent, ChannelKind, DisconnectReason, ErrorCode, GuestConfig, GuestPhase, HOST_PEER_ID,
    HostConfig, KickPeer, LIVENESS_TIMEOUT_US, LocalCommand, MAX_REALTIME_DATAGRAM_BYTES, MidiCC,
    MidiNote, PROTOCOL_VERSION, PatternChange, PeerConfig, PeerHello, Permissions,
    PermissionsUpdate, QuantizeGrid, ScheduledMidiPayload, TargetPeer, TransportRequest,
    TransportState, WireEnvelope, WireMessage, encode_envelope,
};
use jamconnector_sim::{LinkProfile, SimNetwork};

fn peer_cfg(name: &str, app_type: &str, schema: Option<&str>) -> PeerConfig {
    let mut cfg = PeerConfig::new(name, app_type, "1.0.0");
    cfg.pattern_schema = schema.map(str::to_string);
    cfg
}

#[test]
fn multi_guest_handshake_clock_lock_and_synchronized_transport_lifecycle() {
    let host_cfg = HostConfig::new(peer_cfg("Host303", "jam303", Some("jam303.v1")));
    let mut net = SimNetwork::new(host_cfg, 10_000_000, 42).expect("create sim");

    let wifi_lossy = LinkProfile {
        base_latency_us: 4_000,
        jitter_us: 3_000,
        realtime_drop_percent: 10,
        partitioned: false,
    };
    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("Drum909", "jam909", Some("jam909.v1"))),
        5_000_000,
        wifi_lossy,
    );
    let g2 = net.connect_guest(
        GuestConfig::new(peer_cfg("FmSynth", "jam-fm", None)),
        -250_000_000,
        LinkProfile::lan_wifi(),
    );
    let g3 = net.connect_guest(
        GuestConfig::new(peer_cfg("TvViz", "visualizer", None)),
        1_234_567,
        LinkProfile::fixed(8_000),
    );

    // Run 3 seconds of acquisition sync so all 3 Guests lock cleanly despite 10% realtime loss.
    net.advance_us(3_000_000, 50_000);

    assert_eq!(net.host().roster().len(), 4);
    for peer_id in [g1, g2, g3] {
        let guest = net.guest(peer_id).expect("guest exists");
        assert_eq!(guest.phase(), GuestPhase::Connected);
        assert_eq!(guest.assigned_peer_id(), Some(peer_id));
        assert!(guest.clock_sync().valid_sample_count() >= 3);
    }
    // Host roster should have recorded non-zero RTT from SyncPing.last_rtt_us.
    assert!(
        net.host()
            .roster()
            .iter()
            .filter(|p| p.peer_id != HOST_PEER_ID)
            .all(|p| p.rtt_us > 0),
        "Host roster must reflect Guest-reported last_rtt_us"
    );

    // Host starts playback (120 BPM, 150 ms lead)
    net.host_command(LocalCommand::Play {
        quantize: QuantizeGrid::Immediate,
    });
    net.advance_us(2_000_000, 50_000);

    let host_reading = net.host().clock_snapshot().read_at(net.now_us());
    assert!(host_reading.is_playing);
    assert!(host_reading.beat > 3.5);

    // Every Guest must agree with the Host beat position within < 5 ms (0.01 beat at 120 BPM).
    for peer_id in [g1, g2, g3] {
        let local_t = net.guest_local_time_us(peer_id).expect("guest time");
        let guest_reading = net
            .guest(peer_id)
            .unwrap()
            .clock_snapshot()
            .read_at(local_t);
        assert!(guest_reading.is_playing);
        let beat_diff = (guest_reading.beat - host_reading.beat).abs();
        let ms_diff = beat_diff * (60_000.0 / host_reading.bpm);
        assert!(
            ms_diff < 5.0,
            "Guest {peer_id} drifted by {ms_diff:.2} ms (must be < 5 ms)"
        );
    }

    // Schedule BPM change on NextBar, then Pause on NextBeat, then Resume, then Stop.
    net.host_command(LocalCommand::SetBpm {
        bpm: 140.0,
        quantize: QuantizeGrid::NextBar,
    });
    net.advance_us(3_000_000, 50_000);
    assert_eq!(net.host().transport().bpm, 140.0);
    assert_eq!(net.guest(g1).unwrap().clock_snapshot().transport.bpm, 140.0);

    net.host_command(LocalCommand::Pause {
        quantize: QuantizeGrid::NextBeat,
    });
    net.advance_us(1_000_000, 50_000);
    let paused_beat = net.host().transport().anchor_beat;
    assert!(!net.host().transport().is_playing);
    assert!(paused_beat >= 1.0);
    assert!((paused_beat.fract()).abs() < 1e-9);
    assert_eq!(
        net.guest(g2)
            .unwrap()
            .clock_snapshot()
            .transport
            .anchor_beat,
        paused_beat
    );

    // Resume from paused_beat
    net.host_command(LocalCommand::Play {
        quantize: QuantizeGrid::Immediate,
    });
    net.advance_us(500_000, 50_000);
    let resumed_reading = net.host().clock_snapshot().read_at(net.now_us());
    assert!(resumed_reading.is_playing);
    assert!(resumed_reading.beat > paused_beat);

    // Stop resets anchor_beat to 0.0 across all peers
    net.host_command(LocalCommand::Stop {
        quantize: QuantizeGrid::Immediate,
    });
    net.advance_us(500_000, 50_000);
    assert!(!net.host().transport().is_playing);
    assert_eq!(net.host().transport().anchor_beat, 0.0);
    for peer_id in [g1, g2, g3] {
        let t = net.guest(peer_id).unwrap().clock_snapshot().transport;
        assert!(!t.is_playing);
        assert_eq!(t.anchor_beat, 0.0);
    }
}

#[test]
fn guest_to_guest_scheduled_midi_routing_and_anti_spoofing() {
    let host_cfg = HostConfig::new(peer_cfg("Host", "jam303", None));
    let mut net = SimNetwork::new(host_cfg, 1_000_000, 7).expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("Controller", "controller", None)),
        200_000,
        LinkProfile::fixed(5_000),
    );
    let g2 = net.connect_guest(
        GuestConfig::new(peer_cfg("Synth", "jam-fm", None)),
        -400_000,
        LinkProfile::fixed(6_000),
    );
    let g3 = net.connect_guest(
        GuestConfig::new(peer_cfg("Drums", "jam909", None)),
        0,
        LinkProfile::fixed(4_000),
    );

    net.advance_us(1_000_000, 50_000);
    net.host_command(LocalCommand::Play {
        quantize: QuantizeGrid::Immediate,
    });
    net.advance_us(500_000, 50_000);

    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);
    let _ = net.drain_guest_events(g2);
    let _ = net.drain_guest_events(g3);

    // Unicast scheduled MIDI note from g1 -> g2 at beat 8.0
    net.guest_command(
        g1,
        LocalCommand::SendMidiNote(MidiNote {
            target: TargetPeer::Peer(g2),
            channel: 2,
            note: 48,
            velocity: 120,
            is_on: true,
            scheduled_beat: Some(8.0),
        }),
    );
    net.advance_us(100_000, 10_000);

    // Only g2 receives it; Host and g3 do not.
    assert!(
        net.host_events()
            .iter()
            .all(|e| !matches!(e, AppEvent::MidiReceived(_)))
    );
    assert!(
        net.guest_events(g3)
            .iter()
            .all(|e| !matches!(e, AppEvent::MidiReceived(_)))
    );

    let g2_midi = net
        .drain_guest_events(g2)
        .into_iter()
        .find_map(|e| match e {
            AppEvent::MidiReceived(ev) => Some(ev),
            _ => None,
        })
        .expect("g2 received scheduled MIDI note");
    assert_eq!(g2_midi.sender, g1);
    assert_eq!(
        g2_midi.payload,
        ScheduledMidiPayload::Note {
            channel: 2,
            note: 48,
            velocity: 120,
            is_on: true,
        }
    );
    // Verify the pre-computed local execution timestamp aligns with beat 8.0 on g2's clock.
    let reading_at_sched = net
        .guest(g2)
        .unwrap()
        .clock_snapshot()
        .read_at(g2_midi.scheduled_local_time_us);
    assert!((reading_at_sched.beat - 8.0).abs() < 1e-3);

    // Adversarial anti-spoofing: g1 injects a raw Broadcast MidiCC claiming sender == HOST_PEER_ID (0).
    let spoofed = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: HOST_PEER_ID,
        message: WireMessage::MidiCC(MidiCC {
            target: TargetPeer::Broadcast,
            channel: 1,
            cc: 74,
            value: 12_345,
            is_14bit: true,
        }),
    })
    .expect("encode spoofed CC");
    net.inject_raw_guest_packet(g1, ChannelKind::Realtime, spoofed);
    net.advance_us(100_000, 10_000);

    let host_cc = net
        .drain_host_events()
        .into_iter()
        .find_map(|e| match e {
            AppEvent::MidiReceived(ev) => Some(ev),
            _ => None,
        })
        .expect("Host received broadcast CC");
    assert_eq!(host_cc.sender, g1, "Host must overwrite spoofed sender");

    let g2_cc = net
        .drain_guest_events(g2)
        .into_iter()
        .find_map(|e| match e {
            AppEvent::MidiReceived(ev) => Some(ev),
            _ => None,
        })
        .expect("g2 received relayed broadcast CC");
    assert_eq!(g2_cc.sender, g1, "Relayed packet must carry real sender g1");
    assert_eq!(
        g2_cc.payload,
        ScheduledMidiPayload::ControlChange {
            channel: 1,
            cc: 74,
            value: 12_345,
            is_14bit: true,
            is_targeted: false,
        }
    );
    // Originator g1 must NOT receive its own broadcast echo.
    assert!(
        net.drain_guest_events(g1)
            .into_iter()
            .all(|e| !matches!(e, AppEvent::MidiReceived(_)))
    );
}

#[test]
fn dual_permission_enforcement_blocks_local_and_raw_bypass_attempts() {
    let host_cfg = HostConfig::new(peer_cfg("Host", "jam303", Some("jam303.v1")));
    let mut net = SimNetwork::new(host_cfg, 0, 99).expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest1", "jam303", Some("jam303.v1"))),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(500_000, 50_000);
    let _ = net.drain_guest_events(g1);

    // 1. Local guest gate blocks Play without CAN_TRANSPORT
    net.guest_command(
        g1,
        LocalCommand::Play {
            quantize: QuantizeGrid::Immediate,
        },
    );
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
    )));
    assert!(!net.host().transport().is_playing);

    // 2. Adversarial raw wire bypass: unauthorized Play, SetBpm, PatternChange, and host-only messages
    let forbidden_messages = vec![
        WireMessage::TransportRequest(TransportRequest::Play {
            quantize: QuantizeGrid::Immediate,
        }),
        WireMessage::TransportRequest(TransportRequest::SetBpm {
            bpm: 180.0,
            quantize: QuantizeGrid::Immediate,
        }),
        WireMessage::PatternChange(PatternChange {
            target: TargetPeer::Host,
            app_type: "jam303".to_string(),
            schema_version: "jam303.v1".to_string(),
            apply_at_beat: None,
            payload: vec![1, 2, 3],
        }),
        WireMessage::PermissionsUpdate(PermissionsUpdate {
            target_peer: g1,
            permissions: Permissions::ALL,
        }),
        WireMessage::KickPeer(KickPeer {
            reason: "hijack".to_string(),
        }),
        WireMessage::TransportState(TransportState {
            revision: 99,
            is_playing: true,
            bpm: 200.0,
            anchor_host_time_us: 0,
            anchor_beat: 0.0,
            quantum: 4,
        }),
    ];

    for msg in forbidden_messages {
        let bytes = encode_envelope(&WireEnvelope {
            version: PROTOCOL_VERSION,
            sender: g1,
            message: msg,
        })
        .expect("encode forbidden");
        net.inject_raw_guest_packet(g1, ChannelKind::Reliable, bytes);
    }

    net.advance_us(100_000, 10_000);
    assert!(!net.host().transport().is_playing);
    assert_eq!(net.host().transport().bpm, 120.0);
    let denied_count = net
        .drain_guest_events(g1)
        .into_iter()
        .filter(|e| {
            matches!(
                e,
                AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
            )
        })
        .count();
    assert_eq!(denied_count, 6);

    // 3. Host dynamically grants CAN_TRANSPORT | CAN_TEMPO -> Guest can now Play and change BPM
    net.host_command(LocalCommand::SetPeerPermissions {
        peer_id: g1,
        permissions: Permissions::DEFAULT_GUEST
            | Permissions::CAN_TRANSPORT
            | Permissions::CAN_TEMPO,
    });
    net.advance_us(50_000, 10_000);

    net.guest_command(
        g1,
        LocalCommand::Play {
            quantize: QuantizeGrid::Immediate,
        },
    );
    net.guest_command(
        g1,
        LocalCommand::SetBpm {
            bpm: 135.0,
            quantize: QuantizeGrid::Immediate,
        },
    );
    net.advance_us(100_000, 10_000);
    assert!(net.host().transport().is_playing);
    assert_eq!(net.host().transport().bpm, 135.0);
}

#[test]
fn pattern_routing_enforces_schema_compatibility_unicast_and_broadcast() {
    let mut host_cfg = HostConfig::new(peer_cfg("Host303", "jam303", Some("jam303.v1")));
    host_cfg.default_guest_permissions = Permissions::DEFAULT_GUEST | Permissions::CAN_SEND_PATTERN;
    let mut net = SimNetwork::new(host_cfg, 0, 11).expect("create sim");

    let g_303_a = net.connect_guest(
        GuestConfig::new(peer_cfg("AcidA", "jam303", Some("jam303.v1"))),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_909 = net.connect_guest(
        GuestConfig::new(peer_cfg("Drums909", "jam909", Some("jam909.v1"))),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_303_b = net.connect_guest(
        GuestConfig::new(peer_cfg("AcidB", "jam303", Some("jam303.v1"))),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(300_000, 50_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g_303_a);
    let _ = net.drain_guest_events(g_909);
    let _ = net.drain_guest_events(g_303_b);

    // Unicast to incompatible schema -> SchemaMismatch
    net.guest_command(
        g_303_a,
        LocalCommand::SendPattern(PatternChange {
            target: TargetPeer::Peer(g_909),
            app_type: "jam303".to_string(),
            schema_version: "jam303.v1".to_string(),
            apply_at_beat: Some(16.0),
            payload: vec![0xDE, 0xAD, 0xBE, 0xEF],
        }),
    );
    // Unicast to nonexistent peer -> UnknownTargetPeer
    net.guest_command(
        g_303_a,
        LocalCommand::SendPattern(PatternChange {
            target: TargetPeer::Peer(999),
            app_type: "jam303".to_string(),
            schema_version: "jam303.v1".to_string(),
            apply_at_beat: None,
            payload: vec![1, 2],
        }),
    );
    net.advance_us(50_000, 10_000);
    let a_errors: Vec<ErrorCode> = net
        .drain_guest_events(g_303_a)
        .into_iter()
        .filter_map(|e| match e {
            AppEvent::ProtocolError { error, .. } => Some(error.code),
            _ => None,
        })
        .collect();
    assert_eq!(
        a_errors,
        vec![ErrorCode::SchemaMismatch, ErrorCode::UnknownTargetPeer]
    );

    // Broadcast pattern -> delivered ONLY to Host303 and AcidB, NOT Drums909 or originator AcidA
    net.guest_command(
        g_303_a,
        LocalCommand::SendPattern(PatternChange {
            target: TargetPeer::Broadcast,
            app_type: "jam303".to_string(),
            schema_version: "jam303.v1".to_string(),
            apply_at_beat: Some(32.0),
            payload: vec![0x01, 0x02, 0x03, 0x04],
        }),
    );
    net.advance_us(50_000, 10_000);

    assert!(net.drain_host_events().iter().any(|e| matches!(
        e,
        AppEvent::PatternReceived { sender, pattern }
            if *sender == g_303_a && pattern.payload == [0x01, 0x02, 0x03, 0x04]
    )));
    assert!(net.drain_guest_events(g_303_b).iter().any(|e| matches!(
        e,
        AppEvent::PatternReceived { sender, pattern }
            if *sender == g_303_a && pattern.payload == [0x01, 0x02, 0x03, 0x04]
    )));
    assert!(
        net.drain_guest_events(g_909)
            .iter()
            .all(|e| !matches!(e, AppEvent::PatternReceived { .. }))
    );
    assert!(
        net.drain_guest_events(g_303_a)
            .iter()
            .all(|e| !matches!(e, AppEvent::PatternReceived { .. }))
    );
}

#[test]
fn malformed_packets_wrong_channel_wrong_version_and_rate_limit_are_handled_safely() {
    let mut host_cfg = HostConfig::new(peer_cfg("Host", "jam303", None));
    host_cfg.max_messages_per_second = 5;
    let mut net = SimNetwork::new(host_cfg, 0, 123).expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("BadGuest", "jam303", None)),
        0,
        LinkProfile::fixed(2_000),
    );
    net.advance_us(300_000, 50_000);
    let _ = net.drain_guest_events(g1);

    // 1. Corrupt CBOR
    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, vec![0xFF, 0xFE, 0xFD]);
    // 2. Wrong protocol version
    let bad_ver = encode_envelope(&WireEnvelope {
        version: 99,
        sender: g1,
        message: WireMessage::Goodbye,
    })
    .unwrap();
    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, bad_ver);
    // 3. Wrong channel (PeerHello on jam-realtime)
    let wrong_chan = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g1,
        message: WireMessage::PeerHello(PeerHello {
            display_name: "X".into(),
            app_type: "jam303".into(),
            app_version: "1.0.0".into(),
            supported_cc: vec![],
            pattern_schema: None,
        }),
    })
    .unwrap();
    net.inject_raw_guest_packet(g1, ChannelKind::Realtime, wrong_chan);
    // 4. Oversized realtime datagram (> 1,200 bytes)
    net.inject_raw_guest_packet(
        g1,
        ChannelKind::Realtime,
        vec![0u8; MAX_REALTIME_DATAGRAM_BYTES + 1],
    );
    // 5. Out-of-range MIDI note (note 200 > 127)
    let bad_midi = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g1,
        message: WireMessage::MidiNote(MidiNote {
            target: TargetPeer::Host,
            channel: 0,
            note: 200,
            velocity: 100,
            is_on: true,
            scheduled_beat: None,
        }),
    })
    .unwrap();
    net.inject_raw_guest_packet(g1, ChannelKind::Realtime, bad_midi);

    net.advance_us(50_000, 10_000);
    let codes: Vec<ErrorCode> = net
        .drain_guest_events(g1)
        .into_iter()
        .filter_map(|e| match e {
            AppEvent::ProtocolError { error, .. } => Some(error.code),
            _ => None,
        })
        .collect();
    assert!(codes.contains(&ErrorCode::MalformedPacket));
    assert!(codes.contains(&ErrorCode::UnsupportedVersion));

    // 6. Advance >1 s to reset rate window, then burst 10 packets > limit of 5 -> RateLimited
    net.advance_us(1_100_000, 100_000);
    let _ = net.drain_guest_events(g1);
    for i in 0..10u8 {
        net.guest_command(
            g1,
            LocalCommand::SendMidiCC(MidiCC {
                target: TargetPeer::Host,
                channel: 0,
                cc: 74,
                value: u16::from(i),
                is_14bit: false,
            }),
        );
    }
    net.advance_us(50_000, 10_000);
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::RateLimited
    )));
}

#[test]
fn kick_peer_and_five_second_liveness_timeout_preserve_free_run_fault_tolerance() {
    let host_cfg = HostConfig::new(peer_cfg("Host", "jam303", None));
    let mut net = SimNetwork::new(host_cfg, 0, 555).expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest1", "jam909", None)),
        0,
        LinkProfile::fixed(3_000),
    );
    let g2 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest2", "jam-fm", None)),
        0,
        LinkProfile::fixed(3_000),
    );
    let g3 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest3", "visualizer", None)),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(1_000_000, 50_000);
    net.host_command(LocalCommand::Play {
        quantize: QuantizeGrid::Immediate,
    });
    net.advance_us(500_000, 50_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);
    let _ = net.drain_guest_events(g2);
    let _ = net.drain_guest_events(g3);

    // 1. Host kicks Guest 1 -> Guest 1 gets Kicked, Guest 2 & 3 stay connected
    net.host_command(LocalCommand::KickPeer {
        peer_id: g1,
        reason: "too loud".to_string(),
    });
    net.advance_us(50_000, 10_000);

    assert_eq!(net.guest(g1).unwrap().phase(), GuestPhase::Disconnected);
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::HostDisconnected {
            reason: DisconnectReason::Kicked(r)
        } if r == "too loud"
    )));
    assert!(net.drain_host_events().iter().any(|e| matches!(
        e,
        AppEvent::PeerLeft {
            peer_id,
            reason: DisconnectReason::Kicked(r)
        } if *peer_id == g1 && r == "too loud"
    )));
    assert_eq!(net.host().roster().len(), 3); // Host + g2 + g3

    // 2. Partition Guest 2 -> both Host and Guest 2 detect timeout within 5 seconds;
    //    Guest 3 keeps playing unaffected, and Guest 2 continues free-running cleanly.
    net.partition_guest(g2, true);
    net.advance_us(LIVENESS_TIMEOUT_US + 100_000, 100_000);

    assert!(net.drain_host_events().iter().any(|e| matches!(
        e,
        AppEvent::PeerLeft {
            peer_id,
            reason: DisconnectReason::TimedOut
        } if *peer_id == g2
    )));
    assert!(net.drain_guest_events(g2).iter().any(|e| matches!(
        e,
        AppEvent::HostDisconnected {
            reason: DisconnectReason::TimedOut
        }
    )));
    assert_eq!(net.guest(g3).unwrap().phase(), GuestPhase::Connected);
    assert_eq!(net.host().roster().len(), 2); // Host + g3

    // Verify Guest 2's local audio clock snapshot continues free-running without crashing!
    let g2_t1 = net.guest_local_time_us(g2).unwrap();
    let beat1 = net.guest(g2).unwrap().clock_snapshot().read_at(g2_t1).beat;
    let beat2 = net
        .guest(g2)
        .unwrap()
        .clock_snapshot()
        .read_at(g2_t1 + 500_000)
        .beat;
    assert!((beat2 - beat1 - 1.0).abs() < 1e-6);

    // 3. Partition Host completely -> Guest 3 receives HostDisconnected within 5 seconds
    net.partition_host(true);
    net.advance_us(LIVENESS_TIMEOUT_US + 100_000, 100_000);
    assert_eq!(net.guest(g3).unwrap().phase(), GuestPhase::Disconnected);
    assert!(net.drain_guest_events(g3).iter().any(|e| matches!(
        e,
        AppEvent::HostDisconnected {
            reason: DisconnectReason::TimedOut
        }
    )));
}

#[test]
fn guest_sends_only_peer_hello_until_welcome_preventing_cross_channel_race() {
    use jamconnector_core::{CoreInput, CoreOutput, GuestCore, HostCore, decode_envelope};

    let mut guest = GuestCore::new(GuestConfig::new(peer_cfg("AcidGuest", "jam303", None)));
    let mut host = HostCore::new(HostConfig::new(peer_cfg("AcidHost", "jam303", None)), 1_000)
        .expect("create host");

    // 1. On PeerConnected, Guest emits ONLY PeerHello on jam-reliable — no SyncPing yet.
    let on_connect = guest.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 10_000,
    });
    assert_eq!(guest.phase(), GuestPhase::Handshaking);

    let connect_packets: Vec<(ChannelKind, WireMessage)> = on_connect
        .into_iter()
        .filter_map(|out| match out {
            CoreOutput::SendPacket { channel, bytes, .. } => {
                let env = decode_envelope(&bytes).expect("valid envelope");
                Some((channel, env.message))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        connect_packets.len(),
        1,
        "Guest must only send PeerHello before Welcome"
    );
    assert_eq!(connect_packets[0].0, ChannelKind::Reliable);
    assert!(matches!(connect_packets[0].1, WireMessage::PeerHello(_)));

    // 2. Even across multiple 250 ms ticks while still Handshaking, no SyncPing is emitted.
    for t in [260_000u64, 510_000, 760_000] {
        let tick_out = guest.handle_input(CoreInput::Tick { now_us: t });
        assert!(
            tick_out
                .iter()
                .all(|o| !matches!(o, CoreOutput::SendPacket { .. })),
            "Guest must not transmit SyncPing before Welcome arrives"
        );
    }

    // 3. Deliver PeerHello to Host and relay Welcome back to Guest.
    let _ = host.handle_input(CoreInput::PeerConnected {
        peer_id: 1,
        now_us: 10_000,
    });
    let hello_bytes = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: 0,
        message: connect_packets[0].1.clone(),
    })
    .expect("encode hello");
    let host_out = host.handle_input(CoreInput::PacketReceived {
        peer_id: 1,
        channel: ChannelKind::Reliable,
        now_us: 15_000,
        bytes: hello_bytes,
    });
    let welcome_bytes = host_out
        .into_iter()
        .find_map(|out| match out {
            CoreOutput::SendPacket {
                peer_id: 1,
                channel: ChannelKind::Reliable,
                bytes,
            } => {
                let env = decode_envelope(&bytes).ok()?;
                matches!(env.message, WireMessage::Welcome(_)).then_some(bytes)
            }
            _ => None,
        })
        .expect("Host must reply with Welcome");

    // 4. Upon receiving Welcome, Guest transitions to Connected and immediately starts SyncPing.
    let after_welcome = guest.handle_input(CoreInput::PacketReceived {
        peer_id: HOST_PEER_ID,
        channel: ChannelKind::Reliable,
        now_us: 800_000,
        bytes: welcome_bytes,
    });
    assert_eq!(guest.phase(), GuestPhase::Connected);
    let post_welcome_packets: Vec<(ChannelKind, WireMessage)> = after_welcome
        .into_iter()
        .filter_map(|out| match out {
            CoreOutput::SendPacket { channel, bytes, .. } => {
                let env = decode_envelope(&bytes).expect("valid envelope");
                Some((channel, env.message))
            }
            _ => None,
        })
        .collect();
    assert_eq!(post_welcome_packets.len(), 1);
    assert_eq!(post_welcome_packets[0].0, ChannelKind::Realtime);
    assert!(matches!(
        post_welcome_packets[0].1,
        WireMessage::SyncPing(_)
    ));
}

#[test]
fn jittered_multi_guest_handshake_produces_zero_protocol_errors() {
    let host_cfg = HostConfig::new(peer_cfg("Host", "jam303", None));
    let mut net = SimNetwork::new(host_cfg, 5_000_000, 999).expect("create sim");

    let high_jitter = LinkProfile {
        base_latency_us: 5_000,
        jitter_us: 25_000,
        realtime_drop_percent: 15,
        partitioned: false,
    };

    let guests: Vec<_> = (0..5)
        .map(|i| {
            net.connect_guest(
                GuestConfig::new(peer_cfg(&format!("Guest{i}"), "jam909", None)),
                (i as i64 - 2) * 1_000_000,
                high_jitter,
            )
        })
        .collect();

    net.advance_us(2_000_000, 50_000);

    assert!(
        net.host_events()
            .iter()
            .all(|e| !matches!(e, AppEvent::ProtocolError { .. })),
        "Host must not emit any ProtocolError during normal jittered handshakes"
    );

    for peer_id in guests {
        assert_eq!(net.guest(peer_id).unwrap().phase(), GuestPhase::Connected);
        assert!(
            net.guest_events(peer_id)
                .iter()
                .all(|e| !matches!(e, AppEvent::ProtocolError { .. })),
            "Guest {peer_id} received unexpected ProtocolError during handshake: {:?}",
            net.guest_events(peer_id)
        );
    }
}
