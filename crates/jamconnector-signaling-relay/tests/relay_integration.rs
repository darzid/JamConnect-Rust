use jamconnector_core::{CompactSdpKind, SignalingProvider, compress_sdp_to_qr, sdp_to_compact};
use jamconnector_signaling_relay::{
    HEADER_HOST_SECRET, HEADER_TOKEN, RelayAnswer, RelayError, RelayInvite, RelayServer,
    RelayServerConfig, RelayServerHandle, RelaySignalingClient, RelaySignalingConfig,
    RelaySignalingProvider, SESSION_CODE_ALPHABET, SESSION_CODE_LEN,
};
use std::net::SocketAddr;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const SAMPLE_HOST_OFFER_SDP: &str = "\
v=0\r\n\
o=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:4aBc\r\n\
a=ice-pwd:superSecretIcePassword123456\r\n\
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01\r\n\
a=setup:actpass\r\n\
a=mid:0\r\n\
a=sctp-port:5000\r\n\
a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host\r\n\
a=candidate:2 1 udp 1686052607 203.0.113.10 54321 typ srflx raddr 192.168.1.42 rport 54321\r\n";

const SAMPLE_GUEST_ANSWER_1_SDP: &str = "\
v=0\r\n\
o=- 123456 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:gst1\r\n\
a=ice-pwd:guestOneStrongIcePassword9876\r\n\
a=fingerprint:sha-256 01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10:11:12:13:14:15:16:17:18:19:1A:1B:1C:1D:1E:1F:20\r\n\
a=setup:active\r\n\
a=mid:0\r\n\
a=sctp-port:5000\r\n\
a=candidate:1 1 udp 2113937151 550e8400-e29b-41d4-a716-446655440000.local 55111 typ host\r\n";

const SAMPLE_GUEST_ANSWER_2_SDP: &str = "\
v=0\r\n\
o=- 789012 2 IN IP4 127.0.0.1\r\n\
s=-\r\n\
t=0 0\r\n\
a=group:BUNDLE 0\r\n\
m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
c=IN IP4 0.0.0.0\r\n\
a=ice-ufrag:gst2\r\n\
a=ice-pwd:guestTwoStrongIcePassword5432\r\n\
a=fingerprint:sha-256 20:1F:1E:1D:1C:1B:1A:19:18:17:16:15:14:13:12:11:10:0F:0E:0D:0C:0B:0A:09:08:07:06:05:04:03:02:01\r\n\
a=setup:active\r\n\
a=mid:0\r\n\
a=sctp-port:5000\r\n\
a=candidate:1 1 udp 2122260223 10.0.0.77 55222 typ host\r\n";

fn test_config() -> RelayServerConfig {
    RelayServerConfig {
        bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        ..RelayServerConfig::default()
    }
}

async fn start_server(config: RelayServerConfig) -> RelayServerHandle {
    RelayServer::bind(config)
        .await
        .expect("bind test relay server")
        .spawn()
}

async fn send_raw_http(addr: SocketAddr, raw_request: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(addr)
        .await
        .expect("connect to test relay");
    stream
        .write_all(raw_request.as_bytes())
        .await
        .expect("write raw HTTP");
    stream.flush().await.expect("flush raw HTTP");

    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .await
        .expect("read raw HTTP response");
    let text = String::from_utf8_lossy(&buf).to_string();
    let status = text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("parse HTTP status code");
    (status, text)
}

#[tokio::test]
async fn invite_publish_guest_fetch_answer_submit_and_host_poll_round_trip() {
    let server = start_server(test_config()).await;
    let client = RelaySignalingClient::new(server.base_url()).expect("client");

    let health = client.health().await.expect("healthz");
    assert_eq!(health.status, "ok");
    assert_eq!(health.active_sessions, 0);

    let published = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("publish invite");
    assert_eq!(published.code.as_str().len(), SESSION_CODE_LEN);
    assert!(
        published
            .code
            .as_str()
            .bytes()
            .all(|b| SESSION_CODE_ALPHABET.contains(&b))
    );
    assert!(published.token.len() >= 22);
    assert!(published.host_secret.len() >= 22);
    assert_ne!(published.token, published.host_secret);
    assert_eq!(published.expires_in_secs, 60);
    assert_eq!(server.active_session_count(), 1);

    // Case-insensitive lookup works cleanly for human-typed codes.
    let lowercase_code = published.code.as_str().to_lowercase();
    let fetched_offer_sdp = client
        .fetch_invite(&lowercase_code, &published.token)
        .await
        .expect("guest fetch invite");
    assert_eq!(
        sdp_to_compact(&fetched_offer_sdp).expect("parse fetched offer"),
        sdp_to_compact(SAMPLE_HOST_OFFER_SDP).expect("parse original offer")
    );

    client
        .submit_answer(&published.code, &published.token, SAMPLE_GUEST_ANSWER_1_SDP)
        .await
        .expect("guest submit answer");

    let polled = client
        .poll_answers(&published.code, &published.host_secret, Duration::ZERO)
        .await
        .expect("host poll answers");
    assert_eq!(polled.len(), 1);
    assert_eq!(
        sdp_to_compact(&polled[0]).expect("parse polled answer"),
        sdp_to_compact(SAMPLE_GUEST_ANSWER_1_SDP).expect("parse original answer")
    );

    // Subsequent poll finds queue drained.
    let empty = client
        .poll_answers(&published.code, &published.host_secret, Duration::ZERO)
        .await
        .expect("second poll");
    assert!(empty.is_empty());

    server.shutdown().await;
}

#[tokio::test]
async fn multiple_guests_can_join_same_session_code() {
    let server = start_server(test_config()).await;
    let host = RelaySignalingClient::new(server.base_url()).expect("host");
    let guest_1 = RelaySignalingClient::new(server.base_url()).expect("guest 1");
    let guest_2 = RelaySignalingClient::new(server.base_url()).expect("guest 2");

    let session = host
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("publish");

    let offer_1 = guest_1
        .fetch_invite(&session.code, &session.token)
        .await
        .expect("guest 1 fetch");
    let offer_2 = guest_2
        .fetch_invite(&session.code, &session.token)
        .await
        .expect("guest 2 fetch");
    assert_eq!(offer_1, offer_2);

    guest_1
        .submit_answer(&session.code, &session.token, SAMPLE_GUEST_ANSWER_1_SDP)
        .await
        .expect("guest 1 answer");
    guest_2
        .submit_answer(&session.code, &session.token, SAMPLE_GUEST_ANSWER_2_SDP)
        .await
        .expect("guest 2 answer");

    let answers = host
        .poll_answers(&session.code, &session.host_secret, Duration::ZERO)
        .await
        .expect("host drain");
    assert_eq!(answers.len(), 2);
    assert_eq!(sdp_to_compact(&answers[0]).expect("ans 1").ufrag, "gst1");
    assert_eq!(sdp_to_compact(&answers[1]).expect("ans 2").ufrag, "gst2");

    server.shutdown().await;
}

#[tokio::test]
async fn long_poll_wakes_immediately_when_guest_submits_answer() {
    let server = start_server(test_config()).await;
    let host = RelaySignalingClient::new(server.base_url()).expect("host");
    let guest = RelaySignalingClient::new(server.base_url()).expect("guest");

    let session = host
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("publish");
    let code = session.code.clone();
    let token = session.token.clone();

    let submitter = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(60)).await;
        guest
            .submit_answer(&code, &token, SAMPLE_GUEST_ANSWER_1_SDP)
            .await
            .expect("submit delayed answer");
    });

    let started = std::time::Instant::now();
    let answers = host
        .poll_answers(
            &session.code,
            &session.host_secret,
            Duration::from_millis(2_000),
        )
        .await
        .expect("long poll");
    let elapsed = started.elapsed();

    submitter.await.expect("join submitter");
    assert_eq!(answers.len(), 1);
    assert!(
        elapsed < Duration::from_millis(1_000),
        "long poll should wake promptly upon answer arrival, took {elapsed:?}"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn ttl_expiry_cleans_up_session_and_returns_404_or_410() {
    let mut cfg = test_config();
    cfg.session_ttl = Duration::from_millis(100);
    cfg.cleanup_interval = Duration::from_millis(25);

    let server = start_server(cfg).await;
    let client = RelaySignalingClient::new(server.base_url()).expect("client");

    let session = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("publish");
    assert_eq!(server.active_session_count(), 1);

    tokio::time::sleep(Duration::from_millis(160)).await;

    let fetch_err = client
        .fetch_invite(&session.code, &session.token)
        .await
        .expect_err("expired fetch must fail");
    assert!(
        matches!(
            fetch_err,
            RelayError::SessionNotFoundOrExpired {
                status: 404 | 410,
                ..
            }
        ),
        "expected 404/410 on expired session, got {fetch_err:?}"
    );

    let poll_err = client
        .poll_answers(&session.code, &session.host_secret, Duration::ZERO)
        .await
        .expect_err("expired poll must fail");
    assert!(matches!(
        poll_err,
        RelayError::SessionNotFoundOrExpired {
            status: 404 | 410,
            ..
        }
    ));
    assert_eq!(server.active_session_count(), 0);

    server.shutdown().await;
}

#[tokio::test]
async fn invalid_tokens_and_wrong_host_secrets_are_rejected_with_401_or_403() {
    let server = start_server(test_config()).await;
    let client = RelaySignalingClient::new(server.base_url()).expect("client");
    let addr = server.local_addr();

    let session = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("publish");

    // Wrong token on GET invite
    let err = client
        .fetch_invite(&session.code, "wrong_token_value")
        .await
        .expect_err("wrong token must be rejected");
    assert!(matches!(
        err,
        RelayError::Unauthorized {
            status: 401 | 403,
            ..
        }
    ));

    // Wrong token on POST answer
    let err = client
        .submit_answer(
            &session.code,
            "wrong_token_value",
            SAMPLE_GUEST_ANSWER_1_SDP,
        )
        .await
        .expect_err("wrong token on answer must be rejected");
    assert!(matches!(
        err,
        RelayError::Unauthorized {
            status: 401 | 403,
            ..
        }
    ));

    // Guest token must NOT grant Host-only answer polling or session deletion
    let err = client
        .poll_answers(&session.code, &session.token, Duration::ZERO)
        .await
        .expect_err("guest token cannot poll answers");
    assert!(matches!(
        err,
        RelayError::Unauthorized {
            status: 401 | 403,
            ..
        }
    ));

    let err = client
        .delete_session(&session.code, &session.token)
        .await
        .expect_err("guest token cannot delete session");
    assert!(matches!(
        err,
        RelayError::Unauthorized {
            status: 401 | 403,
            ..
        }
    ));

    // Missing auth headers return 401
    let (status, _) = send_raw_http(
        addr,
        &format!(
            "GET /v1/sessions/{} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            session.code
        ),
    )
    .await;
    assert_eq!(status, 401);

    let (status, _) = send_raw_http(
        addr,
        &format!(
            "GET /v1/sessions/{}/answers HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            session.code
        ),
    )
    .await;
    assert_eq!(status, 401);

    // Valid host_secret deletes session cleanly, and subsequent lookup returns 404
    client
        .delete_session(&session.code, &session.host_secret)
        .await
        .expect("host delete session");
    let err = client
        .fetch_invite(&session.code, &session.token)
        .await
        .expect_err("deleted session must be gone");
    assert!(matches!(
        err,
        RelayError::SessionNotFoundOrExpired { status: 404, .. }
    ));

    // Verify header names also match case-insensitively on raw HTTP
    let session_2 = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("publish 2");
    let (status, _) = send_raw_http(
        addr,
        &format!(
            "GET /v1/sessions/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n{}: {}\r\nConnection: close\r\n\r\n",
            session_2.code,
            HEADER_TOKEN.to_ascii_lowercase(),
            session_2.token
        ),
    )
    .await;
    assert_eq!(status, 200);

    let (status, _) = send_raw_http(
        addr,
        &format!(
            "DELETE /v1/sessions/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n{}: {}\r\nConnection: close\r\n\r\n",
            session_2.code,
            HEADER_HOST_SECRET.to_ascii_lowercase(),
            session_2.host_secret
        ),
    )
    .await;
    assert_eq!(status, 200);

    server.shutdown().await;
}

#[tokio::test]
async fn oversized_and_invalid_compact_payloads_are_rejected() {
    let server = start_server(test_config()).await;
    let client = RelaySignalingClient::new(server.base_url()).expect("client");
    let addr = server.local_addr();

    // Oversized invite body (> 2048 bytes) -> 413 Payload Too Large
    let huge_body = format!("{{\"invite\":\"JC1:{}\"}}", "A".repeat(2_200));
    let raw_oversized = format!(
        "POST /v1/sessions HTTP/1.1\r\n\
         Host: 127.0.0.1\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {huge_body}",
        huge_body.len()
    );
    let (status, _) = send_raw_http(addr, &raw_oversized).await;
    assert_eq!(status, 413);

    // Raw uncompressed SDP or invalid JC1 payload -> 400 Bad Request
    let raw_sdp_err = client
        .publish_compact_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect_err("raw SDP must be rejected");
    assert!(matches!(raw_sdp_err, RelayError::BadRequest { .. }));

    // Role mismatch: passing a JA1 answer as a JC1 invite -> 400 Bad Request
    let ja1 = compress_sdp_to_qr(SAMPLE_GUEST_ANSWER_1_SDP, CompactSdpKind::Answer)
        .expect("compress JA1");
    let mismatch_err = client
        .publish_compact_invite(&ja1)
        .await
        .expect_err("JA1 answer must be rejected on /v1/sessions");
    assert!(matches!(mismatch_err, RelayError::BadRequest { .. }));

    // Invalid Base45 under JC1: -> 400 Bad Request
    let bad_jc1_err = client
        .publish_compact_invite("JC1:~~~NOT_BASE45~~~")
        .await
        .expect_err("corrupt JC1 must be rejected");
    assert!(matches!(bad_jc1_err, RelayError::BadRequest { .. }));

    // Valid session, but invalid / oversized / wrong-prefix JA1 answer -> 413 & 400
    let session = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("publish");

    let huge_ans_body = format!("{{\"answer\":\"JA1:{}\"}}", "B".repeat(2_200));
    let raw_oversized_ans = format!(
        "POST /v1/sessions/{}/answers HTTP/1.1\r\n\
         Host: 127.0.0.1\r\n\
         {}: {}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {huge_ans_body}",
        session.code,
        HEADER_TOKEN,
        session.token,
        huge_ans_body.len()
    );
    let (status, _) = send_raw_http(addr, &raw_oversized_ans).await;
    assert_eq!(status, 413);

    let jc1 =
        compress_sdp_to_qr(SAMPLE_HOST_OFFER_SDP, CompactSdpKind::Offer).expect("compress JC1");
    let ans_mismatch_err = client
        .submit_compact_answer(&session.code, &session.token, &jc1)
        .await
        .expect_err("JC1 offer must be rejected on /answers");
    assert!(matches!(ans_mismatch_err, RelayError::BadRequest { .. }));

    let bad_ja1_err = client
        .submit_compact_answer(&session.code, &session.token, "JA1:INVALID!!!")
        .await
        .expect_err("corrupt JA1 must be rejected");
    assert!(matches!(bad_ja1_err, RelayError::BadRequest { .. }));

    server.shutdown().await;
}

#[tokio::test]
async fn rate_limiting_returns_429_after_burst_threshold() {
    let mut cfg = test_config();
    cfg.rate_limit_max_requests = 4;
    cfg.rate_limit_window = Duration::from_secs(10);

    let server = start_server(cfg).await;
    let client = RelaySignalingClient::new(server.base_url()).expect("client");

    let session = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("req 1");
    for _ in 0..3 {
        client
            .fetch_invite(&session.code, &session.token)
            .await
            .expect("within burst");
    }

    // 5th request in the window exceeds burst cap of 4 -> 429 Too Many Requests
    let limited = client
        .fetch_invite(&session.code, &session.token)
        .await
        .expect_err("5th request must hit rate limit");
    assert!(matches!(
        limited,
        RelayError::RateLimited {
            retry_after_secs: Some(s),
            ..
        } if s >= 1
    ));

    // /healthz remains accessible even while /v1/* is rate-limited
    let health = client
        .health()
        .await
        .expect("healthz exempt from rate limit");
    assert_eq!(health.status, "ok");

    server.shutdown().await;
}

#[tokio::test]
async fn max_sessions_cap_returns_503_until_sessions_drain() {
    let mut cfg = test_config();
    cfg.max_sessions = 2;

    let server = start_server(cfg).await;
    let client = RelaySignalingClient::new(server.base_url()).expect("client");

    let s1 = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("s1");
    let _s2 = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("s2");

    let err = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect_err("3rd session exceeds max_sessions=2");
    assert!(matches!(err, RelayError::CapacityExceeded(_)));

    client
        .delete_session(&s1.code, &s1.host_secret)
        .await
        .expect("free slot");
    let _s3 = client
        .publish_invite(SAMPLE_HOST_OFFER_SDP)
        .await
        .expect("s3");

    server.shutdown().await;
}

fn generic_signaling_round_trip<P>(host: &P, guest: &P)
where
    P: SignalingProvider<
            InvitePayload = RelayInvite,
            AnswerPayload = RelayAnswer,
            Error = RelayError,
        >,
{
    let invite = host
        .encode_invite(SAMPLE_HOST_OFFER_SDP)
        .expect("host encode_invite");
    assert_eq!(invite.code.as_str().len(), SESSION_CODE_LEN);

    // Guest only receives the short code and shared token (never host_secret or cached SDP).
    let shared_for_guest = RelayInvite::from_credentials(invite.code.clone(), invite.token.clone());
    let decoded_offer = guest
        .decode_invite(&shared_for_guest)
        .expect("guest decode_invite");
    assert_eq!(
        sdp_to_compact(&decoded_offer).expect("offer compact"),
        sdp_to_compact(SAMPLE_HOST_OFFER_SDP).expect("orig offer compact")
    );

    let answer_payload = guest
        .encode_answer(SAMPLE_GUEST_ANSWER_1_SDP)
        .expect("guest encode_answer");

    // Host can decode either via the RelayAnswer payload or via RelayAnswer::poll_for(&invite).
    let decoded_answer = host
        .decode_answer(&answer_payload)
        .expect("host decode_answer");
    assert_eq!(
        sdp_to_compact(&decoded_answer).expect("answer compact"),
        sdp_to_compact(SAMPLE_GUEST_ANSWER_1_SDP).expect("orig answer compact")
    );
}

#[test]
fn signaling_provider_trait_round_trip_from_synchronous_caller() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("runtime");

    let server = rt.block_on(start_server(test_config()));
    let config =
        RelaySignalingConfig::new(server.base_url()).with_poll_wait(Duration::from_millis(500));

    let host = RelaySignalingProvider::new(config.clone()).expect("host provider");
    let guest = RelaySignalingProvider::new(config).expect("guest provider");

    generic_signaling_round_trip(&host, &guest);

    // Also verify poll_for(&invite) without passing Guest's RelayAnswer value directly.
    let invite_2 = host
        .encode_invite(SAMPLE_HOST_OFFER_SDP)
        .expect("host encode 2");
    let _offer = guest
        .decode_invite(&RelayInvite::from_credentials(
            invite_2.code.clone(),
            invite_2.token.clone(),
        ))
        .expect("guest decode 2");
    let _ = guest
        .encode_answer(SAMPLE_GUEST_ANSWER_2_SDP)
        .expect("guest encode 2");

    let decoded_via_poll_handle = host
        .decode_answer(&RelayAnswer::poll_for(&invite_2))
        .expect("host decode via poll handle");
    assert_eq!(
        sdp_to_compact(&decoded_via_poll_handle)
            .expect("compact")
            .ufrag,
        "gst2"
    );

    host.delete_session().expect("teardown");
    rt.block_on(server.shutdown());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn signaling_provider_trait_round_trip_inside_multithread_tokio() {
    let server = start_server(test_config()).await;
    let config =
        RelaySignalingConfig::new(server.base_url()).with_poll_wait(Duration::from_millis(500));

    let host = RelaySignalingProvider::new(config.clone()).expect("host provider");
    let guest = RelaySignalingProvider::new(config).expect("guest provider");

    generic_signaling_round_trip(&host, &guest);

    server.shutdown().await;
}

#[test]
fn signaling_provider_handles_multi_guest_out_of_order_answers() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("runtime");

    let server = rt.block_on(start_server(test_config()));
    let config =
        RelaySignalingConfig::new(server.base_url()).with_poll_wait(Duration::from_millis(500));

    let host = RelaySignalingProvider::new(config.clone()).expect("host");
    let guest_1 = RelaySignalingProvider::new(config.clone()).expect("guest 1");
    let guest_2 = RelaySignalingProvider::new(config).expect("guest 2");

    let invite = host
        .encode_invite(SAMPLE_HOST_OFFER_SDP)
        .expect("host invite");
    let shared = RelayInvite::from_credentials(invite.code.clone(), invite.token.clone());

    let _ = guest_1.decode_invite(&shared).expect("guest 1 decode");
    let _ = guest_2.decode_invite(&shared).expect("guest 2 decode");

    let ans_1 = guest_1
        .encode_answer(SAMPLE_GUEST_ANSWER_1_SDP)
        .expect("guest 1 answer");
    let ans_2 = guest_2
        .encode_answer(SAMPLE_GUEST_ANSWER_2_SDP)
        .expect("guest 2 answer");

    // Decode ans_2 first even though ans_1 arrived first; ans_1 stays buffered for subsequent decode.
    let decoded_2 = host.decode_answer(&ans_2).expect("decode ans 2");
    let decoded_1 = host.decode_answer(&ans_1).expect("decode ans 1");

    assert_eq!(sdp_to_compact(&decoded_2).expect("c2").ufrag, "gst2");
    assert_eq!(sdp_to_compact(&decoded_1).expect("c1").ufrag, "gst1");

    rt.block_on(server.shutdown());
}

#[tokio::test]
async fn cors_options_and_chunked_post_bodies_work_and_enforce_size_cap() {
    let server = start_server(test_config()).await;
    let addr = server.local_addr();

    let (status, resp) = send_raw_http(
        addr,
        "OPTIONS /v1/sessions HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(status, 204);
    assert!(resp.contains("Access-Control-Allow-Origin: *"));
    assert!(resp.contains("X-JamConnect-Token"));
    assert!(resp.contains("X-JamConnect-Host-Secret"));

    // Valid chunked POST /v1/sessions
    let jc1 =
        compress_sdp_to_qr(SAMPLE_HOST_OFFER_SDP, CompactSdpKind::Offer).expect("compress JC1");
    let json_body = format!("{{\"invite\":\"{jc1}\"}}");
    let chunked_req = format!(
        "POST /v1/sessions HTTP/1.1\r\n\
         Host: 127.0.0.1\r\n\
         Content-Type: application/json\r\n\
         Transfer-Encoding: chunked\r\n\
         Connection: close\r\n\r\n\
         {:x}\r\n{json_body}\r\n0\r\n\r\n",
        json_body.len()
    );
    let (status, _) = send_raw_http(addr, &chunked_req).await;
    assert_eq!(status, 201);

    // Oversized chunked POST -> 413
    let huge = format!("{{\"invite\":\"JC1:{}\"}}", "A".repeat(2_200));
    let oversized_chunked = format!(
        "POST /v1/sessions HTTP/1.1\r\n\
         Host: 127.0.0.1\r\n\
         Content-Type: application/json\r\n\
         Transfer-Encoding: chunked\r\n\
         Connection: close\r\n\r\n\
         {:x}\r\n{huge}\r\n0\r\n\r\n",
        huge.len()
    );
    let (status, _) = send_raw_http(addr, &oversized_chunked).await;
    assert_eq!(status, 413);

    server.shutdown().await;
}
