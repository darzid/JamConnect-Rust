//! Regression tests for the WebRTC DataChannel handshake ordering.
//!
//! `jam-realtime` and `jam-reliable` are independent SCTP streams (W3C WebRTC §6.2):
//! `ordered: true` only orders messages *within one channel*, and each channel opens
//! on its own schedule. In a browser a Guest's `PeerHello` can therefore reach the
//! Host before the Host's own `PeerConnected` fires, and a `SyncPing` can overtake
//! `PeerHello`. The simulator never produced this ordering, which is why the Host
//! silently dropped the hello and then rejected every clock ping with
//! "PeerHello required before session messages".
//!
//! These tests drive `HostCore`/`GuestCore` directly with the hostile ordering.

use jamconnector_core::{
    AppEvent, ChannelKind, CoreInput, CoreOutput, GuestConfig, GuestCore, GuestPhase, HOST_PEER_ID,
    HostConfig, HostCore, PROTOCOL_VERSION, PeerConfig, Permissions, WireEnvelope, WireMessage,
    decode_envelope, encode_envelope,
};

const PEER: u32 = 1;

fn peer_cfg(name: &str, app_type: &str) -> PeerConfig {
    PeerConfig::new(name, app_type, "1.0.0")
}

fn host() -> HostCore {
    HostCore::new(HostConfig::new(peer_cfg("Host", "jam303")), 1_000_000).expect("host")
}

fn guest() -> GuestCore {
    GuestCore::new(GuestConfig::new(peer_cfg("Guest", "jam909")))
}

fn encode(message: WireMessage, sender: u32) -> Vec<u8> {
    encode_envelope(&WireEnvelope {
        version: PROTOCOL_VERSION,
        sender,
        message,
    })
    .expect("encode")
}

/// Deliver a packet to the Host and return the decoded outgoing messages.
fn host_receives(
    host: &mut HostCore,
    channel: ChannelKind,
    bytes: Vec<u8>,
    now_us: u64,
) -> Vec<WireMessage> {
    host.handle_input(CoreInput::PacketReceived {
        peer_id: PEER,
        channel,
        now_us,
        bytes,
    })
    .into_iter()
    .filter_map(|out| match out {
        CoreOutput::SendPacket {
            peer_id,
            channel,
            bytes,
        } => {
            assert_eq!(peer_id, PEER, "host replied to the wrong peer");
            let envelope = decode_envelope(&bytes).expect("decode host reply");
            assert_eq!(
                jamconnector_core::expected_channel(&envelope.message),
                channel,
                "reply sent on the wrong DataChannel"
            );
            Some(envelope.message)
        }
        CoreOutput::AppEvent(AppEvent::ProtocolError { error, .. }) => {
            panic!("unexpected ProtocolError from host: {:?}", error.code)
        }
        _ => None,
    })
    .collect()
}

/// Deliver a packet to the Guest and return the decoded outgoing messages.
fn guest_receives(
    guest: &mut GuestCore,
    channel: ChannelKind,
    bytes: Vec<u8>,
    now_us: u64,
) -> Vec<WireMessage> {
    guest
        .handle_input(CoreInput::PacketReceived {
            peer_id: HOST_PEER_ID,
            channel,
            now_us,
            bytes,
        })
        .into_iter()
        .filter_map(|out| match out {
            CoreOutput::SendPacket { bytes, .. } => {
                Some(decode_envelope(&bytes).expect("decode guest reply").message)
            }
            _ => None,
        })
        .collect()
}

#[test]
fn host_accepts_peer_hello_before_peer_connected() {
    let mut host = host();

    // Browser ordering: jam-reliable delivers PeerHello before the host's own
    // jam-realtime channel has opened, so `PeerConnected` has not fired yet.
    let hello = encode(
        WireMessage::PeerHello(jamconnector_core::PeerHello {
            display_name: "Guest".into(),
            app_type: "jam909".into(),
            app_version: "1.0.0".into(),
            supported_cc: vec![],
            pattern_schema: None,
        }),
        PEER,
    );
    let replies = host_receives(&mut host, ChannelKind::Reliable, hello, 1_010_000);

    assert!(
        replies.iter().any(|m| matches!(m, WireMessage::Welcome(_))),
        "host must complete the handshake even when PeerHello arrives before PeerConnected"
    );
    assert_eq!(host.roster().len(), 2, "guest must be authenticated");

    // The late PeerConnected must not reset the authenticated session.
    let late = host.handle_input(CoreInput::PeerConnected {
        peer_id: PEER,
        now_us: 1_020_000,
    });
    assert!(
        !late
            .iter()
            .any(|o| matches!(o, CoreOutput::AppEvent(AppEvent::ProtocolError { .. }))),
        "late PeerConnected must be harmless"
    );
    assert_eq!(host.roster().len(), 2, "session must stay authenticated");
}

#[test]
fn guest_defers_sync_ping_until_welcome() {
    let mut guest = guest();

    // PeerConnected fires as soon as both local channels open.
    let outputs = guest.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 2_000_000,
    });
    let sent: Vec<WireMessage> = outputs
        .iter()
        .filter_map(|out| match out {
            CoreOutput::SendPacket { bytes, .. } => {
                Some(decode_envelope(bytes).expect("decode").message)
            }
            _ => None,
        })
        .collect();

    assert!(
        sent.iter().any(|m| matches!(m, WireMessage::PeerHello(_))),
        "guest must send PeerHello on connect"
    );
    assert!(
        !sent.iter().any(|m| matches!(m, WireMessage::SyncPing(_))),
        "guest must not send SyncPing before the Host has authenticated it"
    );
    assert_eq!(guest.phase(), GuestPhase::Handshaking);

    // Ticks while handshaking must not emit pings either.
    let tick = guest.handle_input(CoreInput::Tick { now_us: 2_250_000 });
    assert!(
        !tick.iter().any(|out| matches!(
            out,
            CoreOutput::SendPacket { bytes, .. }
                if matches!(
                    decode_envelope(bytes).expect("decode").message,
                    WireMessage::SyncPing(_)
                )
        )),
        "no SyncPing may leave the guest while handshaking"
    );

    // Welcome completes the handshake and immediately starts clock acquisition.
    let welcome = encode(
        WireMessage::Welcome(jamconnector_core::Welcome {
            assigned_peer_id: PEER,
            permissions: Permissions::DEFAULT_GUEST,
            transport: jamconnector_core::initial_transport_state(120.0, 4, 2_000_000).expect("t"),
            host_time_us: 2_000_000,
            roster: vec![],
        }),
        HOST_PEER_ID,
    );
    let replies = guest_receives(&mut guest, ChannelKind::Reliable, welcome, 2_010_000);
    assert_eq!(guest.phase(), GuestPhase::Connected);
    assert!(
        replies
            .iter()
            .any(|m| matches!(m, WireMessage::SyncPing(_))),
        "guest must begin clock acquisition right after Welcome"
    );
}

#[test]
fn full_handshake_under_browser_ordering_reaches_clock_sync() {
    let mut host = host();
    let mut guest = guest();

    // 1. Guest channels open first; PeerHello goes out on jam-reliable.
    let guest_outputs = guest.handle_input(CoreInput::PeerConnected {
        peer_id: HOST_PEER_ID,
        now_us: 3_000_000,
    });
    let hello = guest_outputs
        .into_iter()
        .find_map(|out| match out {
            CoreOutput::SendPacket { bytes, .. } => Some(bytes),
            _ => None,
        })
        .expect("guest sends PeerHello");
    assert!(matches!(
        decode_envelope(&hello).unwrap().message,
        WireMessage::PeerHello(_)
    ));

    // 2. Host receives the hello BEFORE its own PeerConnected (the original bug).
    let replies = host_receives(&mut host, ChannelKind::Reliable, hello, 3_010_000);
    let welcome = replies
        .into_iter()
        .find(|m| matches!(m, WireMessage::Welcome(_)))
        .expect("host answers with Welcome");
    let welcome_bytes = encode(welcome, HOST_PEER_ID);

    // 3. Host's channels open late — must not disturb the session.
    let _ = host.handle_input(CoreInput::PeerConnected {
        peer_id: PEER,
        now_us: 3_020_000,
    });

    // 4. Guest applies Welcome and starts pinging.
    let ping = guest_receives(&mut guest, ChannelKind::Reliable, welcome_bytes, 3_030_000)
        .into_iter()
        .find(|m| matches!(m, WireMessage::SyncPing(_)))
        .expect("guest pings after Welcome");
    assert_eq!(guest.phase(), GuestPhase::Connected);

    // 5. The Host must answer with SyncPong — not a ProtocolError.
    let pong = host_receives(
        &mut host,
        ChannelKind::Realtime,
        encode(ping, PEER),
        3_040_000,
    );
    assert!(
        pong.iter().any(|m| matches!(m, WireMessage::SyncPong(_))),
        "clock sync must proceed after a browser-ordered handshake"
    );
}

#[test]
fn sync_ping_before_peer_hello_is_still_rejected() {
    // The Host must keep rejecting genuine pre-handshake session traffic.
    let mut host = host();
    let ping = encode(
        WireMessage::SyncPing(jamconnector_core::SyncPing {
            seq: 1,
            t_client_send_us: 0,
            last_rtt_us: 0,
        }),
        PEER,
    );
    let outputs = host.handle_input(CoreInput::PacketReceived {
        peer_id: PEER,
        channel: ChannelKind::Realtime,
        now_us: 4_000_000,
        bytes: ping,
    });
    let errors: Vec<_> = outputs
        .into_iter()
        .filter_map(|out| match out {
            CoreOutput::SendPacket { bytes, .. } => {
                Some(decode_envelope(&bytes).expect("decode").message)
            }
            _ => None,
        })
        .filter(|m| matches!(m, WireMessage::ProtocolError(_)))
        .collect();
    assert_eq!(errors.len(), 1, "Host must still report the protocol error");
}
