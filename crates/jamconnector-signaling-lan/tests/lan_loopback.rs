use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::Duration;

use jamconnector_core::{
    PROTOCOL_VERSION, ServerlessQrSignaling, SignalingProvider, sdp_to_compact,
};
use jamconnector_signaling_lan::{
    HostBeacon, LAN_PROTOCOL_VERSION, LanAnswerPayload, LanGuestConfig, LanGuestDiscoverer,
    LanHostAdvertiser, LanHostConfig, LanInvitePayload, LanMessage, LanSignalingError,
    LanSignalingProvider, MAX_LABEL_BYTES, MAX_LAN_PACKET_BYTES, decode_lan_message,
    encode_lan_message, now_unix_ms,
};

const SAMPLE_OFFER_SDP: &str = "\
v=0\r\n\
o=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:host4\r\n\
a=ice-pwd:superSecretIcePassword123456\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n\
a=mid:0\r\n\
a=sctp-port:5000\r\n\
a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host\r\n\
a=end-of-candidates\r\n";

const SAMPLE_ANSWER_SDP: &str = "\
v=0\r\n\
o=- 123456 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:gst99\r\n\
a=ice-pwd:anotherStrongIcePassword987654\r\n\
a=fingerprint:SHA-256 01:02:03:04:05:06:07:08:09:0a:0b:0c:0d:0e:0f:10:11:12:13:14:15:16:17:18:19:1a:1b:1c:1d:1e:1f:20\r\n\
a=setup:active\r\n\
a=mid:0\r\n\
a=sctp-port:5000\r\n\
a=candidate:1 1 udp 2122260223 192.168.1.88 55111 typ host\r\n";

fn assert_is_signaling_provider<P>()
where
    P: SignalingProvider<
            Error = LanSignalingError,
            InvitePayload = LanInvitePayload,
            AnswerPayload = LanAnswerPayload,
        >,
{
}

#[test]
fn protocol_round_trip_and_size_bounds() {
    assert_is_signaling_provider::<LanSignalingProvider>();

    let compact_offer = ServerlessQrSignaling
        .encode_invite(SAMPLE_OFFER_SDP)
        .expect("compact offer");
    let compact_answer = ServerlessQrSignaling
        .encode_answer(SAMPLE_ANSWER_SDP)
        .expect("compact answer");

    let messages = vec![
        LanMessage::Beacon(HostBeacon {
            lan_version: LAN_PROTOCOL_VERSION,
            protocol_version: PROTOCOL_VERSION,
            session_id: 42,
            session_name: "Jam Session 2026-12-26 06:00".to_string(),
            host_name: "Pete".to_string(),
            app_kind: "jam303".to_string(),
            signal_port: 47471,
            peer_count: 2,
            timestamp_ms: now_unix_ms(),
        }),
        LanMessage::OfferRequest {
            request_id: 7,
            guest_name: "Sam".to_string(),
        },
        LanMessage::OfferResponse {
            request_id: 7,
            session_id: 42,
            compact_offer,
        },
        LanMessage::AnswerSubmit {
            request_id: 7,
            session_id: 42,
            guest_name: "Sam".to_string(),
            compact_answer,
        },
        LanMessage::AnswerAck {
            request_id: 7,
            accepted: true,
            reason: None,
        },
    ];

    for msg in messages {
        let encoded = encode_lan_message(&msg).expect("encode");
        assert!(
            encoded.len() <= MAX_LAN_PACKET_BYTES,
            "packet length {} exceeds MTU limit {}",
            encoded.len(),
            MAX_LAN_PACKET_BYTES
        );
        let decoded = decode_lan_message(&encoded).expect("decode");
        assert_eq!(decoded, msg);
    }
}

#[test]
fn protocol_rejects_malformed_oversized_and_incompatible_packets() {
    assert!(matches!(
        decode_lan_message(b"NOPE123"),
        Err(LanSignalingError::Decode(_))
    ));

    let oversized = vec![0u8; MAX_LAN_PACKET_BYTES + 1];
    assert!(matches!(
        decode_lan_message(&oversized),
        Err(LanSignalingError::PacketTooLarge { .. })
    ));

    let bad_lan_ver = LanMessage::Beacon(HostBeacon {
        lan_version: LAN_PROTOCOL_VERSION + 1,
        protocol_version: PROTOCOL_VERSION,
        session_id: 1,
        session_name: "S".to_string(),
        host_name: "H".to_string(),
        app_kind: "jam303".to_string(),
        signal_port: 12345,
        peer_count: 0,
        timestamp_ms: 0,
    });
    assert!(matches!(
        encode_lan_message(&bad_lan_ver),
        Err(LanSignalingError::VersionMismatch { .. })
    ));

    let bad_proto_ver = LanMessage::Beacon(HostBeacon {
        lan_version: LAN_PROTOCOL_VERSION,
        protocol_version: PROTOCOL_VERSION + 99,
        session_id: 1,
        session_name: "S".to_string(),
        host_name: "H".to_string(),
        app_kind: "jam303".to_string(),
        signal_port: 12345,
        peer_count: 0,
        timestamp_ms: 0,
    });
    assert!(matches!(
        encode_lan_message(&bad_proto_ver),
        Err(LanSignalingError::VersionMismatch { .. })
    ));

    let zero_port = LanMessage::Beacon(HostBeacon {
        lan_version: LAN_PROTOCOL_VERSION,
        protocol_version: PROTOCOL_VERSION,
        session_id: 1,
        session_name: "S".to_string(),
        host_name: "H".to_string(),
        app_kind: "jam303".to_string(),
        signal_port: 0,
        peer_count: 0,
        timestamp_ms: 0,
    });
    assert!(matches!(
        encode_lan_message(&zero_port),
        Err(LanSignalingError::InvalidMessage(_))
    ));

    let wrong_prefix = LanMessage::OfferResponse {
        request_id: 1,
        session_id: 1,
        compact_offer: "JA1:WRONG".to_string(),
    };
    assert!(matches!(
        encode_lan_message(&wrong_prefix),
        Err(LanSignalingError::InvalidMessage(_))
    ));

    let long_name = LanMessage::OfferRequest {
        request_id: 1,
        guest_name: "x".repeat(MAX_LABEL_BYTES + 1),
    };
    assert!(matches!(
        encode_lan_message(&long_name),
        Err(LanSignalingError::InvalidMessage(_))
    ));
}

#[test]
fn loopback_discovery_and_one_click_offer_answer_exchange() {
    let guest_config = LanGuestConfig::default()
        .with_discovery_bind_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .with_multicast_group(None);
    let mut guest_discoverer = LanGuestDiscoverer::bind(guest_config).expect("bind guest");
    let guest_disc_addr = guest_discoverer.discovery_addr().expect("guest disc addr");

    let host_config =
        LanHostConfig::new(9901, "Jam Session 2026-12-26 06:00", "HostPete", "jam909")
            .with_signal_bind_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .with_beacon_targets(vec![guest_disc_addr])
            .with_beacon_interval(Duration::from_millis(40));

    let mut host = LanHostAdvertiser::bind(host_config).expect("bind host");
    host.set_peer_count(1);
    host.start().expect("start host advertiser");

    let host_arc = Arc::new(host);
    let host_provider = LanSignalingProvider::for_host(Arc::clone(&host_arc));
    let invite = host_provider
        .encode_invite(SAMPLE_OFFER_SDP)
        .expect("stage host invite");
    assert!(invite.compact_offer.starts_with("JC1:"));

    // Discover the Host over UDP.
    let found = guest_discoverer
        .discover(Duration::from_millis(250))
        .expect("discover hosts");
    assert_eq!(found.len(), 1);
    let target = &found[0];
    assert_eq!(target.session_id, 9901);
    assert_eq!(target.session_name, "Jam Session 2026-12-26 06:00");
    assert_eq!(target.host_name, "HostPete");
    assert_eq!(target.app_kind, "jam909");
    assert_eq!(target.peer_count, 1);
    assert_eq!(target.signal_addr, host_arc.signal_addr());

    // One-click invite fetch.
    let fetched_invite = LanSignalingProvider::fetch_invite(
        &guest_discoverer,
        target,
        "GuestSam",
        Duration::from_millis(500),
    )
    .expect("fetch invite");
    let decoded_offer_sdp = host_provider
        .decode_invite(&fetched_invite)
        .expect("decode offer SDP");
    let orig_offer = sdp_to_compact(SAMPLE_OFFER_SDP).expect("orig offer compact");
    let round_offer = sdp_to_compact(&decoded_offer_sdp).expect("round offer compact");
    assert_eq!(round_offer, orig_offer);

    // Guest sends Answer through SignalingProvider::encode_answer.
    let guest_discoverer_arc = Arc::new(guest_discoverer);
    let guest_provider = LanSignalingProvider::for_guest(
        guest_discoverer_arc,
        target.clone(),
        fetched_invite.request_id,
        "GuestSam",
        Duration::from_millis(500),
    );
    let sent_answer = guest_provider
        .encode_answer(SAMPLE_ANSWER_SDP)
        .expect("send guest answer");
    assert!(sent_answer.compact_answer.starts_with("JA1:"));

    // Host receives queued Answer via wait_for_answer and decodes via SignalingProvider::decode_answer.
    let received_payload = host_provider
        .wait_for_answer(Duration::from_millis(500))
        .expect("host wait_for_answer");
    assert_eq!(received_payload.session_id, 9901);
    assert_eq!(received_payload.request_id, fetched_invite.request_id);
    assert_eq!(received_payload.guest_name, "GuestSam");

    let decoded_answer_sdp = host_provider
        .decode_answer(&received_payload)
        .expect("decode answer SDP");
    let orig_answer = sdp_to_compact(SAMPLE_ANSWER_SDP).expect("orig answer compact");
    let round_answer = sdp_to_compact(&decoded_answer_sdp).expect("round answer compact");
    assert_eq!(round_answer, orig_answer);

    // Wrong role guards.
    assert!(matches!(
        host_provider.encode_answer(SAMPLE_ANSWER_SDP),
        Err(LanSignalingError::InvalidState(_))
    ));
    assert!(matches!(
        guest_provider.encode_invite(SAMPLE_OFFER_SDP),
        Err(LanSignalingError::InvalidState(_))
    ));
    assert!(matches!(
        guest_provider.wait_for_answer(Duration::from_millis(10)),
        Err(LanSignalingError::InvalidState(_))
    ));
}

#[test]
fn host_deduplicates_retransmitted_answer_submit() {
    let mut host = LanHostAdvertiser::bind(
        LanHostConfig::new(7777, "Dedup", "Host", "jam303")
            .with_signal_bind_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .with_beacon_targets(vec![]),
    )
    .expect("bind host");
    host.start().expect("start host");

    let compact_answer = ServerlessQrSignaling
        .encode_answer(SAMPLE_ANSWER_SDP)
        .expect("compact answer");
    let submit = encode_lan_message(&LanMessage::AnswerSubmit {
        request_id: 42,
        session_id: 7777,
        guest_name: "GuestDup".to_string(),
        compact_answer,
    })
    .expect("encode submit");

    let sender = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).expect("sender");
    sender
        .set_read_timeout(Some(Duration::from_millis(500)))
        .expect("timeout");

    let mut buf = [0u8; MAX_LAN_PACKET_BYTES];
    for _ in 0..2 {
        sender.send_to(&submit, host.signal_addr()).expect("send");
        let (len, _) = sender.recv_from(&mut buf).expect("recv ack");
        let ack = decode_lan_message(&buf[..len]).expect("decode ack");
        assert!(matches!(
            ack,
            LanMessage::AnswerAck {
                request_id: 42,
                accepted: true,
                reason: None
            }
        ));
    }

    // Only one answer should have been queued.
    let first = host.pop_answer().expect("first answer");
    assert_eq!(first.request_id, 42);
    assert!(host.pop_answer().is_none());
    host.stop();
}

#[test]
fn host_rejects_mismatched_session_id_and_guest_surfaces_rejected() {
    let mut host = LanHostAdvertiser::bind(
        LanHostConfig::new(1111, "Real", "Host", "jam303")
            .with_signal_bind_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .with_beacon_targets(vec![]),
    )
    .expect("bind host");
    host.start().expect("start host");

    let guest = LanGuestDiscoverer::bind(
        LanGuestConfig::default()
            .with_discovery_bind_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .with_multicast_group(None),
    )
    .expect("bind guest");

    let spoofed_host = jamconnector_signaling_lan::DiscoveredHost {
        session_id: 2222, // wrong session_id
        session_name: "Wrong".to_string(),
        host_name: "Host".to_string(),
        app_kind: "jam303".to_string(),
        protocol_version: PROTOCOL_VERSION,
        signal_addr: host.signal_addr(),
        peer_count: 0,
        last_seen_ms: now_unix_ms(),
    };
    let compact_answer = ServerlessQrSignaling
        .encode_answer(SAMPLE_ANSWER_SDP)
        .expect("compact answer");

    let err = guest
        .submit_answer(
            &spoofed_host,
            99,
            "Guest",
            &compact_answer,
            Duration::from_millis(500),
        )
        .expect_err("should be rejected");
    assert!(matches!(err, LanSignalingError::Rejected(_)));
    assert!(host.pop_answer().is_none());
    host.stop();
}

#[test]
fn guest_discovery_enforces_max_hosts_and_ttl_expiry() {
    let mut guest = LanGuestDiscoverer::bind(
        LanGuestConfig::default()
            .with_discovery_bind_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .with_multicast_group(None)
            .with_max_hosts(2)
            .with_host_ttl(Duration::from_millis(100)),
    )
    .expect("bind guest");
    let guest_addr = guest.discovery_addr().expect("guest addr");

    let sender = UdpSocket::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).expect("sender");
    for id in 1..=3u64 {
        let msg = LanMessage::Beacon(HostBeacon {
            lan_version: LAN_PROTOCOL_VERSION,
            protocol_version: PROTOCOL_VERSION,
            session_id: id,
            session_name: format!("Session {id}"),
            host_name: format!("Host {id}"),
            app_kind: "jam303".to_string(),
            signal_port: 40000 + u16::try_from(id).expect("port"),
            peer_count: 0,
            timestamp_ms: now_unix_ms(),
        });
        let encoded = encode_lan_message(&msg).expect("encode beacon");
        sender.send_to(&encoded, guest_addr).expect("send beacon");
    }

    let hosts = guest
        .discover(Duration::from_millis(80))
        .expect("discover capped hosts");
    assert_eq!(hosts.len(), 2);

    // Pruning far in the future clears expired entries.
    guest.prune_expired(now_unix_ms() + 10_000);
    assert!(guest.active_hosts().is_empty());
}
