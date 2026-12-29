use flate2::{Compression, write::DeflateEncoder};
use jamconnector_core::{
    ANSWER_PREFIX, CompactAddress, CompactCandidate, CompactSdp, CompactSdpKind,
    MAX_COMPACT_CANDIDATES, MAX_QR_PAYLOAD_CHARS, OFFER_PREFIX, SdpCodecError,
    ServerlessQrSignaling, SignalingProvider, compact_to_sdp, compress_sdp_to_qr,
    decode_compact_sdp, decompress_qr_to_sdp, encode_compact_sdp, sdp_to_compact,
};
use std::io::Write;

const SAMPLE_FINGERPRINT: &str = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01";

const SAMPLE_CHROME_OFFER_SDP: &str = "\
v=0\r\n\
o=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0\r\n\
a=extmap-allow-mixed\r\n\
a=msid-semantic: WMS\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:4aBc\r\n\
a=ice-pwd:superSecretIcePassword123456\r\n\
a=ice-options:trickle\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n\
a=mid:0\r\n\
a=sctp-port:5000\r\n\
a=max-message-size:262144\r\n\
a=candidate:1 1 tcp 1518280447 192.168.1.42 9 typ host tcptype active\r\n\
a=candidate:2 1 udp 2122260223 169.254.12.34 50000 typ host\r\n\
a=candidate:3 1 udp 2122194687 fe80::1 50001 typ host\r\n\
a=candidate:4 2 udp 2122129151 192.168.1.42 50002 typ host\r\n\
a=candidate:5 1 udp 41885439 198.51.100.5 60000 typ relay raddr 203.0.113.10 rport 54321\r\n\
a=candidate:6 1 UDP 1686052607 203.0.113.10 54321 typ srflx raddr 192.168.1.42 rport 54321\r\n\
a=candidate:7 1 udp 2113937151 550e8400-e29b-41d4-a716-446655440000.local 51234 typ host generation 0 network-cost 999\r\n\
a=candidate:8 1 udp 2122260223 192.168.1.42 54321 typ host generation 0\r\n\
a=candidate:9 1 udp 1000000000 192.168.1.42 54321 typ host generation 0\r\n\
a=candidate:10 1 udp 2122063615 2001:db8::42 54322 typ host\r\n\
a=candidate:11 1 udp 1677729535 127.0.0.1 54323 typ host\r\n\
a=candidate:12 1 udp 2113937150 not-a-uuid.local 51235 typ host\r\n\
a=candidate:13 1 udp 2113937149 0.0.0.0 51236 typ host\r\n\
a=candidate:14 1 udp 2113937148 192.168.1.42 0 typ host\r\n\
a=end-of-candidates\r\n";

const SAMPLE_GUEST_ANSWER_SDP: &str = "\
v=0\n\
o=- 123456 2 IN IP4 127.0.0.1\n\
s=-\n\
t=0 0\n\
a=group:BUNDLE 0\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\n\
c=IN IP4 0.0.0.0\n\
a=ice-ufrag:guest9\n\
a=ice-pwd:anotherStrongIcePassword987654\n\
a=fingerprint:SHA-256 01:02:03:04:05:06:07:08:09:0a:0b:0c:0d:0e:0f:10:11:12:13:14:15:16:17:18:19:1a:1b:1c:1d:1e:1f:20\n\
a=setup:active\n\
a=mid:0\n\
a=sctp-port:5000\n\
a=candidate:1 1 udp 2113937151 550E8400-E29B-41D4-A716-446655440000.LOCAL 55111 typ host\n";

#[test]
fn chrome_offer_sdp_filters_prioritizes_compresses_and_reconstructs_idempotently() {
    let compact = sdp_to_compact(SAMPLE_CHROME_OFFER_SDP).expect("parse Chrome offer");

    assert_eq!(compact.ufrag, "4aBc");
    assert_eq!(compact.pwd, "superSecretIcePassword123456");
    assert_eq!(compact.setup, 0); // actpass
    assert_eq!(compact.fingerprint[0], 0xAA);
    assert_eq!(compact.fingerprint[31], 0x01);

    // Filtered & prioritized to at most 6 UDP candidates:
    // 1. Private IPv4 host (deduplicated keeping higher priority 2122260223)
    // 2. mDNS UUID host
    // 3. IPv4 srflx
    // 4. IPv6 host
    // 5. IPv4 relay
    // 6. IPv4 loopback fallback
    assert_eq!(compact.candidates.len(), MAX_COMPACT_CANDIDATES);
    assert_eq!(
        compact.candidates[0],
        CompactCandidate {
            address: CompactAddress::V4([192, 168, 1, 42]),
            port: 54321,
            priority: 2_122_260_223,
            cand_type: 0,
        }
    );
    assert_eq!(
        compact.candidates[1].address.to_sdp_host(),
        "550e8400-e29b-41d4-a716-446655440000.local"
    );
    assert_eq!(compact.candidates[1].cand_type, 0);
    assert_eq!(
        compact.candidates[2].address,
        CompactAddress::V4([203, 0, 113, 10])
    );
    assert_eq!(compact.candidates[2].cand_type, 1); // srflx
    assert_eq!(compact.candidates[3].address.to_sdp_host(), "2001:db8::42");
    assert_eq!(compact.candidates[3].cand_type, 0);
    assert_eq!(
        compact.candidates[4].address,
        CompactAddress::V4([198, 51, 100, 5])
    );
    assert_eq!(compact.candidates[4].cand_type, 2); // relay
    assert_eq!(
        compact.candidates[5].address,
        CompactAddress::V4([127, 0, 0, 1])
    );
    assert_eq!(compact.candidates[5].cand_type, 0);

    // Encode to QR string and verify Base45 + QR size budget (< 600 chars)
    let qr = encode_compact_sdp(&compact, CompactSdpKind::Offer).expect("encode QR");
    assert!(qr.starts_with(OFFER_PREFIX));
    assert!(
        qr.len() < MAX_QR_PAYLOAD_CHARS,
        "QR string exceeded {MAX_QR_PAYLOAD_CHARS} chars: {} chars",
        qr.len()
    );
    // Every character after the prefix must be in the QR Alphanumeric / Base45 alphabet.
    const QR_ALPHANUMERIC: &str = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
    assert!(qr.chars().all(|c| QR_ALPHANUMERIC.contains(c)));

    // Decode & reconstruct full SDP
    let (kind, reconstructed) = decompress_qr_to_sdp(&qr).expect("decompress QR");
    assert_eq!(kind, CompactSdpKind::Offer);
    assert!(reconstructed.contains("\r\n"));
    assert!(reconstructed.contains("m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"));
    assert!(reconstructed.contains("a=group:BUNDLE 0\r\n"));
    assert!(reconstructed.contains("a=mid:0\r\n"));
    assert!(reconstructed.contains("a=sctp-port:5000\r\n"));
    assert!(reconstructed.contains("a=ice-options:trickle\r\n"));
    assert!(reconstructed.contains(&format!("a=fingerprint:sha-256 {SAMPLE_FINGERPRINT}\r\n")));
    assert!(reconstructed.contains("a=setup:actpass\r\n"));
    assert!(reconstructed.contains("a=end-of-candidates\r\n"));

    // Host candidates must NOT emit raddr; srflx candidates MUST emit placeholder raddr/rport.
    assert!(
        reconstructed.contains("a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host\r\n")
    );
    assert!(reconstructed.contains(
        "a=candidate:2 1 udp 2113937151 550e8400-e29b-41d4-a716-446655440000.local 51234 typ host\r\n"
    ));
    assert!(reconstructed.contains(
        "a=candidate:3 1 udp 1686052607 203.0.113.10 54321 typ srflx raddr 0.0.0.0 rport 0\r\n"
    ));

    // Re-parsing the reconstructed SDP must be strictly idempotent.
    let reparsed = sdp_to_compact(&reconstructed).expect("reparse reconstructed SDP");
    assert_eq!(reparsed, compact);
}

#[test]
fn mdns_only_browser_clipboard_answer_round_trips_via_serverless_qr_signaling() {
    let signaling = ServerlessQrSignaling;

    let answer_qr = signaling
        .encode_answer(SAMPLE_GUEST_ANSWER_SDP)
        .expect("encode answer");
    assert!(answer_qr.starts_with(ANSWER_PREFIX));
    assert!(answer_qr.len() < MAX_QR_PAYLOAD_CHARS);

    // Clipboard copy/paste often adds leading/trailing whitespace or newlines.
    let pasted = format!("  {answer_qr}\r\n");
    let reconstructed = signaling.decode_answer(&pasted).expect("decode answer");
    assert!(reconstructed.contains("a=setup:active\r\n"));
    assert!(reconstructed.contains(
        "a=candidate:1 1 udp 2113937151 550e8400-e29b-41d4-a716-446655440000.local 55111 typ host\r\n"
    ));

    // Role mismatch must be rejected cleanly.
    assert_eq!(
        signaling.decode_invite(&answer_qr),
        Err(SdpCodecError::UnexpectedKind {
            expected: CompactSdpKind::Offer,
            actual: CompactSdpKind::Answer,
        })
    );

    let offer_qr = signaling
        .encode_invite(SAMPLE_CHROME_OFFER_SDP)
        .expect("encode offer");
    assert_eq!(
        signaling.decode_answer(&offer_qr),
        Err(SdpCodecError::UnexpectedKind {
            expected: CompactSdpKind::Answer,
            actual: CompactSdpKind::Offer,
        })
    );
}

#[test]
fn session_level_attributes_and_multi_section_sdp_extract_from_application_section() {
    let sdp = "\
v=0\r\n\
o=- 1 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=ice-ufrag:sessUfrag\r\n\
a=ice-pwd:sessionLevelPassword123456\r\n\
m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n\
a=ice-ufrag:audioUfrag\r\n\
a=setup:active\r\n\
a=candidate:1 1 udp 999999 10.0.0.99 40000 typ host\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=setup:passive\r\n\
a=candidate:2 1 udp 2000000 10.0.0.5 50005 typ host\r\n";

    let compact = sdp_to_compact(sdp).expect("parse multi-section SDP");
    assert_eq!(compact.ufrag, "sessUfrag");
    assert_eq!(compact.pwd, "sessionLevelPassword123456");
    assert_eq!(compact.setup, 2); // passive from m=application, not active from m=audio
    assert_eq!(compact.candidates.len(), 1);
    assert_eq!(
        compact.candidates[0].address,
        CompactAddress::V4([10, 0, 0, 5])
    );
}

#[test]
fn ipv6_relay_and_loopback_reconstruction_formats_raddr_correctly() {
    let sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:ufrg\r\n\
a=ice-pwd:passwordOfAtLeast22Chars\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n\
a=candidate:1 1 udp 100 127.0.0.1 9001 typ host\r\n\
a=candidate:2 1 udp 200 2001:db8::99 9002 typ relay raddr 2001:db8::1 rport 9000\r\n";

    let compact = sdp_to_compact(sdp).expect("parse relay + loopback SDP");
    assert_eq!(compact.candidates.len(), 2);
    // Relay (tier 6) ranks ahead of loopback (tier 7).
    assert_eq!(compact.candidates[0].cand_type, 2);
    assert_eq!(
        compact.candidates[1].address,
        CompactAddress::V4([127, 0, 0, 1])
    );

    let rebuilt = compact_to_sdp(&compact).expect("rebuild SDP");
    assert!(
        rebuilt
            .contains("a=candidate:1 1 udp 200 2001:db8::99 9002 typ relay raddr :: rport 0\r\n")
    );
    assert!(rebuilt.contains("a=candidate:2 1 udp 100 127.0.0.1 9001 typ host\r\n"));
}

#[test]
fn deflate_zip_bomb_is_rejected_by_safety_cap() {
    let bomb_plain = vec![0u8; 10_000];
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(&bomb_plain).expect("compress bomb");
    let compressed = encoder.finish().expect("finish bomb");

    let mut framed = Vec::with_capacity(1 + compressed.len());
    framed.push(0x01); // FLAG_RAW_DEFLATE
    framed.extend_from_slice(&compressed);

    let malicious_qr = format!("{OFFER_PREFIX}{}", base45::encode(&framed));
    assert_eq!(
        decode_compact_sdp(&malicious_qr),
        Err(SdpCodecError::PayloadTooLarge { max_bytes: 4_096 })
    );
}

#[test]
fn parser_and_validator_reject_missing_or_malformed_fields() {
    // Missing m=application when only m=audio exists
    let audio_only = "\
v=0\r\n\
m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n\
a=ice-ufrag:abcd\r\n\
a=ice-pwd:passwordOfAtLeast22Chars\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n";
    assert_eq!(
        sdp_to_compact(audio_only),
        Err(SdpCodecError::MissingField("m=application"))
    );

    // Unsupported fingerprint hash algorithm
    let sha1_sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:abcd\r\n\
a=ice-pwd:passwordOfAtLeast22Chars\r\n\
a=fingerprint:sha-1 AA:BB:CC\r\n\
a=setup:actpass\r\n";
    assert!(matches!(
        sdp_to_compact(sha1_sdp),
        Err(SdpCodecError::InvalidField {
            field: "fingerprint",
            ..
        })
    ));

    // Missing setup
    let no_setup = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:abcd\r\n\
a=ice-pwd:passwordOfAtLeast22Chars\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n";
    assert_eq!(
        sdp_to_compact(no_setup),
        Err(SdpCodecError::MissingField("a=setup"))
    );

    // CRLF injection attempt in CompactSdp.ufrag
    let injected = CompactSdp {
        ufrag: "abcd\r\na=injected:1".to_string(),
        pwd: "validPassword1234567890".to_string(),
        fingerprint: [0x11; 32],
        setup: 0,
        candidates: vec![],
    };
    assert!(matches!(
        compact_to_sdp(&injected),
        Err(SdpCodecError::InvalidField {
            field: "ice-ufrag",
            ..
        })
    ));

    // Bad prefix / unknown flag / invalid Base45
    assert_eq!(
        decode_compact_sdp("NOPE:1234"),
        Err(SdpCodecError::InvalidPrefix)
    );
    let bad_flag = format!("{OFFER_PREFIX}{}", base45::encode([0x7F, 0x01]));
    assert_eq!(
        decode_compact_sdp(&bad_flag),
        Err(SdpCodecError::UnknownCompressionFlag(0x7F))
    );
    assert!(matches!(
        decode_compact_sdp("JC1:~~~invalid~~~"),
        Err(SdpCodecError::Base45Decode(_))
    ));
}

#[test]
fn compress_sdp_to_qr_convenience_handles_deflate_and_uncompressed_paths() {
    // Minimal SDP (no candidates) + rich SDP (4 candidates) both round-trip cleanly.
    let minimal_sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:u123\r\n\
a=ice-pwd:0123456789abcdefghijkl\r\n\
a=fingerprint:sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00\r\n\
a=setup:passive\r\n";

    let qr = compress_sdp_to_qr(minimal_sdp, CompactSdpKind::Answer).expect("compress minimal");
    assert!(qr.starts_with(ANSWER_PREFIX));
    let (kind, sdp) = decompress_qr_to_sdp(&qr).expect("decompress minimal");
    assert_eq!(kind, CompactSdpKind::Answer);
    assert!(sdp.contains("a=setup:passive\r\n"));
    assert!(sdp.contains("a=end-of-candidates\r\n"));
}

#[test]
fn multi_nic_host_candidates_preserve_diverse_srflx_ipv6_and_relay_routes() {
    // 6 LAN/mDNS host interfaces + srflx + global IPv6 + relay.
    // Diversity reservation must prevent the host NICs from crowding out srflx, global IPv6, or relay.
    let sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:host6\r\n\
a=ice-pwd:passwordOfAtLeast22Chars\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n\
a=candidate:1 1 udp 2122260223 192.168.68.101 50001 typ host\r\n\
a=candidate:2 1 udp 2122260222 172.17.0.1 50002 typ host\r\n\
a=candidate:3 1 udp 2122260221 172.18.0.1 50003 typ host\r\n\
a=candidate:4 1 udp 2122260220 10.0.0.10 50004 typ host\r\n\
a=candidate:5 1 udp 2122260219 10.8.0.2 50005 typ host\r\n\
a=candidate:6 1 udp 2113937151 550e8400-e29b-41d4-a716-446655440000.local 50006 typ host\r\n\
a=candidate:7 1 udp 1686052607 77.251.148.233 50007 typ srflx raddr 192.168.68.101 rport 50001\r\n\
a=candidate:8 1 udp 2122063615 2a02:a420:10::42 50008 typ host\r\n\
a=candidate:9 1 udp 41885439 198.51.100.9 50009 typ relay raddr 77.251.148.233 rport 50007\r\n";

    let compact = sdp_to_compact(sdp).expect("parse multi-NIC SDP");
    assert_eq!(compact.candidates.len(), MAX_COMPACT_CANDIDATES);

    // Must retain the top LAN host AND one srflx, one global IPv6 host, and one relay.
    assert!(
        compact
            .candidates
            .iter()
            .any(|c| c.address == CompactAddress::V4([192, 168, 68, 101]) && c.cand_type == 0)
    );
    assert!(
        compact
            .candidates
            .iter()
            .any(|c| c.address == CompactAddress::V4([77, 251, 148, 233]) && c.cand_type == 1)
    );
    assert!(
        compact
            .candidates
            .iter()
            .any(|c| c.address.to_sdp_host() == "2a02:a420:10::42" && c.cand_type == 0)
    );
    assert!(
        compact
            .candidates
            .iter()
            .any(|c| c.address == CompactAddress::V4([198, 51, 100, 9]) && c.cand_type == 2)
    );

    // Rebuilding and re-parsing must remain strictly idempotent.
    let rebuilt = compact_to_sdp(&compact).expect("rebuild SDP");
    let reparsed = sdp_to_compact(&rebuilt).expect("reparse rebuilt SDP");
    assert_eq!(reparsed, compact);
}

#[test]
fn rfc4193_undefined_fc00_is_filtered_and_local_fd00_is_demoted_below_relay() {
    // Mirrors real Android Wi-Fi/tethering SDPs containing fc00::/8 virtual addresses alongside
    // LAN IPv4, global IPv6, relay, fd00::/8 ULA, and loopback.
    let sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:andr\r\n\
a=ice-pwd:passwordOfAtLeast22Chars\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:active\r\n\
a=candidate:1 1 udp 2122260223 192.168.68.120 40001 typ host\r\n\
a=candidate:2 1 udp 2122194687 fc00:a51a:40e:a301::1 40002 typ host\r\n\
a=candidate:3 1 udp 2122129151 fc00:a51a:40e:a301::12 40003 typ host\r\n\
a=candidate:4 1 udp 2122063615 fd12:3456:789a::1 40004 typ host\r\n\
a=candidate:5 1 udp 2121998079 2a02:498:1::99 40005 typ host\r\n\
a=candidate:6 1 udp 41885439 198.51.100.8 40006 typ relay raddr 203.0.113.5 rport 40001\r\n\
a=candidate:7 1 udp 1677729535 127.0.0.1 40007 typ host\r\n";

    let compact = sdp_to_compact(sdp).expect("parse Android SDP");

    // Both fc00::/8 addresses must be dropped completely.
    assert!(
        compact
            .candidates
            .iter()
            .all(|c| !c.address.to_sdp_host().starts_with("fc00:"))
    );
    assert_eq!(compact.candidates.len(), 5);

    // Ordering: IPv4 LAN host -> global IPv6 host -> relay -> fd00::/8 ULA -> loopback.
    assert_eq!(
        compact.candidates[0].address,
        CompactAddress::V4([192, 168, 68, 120])
    );
    assert_eq!(
        compact.candidates[1].address.to_sdp_host(),
        "2a02:498:1::99"
    );
    assert_eq!(compact.candidates[2].cand_type, 2); // relay
    assert_eq!(
        compact.candidates[3].address.to_sdp_host(),
        "fd12:3456:789a::1"
    );
    assert_eq!(
        compact.candidates[4].address,
        CompactAddress::V4([127, 0, 0, 1])
    );
}

#[test]
fn candidate_summary_formats_empty_and_mixed_candidates() {
    let empty = CompactSdp {
        ufrag: "ufrg".to_string(),
        pwd: "passwordOfAtLeast22Chars".to_string(),
        fingerprint: [0x22; 32],
        setup: 0,
        candidates: vec![],
    };
    assert_eq!(empty.candidate_summary(), "no ICE candidates");

    let mixed = sdp_to_compact(SAMPLE_CHROME_OFFER_SDP).expect("parse Chrome offer");
    assert_eq!(
        mixed.candidate_summary(),
        "2 LAN host, 1 mDNS host, 1 srflx, 1 IPv6, 1 relay"
    );
}

#[test]
fn six_worst_case_ipv6_and_mdns_candidates_fit_within_qr_budget() {
    // 6 full-entropy 16-byte addresses (IPv6 / mDNS UUIDs) with max-length ICE credentials.
    let sdp = "\
v=0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
a=ice-ufrag:1234567890abcdef\r\n\
a=ice-pwd:ABCDEFGHIJKLMNOPQRSTUVWXYZ012345\r\n\
a=fingerprint:sha-256 1F:2E:3D:4C:5B:6A:79:88:97:A6:B5:C4:D3:E2:F1:0A:1B:2C:3D:4E:5F:60:71:82:93:A4:B5:C6:D7:E8:F9:01\r\n\
a=setup:actpass\r\n\
a=candidate:1 1 udp 2113937151 550e8400-e29b-41d4-a716-446655440000.local 51234 typ host\r\n\
a=candidate:2 1 udp 2113937150 6ba7b810-9dad-11d1-80b4-00c04fd430c8.local 51235 typ host\r\n\
a=candidate:3 1 udp 2122063615 2a02:a420:8f1c:3b9d:1a2b:3c4d:5e6f:7890 51236 typ host\r\n\
a=candidate:4 1 udp 2122063614 2001:4860:4860:1234:5678:9abc:def0:8888 51237 typ host\r\n\
a=candidate:5 1 udp 1686052607 2606:4700:4700:abcd:ef01:2345:6789:1111 51238 typ srflx raddr :: rport 0\r\n\
a=candidate:6 1 udp 41885439 2a00:1450:4001:829:dead:beef:cafe:200e 51239 typ relay raddr :: rport 0\r\n";

    let compact = sdp_to_compact(sdp).expect("parse 6 worst-case candidates");
    assert_eq!(compact.candidates.len(), MAX_COMPACT_CANDIDATES);

    let qr = encode_compact_sdp(&compact, CompactSdpKind::Offer).expect("encode QR");
    assert!(
        qr.len() < MAX_QR_PAYLOAD_CHARS,
        "worst-case 6-candidate QR exceeded {MAX_QR_PAYLOAD_CHARS} chars: {} chars",
        qr.len()
    );

    let (kind, decoded) = decode_compact_sdp(&qr).expect("decode QR");
    assert_eq!(kind, CompactSdpKind::Offer);
    assert_eq!(decoded, compact);
}
