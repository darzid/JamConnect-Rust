# JamConnect — Current State

> **Snapshot date:** 2026-12-18 · **Latest release:** `v0.1.9` (2026-12-18) · **Wire `PROTOCOL_VERSION`:** `1` · **Spec version:** v1.2
>
> This is a point-in-time status report. The [Technical Specification](Technical%20Specification%20JamConnect.md) remains the leading source of truth for design; this document records what is **actually built, verified, and still open**. Update it (or supersede it) when the picture changes materially.

---

## 1. Repositories

| Repo | Role | Status |
|---|---|---|
| [`darzid/JamConnect-Rust`](https://github.com/darzid/JamConnect-Rust) | Single Rust implementation of `JamConnector` + Web client + browser demo | **Active** (this repo) |
| [`darzid/JamConnect`](https://github.com/darzid/JamConnect) | Original JavaScript/TypeScript + PeerJS prototype | **Legacy / frozen** — last commit 2026-11-29 |

### 1.1 Legacy `JamConnect` (JS/TS prototype)

- Files: `jamconnect.js` (~77 KB, browser classic script), `jamconnect.ts` (~94 KB, typed port), `main.ts`, `log.ts`, `config.js` (SystemJS bootstrap), `test.html` / `testts.html` (manual demos using Tone.js 15.1.22).
- Signaling via **PeerJS** (session ID + auth token in invite/QR). Public classes: `JamConnector` (transport, BPM, MIDI, pattern/master updates, permissions) and `JamConnectClient` (invite/join UI, with `InviteJamGuestAction`, `JoinJamSessionAction`, `StartJamTransportAction`, `StopJamTransportAction`).
- Tests: `node --test test/` (virtual clock + in-memory fake PeerJS, no dependencies).
- CI: `.github/workflows/publish.yml` publishes `jamconnect.js` / `.ts` to GitHub Pages with an auto-incremented SemVer.
- `README.md` is a single heading (no documentation).
- Superseded by the Rust/WASM implementation; it exists to preserve the demo apps' history (303, 909, FM) and for behavioral reference.

---

## 2. JamConnect-Rust at a glance

Cross-platform, peer-to-peer synchronized music framework: **one Sans-IO Rust core** driven by a native (Tokio + `webrtc-rs`) or browser (`web-sys`) WebRTC transport. One **Host** (clock + permissions authority), many **Guests**, star topology; MIDI/clock traffic is 100 % peer-to-peer.

```text
crates/
  jamconnector-core/              Sans-IO core: protocol, clock sync, SDP compression, host/guest state machines
  jamconnector-sim/               Deterministic virtual-clock network simulator + tests
  jamconnector-transport-native/  Tokio + webrtc 0.17 transport and NativeJamConnector driver
  jamconnector-transport-wasm/    web-sys RTCPeerConnection transport
  jamconnector-bindings-wasm/     wasm-bindgen API (JamConnector, QR render/decode, getVersion)
  jamconnector-signaling-relay/   Optional stateless rendezvous relay server + client + SignalingProvider
  jamconnector-signaling-lan/     Optional LAN discovery (UDP multicast/broadcast) + SignalingProvider
clients/web/                      @jamconnect/web-client (TS, <jam-connect-modal>, AudioMixerEngine) + browser demo
Design/                           Spec, ADRs, development rules, this document
scripts/                          Release versioning, Pages generation, WASM version verification
```

Workspace: Rust edition 2024, MIT, version `0.1.0` in `Cargo.toml` (real version is stamped from git tags at release time). Roughly 21.9 k lines of Rust/TS/JS source across crates, web client, and demo.

---

## 3. Component status

Legend: ✅ implemented & tested · 🟡 partial · ⛔ not started

| Component | Status | Notes |
|---|---|---|
| **`jamconnector-core`** | ✅ | `protocol` (CBOR `WireEnvelope`/`WireMessage`, `Permissions` bitflags, `PROTOCOL_VERSION=1`), `clock` (NTP-style RTT/offset, 16-sample window, lowest-5 median, ±1.5 ms/s slew, zero-`unsafe` SeqLock `clock_channel`, SPSC `midi_ring_buffer`), `sdp` (`JC1:`/`JA1:` compact SDP, IPv4/IPv6/mDNS-UUID candidates, Deflate + Base45), `signaling` (`SignalingProvider`, `ServerlessQrSignaling`), `state` (`HostCore`, `GuestCore`, `JamCore`, rate limiting, 5 s liveness), `transport` (`CoreInput`/`CoreOutput`/`LocalCommand`/`AppEvent`, `WebRtcTransport`). Build version via `JAMCONNECTOR_VERSION` / `connector_version()`. |
| **`jamconnector-sim`** | ✅ | Deterministic latency/jitter/loss/reorder simulation; `state_machine_sim`, `audio_streaming_sim` tests. |
| **`jamconnector-transport-native`** | ✅ | `NativeWebRtcTransport`, `NativeJamConnector` async driver, Opus audio tracks (`NativeAudioTrackHandle`, `ReceivedAudioPacket`), `jam-realtime` / `jam-reliable` channels. Loopback + audio-streaming integration tests. Not yet exposed through any C-ABI/FFI layer. |
| **`jamconnector-transport-wasm`** | ✅ | Browser `RTCPeerConnection`, ICE gather timeout, audio track send/receive. |
| **`jamconnector-bindings-wasm`** | ✅ | JS API `JamConnector.createHost/createGuest`, `createInvite`, `acceptInvite`, `completeHandshake`, `play/pause/stop/setBpm`, `getClockState/getClockReading`, `sendMidiNote/CC`, `sendPattern`, permissions + `kickPeer`, audio routing (`setAudioRouting`, `startAudioStream`, `setRemoteAudioCallback`, …), `tick`, `renderQrSvg`, `decodeQrRgba`, `getVersion`. |
| **`jamconnector-signaling-relay`** | 🟡 | Complete as a standalone crate per [ADR-001](ADR-001-rendezvous-relay-signaling.md): `RelayServer`, `jamconnect-relay` binary (flags/env vars `--bind`, `--ttl-secs`, `--max-sessions`, `--max-payload-bytes`, `--rate-limit-*`, `--trust-forwarded-for`, `JAMCONNECT_RELAY_*`), `RelaySignalingClient`, `RelaySignalingProvider`. **Not wired into the web client, WASM bindings, or native driver** (no references outside the crate). |
| **`@jamconnect/web-client`** (`clients/web`) | ✅ | `<jam-connect-modal>` Shadow-DOM component, `JamConnectController`, QR scanner (native `BarcodeDetector` + WASM fallback), XSS-safe roster rendering, permission toggles, `AudioMixerEngine` + VU/fader math, `JamSessionStore` (`jamconnect.sessions.v1`, `#84`), `AutomationRecorder` / `AutomationPlayer` + IndexedDB `RunStore` (`jamconnect-runs-v1`, `#85`), ESM + `.d.ts` packaging with `./wasm` and `./pkg/*` exports. |
| **Browser studio demo** (`clients/web/demo` & `apps/`) | ✅ | 303 and 909 synths, FM synth, JamBREAKZ, JamBASS, dynamic remote controller, visualizer, step pattern editor, WebRTC audio mixer console. Mixer role is decoupled from `app_type` (#54). Jam Sessions auto-save (`#84`) and Record Arm / full-change automation recording & replay (`#85`) live in all 5 instrument apps on `rust-android-dev`. |
| **`jamconnector-bindings-uniffi`** (Android Kotlin/Flutter) | ✅ | UniFFI `0.33` proc-macro bindings (`com.jamconnect.uniffi`), `cargo-ndk` builds for `arm64-v8a`, `armeabi-v7a`, `x86_64` via `scripts/build-android-uniffi.sh`, full `JamConnector` + `JamClockHandle` + `JamEventListener` + `AudioPacketListener` + QR SVG/RGBA API (#29 on `rust-android-dev`). |
| **`jamconnector-bindings-cabi`** (Windows C/C++/C#) | ⛔ | Specified only; crate does not exist. |
| **`clients/android-kotlin`** | ✅ | Gradle `.aar` (`com.jamconnect.android`) bundling 3 ABIs + UniFFI bindings, Compose `JamConnectBottomSheet`/`JamConnectPanel`, CameraX + ZXing QR, `AndroidSessionPowerLocks` (#30 on `rust-android-dev`). |
| **`clients/android-kotlin/oboe-testapp`** | ✅ | Google Oboe `1.10.0` low-latency test app (`com.jamconnect.oboe.testapp`) with lock-free C++17 DSP engine (303 acid voice, 909 sync kick, 16-step sequencer, SPSC MIDI queue), Compose studio UI, host C++ & Kotlin unit tests, and `arm64-v8a` debug APK build (#93 on `rust-android-dev`). |
| **`clients/android-kotlin/jam303`** | ✅ | Full native Android JAM303 (`com.jamconnect.jam303`, Oboe `1.10.0`) with PolyBLEP TB-303 + 4-pole ladder filter, 2× LFOs, oversampled distortion, ping-pong delay, compressor, limiter, `jam303.full.v1` 35-byte codec, 7 MIDI CCs, 7 factory + custom presets, 4-tab hardware Compose UI, and CI preview APK publishing (#97 on `rust-android-dev`). |
| **`clients/android-flutter`** | ✅ | Flutter plugin (`jamconnect_android_flutter`) using zero-dep `dart:ffi` (`jamconnect_ffi_*`) + Android `MethodChannel`/`EventChannel`, reusable widgets, `WakeLock`/`WifiLock` (#31 on `rust-android-dev`). |
| **`clients/windows`** | ⛔ | Specified only. |
| **LAN discovery (`jamconnector-signaling-lan`)** | ✅ | Pure-std UDP multicast (`239.255.74.67:47470`) / broadcast beacon discovery + unicast CBOR `JCLAN1\0` Offer/Answer exchange behind `SignalingProvider` (`LanHostAdvertiser`, `LanGuestDiscoverer`, `LanSignalingProvider`; #34 on `rust-android-dev`). |

---

## 4. Protocol & behavior summary (as implemented)

- **Channels:** `jam-realtime` (unordered, `maxRetransmits: 0`; `SyncPing/Pong`, `MidiNote`, `MidiCC`; datagrams < 1,200 B) and `jam-reliable` (ordered; handshake, roster, transport, patterns, permissions, audio routing/signaling, kick, errors). Optional on-demand `jam-audio` Opus tracks ([ADR-003](ADR-003-webrtc-audio-streaming.md)).
- **Signaling:** serverless `JC1:` (offer) / `JA1:` (answer) via QR or paste; compact payloads typically 180–300 chars (limit 600).
- **Sync:** acquisition pings every 250 ms for 5 s then every 2 s; samples with RTT > 250 ms discarded; snap on > 50 ms discontinuity; otherwise slew ≤ 1.5 ms/s; 5 s liveness timeout.
- **Transport:** deterministic `TransportState` (`is_playing`, `bpm`, `anchor_host_time_us`, `anchor_beat`, `quantum`) with quantized, future-scheduled changes; `Stop` resets beat to 0, `Pause` freezes it.
- **Permissions:** `CAN_TRANSPORT`, `CAN_TEMPO`, `CAN_SEND_CC`, `CAN_SEND_NOTES`, `CAN_SEND_PATTERN`, `CAN_STREAM_AUDIO`; Host re-validates every message.
- **Audio routing:** Host-assigned **Mixer** peer (independent of `app_type`); senders open a 1-hop audio-only peer connection to the Mixer, signaled over `jam-reliable`; echo cancellation / AGC / noise suppression disabled, Opus stereo 48 kHz.
- **Relay:** 6-char code + 192-bit `token` + separate `host_secret`, 60 s TTL, 2 KiB payload cap, per-IP rate limiting, constant-time secret comparison.

---

## 5. Build, test, and release

### 5.1 Local commands

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --locked
cargo check -p jamconnector-core -p jamconnector-transport-wasm -p jamconnector-bindings-wasm --target wasm32-unknown-unknown --locked
(cd clients/web && npm run typecheck && npm test)
node --test scripts/test/release-scripts.test.mjs

# Browser demo
cd clients/web && npm run build:wasm && npm run serve:demo   # http://localhost:8080/demo/

# Relay server
cargo run -p jamconnector-signaling-relay --bin jamconnect-relay -- --help
```

Environment bootstrap for cloud/agent runs: `.agents/environment.json` → `.agents/setup-env.sh` (idempotent; secrets must be injected out-of-band, never hardcoded).

### 5.2 CI (`.github/workflows/ci.yml`)

Jobs `fmt`, `clippy`, `test`, `wasm-check`, `web-client` (typecheck, unit tests, WASM + TS build, NPM packaging test, `npm pack --dry-run`), gated by **`CI Gate`**.

### 5.3 Release (`.github/workflows/release.yml`)

Every push to `main` (or manual dispatch with `patch|minor|major`) computes the next `vMAJOR.MINOR.PATCH` tag, stamps it into manifests, runs tests, builds WASM + TS, verifies `getVersion()` in Node, packages archives + `SHA256SUMS.txt`, creates a GitHub Release, and deploys GitHub Pages:

- Landing / release index: https://darzid.github.io/JamConnect-Rust/
- Live demo: https://darzid.github.io/JamConnect-Rust/demo/
- ES module: https://darzid.github.io/JamConnect-Rust/web/latest/index.js

### 5.4 Verification at snapshot time

Run locally on 2026-12-18 (Node 22.23, stable Rust):

| Check | Result |
|---|---|
| `cargo test --workspace --locked` | ✅ 73 passed, 0 failed |
| `clients/web` `npm test` | ✅ 24 passed, 0 failed |
| `scripts/test/release-scripts.test.mjs` | ✅ 7 passed, 0 failed |
| Legacy `JamConnect`: `node --test test/jamconnect.test.mjs` | ✅ 16 passed, 0 failed |

Not run in this snapshot: `cargo fmt`, `clippy`, the `wasm32` check, `npm run build` (needs `wasm-pack`), and `test:packaging`. CI covers these on every PR.

> The legacy repo's header comment says `node --test test/`; on Node 22 that treats `test` as a module path and fails. Use `node --test test/jamconnect.test.mjs`.

---

## 6. Backlog (GitHub Issues)

Closed: #10–#24, #29–#31 & #34 (on `rust-android-dev`), #33, #35–#37, #40, #51, #54, #81, #84, #85 (Phases 1, 2, 3-native, relay, LAN discovery, audio streaming, mixer, Jam Sessions, Record Arm & IndexedDB automation runs, UniFFI Android bindings, Android Kotlin `.aar`, Android Flutter plugin).

| Phase | Open issue | Summary |
|---|---|---|
| 3 – Native & Windows | #25 | C-ABI library + headers (`jamconnector-bindings-cabi`) |
| | #26 | C#/.NET wrapper + NuGet |
| | #27 | Windows client UI (QR display, clipboard, optional webcam) |
| | #28 | Browser Host ↔ Windows native cross-platform sync test |
| 4 – Android, rendezvous & audio | #32 | Physical-device Wi-Fi jitter / CPU / QR scan / 30-min sync NFR verification |

---

## 7. Known gaps & documentation drift

1. **Spec vs. workspace:** the spec's workspace excerpt (§2.1) lists `jamconnector-bindings-uniffi` and `-cabi`; the real `Cargo.toml` has neither, but includes `jamconnector-signaling-relay` (which the excerpt omits).
2. **ADR numbering:** `ADR-001` and `ADR-003` exist; there is no `ADR-002`.
3. **Relay is not integrated** into any client; short-code joining is not available in the demo or web client yet.
4. **NFRs unverified on hardware:** the < 5 ms drift (P95), < 2 % CPU, and QR scan-time targets (spec §8) are covered by simulation only; physical-device verification is #32.
5. **Cargo version is `0.1.0`** by design (releases stamp versions from tags), so local builds report `0.1.0` unless `JAMCONNECTOR_VERSION` is set.
6. **README** lacks a crate map and does not link this document or the ADRs; the repo-root `README.md` and `clients/web/README.md` should be kept in sync with the spec's §7.2.
7. **Dependency note:** the workspace pins `webrtc = "0.17"` (Tokio). Upstream `webrtc-rs` `master` documentation now describes a Sans-I/O, runtime-injected `PeerConnectionBuilder` API (Tokio/smol/custom), which differs from the 0.17 API — expect migration work if the native transport is upgraded. (Checked via Context7 `/webrtc-rs/webrtc`.)
8. **Agent skills:** `.gemini/skills/` contains ~27 imported engineering/productivity skills (TDD, PR, triage, etc.) unrelated to runtime behavior.

---

## 8. Where to start

| I want to… | Read |
|---|---|
| Understand architecture, wire protocol, clock sync | [Technical Specification](Technical%20Specification%20JamConnect.md) |
| Contribute (branching, PRs, CI, wire-compat rules) | [DEVELOPMENT_RULES.md](DEVELOPMENT_RULES.md) |
| Run or deploy the relay | [ADR-001](ADR-001-rendezvous-relay-signaling.md) |
| Understand audio/mixer routing | [ADR-003](ADR-003-webrtc-audio-streaming.md) |
| Embed in a web app | [`clients/web/README.md`](../clients/web/README.md) |
