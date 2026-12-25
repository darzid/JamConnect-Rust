use jamconnector_core::{
    AppEvent, ChannelKind, ErrorCode, GuestConfig, GuestPhase, HOST_PEER_ID, HostConfig,
    LIVENESS_TIMEOUT_US, LocalCommand, MidiCC, PROTOCOL_VERSION, ParamControl, ParamControlKind,
    PeerConfig, PeerId, PeerProfileUpdate, Permissions, ScheduledMidiPayload, TargetPeer,
    WireEnvelope, WireMessage, encode_envelope,
};
use jamconnector_sim::{LinkProfile, SimNetwork};

fn peer_cfg(name: &str, app_type: &str) -> PeerConfig {
    PeerConfig::new(name, app_type, "1.0.0")
}

fn has_error(events: &[AppEvent], code: ErrorCode) -> bool {
    events
        .iter()
        .any(|e| matches!(e, AppEvent::ProtocolError { error, .. } if error.code == code))
}

fn has_cc(events: &[AppEvent], sender: PeerId, cc: u8, value: u16, is_targeted: bool) -> bool {
    events.iter().any(|e| {
        matches!(
            e,
            AppEvent::MidiReceived(ev)
                if ev.sender == sender
                    && ev.payload
                        == ScheduledMidiPayload::ControlChange {
                            channel: 0,
                            cc,
                            value,
                            is_14bit: false,
                            is_targeted,
                        }
        )
    })
}

fn has_any_midi(events: &[AppEvent]) -> bool {
    events
        .iter()
        .any(|e| matches!(e, AppEvent::MidiReceived(_)))
}

fn drain_all(net: &mut SimNetwork, peers: &[PeerId]) {
    let _ = net.drain_host_events();
    for &p in peers {
        let _ = net.drain_guest_events(p);
    }
}

fn send_cc(net: &mut SimNetwork, sender: PeerId, target: TargetPeer, cc: u8, value: u16) {
    let cmd = LocalCommand::SendMidiCC(MidiCC {
        target,
        channel: 0,
        cc,
        value,
        is_14bit: false,
    });
    if sender == HOST_PEER_ID {
        net.host_command(cmd);
    } else {
        net.guest_command(sender, cmd);
    }
}

#[test]
fn incompatible_app_types_are_rejected_for_request_and_control() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        1_000_000,
        11,
    )
    .expect("create sim");

    let g_909 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest909", "jam909")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_vis = net.connect_guest(
        GuestConfig::new(peer_cfg("Visualizer", "visualizer")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_unk_a = net.connect_guest(
        GuestConfig::new(peer_cfg("BlankA", "   ")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_unk_b = net.connect_guest(
        GuestConfig::new(peer_cfg("BlankB", "")),
        0,
        LinkProfile::fixed(3_000),
    );
    let all = [g_909, g_vis, g_unk_a, g_unk_b];
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &all);

    let forbidden_pairs = [
        (g_909, HOST_PEER_ID, TargetPeer::Host),
        (g_vis, HOST_PEER_ID, TargetPeer::Host),
        (g_unk_a, g_unk_b, TargetPeer::Peer(g_unk_b)),
    ];

    for (req, target_id, target_peer) in forbidden_pairs {
        net.guest_command(
            req,
            LocalCommand::RequestParamControl {
                target: target_peer,
            },
        );
        send_cc(&mut net, req, target_peer, 74, 90);
        net.advance_us(100_000, 20_000);

        let req_events = net.drain_guest_events(req);
        assert!(
            req_events
                .iter()
                .filter(|e| matches!(
                    e,
                    AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied
                ))
                .count()
                >= 2,
            "expected PermissionDenied for both request and CC from {req} -> {target_id}: {req_events:?}"
        );

        let target_events = if target_id == HOST_PEER_ID {
            net.drain_host_events()
        } else {
            net.drain_guest_events(target_id)
        };
        assert!(
            target_events
                .iter()
                .all(|e| !matches!(e, AppEvent::ParamControlRequested { .. })),
            "incompatible request must never reach target {target_id}"
        );
        assert!(
            !has_any_midi(&target_events),
            "incompatible targeted CC must never reach target {target_id}"
        );
    }

    assert!(net.host().pending_param_requests().is_empty());
    assert!(net.host().param_control_grants().is_empty());
}

#[test]
fn spoofed_unapproved_targeted_cc_and_self_accept_are_blocked() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host909", "jam909")),
        1_000_000,
        22,
    )
    .expect("create sim");

    let g_ctrl = net.connect_guest(
        GuestConfig::new(peer_cfg("Ctrl", "controller")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_303_a = net.connect_guest(
        GuestConfig::new(peer_cfg("SynthA", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_303_b = net.connect_guest(
        GuestConfig::new(peer_cfg("SynthB", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    let all = [g_ctrl, g_303_a, g_303_b];
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &all);

    // 1. Raw spoofed targeted CC (even claiming sender == HOST_PEER_ID) without grant is dropped.
    let spoofed_cc = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: HOST_PEER_ID,
        message: WireMessage::MidiCC(MidiCC {
            target: TargetPeer::Peer(g_303_a),
            channel: 0,
            cc: 74,
            value: 111,
            is_14bit: false,
        }),
    })
    .expect("encode spoofed targeted CC");
    net.inject_raw_guest_packet(g_ctrl, ChannelKind::Realtime, spoofed_cc);
    net.advance_us(100_000, 20_000);

    assert!(has_error(
        &net.drain_guest_events(g_ctrl),
        ErrorCode::PermissionDenied
    ));
    assert!(!has_any_midi(&net.drain_guest_events(g_303_a)));

    // 2. Spoofed Response { accepted: true } without pending request is rejected.
    let unsolicited_accept = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g_ctrl,
        message: WireMessage::ParamControl(ParamControl {
            target: TargetPeer::Peer(g_ctrl),
            action: ParamControlKind::Response { accepted: true },
        }),
    })
    .expect("encode unsolicited accept");
    net.inject_raw_guest_packet(g_303_a, ChannelKind::Reliable, unsolicited_accept);
    net.advance_us(100_000, 20_000);

    assert!(has_error(
        &net.drain_guest_events(g_303_a),
        ErrorCode::PermissionDenied
    ));
    assert!(net.host().param_control_grants().is_empty());

    // 3. Requester sends Request, then tries to self-accept AND third-party g_303_b tries to accept.
    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Peer(g_303_a),
        },
    );
    net.advance_us(100_000, 20_000);
    assert!(net.drain_guest_events(g_303_a).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRequested { requester } if *requester == g_ctrl
    )));

    net.guest_command(
        g_ctrl,
        LocalCommand::RespondParamControl {
            requester: g_303_a,
            accepted: true,
        },
    );
    net.guest_command(
        g_303_b,
        LocalCommand::RespondParamControl {
            requester: g_ctrl,
            accepted: true,
        },
    );
    net.advance_us(100_000, 20_000);

    assert!(has_error(
        &net.drain_guest_events(g_ctrl),
        ErrorCode::PermissionDenied
    ));
    assert!(has_error(
        &net.drain_guest_events(g_303_b),
        ErrorCode::PermissionDenied
    ));
    assert!(net.host().param_control_grants().is_empty());
    assert!(
        net.host()
            .pending_param_requests()
            .contains(&(g_ctrl, g_303_a))
    );

    // 4. Third party cannot revoke another pair's grant.
    net.guest_command(
        g_303_a,
        LocalCommand::RespondParamControl {
            requester: g_ctrl,
            accepted: true,
        },
    );
    net.advance_us(100_000, 20_000);
    drain_all(&mut net, &all);
    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_ctrl, g_303_a))
    );

    net.guest_command(
        g_303_b,
        LocalCommand::RevokeParamControl { peer_id: g_303_a },
    );
    net.advance_us(100_000, 20_000);
    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_ctrl, g_303_a))
    );

    // 5. Self-targeting via raw wire packet is rejected.
    let self_cc = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g_ctrl,
        message: WireMessage::MidiCC(MidiCC {
            target: TargetPeer::Peer(g_ctrl),
            channel: 0,
            cc: 74,
            value: 64,
            is_14bit: false,
        }),
    })
    .expect("encode self CC");
    net.inject_raw_guest_packet(g_ctrl, ChannelKind::Realtime, self_cc);
    net.advance_us(100_000, 20_000);
    assert!(has_error(
        &net.drain_guest_events(g_ctrl),
        ErrorCode::PermissionDenied
    ));
}

#[test]
fn host_without_grant_cannot_send_targeted_cc_to_guest() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("HostCtrl", "controller")),
        1_000_000,
        33,
    )
    .expect("create sim");

    let g_303 = net.connect_guest(
        GuestConfig::new(peer_cfg("Synth303", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &[g_303]);

    // Host self-targeting via Host and Peer(HOST_PEER_ID) must both fail.
    send_cc(&mut net, HOST_PEER_ID, TargetPeer::Host, 74, 50);
    send_cc(
        &mut net,
        HOST_PEER_ID,
        TargetPeer::Peer(HOST_PEER_ID),
        74,
        51,
    );
    // Host targeting Guest without grant must fail.
    send_cc(&mut net, HOST_PEER_ID, TargetPeer::Peer(g_303), 74, 52);
    net.advance_us(100_000, 20_000);

    let host_errors = net
        .drain_host_events()
        .into_iter()
        .filter(|e| matches!(e, AppEvent::ProtocolError { error, .. } if error.code == ErrorCode::PermissionDenied))
        .count();
    assert_eq!(host_errors, 3);
    assert!(!has_any_midi(&net.drain_guest_events(g_303)));

    // Once Host requests and Guest explicitly accepts, targeted CC works with is_targeted == true.
    net.host_command(LocalCommand::RequestParamControl {
        target: TargetPeer::Peer(g_303),
    });
    net.advance_us(100_000, 20_000);
    assert!(net.drain_guest_events(g_303).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRequested { requester } if *requester == HOST_PEER_ID
    )));

    net.guest_command(
        g_303,
        LocalCommand::RespondParamControl {
            requester: HOST_PEER_ID,
            accepted: true,
        },
    );
    net.advance_us(100_000, 20_000);
    assert!(net.drain_host_events().iter().any(|e| matches!(
        e,
        AppEvent::ParamControlResponded {
            requester,
            target,
            accepted: true,
        } if *requester == HOST_PEER_ID && *target == g_303
    )));
    assert!(net.drain_guest_events(g_303).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlResponded {
            requester,
            target,
            accepted: true,
        } if *requester == HOST_PEER_ID && *target == g_303
    )));

    send_cc(&mut net, HOST_PEER_ID, TargetPeer::Peer(g_303), 74, 99);
    net.advance_us(100_000, 20_000);
    assert!(has_cc(
        &net.drain_guest_events(g_303),
        HOST_PEER_ID,
        74,
        99,
        true
    ));
}

#[test]
fn broadcast_telemetry_remains_open_without_grant_with_verified_sender() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        1_000_000,
        44,
    )
    .expect("create sim");

    let g_909 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest909", "jam909")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_vis = net.connect_guest(
        GuestConfig::new(peer_cfg("Visualizer", "visualizer")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_ctrl = net.connect_guest(
        GuestConfig::new(peer_cfg("Ctrl", "controller")),
        0,
        LinkProfile::fixed(3_000),
    );
    let all = [g_909, g_vis, g_ctrl];
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &all);

    // Raw spoof claiming HOST_PEER_ID on Broadcast delivers with verified sender == g_909 and is_targeted == false.
    let spoof_broadcast = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: HOST_PEER_ID,
        message: WireMessage::MidiCC(MidiCC {
            target: TargetPeer::Broadcast,
            channel: 0,
            cc: 71,
            value: 63,
            is_14bit: false,
        }),
    })
    .expect("encode broadcast CC");
    net.inject_raw_guest_packet(g_909, ChannelKind::Realtime, spoof_broadcast);
    net.advance_us(100_000, 20_000);

    assert!(has_cc(&net.drain_host_events(), g_909, 71, 63, false));
    assert!(has_cc(&net.drain_guest_events(g_vis), g_909, 71, 63, false));
    assert!(has_cc(
        &net.drain_guest_events(g_ctrl),
        g_909,
        71,
        63,
        false
    ));
    assert!(!has_any_midi(&net.drain_guest_events(g_909)));

    // Grant controller -> Host, then revoke CAN_SEND_CC from controller -> both broadcast and targeted CC blocked.
    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Host,
        },
    );
    net.advance_us(100_000, 20_000);
    net.host_command(LocalCommand::RespondParamControl {
        requester: g_ctrl,
        accepted: true,
    });
    net.host_command(LocalCommand::SetPeerPermissions {
        peer_id: g_ctrl,
        permissions: Permissions::CAN_SEND_NOTES,
    });
    net.advance_us(100_000, 20_000);
    drain_all(&mut net, &all);

    let raw_targeted = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g_ctrl,
        message: WireMessage::MidiCC(MidiCC {
            target: TargetPeer::Host,
            channel: 0,
            cc: 74,
            value: 80,
            is_14bit: false,
        }),
    })
    .expect("encode targeted CC without perm");
    net.inject_raw_guest_packet(g_ctrl, ChannelKind::Realtime, raw_targeted);
    net.advance_us(100_000, 20_000);

    assert!(has_error(
        &net.drain_guest_events(g_ctrl),
        ErrorCode::PermissionDenied
    ));
    assert!(!has_any_midi(&net.drain_host_events()));
}

#[test]
fn full_consent_lifecycle_guest_to_guest_controller_and_guest_to_host() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        1_000_000,
        55,
    )
    .expect("create sim");

    let g_ctrl = net.connect_guest(
        GuestConfig::new(peer_cfg("Ctrl", "controller")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_303_a = net.connect_guest(
        GuestConfig::new(peer_cfg("SynthA", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_303_b = net.connect_guest(
        GuestConfig::new(peer_cfg("SynthB", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    let all = [g_ctrl, g_303_a, g_303_b];
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &all);

    // Scenario A: controller -> SynthA, revoked by target (SynthA)
    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Peer(g_303_a),
        },
    );
    net.advance_us(100_000, 20_000);
    assert!(net.drain_guest_events(g_303_a).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRequested { requester } if *requester == g_ctrl
    )));
    net.guest_command(
        g_303_a,
        LocalCommand::RespondParamControl {
            requester: g_ctrl,
            accepted: true,
        },
    );
    net.advance_us(100_000, 20_000);
    drain_all(&mut net, &all);

    send_cc(&mut net, g_ctrl, TargetPeer::Peer(g_303_a), 74, 120);
    net.advance_us(100_000, 20_000);
    assert!(has_cc(
        &net.drain_guest_events(g_303_a),
        g_ctrl,
        74,
        120,
        true
    ));
    assert!(!has_any_midi(&net.drain_host_events()));
    assert!(!has_any_midi(&net.drain_guest_events(g_303_b)));

    net.guest_command(
        g_303_a,
        LocalCommand::RevokeParamControl { peer_id: g_ctrl },
    );
    net.advance_us(100_000, 20_000);
    for peer in [g_ctrl, g_303_a] {
        assert!(net.drain_guest_events(peer).iter().any(|e| matches!(
            e,
            AppEvent::ParamControlRevoked {
                requester,
                target,
            } if *requester == g_ctrl && *target == g_303_a
        )));
    }
    send_cc(&mut net, g_ctrl, TargetPeer::Peer(g_303_a), 74, 121);
    net.advance_us(100_000, 20_000);
    assert!(has_error(
        &net.drain_guest_events(g_ctrl),
        ErrorCode::PermissionDenied
    ));
    assert!(!has_any_midi(&net.drain_guest_events(g_303_a)));

    // Scenario B: SynthA -> SynthB (same app_type), revoked by requester (SynthA)
    net.guest_command(
        g_303_a,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Peer(g_303_b),
        },
    );
    net.advance_us(100_000, 20_000);
    net.guest_command(
        g_303_b,
        LocalCommand::RespondParamControl {
            requester: g_303_a,
            accepted: true,
        },
    );
    net.advance_us(100_000, 20_000);
    drain_all(&mut net, &all);

    send_cc(&mut net, g_303_a, TargetPeer::Peer(g_303_b), 71, 88);
    net.advance_us(100_000, 20_000);
    assert!(has_cc(
        &net.drain_guest_events(g_303_b),
        g_303_a,
        71,
        88,
        true
    ));

    net.guest_command(
        g_303_a,
        LocalCommand::RevokeParamControl { peer_id: g_303_b },
    );
    net.advance_us(100_000, 20_000);
    assert!(net.drain_guest_events(g_303_b).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRevoked {
            requester,
            target,
        } if *requester == g_303_a && *target == g_303_b
    )));
    send_cc(&mut net, g_303_a, TargetPeer::Peer(g_303_b), 71, 89);
    net.advance_us(100_000, 20_000);
    assert!(has_error(
        &net.drain_guest_events(g_303_a),
        ErrorCode::PermissionDenied
    ));

    // Scenario C: SynthA -> Host (same app_type), revoked by Host
    net.guest_command(
        g_303_a,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Host,
        },
    );
    net.advance_us(100_000, 20_000);
    assert!(net.drain_host_events().iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRequested { requester } if *requester == g_303_a
    )));
    net.host_command(LocalCommand::RespondParamControl {
        requester: g_303_a,
        accepted: true,
    });
    net.advance_us(100_000, 20_000);
    drain_all(&mut net, &all);

    send_cc(&mut net, g_303_a, TargetPeer::Host, 74, 42);
    net.advance_us(100_000, 20_000);
    assert!(has_cc(&net.drain_host_events(), g_303_a, 74, 42, true));

    net.host_command(LocalCommand::RevokeParamControl { peer_id: g_303_a });
    net.advance_us(100_000, 20_000);
    assert!(net.drain_guest_events(g_303_a).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRevoked {
            requester,
            target,
        } if *requester == g_303_a && *target == HOST_PEER_ID
    )));
    send_cc(&mut net, g_303_a, TargetPeer::Host, 74, 43);
    net.advance_us(100_000, 20_000);
    assert!(has_error(
        &net.drain_guest_events(g_303_a),
        ErrorCode::PermissionDenied
    ));
    assert!(!has_any_midi(&net.drain_host_events()));
}

#[test]
fn request_decline_keeps_targeted_cc_blocked_and_allows_retry() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        1_000_000,
        66,
    )
    .expect("create sim");

    let g_ctrl = net.connect_guest(
        GuestConfig::new(peer_cfg("Ctrl", "controller")),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &[g_ctrl]);

    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Host,
        },
    );
    net.advance_us(100_000, 20_000);
    net.host_command(LocalCommand::RespondParamControl {
        requester: g_ctrl,
        accepted: false,
    });
    net.advance_us(100_000, 20_000);

    assert!(net.drain_guest_events(g_ctrl).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlResponded {
            requester,
            target,
            accepted: false,
        } if *requester == g_ctrl && *target == HOST_PEER_ID
    )));
    assert!(net.host().pending_param_requests().is_empty());
    assert!(net.host().param_control_grants().is_empty());

    send_cc(&mut net, g_ctrl, TargetPeer::Host, 74, 70);
    net.advance_us(100_000, 20_000);
    assert!(has_error(
        &net.drain_guest_events(g_ctrl),
        ErrorCode::PermissionDenied
    ));
    assert!(!has_any_midi(&net.drain_host_events()));

    // Retry and accept.
    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Host,
        },
    );
    net.advance_us(100_000, 20_000);
    net.host_command(LocalCommand::RespondParamControl {
        requester: g_ctrl,
        accepted: true,
    });
    net.advance_us(100_000, 20_000);
    drain_all(&mut net, &[g_ctrl]);

    send_cc(&mut net, g_ctrl, TargetPeer::Host, 74, 71);
    net.advance_us(100_000, 20_000);
    assert!(has_cc(&net.drain_host_events(), g_ctrl, 74, 71, true));
}

#[test]
fn disconnect_and_timeout_auto_revoke_and_clear_guest_state() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host909", "jam909")),
        1_000_000,
        77,
    )
    .expect("create sim");

    let g_ctrl = net.connect_guest(
        GuestConfig::new(peer_cfg("Ctrl", "controller")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_303_a = net.connect_guest(
        GuestConfig::new(peer_cfg("SynthA", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_303_b = net.connect_guest(
        GuestConfig::new(peer_cfg("SynthB", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    let all = [g_ctrl, g_303_a, g_303_b];
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &all);

    // Grant (g_ctrl -> g_303_a) and (g_ctrl -> g_303_b), plus pending (g_303_b -> g_303_a).
    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Peer(g_303_a),
        },
    );
    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Peer(g_303_b),
        },
    );
    net.guest_command(
        g_303_b,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Peer(g_303_a),
        },
    );
    net.advance_us(100_000, 20_000);
    net.guest_command(
        g_303_a,
        LocalCommand::RespondParamControl {
            requester: g_ctrl,
            accepted: true,
        },
    );
    net.guest_command(
        g_303_b,
        LocalCommand::RespondParamControl {
            requester: g_ctrl,
            accepted: true,
        },
    );
    net.advance_us(100_000, 20_000);
    drain_all(&mut net, &all);

    // 1. Target g_303_a disconnects via Goodbye -> g_ctrl and g_303_b notified; g_303_a local state cleared.
    net.guest_command(g_303_a, LocalCommand::Disconnect);
    net.advance_us(100_000, 20_000);

    assert!(
        net.guest(g_303_a)
            .expect("g_303_a")
            .param_control_grants()
            .is_empty()
    );
    assert!(
        net.guest(g_303_a)
            .expect("g_303_a")
            .pending_param_requests()
            .is_empty()
    );
    assert!(net.drain_guest_events(g_ctrl).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRevoked {
            requester,
            target,
        } if *requester == g_ctrl && *target == g_303_a
    )));
    assert!(net.drain_guest_events(g_303_b).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRevoked {
            requester,
            target,
        } if *requester == g_303_b && *target == g_303_a
    )));
    assert!(
        !net.host()
            .param_control_grants()
            .contains(&(g_ctrl, g_303_a))
    );
    assert!(
        !net.host()
            .pending_param_requests()
            .contains(&(g_303_b, g_303_a))
    );

    // 2. Requester g_ctrl is partitioned and times out after 5s -> g_303_b notified and both sides cleared.
    net.partition_guest(g_ctrl, true);
    net.advance_us(LIVENESS_TIMEOUT_US + 500_000, 100_000);

    assert_eq!(
        net.guest(g_ctrl).expect("g_ctrl").phase(),
        GuestPhase::Disconnected
    );
    assert!(
        net.guest(g_ctrl)
            .expect("g_ctrl")
            .param_control_grants()
            .is_empty()
    );
    assert!(net.drain_guest_events(g_303_b).iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRevoked {
            requester,
            target,
        } if *requester == g_ctrl && *target == g_303_b
    )));
    assert!(net.host().param_control_grants().is_empty());
    assert!(
        net.guest(g_303_b)
            .expect("g_303_b")
            .param_control_grants()
            .is_empty()
    );
}

#[test]
fn broadcast_param_control_and_wrong_channel_are_rejected() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        1_000_000,
        88,
    )
    .expect("create sim");

    let g_ctrl = net.connect_guest(
        GuestConfig::new(peer_cfg("Ctrl", "controller")),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &[g_ctrl]);

    let raw_broadcast = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g_ctrl,
        message: WireMessage::ParamControl(ParamControl {
            target: TargetPeer::Broadcast,
            action: ParamControlKind::Request,
        }),
    })
    .expect("encode broadcast param control");
    net.inject_raw_guest_packet(g_ctrl, ChannelKind::Reliable, raw_broadcast);

    let wrong_channel = encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender: g_ctrl,
        message: WireMessage::ParamControl(ParamControl {
            target: TargetPeer::Host,
            action: ParamControlKind::Request,
        }),
    })
    .expect("encode wrong channel param control");
    net.inject_raw_guest_packet(g_ctrl, ChannelKind::Realtime, wrong_channel);

    net.advance_us(100_000, 20_000);
    let events = net.drain_guest_events(g_ctrl);
    assert!(has_error(&events, ErrorCode::PermissionDenied));
    assert!(has_error(&events, ErrorCode::MalformedPacket));
    assert!(net.host().pending_param_requests().is_empty());
}

#[test]
fn app_type_switch_auto_revokes_grants_while_rename_preserves_them() {
    let mut net = SimNetwork::new(
        HostConfig::new(peer_cfg("Host303", "jam303")),
        1_000_000,
        99,
    )
    .expect("create sim");

    let g_303 = net.connect_guest(
        GuestConfig::new(peer_cfg("Guest303", "jam303")),
        0,
        LinkProfile::fixed(3_000),
    );
    let g_ctrl = net.connect_guest(
        GuestConfig::new(peer_cfg("Ctrl", "controller")),
        0,
        LinkProfile::fixed(3_000),
    );
    net.advance_us(300_000, 50_000);
    drain_all(&mut net, &[g_303, g_ctrl]);

    // Grant g_303 -> Host (same app type) and g_ctrl -> Host (controller), plus pending Host -> g_303.
    net.guest_command(
        g_303,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Host,
        },
    );
    net.guest_command(
        g_ctrl,
        LocalCommand::RequestParamControl {
            target: TargetPeer::Host,
        },
    );
    net.host_command(LocalCommand::RequestParamControl {
        target: TargetPeer::Peer(g_303),
    });
    net.advance_us(200_000, 50_000);

    net.host_command(LocalCommand::RespondParamControl {
        requester: g_303,
        accepted: true,
    });
    net.host_command(LocalCommand::RespondParamControl {
        requester: g_ctrl,
        accepted: true,
    });
    net.advance_us(200_000, 50_000);
    drain_all(&mut net, &[g_303, g_ctrl]);

    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_303, HOST_PEER_ID))
    );
    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_ctrl, HOST_PEER_ID))
    );
    assert!(
        net.host()
            .pending_param_requests()
            .contains(&(HOST_PEER_ID, g_303))
    );

    // 1. Renaming display_name ONLY preserves all grants and pending requests.
    net.guest_command(
        g_303,
        LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "Guest303Renamed".to_string(),
            app_type: "jam303".to_string(),
            supported_cc: Vec::new(),
            pattern_schema: None,
        }),
    );
    net.advance_us(200_000, 50_000);
    drain_all(&mut net, &[g_303, g_ctrl]);

    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_303, HOST_PEER_ID))
    );
    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_ctrl, HOST_PEER_ID))
    );
    assert!(
        net.host()
            .pending_param_requests()
            .contains(&(HOST_PEER_ID, g_303))
    );

    // Targeted CC from g_303 -> Host still works after rename.
    send_cc(&mut net, g_303, TargetPeer::Host, 74, 88);
    net.advance_us(100_000, 20_000);
    assert!(has_cc(&net.drain_host_events(), g_303, 74, 88, true));

    // 2. Switching g_303 -> jam909 revokes (g_303 -> Host) and pending (Host -> g_303),
    //    while keeping (g_ctrl -> Host) active because controller stays eligible.
    net.guest_command(
        g_303,
        LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "Guest909".to_string(),
            app_type: "jam909".to_string(),
            supported_cc: Vec::new(),
            pattern_schema: None,
        }),
    );
    net.advance_us(200_000, 50_000);
    let host_ev = net.drain_host_events();
    let g303_ev = net.drain_guest_events(g_303);

    assert!(
        !net.host()
            .param_control_grants()
            .contains(&(g_303, HOST_PEER_ID))
    );
    assert!(
        !net.host()
            .pending_param_requests()
            .contains(&(HOST_PEER_ID, g_303))
    );
    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_ctrl, HOST_PEER_ID))
    );
    assert!(host_ev.iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRevoked {
            requester,
            target: HOST_PEER_ID,
        } if *requester == g_303
    )));
    assert!(g303_ev.iter().any(|e| matches!(
        e,
        AppEvent::ParamControlRevoked {
            requester,
            target: HOST_PEER_ID,
        } if *requester == g_303
    )));

    // Further targeted CC from g_303 -> Host is blocked with PermissionDenied.
    send_cc(&mut net, g_303, TargetPeer::Host, 74, 42);
    net.advance_us(100_000, 20_000);
    assert!(!has_any_midi(&net.drain_host_events()));
    assert!(has_error(
        &net.drain_guest_events(g_303),
        ErrorCode::PermissionDenied
    ));

    // 3. Host switching jam303 -> jam909 keeps (g_ctrl -> Host), then g_ctrl switching to visualizer revokes it.
    net.host_command(LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
        display_name: "Host909".to_string(),
        app_type: "jam909".to_string(),
        supported_cc: Vec::new(),
        pattern_schema: None,
    }));
    net.advance_us(200_000, 50_000);
    assert!(
        net.host()
            .param_control_grants()
            .contains(&(g_ctrl, HOST_PEER_ID))
    );

    net.guest_command(
        g_ctrl,
        LocalCommand::UpdatePeerProfile(PeerProfileUpdate {
            display_name: "VizNow".to_string(),
            app_type: "visualizer".to_string(),
            supported_cc: Vec::new(),
            pattern_schema: None,
        }),
    );
    net.advance_us(200_000, 50_000);
    assert!(net.host().param_control_grants().is_empty());
    assert!(
        net.guest(g_ctrl)
            .expect("g_ctrl")
            .param_control_grants()
            .is_empty()
    );
}
