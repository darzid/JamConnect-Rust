use jamconnector_core::{
    AppEvent, AudioRoutingState, AudioSignal, AudioSignalKind, ChannelKind, ErrorCode, GuestConfig,
    GuestPhase, HOST_PEER_ID, HostConfig, LocalCommand, MAX_AUDIO_SDP_BYTES, PROTOCOL_VERSION,
    PeerConfig, Permissions, TargetPeer, WireEnvelope, WireMessage, encode_envelope,
};
use jamconnector_sim::{LinkProfile, SimNetwork};

fn peer_cfg(name: &str, app_type: &str) -> PeerConfig {
    PeerConfig::new(name, app_type, "1.0.0")
}

#[test]
fn audio_offer_rejected_when_disabled_or_unauthorized() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        1_000_000,
        101,
    )
    .expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest909", "jam909")),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(300_000, 50_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);

    // 1. Routing disabled -> Guest command rejected locally AND raw packet rejected by Host.
    net.guest_command(
        g1,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Host,
            signal: AudioSignalKind::Offer {
                sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n".to_string(),
            },
        }),
    );
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
    )));

    let raw_offer = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g1,
        message: WireMessage::AudioSignal(AudioSignal {
            target: TargetPeer::Host,
            signal: AudioSignalKind::Offer {
                sdp: "v=0\r\n".to_string(),
            },
        }),
    })
    .expect("encode");
    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, raw_offer.clone());
    net.advance_us(50_000, 10_000);
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
    )));
    assert!(
        net.drain_host_events()
            .iter()
            .all(|e| !matches!(e, AppEvent::AudioSignalReceived { .. }))
    );

    // 2. Host enables audio with Host as Mixer, but g1 does NOT have CAN_STREAM_AUDIO yet.
    net.host_command(LocalCommand::SetAudioRouting {
        enabled: true,
        mixer_peer_id: Some(HOST_PEER_ID),
    });
    net.advance_us(50_000, 10_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);

    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, raw_offer);
    net.advance_us(50_000, 10_000);
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
    )));
    assert!(
        net.drain_host_events()
            .iter()
            .all(|e| !matches!(e, AppEvent::AudioSignalReceived { .. }))
    );
}

#[test]
fn host_as_mixer_bidirectional_signaling_and_live_revocation() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("HostMixer", "jam303")),
        2_000_000,
        202,
    )
    .expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("Drum909", "jam909")),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(300_000, 50_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);

    // Host grants CAN_STREAM_AUDIO to g1 and sets Host as Mixer.
    net.host_command(LocalCommand::SetPeerPermissions {
        peer_id: g1,
        permissions: Permissions::DEFAULT_GUEST | Permissions::CAN_STREAM_AUDIO,
    });
    net.host_command(LocalCommand::SetAudioRouting {
        enabled: true,
        mixer_peer_id: Some(HOST_PEER_ID),
    });
    net.advance_us(50_000, 10_000);

    assert_eq!(
        net.guest(g1).unwrap().audio_routing(),
        AudioRoutingState {
            enabled: true,
            mixer_peer_id: Some(HOST_PEER_ID),
        }
    );
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);

    // Guest sends Offer + ICE candidate to Host.
    net.guest_command(
        g1,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Host,
            signal: AudioSignalKind::Offer {
                sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n".to_string(),
            },
        }),
    );
    net.guest_command(
        g1,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Host,
            signal: AudioSignalKind::IceCandidate {
                candidate: "candidate:1 1 udp 2130706431 127.0.0.1 5000 typ host".to_string(),
                sdp_mid: Some("0".to_string()),
                sdp_mline_index: Some(0),
            },
        }),
    );
    net.advance_us(50_000, 10_000);

    let host_events = net.drain_host_events();
    assert!(host_events.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Offer { sdp }
        } if *sender == g1 && sdp.contains("m=audio")
    )));
    assert!(host_events.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::IceCandidate { .. }
        } if *sender == g1
    )));

    // Host replies Answer + ICE candidate back to Guest.
    net.host_command(LocalCommand::SendAudioSignal(AudioSignal {
        target: TargetPeer::Peer(g1),
        signal: AudioSignalKind::Answer {
            sdp: "v=0\r\nanswer-sdp\r\n".to_string(),
        },
    }));
    net.host_command(LocalCommand::SendAudioSignal(AudioSignal {
        target: TargetPeer::Peer(g1),
        signal: AudioSignalKind::IceCandidate {
            candidate: "candidate:2 1 udp 2130706431 127.0.0.1 5002 typ host".to_string(),
            sdp_mid: Some("0".to_string()),
            sdp_mline_index: Some(0),
        },
    }));
    net.advance_us(50_000, 10_000);

    let g1_events = net.drain_guest_events(g1);
    assert!(g1_events.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Answer { sdp }
        } if *sender == HOST_PEER_ID && sdp.contains("answer-sdp")
    )));
    assert!(g1_events.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::IceCandidate { .. }
        } if *sender == HOST_PEER_ID
    )));

    // Live revocation removes CAN_STREAM_AUDIO and emits Stop to both Host Mixer and g1.
    net.host_command(LocalCommand::SetPeerPermissions {
        peer_id: g1,
        permissions: Permissions::DEFAULT_GUEST,
    });
    net.advance_us(50_000, 10_000);

    assert!(net.drain_host_events().iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Stop
        } if *sender == g1
    )));
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Stop
        } if *sender == HOST_PEER_ID
    )));

    // Subsequent Offer after revocation is rejected.
    net.guest_command(
        g1,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Host,
            signal: AudioSignalKind::Offer {
                sdp: "v=0\r\n".to_string(),
            },
        }),
    );
    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
    )));
}

#[test]
fn guest_as_mixer_three_peer_routing_late_join_and_mixer_disconnect() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        3_000_000,
        303,
    )
    .expect("create sim");

    let performer = net.connect_guest(
        GuestConfig::new(peer_cfg("Drum909", "jam909")),
        0,
        LinkProfile::fixed(3_000),
    );
    let visualizer = net.connect_guest(
        GuestConfig::new(peer_cfg("TvViz", "visualizer")),
        0,
        LinkProfile::fixed(4_000),
    );
    let unauthorized = net.connect_guest(
        GuestConfig::new(peer_cfg("MutedGuest", "jam-fm")),
        0,
        LinkProfile::fixed(4_000),
    );
    net.advance_us(400_000, 50_000);

    net.host_command(LocalCommand::SetPeerPermissions {
        peer_id: performer,
        permissions: Permissions::DEFAULT_GUEST | Permissions::CAN_STREAM_AUDIO,
    });
    net.host_command(LocalCommand::SetAudioRouting {
        enabled: true,
        mixer_peer_id: Some(visualizer),
    });
    net.advance_us(50_000, 10_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(performer);
    let _ = net.drain_guest_events(visualizer);
    let _ = net.drain_guest_events(unauthorized);

    // Both Host and authorized Performer send Offers to Visualizer.
    net.host_command(LocalCommand::SendAudioSignal(AudioSignal {
        target: TargetPeer::Peer(visualizer),
        signal: AudioSignalKind::Offer {
            sdp: "host-offer".to_string(),
        },
    }));
    net.guest_command(
        performer,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Peer(visualizer),
            signal: AudioSignalKind::Offer {
                sdp: "performer-offer".to_string(),
            },
        }),
    );
    // Unauthorized Guest is blocked locally AND over raw wire.
    net.guest_command(
        unauthorized,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Peer(visualizer),
            signal: AudioSignalKind::Offer {
                sdp: "unauth-offer".to_string(),
            },
        }),
    );
    net.advance_us(50_000, 10_000);

    let viz_events = net.drain_guest_events(visualizer);
    assert!(viz_events.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Offer { sdp }
        } if *sender == HOST_PEER_ID && sdp == "host-offer"
    )));
    assert!(viz_events.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Offer { sdp }
        } if *sender == performer && sdp == "performer-offer"
    )));
    assert!(viz_events.iter().all(|e| !matches!(
        e,
        AppEvent::AudioSignalReceived { sender, .. } if *sender == unauthorized
    )));

    // Visualizer replies Answers back to Host and Performer.
    net.guest_command(
        visualizer,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Host,
            signal: AudioSignalKind::Answer {
                sdp: "viz-answer-to-host".to_string(),
            },
        }),
    );
    net.guest_command(
        visualizer,
        LocalCommand::SendAudioSignal(AudioSignal {
            target: TargetPeer::Peer(performer),
            signal: AudioSignalKind::Answer {
                sdp: "viz-answer-to-performer".to_string(),
            },
        }),
    );
    net.advance_us(50_000, 10_000);

    assert!(net.drain_host_events().iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Answer { sdp }
        } if *sender == visualizer && sdp == "viz-answer-to-host"
    )));
    assert!(net.drain_guest_events(performer).iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Answer { sdp }
        } if *sender == visualizer && sdp == "viz-answer-to-performer"
    )));

    // Late-joining Guest receives active AudioRoutingState in Welcome!
    let late_guest = net.connect_guest(
        GuestConfig::new(peer_cfg("LateFm", "jam-fm")),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(200_000, 50_000);
    assert_eq!(
        net.guest(late_guest).unwrap().phase(),
        GuestPhase::Connected
    );
    assert_eq!(
        net.guest(late_guest).unwrap().audio_routing(),
        AudioRoutingState {
            enabled: true,
            mixer_peer_id: Some(visualizer),
        }
    );
    assert!(net.drain_guest_events(late_guest).iter().any(|e| matches!(
        e,
        AppEvent::AudioRoutingChanged(routing)
            if routing.enabled && routing.mixer_peer_id == Some(visualizer)
    )));

    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(performer);

    // Mixer (visualizer) disconnects -> Host resets routing, notifies active senders with Stop,
    // and broadcasts disabled AudioRoutingUpdate to remaining peers.
    net.guest_command(visualizer, LocalCommand::Disconnect);
    net.advance_us(100_000, 20_000);

    assert_eq!(net.host().audio_routing(), AudioRoutingState::default());
    assert_eq!(
        net.guest(performer).unwrap().audio_routing(),
        AudioRoutingState::default()
    );

    let host_after = net.drain_host_events();
    assert!(host_after.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Stop
        } if *sender == visualizer
    )));
    assert!(host_after.iter().any(|e| matches!(
        e,
        AppEvent::AudioRoutingChanged(routing)
            if !routing.enabled && routing.mixer_peer_id.is_none()
    )));

    let perf_after = net.drain_guest_events(performer);
    assert!(perf_after.iter().any(|e| matches!(
        e,
        AppEvent::AudioSignalReceived {
            sender,
            signal: AudioSignalKind::Stop
        } if *sender == visualizer
    )));
    assert!(perf_after.iter().any(|e| matches!(
        e,
        AppEvent::AudioRoutingChanged(routing)
            if !routing.enabled && routing.mixer_peer_id.is_none()
    )));
}

#[test]
fn oversized_audio_sdp_is_rejected_with_malformed_packet() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("HostMixer", "jam303")),
        4_000_000,
        404,
    )
    .expect("create sim");

    let g1 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest", "jam909")),
        0,
        LinkProfile::fixed(2_000),
    );
    net.advance_us(200_000, 50_000);

    net.host_command(LocalCommand::SetPeerPermissions {
        peer_id: g1,
        permissions: Permissions::DEFAULT_GUEST | Permissions::CAN_STREAM_AUDIO,
    });
    net.host_command(LocalCommand::SetAudioRouting {
        enabled: true,
        mixer_peer_id: Some(HOST_PEER_ID),
    });
    net.advance_us(50_000, 10_000);
    let _ = net.drain_host_events();
    let _ = net.drain_guest_events(g1);

    let huge_sdp = "a".repeat(MAX_AUDIO_SDP_BYTES + 1);
    let raw_huge = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g1,
        message: WireMessage::AudioSignal(AudioSignal {
            target: TargetPeer::Host,
            signal: AudioSignalKind::Offer { sdp: huge_sdp },
        }),
    })
    .expect("encode huge");
    net.inject_raw_guest_packet(g1, ChannelKind::Reliable, raw_huge);
    net.advance_us(50_000, 10_000);

    assert!(net.drain_guest_events(g1).iter().any(|e| matches!(
        e,
        AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::MalformedPacket
    )));
    assert!(
        net.drain_host_events()
            .iter()
            .all(|e| !matches!(e, AppEvent::AudioSignalReceived { .. }))
    );
}
