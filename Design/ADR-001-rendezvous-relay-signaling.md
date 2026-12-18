# ADR-001: Optional Stateless Rendezvous Signaling Relay (`jamconnector-signaling-relay`)

- **Status:** Accepted
- **Date:** 2026-12-18
- **Issue:** [#33](https://github.com/darzid/JamConnect-Rust/issues/33)
- **Related Specification:** [Technical Specification JamConnect.md](Technical%20Specification%20JamConnect.md) (Sections 2.2, 3, 9 Phase 4)

---

## 1. Context & Problem Statement

In JamConnect Phases 1–2, Host and Guest peers exchange WebRTC DataChannel Offers (`JC1:...`) and Answers (`JA1:...`) entirely offline via `ServerlessQrSignaling` (QR code scan or clipboard paste). When peers do not share a camera or convenient copy/paste channel (for example, across distant devices, headless desktop synths, or voice chat), users need a **short human-typeable 6-character code + token** fallback without sacrificing JamConnect's core invariants:

1. **100% Peer-to-Peer Media & MIDI:** All clock sync (`SyncPing`/`SyncPong`), transport commands, MIDI events, and pattern transfers must continue flowing directly peer-to-peer over WebRTC DataChannels.
2. **Pure Sans-IO Core:** `jamconnector-core` must remain completely free of Tokio, OS sockets, threads, and wall-clock calls so `wasm32-unknown-unknown` and deterministic simulation builds never break.
3. **Minimal Ephemeral Footprint:** The relay must hold **zero persistent storage**, enforce strict payload/session caps, and reject raw bloated SDP text in favor of validated compact `JC1:` / `JA1:` payloads.

---

## 2. Decision

Introduce a dedicated workspace crate `crates/jamconnector-signaling-relay` providing:

1. **`RelayServer` + standalone `jamconnect-relay` binary:** A lightweight, zero-persistence Tokio HTTP/1.1 + long-poll relay server.
2. **`RelaySignalingClient`:** An async Tokio HTTP/1.1 client for publishing invites, fetching invites, submitting answers, polling/draining queued answers, and tearing down sessions.
3. **`RelaySignalingProvider`:** Implements `jamconnector_core::SignalingProvider` cleanly outside `jamconnector-core` by wrapping `ServerlessQrSignaling` and `RelaySignalingClient` behind a safe Tokio blocking bridge.

---

## 3. REST & Long-Poll API Specification

All JSON endpoints use `Content-Type: application/json`, `Cache-Control: no-store`, and permissive CORS headers (`Access-Control-Allow-Origin: *`, allowing `X-JamConnect-Token` and `X-JamConnect-Host-Secret`) so native, desktop, mobile, and browser clients can interoperate over HTTPS reverse proxies.

| Method & Path | Auth Header | Request Body / Query | Success Response | Error Statuses |
|---|---|---|---|---|
| `GET /healthz` | None | — | `200 OK` `{"status":"ok","active_sessions":N}` | `405` |
| `POST /v1/sessions` | None | `{"invite":"JC1:..."}` | `201 Created` `{"code":"...","token":"...","host_secret":"...","expires_in_secs":60}` | `400`, `411`, `413`, `429`, `503` |
| `GET /v1/sessions/{code}` | `X-JamConnect-Token: <token>` | — | `200 OK` `{"invite":"JC1:..."}` | `401`, `403`, `404`, `410`, `429` |
| `POST /v1/sessions/{code}/answers` | `X-JamConnect-Token: <token>` | `{"answer":"JA1:..."}` | `202 Accepted` `{"status":"queued"}` | `400`, `401`, `403`, `404`, `410`, `411`, `413`, `429` |
| `GET /v1/sessions/{code}/answers` | `X-JamConnect-Host-Secret: <host_secret>` | Optional `?wait_ms=0..25000` | `200 OK` `{"answers":["JA1:..."]}` | `400`, `401`, `403`, `404`, `410`, `429` |
| `DELETE /v1/sessions/{code}` | `X-JamConnect-Host-Secret: <host_secret>` | — | `200 OK` `{"deleted":true}` | `401`, `403`, `404`, `410`, `429` |

### Multi-Guest Fan-In
Multiple Guests can look up the same `{code}` with the shared `token` and submit independent `JA1:` answers into the session's FIFO answer queue (`max_answers_per_session = 32`). Each `GET /v1/sessions/{code}/answers` call drains all currently queued answers (or returns immediately as soon as one arrives during `?wait_ms=...` long-polling).

---

## 4. Ephemeral Lifecycle (60-Second Default TTL)

- **Zero Persistent Storage:** Sessions exist strictly in an in-memory `HashMap<String, SessionEntry>` keyed by the normalized 6-character code (`expires_at = Instant::now() + session_ttl`).
- **Default TTL:** `60 seconds` (`DEFAULT_TTL_SECS = 60`), configurable via `RelayServerConfig::session_ttl` or `--ttl-secs` / `JAMCONNECT_RELAY_TTL_SECS`.
- **Dual Cleanup Strategy:**
  1. **Lazy Expiry:** Every lookup checks `Instant::now() >= entry.expires_at`, immediately removing expired sessions, waking any waiting long-pollers, and returning `410 Gone`.
  2. **Background Reaper:** A periodic Tokio task (default 5s, scaled down automatically for short test TTLs) sweeps expired sessions and stale rate-limiter IP buckets.
- **Immediate Teardown:** Hosts can invoke `DELETE /v1/sessions/{code}` with `X-JamConnect-Host-Secret` as soon as all intended Guests have connected.

---

## 5. Rate Limiting & Payload Controls

- **Per-IP Sliding-Window Rate Limiter:** Tracks request timestamps per peer IP (`rate_limit_max_requests = 60` per `rate_limit_window = 10s` by default). Excess requests receive `429 Too Many Requests` with a `Retry-After` header.
  - Defaults to the socket peer IP (`trust_forwarded_for = false`) so unauthenticated clients cannot spoof `X-Forwarded-For` to evade rate limits.
  - Bounds tracked IPs (`MAX_TRACKED_RATE_LIMIT_IPS = 10_000`) to prevent memory exhaustion under spoofed-IP floods.
  - Exempts `GET /healthz` so orchestrator health probes remain unaffected.
- **Payload Size Cap (`<= 2048` bytes):** Requests whose `Content-Length` or decoded chunked body exceeds `max_payload_bytes` (`2048` bytes default) are rejected immediately with `413 Payload Too Large` before JSON deserialization.
- **Strict Compact SDP Validation:**
  - `POST /v1/sessions` validates the `"invite"` field via `ServerlessQrSignaling::decode_invite` (enforcing `JC1:` prefix, Base45 decoding, 4 KiB Deflate bomb ceiling, CBOR `CompactSdp` schema, and SDP reconstruction).
  - `POST /v1/sessions/{code}/answers` validates `"answer"` via `ServerlessQrSignaling::decode_answer` (enforcing `JA1:` prefix and schema).
  - Raw 3–4 KiB SDP blobs and role-mismatched payloads (`JA1:` posted as invite, or `JC1:` posted as answer) are rejected with `400 Bad Request`. Only the compact `JC1:` / `JA1:` strings are stored.

---

## 6. Token & Secret Security Model

1. **Unambiguous Session Code (`RelaySessionCode`):**
   - 6 characters sampled from `ABCDEFGHJKMNPQRSTVWXYZ23456789` (30 characters; omits ambiguous `0/O`, `1/I/L`, and `U`; $30^6 = 729{,}000{,}000$ codes) using OS CSPRNG (`getrandom`) with unbiased rejection sampling (`< 240`).
   - Acts only as a short lookup key; knowledge of the code alone is insufficient to read the invite or submit answers.
2. **High-Entropy `token` & Role-Separated `host_secret`:**
   - Each session independently generates two 192-bit (`24`-byte, $\ge 128$-bit requirement) CSPRNG secrets encoded as 32-character URL-safe unpadded Base64 strings:
     - `token`: shared by the Host with intended Guests; authorizes reading the `JC1:` Offer (`GET /v1/sessions/{code}`) and submitting `JA1:` Answers (`POST /v1/sessions/{code}/answers`).
     - `host_secret`: retained exclusively by the Host; authorizes draining Guest Answers (`GET /v1/sessions/{code}/answers`) and terminating the session (`DELETE /v1/sessions/{code}`). Guests holding `token` cannot steal or intercept other Guests' answers or tear down the Host session.
3. **Constant-Time Verification:**
   - Both `X-JamConnect-Token` and `X-JamConnect-Host-Secret` are verified with `subtle::ConstantTimeEq` (`constant_time_eq`) to prevent timing side-channel leaks.
4. **End-to-End WebRTC Integrity:**
   - Even if an untrusted relay operator were compromised, the DTLS-SRTP SHA-256 certificate fingerprints inside `JC1:` / `JA1:` protect the direct WebRTC handshake, and zero music/MIDI audio/clock traffic ever traverses the relay.
   - The relay does not log tokens, host secrets, or SDP payloads.
   - Production deployments terminate TLS (`https://`) at a reverse proxy (Caddy/Nginx/Cloudflare/Fly) in front of `jamconnect-relay`.

---

## 7. `SignalingProvider` Integration

`jamconnector-signaling-relay` leaves `jamconnector-core` untouched:

- `RelayInvite { code, token, host_secret, compact_invite, expires_in_secs }`
- `RelayAnswer { code, token, compact_answer }`
- `RelaySignalingConfig { base_url, request_timeout, poll_wait }`
- `RelaySessionCode`
- `RelaySignalingClient` (async Tokio API):
  - `publish_invite(raw_offer_sdp) -> Result<PublishedSession, RelayError>`
  - `fetch_invite(code, token) -> Result<String, RelayError>`
  - `submit_answer(code, token, raw_answer_sdp) -> Result<(), RelayError>`
  - `poll_answers(code, host_secret, wait) -> Result<Vec<String>, RelayError>`
  - `delete_session(code, host_secret) -> Result<(), RelayError>`
- `RelaySignalingProvider` implements `jamconnector_core::SignalingProvider`:
  - `encode_invite`: compresses raw Offer SDP via `ServerlessQrSignaling`, publishes to `POST /v1/sessions`, caches Host session credentials (`code`, `token`, `host_secret`), and returns `RelayInvite`.
  - `decode_invite`: fetches `JC1:` from `GET /v1/sessions/{code}` using `token`, reconstructs raw Offer SDP via `ServerlessQrSignaling`, and binds Guest `(code, token)` on the provider.
  - `encode_answer`: compresses raw Answer SDP via `ServerlessQrSignaling` (`JA1:`), submits to `POST /v1/sessions/{code}/answers`, and returns `RelayAnswer`.
  - `decode_answer`: polls `GET /v1/sessions/{code}/answers` using the Host's `host_secret`, buffers any additional concurrent Guest answers locally, and reconstructs raw Answer SDP via `ServerlessQrSignaling`.
