# Project Brief (Original Request)

I am developing a platform and framework called **JamConnect**. JamConnect makes it possible to make music together with friends using different (simple or complex) music apps, each on their own phone, tablet, or computer.

JamConnect uses WebRTC to easily and securely establish peer-to-peer connections, where there is always 1 host and multiple guests. The host generates an invitation in their music app—specifically a code and a token, both as text and as a QR code. "Guests" can scan that QR code in their music app, or enter the code and token manually.

There is a JamConnect client (a module that is easy to integrate into existing or new applications) that handles the WebRTC connection and the transmission of MIDI information. The most important requirement is ensuring that every connected user runs "in sync," so friends can make music together in sync, each using their own app.

For example, one person might have a 303 app, another a drum app (707/808/909), an FM Synth app, a breakbeat app, an app that only modifies parameters of another user, or even a Music Visualizer app that is triggered and partially controlled by other users, connected to a TV (possibly even fed with the audio signals of all other users).

The host determines what guests are allowed to do:
* Start / Stop
* Change tempo
* Send MIDI Control Change (e.g., modifying a parameter of another user)
* Send MIDI Note On / Note Off
* Send pattern changes (between apps of the same type, e.g., two 303 apps where one user edits the sequence of another 303 user)

I have built a working prototype using JavaScript/TypeScript and HTML, consisting of the `JamConnector` module, a JamConnect Client (which handles part of the Web UI for inviting, connecting, etc.), and several demo apps (303, 909, FM synth). However, we also want to be able to connect desktop apps, for which JavaScript is not suitable.

Instead of maintaining multiple separate implementations (a JavaScript web version and, for example, a C++ desktop version), we strongly prefer a single implementation of `JamConnector`. Rust seems like a strong candidate for this. Via WebAssembly (WASM), the Rust client can be used in web apps, while for desktop apps a native Rust component/module/library can be used.

I would like your help drafting thorough specifications for JamConnect, which we can subsequently use to have JamConnect built.

Overview of the intended components:
* **JamConnector:** Module responsible for all network communication, inviting guests, connecting peers, enforcing permissions, seamless synchronization, and sending (among other things) MIDI data between peers. Built in Rust; must be usable for Web, Android, and Windows clients.
* **JamConnect Web Client:** Module providing the Web UI needed to set up a host session (an Invite button, generating a QR code, scanning a guest QR code, etc.) and to join a session (a Join button, a QR scanner for scanning an invitation, and generating a QR code for the host to accept the invitation).
* **JamConnect Android Client:** Similar to the web client, but for Android. Must be usable in Kotlin and Flutter, among others. Using Rust here as well is the obvious choice.
* **JamConnect Windows Client:** Similar to the web client, but for Windows. Must be usable in C# and C++, among others. Using Rust here as well is the obvious choice.

---

# Technical Specification: JamConnect (v1.2)

> **Revision History:**
> - **v1.0:** Initial architecture, wire protocol (`PROTOCOL_VERSION = 1`), clock sync, permissions, and 4-component roadmap.
> - **v1.1:** Incorporated pre-Phase 1 design refinements (wire `PROTOCOL_VERSION` remains `1`):
>   1. Added 16-byte mDNS UUID support (`CompactAddress::MdnsUuid`) to `CompactCandidate` for browser `.local` candidates.
>   2. Clarified synchronous Sans-IO `jamconnector-core` vs. asynchronous platform `WebRtcTransport` adapters.
>   3. Added `last_rtt_us` to `SyncPing` for Host roster reporting and defined a 5-second inactivity disconnect timeout.
>   4. Added explicit `TransportRequest::Pause { quantize }` alongside `Stop { quantize }` (which resets `anchor_beat` to `0.0`).
>   5. Introduced a `SignalingProvider` abstraction so Serverless QR/text-blob (`JC1:`/`JA1:`) ships in Phases 1–2 while Rendezvous plugs in later.
> - **v1.2:** Added `JamConnector` build-version introspection API (`JAMCONNECTOR_VERSION` / `connector_version()` / `getVersion()`) and specified the automated `main` Release workflow, incrementing SemVer tagging, GitHub Releases artifacts, and GitHub Pages webapp distribution (Section 10; wire `PROTOCOL_VERSION` remains `1`).

## 1. Objective & System Overview

**JamConnect** is a cross-platform framework for synchronized, peer-to-peer collaborative music-making across multiple devices (Web, Android, Windows) via WebRTC. One device acts as the **Host** (clock and permissions authority); multiple devices connect as **Guests** in a star topology.

The system consists of a single shared **Rust core (`JamConnector`)** containing all networking, synchronization, permission, and protocol logic, wrapped by thin platform-specific **Clients** for UI, camera/QR handling, and native bindings.

---

## 2. Architecture & Cross-Platform Strategy

### The Crucial Rust + WASM Architectural Decision
A native Rust WebRTC stack (such as `webrtc-rs`) does not compile to WebAssembly (`wasm32-unknown-unknown`), because browsers do not expose raw UDP sockets and instead provide their own `RTCPeerConnection` stack. To maintain **a single implementation** of all business logic, the Rust codebase is split via a **Sans-IO / Trait-based transport abstraction**:

| Crate / Layer | Responsibility | Target Platform |
|---|---|---|
| **`jamconnector-core`** | Protocol, state machine, clock synchronization, permissions engine, SDP compression, message routing. 100% platform-independent. | All (Web, Android, Windows) |
| **`jamconnector-transport-native`** | Implements the `Transport` trait using `webrtc-rs` (or `str0m`) over Tokio UDP sockets. | Android, Windows (and future iOS/macOS/Linux) |
| **`jamconnector-transport-wasm`** | Implements the `Transport` trait via `web-sys` on top of the native browser `RTCPeerConnection`. | Web (WASM) |
| **`jamconnector-bindings-wasm`** | `wasm-bindgen` layer with TypeScript definitions (`.d.ts`). | Web (JS/TS) |
| **`jamconnector-bindings-uniffi`** | Mozilla `UniFFI` for idiomatic Kotlin and Swift bindings; additionally `flutter_rust_bridge` (or FFI) for Flutter. | Android (Kotlin, Flutter) |
| **`jamconnector-bindings-cabi`** | C-ABI (`.dll` + `jamconnector.h` via `cbindgen`) + C# P/Invoke wrapper (`csbindgen`). | Windows (C++, C#, JUCE/VST) |
| **`jamconnector-signaling-relay`** | Optional stateless HTTP/1.1 Rendezvous relay server (`jamconnect-relay`) and `RelaySignalingProvider` (`ADR-001`). | Cloud/Self-Hosted Relay & Native Clients |

### 2.1 Cargo Workspace Structure

All Rust crates live in a single Cargo workspace to guarantee version lockstep across Web, Android, and Windows targets:

```text
jamconnect/
├── Cargo.toml                            # Workspace manifest & shared dependency versions
├── crates/
│   ├── jamconnector-core/                # Pure Sans-IO core (zero async runtime, zero sockets)
│   │   └── src/
│   │       ├── protocol.rs               # WireEnvelope, WireMessage, Permissions, CBOR codec
│   │       ├── clock.rs                  # NTP-style sync, RTT filter, clock slewing, SeqLock snapshot
│   │       ├── sdp.rs                    # SDP stripping, binary packing (IPv4/IPv6/mDNS), Deflate + Base45
│   │       ├── signaling.rs              # SignalingProvider trait & Serverless QR/text-blob provider
│   │       ├── state.rs                  # Host & Guest Sans-IO state machines
│   │       └── transport.rs              # Async WebRtcTransport adapter trait, CoreInput, CoreOutput
│   ├── jamconnector-sim/                 # Deterministic mock network (latency, jitter, packet loss)
│   ├── jamconnector-signaling-relay/     # Optional stateless Rendezvous HTTP relay + SignalingProvider
│   ├── jamconnector-transport-native/    # Tokio + webrtc-rs implementation of Transport
│   ├── jamconnector-transport-wasm/      # web-sys RTCPeerConnection implementation of Transport
│   ├── jamconnector-bindings-wasm/       # wasm-bindgen + TS types for Web Client
│   ├── jamconnector-bindings-uniffi/     # UniFFI (.udl / proc-macros) for Android Kotlin & Flutter
│   └── jamconnector-bindings-cabi/       # C-ABI (cbindgen) + C# wrapper (csbindgen) for Windows
└── clients/
    ├── web/                              # NPM package + Web Components UI
    ├── android-kotlin/                   # Jetpack Compose UI + CameraX QR
    ├── android-flutter/                  # Flutter Plugin + Widgets
    └── windows/                          # C++ headers, .NET NuGet package
```

**Workspace `Cargo.toml` (excerpt):**
```toml
[workspace]
resolver = "2"
members = [
    "crates/jamconnector-core",
    "crates/jamconnector-sim",
    "crates/jamconnector-transport-native",
    "crates/jamconnector-transport-wasm",
    "crates/jamconnector-bindings-wasm",
    "crates/jamconnector-bindings-uniffi",
    "crates/jamconnector-bindings-cabi",
]

[workspace.dependencies]
serde = { version = "1.0", features = ["derive"] }
serde_bytes = "0.11"
ciborium = "0.2"
bitflags = { version = "2.6", features = ["serde"] }
flate2 = "1.0"
base45 = "3.1"
```

### 2.2 Sans-IO Core, Async `WebRtcTransport` & `SignalingProvider`

`jamconnector-core` is **100% synchronous Sans-IO**: it never spawns threads, never calls `std::time::Instant::now()` directly, never pulls in an async runtime, and never performs network I/O. The platform driver (Tokio on native, browser event loop on WASM, or the deterministic simulator in tests) drives the core via discrete `CoreInput` events and executes the returned `CoreOutput` commands.

By contrast, WebRTC offer/answer creation and ICE gathering (up to 1,500 ms) are inherently asynchronous on both native (`webrtc-rs` / Tokio `Future`) and browsers (`web-sys` / JS `Promise`). Therefore, the platform adapter trait `WebRtcTransport` uses async handshake methods while keeping packet send/close synchronous, and `SignalingProvider` decouples invite/answer exchange from the underlying transport so Serverless QR/text-blob and future Rendezvous modes share one interface.

```rust
/// Logical WebRTC DataChannel selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelKind {
    Realtime, // ordered: false, maxRetransmits: 0
    Reliable, // ordered: true, reliable
}

/// Inputs fed into `JamCore` by the platform driver.
pub enum CoreInput {
    /// Periodic timer tick with current monotonic clock (microseconds).
    Tick { now_us: u64 },
    /// Raw CBOR bytes received from a peer's DataChannel.
    PacketReceived {
        peer_id: PeerId,
        channel: ChannelKind,
        now_us: u64,
        bytes: Vec<u8>,
    },
    /// WebRTC DataChannels for a peer are now open and ready.
    PeerConnected { peer_id: PeerId, now_us: u64 },
    /// WebRTC connection to a peer closed or timed out.
    PeerDisconnected { peer_id: PeerId, now_us: u64 },
    /// Local application command (Play, Pause, Stop, SetBpm, SendMidi, Kick, etc.) with timestamp.
    LocalCommand { now_us: u64, command: LocalCommand },
}

/// Outputs drained from `JamCore` and executed by the platform driver.
pub enum CoreOutput {
    /// Transmit serialized CBOR bytes over a peer's DataChannel.
    SendPacket {
        peer_id: PeerId,
        channel: ChannelKind,
        bytes: Vec<u8>,
    },
    /// Close the underlying WebRTC peer connection.
    ClosePeer { peer_id: PeerId },
    /// Deliver a high-level event to the host music application.
    AppEvent(AppEvent),
    /// Schedule the next `CoreInput::Tick` at or before `next_wakeup_us`.
    ScheduleWakeup { next_wakeup_us: u64 },
}

/// Platform-specific WebRTC adapter trait implemented by
/// `jamconnector-transport-native` (Tokio) and `jamconnector-transport-wasm` (JS Promises).
pub trait WebRtcTransport {
    type Error;

    /// Create a new RTCPeerConnection and asynchronously return the raw local SDP Offer
    /// (after ICE gathering completes or reaches the 1500 ms timeout).
    fn create_offer(
        &mut self,
    ) -> impl core::future::Future<Output = Result<(PeerId, String), Self::Error>>;

    /// Accept a remote SDP Offer, create the local Answer, and return raw SDP asynchronously.
    fn accept_offer(
        &mut self,
        remote_sdp: &str,
    ) -> impl core::future::Future<Output = Result<(PeerId, String), Self::Error>>;

    /// Complete the handshake on the Host using the Guest's raw SDP Answer.
    fn apply_answer(
        &mut self,
        peer_id: PeerId,
        remote_sdp: &str,
    ) -> impl core::future::Future<Output = Result<(), Self::Error>>;

    /// Send raw bytes over the specified DataChannel.
    fn send(&mut self, peer_id: PeerId, channel: ChannelKind, bytes: &[u8]) -> Result<(), Self::Error>;

    /// Close and clean up a peer connection.
    fn close(&mut self, peer_id: PeerId);
}

/// Pluggable signaling abstraction implemented by Serverless QR/text-blob (`JC1:`/`JA1:`)
/// in Phases 1–2, and extensible to Rendezvous relays or LAN mDNS without breaking changes.
pub trait SignalingProvider {
    type Error;
    type InvitePayload;
    type AnswerPayload;

    /// Encode or publish a Host SDP Offer into a shareable invite payload.
    fn encode_invite(&self, raw_offer_sdp: &str) -> Result<Self::InvitePayload, Self::Error>;

    /// Decode or fetch a Host SDP Offer from an invite payload.
    fn decode_invite(&self, invite: &Self::InvitePayload) -> Result<String, Self::Error>;

    /// Encode or publish a Guest SDP Answer for the Host.
    fn encode_answer(&self, raw_answer_sdp: &str) -> Result<Self::AnswerPayload, Self::Error>;

    /// Decode or fetch a Guest SDP Answer on the Host.
    fn decode_answer(&self, answer: &Self::AnswerPayload) -> Result<String, Self::Error>;
}
```

---

## 3. Network Topology & Connection Flow (Signaling)

### Topology
* **Star Topology:** Every Guest maintains a single direct WebRTC connection to the Host.
* **Advantage:** The Host remains the single source of truth for time, transport, and permissions. Messages from Guest A to Guest B route through the Host, which validates permissions and forwards them (typically adding only 1 to 3 ms on local Wi-Fi).

### Signaling Modes (Key Design Decision)
Establishing a WebRTC connection requires exchanging an **SDP Offer/Answer** and **ICE candidates**. Both flows sit behind the `SignalingProvider` trait:

1. **Fully Serverless (QR / Text Blob — Phases 1–2 Primary Mode):**
   * The Host generates a WebRTC Offer, waits for ICE gathering (with a max timeout of 1500 ms), strips unnecessary SDP lines, compresses the payload (CBOR + Deflate + Base45), and displays it as a **QR code (Error Correction Level L)** as well as a copyable text string (`JC1:...`).
   * The Guest scans the QR code (or pastes the text) and generates a compressed **Answer QR code / text string** (`JA1:...`).
   * The Host scans or pastes the Answer -> connection is active.
2. **Short Code + Token (Optional Rendezvous Mode — Phase 4):**
   * A full SDP cannot fit into a manually typed 6-character code. Because signaling is abstracted behind `SignalingProvider`, optional Rendezvous providers plug in without breaking changes to `jamconnector-core`:
     * **LAN Discovery (`jamconnector-signaling-lan`):** UDP multicast (`239.255.74.67:47470`) / broadcast beacon discovery + unicast CBOR `JCLAN1\0` exchange of compact `JC1:`/`JA1:` Offers and Answers behind `SignalingProvider` (supported on Android/Windows native clients, not directly from a browser without a local bridge).
     * **Stateless Signaling Relay (`jamconnector-signaling-relay`):** A minimal, open-source HTTP/1.1 long-poll relay (default **60-second TTL**, zero persistent storage, per-IP sliding-window rate limiting, 2 KiB payload cap, `subtle` constant-time token verification) that temporarily maps compact `JC1:`/`JA1:` Offer/Answer payloads to a 6-character unambiguous session code + high-entropy token and separate `host_secret`. All actual music and MIDI traffic remains 100% peer-to-peer via WebRTC. See [ADR-001-rendezvous-relay-signaling.md](ADR-001-rendezvous-relay-signaling.md) for the full REST API, security model, and `RelaySignalingProvider` specification.

### 3.1 SDP Compression & QR Encoding Algorithm

A raw browser WebRTC SDP with ICE candidates is typically **2,500 to 4,000 bytes**, which produces an unreadable, high-density QR code. To guarantee payloads **under 600 characters** (QR Version $\le 14$, Error Correction Level L, scannable in $< 1\text{ s}$), `jamconnector-core::sdp` does **not** compress raw SDP text; instead, it performs **semantic extraction and template reconstruction**:

1. **Semantic Extraction (`sdp_to_compact`):**
   Parse the raw RFC 8866 SDP and extract only the fields required for a DataChannel-only WebRTC connection:
   ```rust
   #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
   pub enum CompactAddress {
       /// Raw 4-byte IPv4 address.
       V4([u8; 4]),
       /// Raw 16-byte IPv6 address.
       V6([u8; 16]),
       /// Raw 16-byte UUID for browser-obfuscated `<uuid>.local` mDNS host candidates.
       /// Reconstructed as canonical hyphenated lowercase `<uuid>.local` during SDP rebuild.
       MdnsUuid([u8; 16]),
   }

   #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
   pub struct CompactSdp {
       pub ufrag: String,               // a=ice-ufrag (4..16 chars)
       pub pwd: String,                 // a=ice-pwd (22..32 chars)
       #[serde(with = "serde_bytes")]
       pub fingerprint: [u8; 32],       // Raw SHA-256 DTLS fingerprint (no colons/hex)
       pub setup: u8,                   // 0 = actpass, 1 = active, 2 = passive
       pub candidates: Vec<CompactCandidate>,
   }

   #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
   pub struct CompactCandidate {
       pub address: CompactAddress,
       pub port: u16,
       pub priority: u32,
       /// 0 = host, 1 = srflx, 2 = relay
       pub cand_type: u8,
   }
   ```
   *Candidate filtering rules:* Keep at most 4 UDP component-1 candidates (prioritizing IPv4 LAN `host` candidates, then `<uuid>.local` mDNS `host` candidates so clipboard-only desktop browser sessions work without camera/mic permission or STUN, followed by IPv4 `srflx`, IPv6 `host`/`srflx`, `relay`, and loopback fallback). Discard TCP candidates, link-local IPv4 (`169.254.x.x`) and IPv6 (`fe80::/10`) addresses, unspecified/zero-port candidates, duplicate candidates (keeping the highest priority), and redundant `raddr`/`rport` fields.

2. **Binary Serialization & Deflate:**
   * Serialize `CompactSdp` with CBOR (typical size: **110–185 bytes**).
   * Prefix with a 1-byte flags header (`0x00` = uncompressed, `0x01` = raw Deflate). Apply raw Deflate (`flate2`, level 9) only if it reduces byte length.
   * On decode, enforce a **4 KiB decompressed CBOR ceiling** to prevent Deflate decompression bombs and reject invalid/control-character ICE credentials.

3. **Base45 QR-Optimized Encoding:**
   * Encode the final bytes using **Base45** (RFC 9285, alphabet `0-9A-Z $%*+-./:`).
   * Because Base45 uses only characters from the **QR Alphanumeric mode** (11 bits per 2 characters), it is ~33% denser inside a QR code than Base64URL (which forces 8-bit Byte mode).
   * Prepend a 4-character prefix: `"JC1:"` for a Host Offer or `"JA1:"` for a Guest Answer. `ServerlessQrSignaling` trims surrounding clipboard whitespace and rejects role-prefix mismatches (`JC1:` vs. `JA1:`).
   * **Resulting QR string:** Typically **180–300 characters** (well below the 600-character limit).

4. **SDP Reconstruction (`compact_to_sdp`):**
   * Strip prefix, Base45-decode, optionally inflate, validate, and deserialize `CompactSdp`.
   * Interpolate the fields into a deterministic, standards-compliant CRLF (`\r\n`) WebRTC DataChannel SDP template (`a=group:BUNDLE 0`, `m=application 9 UDP/DTLS/SCTP webrtc-datachannel`, `a=mid:0`, `a=sctp-port:5000`, `a=max-message-size:262144`, `a=ice-options:trickle`, uppercase `a=fingerprint:sha-256 ...`, `a=candidate:...` lines with `CompactAddress::MdnsUuid` formatted back to `<uuid>.local`, placeholder `raddr 0.0.0.0 rport 0` — or `::` for IPv6 — on `srflx`/`relay` candidates per RFC 8839, and `a=end-of-candidates`).

### WebRTC Channels (DataChannels & Media)
Each peer connection opens two separate DataChannels with opposing delivery guarantees:

| Channel Name | Configuration | Purpose |
|---|---|---|
| **`jam-realtime`** | `ordered: false`, `maxRetransmits: 0` (UDP behavior) | Clock pings/pongs, MIDI Note On/Off, MIDI CC, visualizer triggers. Prevents *head-of-line blocking*. |
| **`jam-reliable`** | `ordered: true`, reliable | Handshake, live profile updates, permission updates, transport commands (Start/Stop/BPM), Pattern Transfers, peer roster. |
| **`jam-audio` (optional)** | On-demand audio-only WebRTC `MediaStreamTrack` (Opus 48 kHz stereo, `minptime=10`, AEC/AGC/NS disabled) | Negotiated post-handshake over `jam-reliable` (`AudioRoutingUpdate` / `AudioSignal`) only when enabled by Host to route audio to the designated **Mixer** peer (independent of `app_type`; optional Visualizer spectrum feed when Mixer runs a Visualizer), keeping initial QR SDPs `< 600` chars (see [`ADR-003`](ADR-003-webrtc-audio-streaming.md)). |

---

## 4. Clock Synchronization & Transport Engine

Synchronization is the core requirement of JamConnect. Sending traditional MIDI Clock pulses (24 PPQN) over Wi-Fi/WebRTC is unsuitable due to network jitter. JamConnect therefore uses a **deterministic timeline model** (similar to Ableton Link + NTP).

### 4.1 Clock Offset, RTT Estimation & Liveness
* Once authenticated via `Welcome`, each Guest continuously exchanges `SyncPing` / `SyncPong` packets over `jam-realtime`:
  * **Acquisition phase (first 5 seconds):** Every `250 ms` to achieve rapid lock.
  * **Steady-state phase:** Every `2000 ms` to track crystal drift without congesting Wi-Fi.
* Each `SyncPing` includes `last_rtt_us: u32` (the Guest's most recently measured RTT, `0` before the first valid sample) so the Host can accurately populate `PeerInfo.rtt_us` in `RosterUpdate` without sending separate reverse pings.
* **Liveness Timeout (5 seconds):** Both Host and Guest track the timestamp of the last packet received from each remote peer. If `5_000_000 µs` (5 seconds) elapses without any packet on either channel, the core emits `ClosePeer` and surfaces `PeerDisconnected` (on Host, followed by a `RosterUpdate`) or `HostDisconnected` (on Guest).
* Given Guest send time $t_1$, Host receive time $t_2$, Host send time $t_3$, and Guest receive time $t_4$ (all in `u64` monotonic microseconds):
  $$RTT = (t_4 - t_1) - (t_3 - t_2)$$
  $$\theta = \frac{(t_2 - t_1) + (t_3 - t_4)}{2}$$
  where $\theta$ is the estimated offset such that $t_{\text{host}} \approx t_{\text{local}} + \theta$.

### 4.2 Jitter Filtering & Clock Slewing Algorithm
Wi-Fi networks exhibit asymmetric queuing spikes. To prevent jitter from destabilizing musical timing:

1. **Sliding Window & Lowest-RTT Selection:**
   * Maintain a ring buffer of the last $N = 16$ valid samples `(rtt_us, offset_us)`.
   * Discard any sample where $RTT > 250{,}000\,\mu\text{s}$ (250 ms) or where `seq` is out of order.
   * Sort the window by `rtt_us` ascending and select the fastest $K = 5$ samples (lowest-jitter path).
   * Compute the **median** of those $K = 5$ offsets as `target_offset_us`.
2. **Clock Slewing (Smooth Phase Correction):**
   * **Initial Lock:** On the first 3 valid samples, snap `current_offset_us = target_offset_us` immediately.
   * **Large Discontinuity ($|\text{target} - \text{current}| > 50{,}000\,\mu\text{s}$):** E.g., after a phone wakes from sleep—snap immediately and emit `AppEvent::SyncQualityChanged`.
   * **Steady-State Slewing:** On every `Tick` (elapsed $\Delta t$ seconds), move `current_offset_us` toward `target_offset_us` clamped to a maximum slew rate of **$\pm 1{,}500\,\mu\text{s/s}$** ($\pm 1.5\text{ ms/s}$). This corresponds to a $0.15\%$ pitch/tempo adjustment, which is imperceptible to musicians while eliminating drift.

### 4.3 Deterministic Transport State
Instead of broadcasting "ticks," the Host shares a compact `TransportState`:
* `is_playing: bool`
* `bpm: f64`
* `anchor_host_time_us: u64` (Host monotonic timestamp in microseconds when the current state took effect)
* `anchor_beat: f64` (Exact beat position at `anchor_host_time_us`)
* `quantum: u8` (Bar/phase length, e.g., `4` for 4/4 time)

Every connected app computes its exact beat position locally at any instant without network traffic:
$$\text{current\_beat} = \text{anchor\_beat} + \frac{(t_{\text{local}} + \text{current\_offset\_us} + \text{audio\_latency\_comp\_us}) - \text{anchor\_host\_time\_us}}{60{,}000{,}000 / \text{bpm}}$$

**Stop vs. Pause semantics:**
* **`Stop { quantize }`:** Sets `is_playing = false` and resets `anchor_beat = 0.0` at `anchor_host_time_us` (matching the existing JS prototype behavior).
* **`Pause { quantize }`:** Sets `is_playing = false` while freezing `anchor_beat` at the exact beat reached at `anchor_host_time_us`, so a subsequent `Play` resumes cleanly from that beat.

### 4.4 Scheduled (Quantized) Changes
* Any Play, Pause, Stop, or BPM change always includes a **future execution timestamp** (`anchor_host_time_us` = `now + 150ms` or aligned to the next beat/bar boundary).
* Each client schedules the change locally in its own audio scheduler (Web Audio `AudioContext.currentTime` or native audio callback).
* **Audio Latency Compensation:** Each client provides a configurable local offset (`-200 ms` to `+200 ms`) to compensate for differences across speakers, headphones, and Android audio stacks.

### 4.5 Audio-Thread Safety (Lock-Free SeqLock Snapshot)
`JamConnector` must never lock a mutex or allocate memory on the audio thread:
* Network I/O runs on a background thread (native) or event loop (WASM).
* `jamconnector-core::clock` publishes `ClockSnapshot` (`current_offset_us`, `TransportState`, optional `previous_transport` for seamless evaluation prior to a future-scheduled `anchor_host_time_us`, and `audio_latency_comp_us`) through a **100% safe, zero-`unsafe` atomic-word SeqLock** (`clock_channel` → `(ClockWriter, ClockReader)`). Single-writer exclusivity is enforced at compile time via `ClockWriter::publish(&mut self, ...)`.
* The audio thread calls `ClockReader::get_clock_state()` in $O(1)$ time with zero blocking and zero heap allocations; if a concurrent write occurs, the reader retries immediately (typically $< 50\text{ ns}$).
* Incoming MIDI events (`ScheduledMidiEvent` for Notes and 7-bit/14-bit CCs with pre-computed `scheduled_local_time_us`) are pushed into a **zero-`unsafe`, power-of-two SPSC lock-free ring buffer** (`midi_ring_buffer::<N>()` → `(MidiProducer<N>, MidiConsumer<N>)`, packed into two `AtomicU64` words per slot with zero heap allocations on push/pop).

---

## 5. Permissions Model & Security

### Permissions Matrix (Host-Managed)
The Host manages a permissions bitmask per Guest, as well as a default profile for newly joined Guests:

| Permission (Flag) | Description |
|---|---|
| `CAN_TRANSPORT` | Allowed to issue global Start / Stop / Pause commands. |
| `CAN_TEMPO` | Allowed to change the global BPM. |
| `CAN_SEND_CC` | Allowed to send MIDI Control Change messages to other peers. |
| `CAN_SEND_NOTES` | Allowed to send MIDI Note On / Note Off messages to other peers. |
| `CAN_SEND_PATTERN` | Allowed to send full patterns to compatible apps. |
| `CAN_STREAM_AUDIO` | Allowed to attach a WebRTC `jam-audio` track to the Host-designated Mixer peer (independent of `app_type`). |

### Enforcement & Security
* **Dual Enforcement:** The Guest client receives its own permissions to disable restricted UI controls, while the **Host re-validates every incoming message** and drops unauthorized commands (returning a `PermissionDenied` error code).
* **Encryption & Authentication:** WebRTC enforces DTLS-SRTP by default. The DTLS fingerprint is embedded in the exchanged QR code/SDP, preventing man-in-the-middle attacks.
* **Session Management:** The Host can mute (revoke permissions) or kick (`KickPeer`) any Guest at any time.

---

## 6. Wire Protocol Specification (v1.0)

All messages are serialized in a compact binary format (**CBOR**, RFC 8949, via Rust `serde` — with Postcard as an optional future alternative — prefixed with a `protocol_version: u8` header for backwards compatibility).

### App Capability Manifest (`PeerHello`) & Live Profile Updates (`PeerProfileUpdate`)
Immediately after both `jam-reliable` and `jam-realtime` open (and the transport has stored both channel handles and armed pre-ready packet buffering before emitting `PeerConnected`), each Guest sends its identity and capabilities on `jam-reliable`, and waits for `Welcome` before transmitting `SyncPing` or other session messages on `jam-realtime`:
* `peer_id`: Unique session ID (assigned by Host as `u32` in `Welcome`; `0` for Host)
* `display_name`: User's display name (sanitized: trimmed, max 64 Unicode chars; blank fallback `"Jammer"` for Guests and live updates, `"Host"` on initial `HostCore::new`)
* `app_type`: Standardized string, e.g., `"jam303"`, `"jam909"`, `"jam-fm"`, `"controller"`, `"visualizer"` (trimmed, max 64 chars, blank fallback `"unknown"`)
* `app_version`: SemVer string (`PeerHello` only)
* `supported_cc`: Optional list of controllable parameters (CC number, name, min/max, `is_14bit`) — allowing a generic controller app or music visualizer to dynamically discover parameters for each peer. Sanitized: capped at 128 entries, drops `cc > 127`, trims/caps `name` to 64 chars (fallback `"CC"`), clamps `min`/`max` to `0..=16_383` (14-bit) or `0..=127` (7-bit) with `min <= max`.
* `pattern_schema`: Version identifier for the pattern format (trimmed, max 64 chars, empty -> `None`; enables compatible apps to safely exchange sequences).

After joining, either Host or Guest may change `display_name`, `app_type`, `supported_cc`, or `pattern_schema` live without restarting the session via `LocalCommand::UpdatePeerProfile(PeerProfileUpdate)` (reusing `AppEvent::RosterUpdated`). This additive `jam-reliable` message keeps `PROTOCOL_VERSION = 1`. Updates issued by a Guest during `GuestPhase::Handshaking` (after `PeerHello` and before `Welcome`) are buffered and flushed immediately once `Welcome` transitions the Guest to `Connected`; disconnect/reset paths clear the pending flag. Text fields strip control, zero-width, and BiDi format codepoints before trimming and truncating to 64 chars (with fallbacks `"Jammer"`, `"unknown"`, `None`, and `"CC"`), and `supported_cc` deduplicates by `cc` (first-wins) before enforcing the 128-entry cap.

### Core Messages Overview

| Message Type | Channel | Key Fields |
|---|---|---|
| `SyncPing` / `SyncPong` | `jam-realtime` | `seq`, `t_client_send_us`, `last_rtt_us`, `t_host_recv_us`, `t_host_send_us` |
| `TransportRequest` / `TransportState` | `jam-reliable` | `revision`, `is_playing`, `bpm`, `anchor_beat`, `anchor_host_time_us`, `quantum` |
| `MidiNote` | `jam-realtime` | `target` (specific or broadcast), `channel`, `note`, `velocity`, `is_on`, `scheduled_beat` |
| `MidiCC` | `jam-realtime` | `target`, `channel`, `cc`, `value` (0–127 or 14-bit), `is_14bit` |
| `PatternChange` | `jam-reliable` | `target`, `app_type`, `schema_version`, `payload`, `apply_at_beat` |
| `PermissionsUpdate` | `jam-reliable` | `target_peer`, `permissions` (bitmask) |
| `PeerProfileUpdate` | `jam-reliable` | `display_name`, `app_type`, `supported_cc`, `pattern_schema` |
| `RosterUpdate` | `jam-reliable` | List of active peers with `app_type`, permissions, RTT, and capabilities |

### 6.1 Framing, Serialization & Channel Rules
* **Serialization:** **CBOR (RFC 8949)** using `serde` + `ciborium` (or `minicbor` for zero-copy decoding). CBOR natively supports binary byte strings (`serde_bytes`), variable-length integers, and `no_std` / WASM targets.
* **MTU & Pre-Decode Size Caps:** Every `jam-realtime` datagram must stay **under 1,200 bytes** (`MAX_REALTIME_DATAGRAM_BYTES`) to avoid UDP/SCTP fragmentation and minimize jitter. Every `jam-reliable` envelope is capped at **64 KiB** (`MAX_RELIABLE_MESSAGE_BYTES = 65_536`) before CBOR decoding on both Host (rejecting with `MalformedPacket`) and Guest (dropping), safely exceeding `MAX_AUDIO_SDP_BYTES` (32 KiB) and aligning with common cross-browser SCTP reliable message limits.
* **Timestamps:** All wire timestamps use **`u64` monotonic microseconds** rather than `f64` milliseconds to prevent floating-point drift during multi-hour sessions.
* **Envelope:** Every WebRTC DataChannel message is a single CBOR-encoded `WireEnvelope`.

| Channel | WebRTC Config | Allowed Messages |
|---|---|---|
| **`jam-realtime`** | `ordered: false`, `maxRetransmits: 0` | `SyncPing`, `SyncPong`, `MidiNote`, `MidiCC` |
| **`jam-reliable`** | `ordered: true`, reliable | `PeerHello`, `Welcome`, `RosterUpdate`, `PeerProfileUpdate`, `TransportRequest`, `TransportState`, `PatternChange`, `PermissionsUpdate`, `AudioRoutingUpdate`, `AudioSignal`, `KickPeer`, `ProtocolError`, `Goodbye` |

### 6.2 Core Types & Permission Bitmasks

```rust
use bitflags::bitflags;
use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u8 = 1;

/// 0 = Host, 1..u32::MAX - 1 = Guests
pub type PeerId = u32;
pub const HOST_PEER_ID: PeerId = 0;

bitflags! {
    /// Host-managed permissions bitmask per Guest.
    /// Serialized as a single unsigned integer (`u32`) in CBOR.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
    #[serde(transparent)]
    pub struct Permissions: u32 {
        const NONE             = 0b0000_0000;
        const CAN_TRANSPORT    = 0b0000_0001; // Global Play / Stop / Pause
        const CAN_TEMPO        = 0b0000_0010; // Global BPM changes
        const CAN_SEND_CC      = 0b0000_0100; // MIDI Control Change to peers
        const CAN_SEND_NOTES   = 0b0000_1000; // MIDI Note On / Off to peers
        const CAN_SEND_PATTERN = 0b0001_0000; // Pattern sync to compatible apps
        const CAN_STREAM_AUDIO = 0b0010_0000; // Attach WebRTC audio track

        const DEFAULT_GUEST    = Self::CAN_SEND_CC.bits()
                               | Self::CAN_SEND_NOTES.bits();
        const ALL              = 0b0011_1111;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TargetPeer {
    /// Deliver to all connected peers except the sender.
    Broadcast,
    /// Deliver only to the Host.
    Host,
    /// Deliver to a specific peer (routed via Host).
    Peer(PeerId),
}
```

### 6.3 Envelope & Message Enum

Using short field names (`v`, `s`, `m`) keeps CBOR map overhead minimal without sacrificing self-describing debuggability.

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireEnvelope {
    /// Protocol version (must equal PROTOCOL_VERSION).
    #[serde(rename = "v")]
    pub version: u8,
    /// Sender PeerId (set/verified by Host; 0 before Welcome).
    #[serde(rename = "s")]
    pub sender: PeerId,
    /// Concrete message payload.
    #[serde(rename = "m")]
    pub message: WireMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", content = "d")]
pub enum WireMessage {
    // --- Handshake & Session (jam-reliable) ---
    #[serde(rename = "hello")]
    PeerHello(PeerHello),
    #[serde(rename = "welcome")]
    Welcome(Welcome),
    #[serde(rename = "roster")]
    RosterUpdate(RosterUpdate),
    #[serde(rename = "profile")]
    PeerProfileUpdate(PeerProfileUpdate),
    #[serde(rename = "kick")]
    KickPeer(KickPeer),
    #[serde(rename = "bye")]
    Goodbye,

    // --- Clock Sync (jam-realtime) ---
    #[serde(rename = "ping")]
    SyncPing(SyncPing),
    #[serde(rename = "pong")]
    SyncPong(SyncPong),

    // --- Transport (jam-reliable) ---
    #[serde(rename = "tx_req")]
    TransportRequest(TransportRequest),
    #[serde(rename = "tx_state")]
    TransportState(TransportState),

    // --- Musical Data ---
    #[serde(rename = "note")]
    MidiNote(MidiNote),               // jam-realtime
    #[serde(rename = "cc")]
    MidiCC(MidiCC),                   // jam-realtime
    #[serde(rename = "pat")]
    PatternChange(PatternChange),     // jam-reliable

    // --- On-Demand Audio Streaming (jam-reliable, ADR-003) ---
    #[serde(rename = "audio_route")]
    AudioRoutingUpdate(AudioRoutingState),
    #[serde(rename = "audio_sig")]
    AudioSignal(AudioSignal),

    // --- Governance & Errors (jam-reliable) ---
    #[serde(rename = "perms")]
    PermissionsUpdate(PermissionsUpdate),
    #[serde(rename = "err")]
    ProtocolError(ProtocolError),
}
```

### 6.4 Payload Struct Definitions

#### Handshake & Peer Manifest

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerHello {
    pub display_name: String,
    /// Standardized app identifier, e.g. "jam303", "jam909", "jam-fm", "controller", "visualizer"
    pub app_type: String,
    /// SemVer string, e.g. "1.2.0"
    pub app_version: String,
    /// Optional CC parameters exposed for remote controller apps
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_cc: Vec<CcParameterSpec>,
    /// Schema ID for pattern exchange, e.g. "jam303.pattern.v1"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern_schema: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerProfileUpdate {
    pub display_name: String,
    /// Standardized app identifier, e.g. "jam303", "jam909", "jam-fm", "controller", "visualizer"
    pub app_type: String,
    /// Optional CC parameters exposed for remote controller apps and visualizers
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_cc: Vec<CcParameterSpec>,
    /// Schema ID for pattern exchange, e.g. "jam303.pattern.v1"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern_schema: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CcParameterSpec {
    pub cc: u8,          // 0..=127
    pub name: String,    // e.g. "Cutoff", "Resonance"
    pub min: u16,        // 0..=16383 (7-bit uses 0..=127)
    pub max: u16,
    pub is_14bit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Welcome {
    pub assigned_peer_id: PeerId,
    pub permissions: Permissions,
    pub transport: TransportState,
    pub host_time_us: u64,
    pub roster: Vec<PeerInfo>,
    #[serde(default)]
    pub audio_routing: AudioRoutingState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerInfo {
    pub peer_id: PeerId,
    pub display_name: String,
    pub app_type: String,
    pub permissions: Permissions,
    pub rtt_us: u32,
    pub pattern_schema: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_cc: Vec<CcParameterSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RosterUpdate {
    pub peers: Vec<PeerInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KickPeer {
    pub reason: String,
}
```

#### On-Demand Audio Routing & Signaling (`jam-audio`, `ADR-003`)

The **Mixer** role is strictly keyed by `PeerId` (`0` = Host, `>0` = Guest) and has **zero relation to `app_type`**. Any peer—instrument, `controller`, `visualizer`, or custom—may hold the Mixer role and present Mixer controls whenever `enabled == true && assigned_peer_id == mixer_peer_id`.

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AudioRoutingState {
    pub enabled: bool,
    /// Designated Mixer peer receiving `jam-audio` tracks (`0` = Host, `>0` = Guest).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mixer_peer_id: Option<PeerId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AudioSignalKind {
    Offer {
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    IceCandidate {
        candidate: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mline_index: Option<u16>,
    },
    Stop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioSignal {
    pub target: TargetPeer,
    pub signal: AudioSignalKind,
}
```

#### Clock Synchronization

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPing {
    pub seq: u32,
    /// Guest monotonic timestamp when ping was sent (microseconds).
    pub t_client_send_us: u64,
    /// Guest's most recently measured RTT in microseconds (0 before first sample).
    /// Allows the Host to populate `PeerInfo.rtt_us` in `RosterUpdate`.
    #[serde(default)]
    pub last_rtt_us: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncPong {
    pub seq: u32,
    /// Echoed Guest send timestamp.
    pub t_client_send_us: u64,
    /// Host monotonic timestamp when ping was received.
    pub t_host_recv_us: u64,
    /// Host monotonic timestamp when pong was transmitted.
    pub t_host_send_us: u64,
}
```

#### Deterministic Transport

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum QuantizeGrid {
    /// Apply after a fixed network lead time (e.g., 150 ms).
    Immediate,
    /// Align to the next integer beat boundary.
    NextBeat,
    /// Align to the next bar boundary (multiple of `quantum`).
    NextBar,
}

/// Guest -> Host request to change transport (validated against permissions).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum TransportRequest {
    Play { quantize: QuantizeGrid },
    /// Stops playback and freezes `anchor_beat` at the transition beat.
    Pause { quantize: QuantizeGrid },
    /// Stops playback and resets `anchor_beat` to `0.0`.
    Stop { quantize: QuantizeGrid },
    SetBpm { bpm: f64, quantize: QuantizeGrid },
}

/// Host -> All authoritative timeline anchor.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct TransportState {
    /// Monotonic revision counter to ignore stale updates.
    pub revision: u64,
    pub is_playing: bool,
    pub bpm: f64,
    /// Host monotonic time (us) at which this state takes effect.
    pub anchor_host_time_us: u64,
    /// Exact beat position at `anchor_host_time_us`.
    pub anchor_beat: f64,
    /// Beats per bar (e.g., 4 for 4/4 time).
    pub quantum: u8,
}
```

#### Musical Data (MIDI & Patterns)

```rust
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MidiNote {
    pub target: TargetPeer,
    pub channel: u8,               // 0..=15
    pub note: u8,                  // 0..=127
    pub velocity: u8,              // 0..=127 (0 with is_on=false for Note Off)
    pub is_on: bool,
    /// Optional musical beat timestamp for sample-accurate scheduling.
    /// If None, play immediately upon arrival.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_beat: Option<f64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MidiCC {
    pub target: TargetPeer,
    pub channel: u8,               // 0..=15
    pub cc: u8,                    // 0..=127
    /// 0..=127 for standard 7-bit MIDI, or 0..=16383 for 14-bit high-res.
    pub value: u16,
    pub is_14bit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatternChange {
    pub target: TargetPeer,
    pub app_type: String,
    pub schema_version: String,
    /// Beat boundary at which the receiving app should swap to this pattern.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_at_beat: Option<f64>,
    /// Opaque binary payload (encoded as CBOR byte string, not integer array).
    #[serde(with = "serde_bytes")]
    pub payload: Vec<u8>,
}
```

#### Permissions & Errors

```rust
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PermissionsUpdate {
    pub target_peer: PeerId,
    pub permissions: Permissions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorCode {
    UnsupportedVersion,
    PermissionDenied,
    UnknownTargetPeer,
    SchemaMismatch,
    MalformedPacket,
    RateLimited,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub detail: String,
}
```

### 6.5 CBOR Wire Representation Examples

Below are RFC 8949 CBOR diagnostic representations and encoded sizes for the most frequent packets:

**`SyncPing` (~60 bytes on the wire)**
```cbor
{
  "v": 1,
  "s": 2,
  "m": {
    "t": "ping",
    "d": { "seq": 42, "t_client_send_us": 1845200100, "last_rtt_us": 14200 }
  }
}
```

**`MidiNote` (~78 bytes on the wire)**
```cbor
{
  "v": 1,
  "s": 2,
  "m": {
    "t": "note",
    "d": {
      "target": { "Peer": 3 },
      "channel": 0,
      "note": 36,
      "velocity": 110,
      "is_on": true,
      "scheduled_beat": 16.5
    }
  }
}
```

**`PatternChange` (binary `payload` uses CBOR Major Type 2 `h'...'` byte string)**
```cbor
{
  "v": 1,
  "s": 2,
  "m": {
    "t": "pat",
    "d": {
      "target": { "Peer": 4 },
      "app_type": "jam303",
      "schema_version": "jam303.pattern.v1",
      "apply_at_beat": 32.0,
      "payload": h'0100247F01002750...'
    }
  }
}
```

### 6.6 Host Validation & Routing Rules

The Host **always overwrites `envelope.sender`** with the authenticated `PeerId` of the WebRTC DataChannel it arrived on, preventing spoofing.

| Message | Allowed Sender | Required Flag | Host Action |
|---|---|---|---|
| `PeerHello` | Guest (once) | None | Sanitize profile & manifest, assign `PeerId`, reply `Welcome`, broadcast `RosterUpdate` |
| `PeerProfileUpdate` | Host or authenticated Guest | None | Sanitize `display_name` (fallback `"Jammer"`), `app_type` (fallback `"unknown"`), `pattern_schema`, and `supported_cc` (control/zero-width/BiDi stripped, `cc` deduplicated first-wins); skip broadcast if unchanged, otherwise auto-revoke any ineligible `ParamControl` grants/requests when `app_type` changes, update `PeerInfo`, and broadcast `RosterUpdate` |
| `ParamControl` (`Request` / `Response` / `Revoke`) | Eligible requester <-> target | None | Enforce app-type eligibility (`requester.app_type == "controller"` or matching non-`"unknown"` `app_type`); require explicit target `Response { accepted: true }` before allowing targeted remote `MidiCC`; auto-revoke and notify both peers on disconnect or incompatible `app_type` switch (additive to `PROTOCOL_VERSION = 1`, wire rename `"param_ctrl"`) |
| `SyncPing` | Guest | None | Record `last_rtt_us` & peer liveness timestamp, stamp `t_host_recv_us` / `t_host_send_us`, reply `SyncPong` immediately |
| `TransportRequest::Play / Pause / Stop` | Guest | `CAN_TRANSPORT` | Compute future `anchor_host_time_us` (`Stop` resets `anchor_beat = 0.0`; `Pause` freezes `anchor_beat`), increment `revision`, broadcast `TransportState` |
| `TransportRequest::SetBpm` | Guest | `CAN_TEMPO` | Re-anchor `anchor_beat` at transition time, increment `revision`, broadcast `TransportState` |
| `MidiNote` | Any | `CAN_SEND_NOTES` | Forward to `target` (or drop + send `PermissionDenied`) |
| `MidiCC` | Any | `CAN_SEND_CC` (+ active `ParamControl` grant if targeted) | Broadcast (`is_targeted: false`) carries verified `sender` telemetry for observers (e.g., Music Visualizer) without mutating unapproved instruments; unicast/targeted (`is_targeted: true`, packed into bit 4 of `ScheduledMidiEvent::word1` with zero allocation) requires an accepted `(sender, target)` grant and eligibility or is dropped with `PermissionDenied` |
| `PatternChange` | Any | `CAN_SEND_PATTERN` | Verify `schema_version` compatibility if unicast, forward to `target` |
| `AudioRoutingUpdate` | Host only | — | Enable/disable `jam-audio` and designate any peer (`0` or authenticated Guest) as **Mixer**, completely independent of `app_type` (`ADR-003`) |
| `AudioSignal` (`Offer` / `Answer` / `IceCandidate` / `Stop`) | Authorized sender <-> Mixer | `CAN_STREAM_AUDIO` (for Guest senders) | Enforce `CAN_STREAM_AUDIO` & active Mixer target, forward signaling packet between sender and Mixer |
| `PermissionsUpdate` / `KickPeer` | Host only | — | Apply state change (tearing down `jam-audio` if `CAN_STREAM_AUDIO` revoked), notify target Guest, broadcast `RosterUpdate` |

---

## 7. Specification of the 4 Components

### 7.1 `JamConnector` (Rust Core)
**Public API (conceptual, identical across all bindings):**
* **Metadata:** `get_version() -> &'static str` (`JAMCONNECTOR_VERSION` / `connector_version()` in Rust core; `getVersion()` on both the module and `JamConnector` instances in WASM/JS; audio-thread safe with zero allocations and zero locks)
* **Lifecycle:** `create_host(config)`, `create_guest(config)`, `disconnect()`
* **Signaling:** `create_invite() -> InvitePayload`, `accept_invite(payload) -> AnswerPayload`, `complete_handshake(answer)`
* **Profile:** `update_peer_profile(profile)` (`LocalCommand::UpdatePeerProfile` in Rust core; `NativeJamConnector::update_peer_profile` in native transport; `updatePeerProfile(profile)` in WASM/JS with camelCase outer keys `{ displayName, appType, supportedCc, patternSchema }`, reusing `CcParameterSpec.is_14bit`; updates live without restarting and reuses `AppEvent::RosterUpdated`)
* **Transport:** `play(quantize)`, `pause(quantize)`, `stop(quantize)`, `set_bpm(bpm, quantize)`, `get_clock_state() -> ClockSnapshot`
* **Data:** `send_midi_note(...)`, `send_midi_cc(...)`, `send_pattern(...)`
* **Optional Audio (`jam-audio`, `ADR-003`):** `set_audio_routing(enabled, mixer_peer_id)`, `get_audio_routing()`, `start_audio_stream(...)`, `stop_audio_stream(...)`
* **Host Management:** `set_peer_permissions(peer_id, flags)`, `kick_peer(peer_id)`
* **Events (Observer/Callback):** `on_peer_joined`, `on_peer_left`, `on_transport_changed`, `on_midi_received`, `on_pattern_received`, `on_permissions_changed`, `on_sync_quality_changed`, `on_audio_routing_changed`, `on_remote_audio`

### 7.2 `JamConnect Web Client`
* **Delivery:** Installable NPM package (`@jamconnect/web-client` under `clients/web/`, publishing `dist/` + `README.md` with exports `"."` -> `dist/index.js`/`dist/index.d.ts`, `"./wasm"` -> `dist/pkg/jamconnector_bindings_wasm.js`/`dist/pkg/jamconnector_bindings_wasm.d.ts`, and `"./pkg/*"` -> `dist/pkg/*` for Vite/Webpack/Rollup/esbuild and Vanilla ESM) and directly importable ES Modules hosted on **GitHub Pages** (`https://darzid.github.io/JamConnect-Rust/web/latest/index.js`), pairing compiled TypeScript/JS + `initJamConnector()` WASM loader + `jamconnector-bindings-wasm` (`wasm-bindgen` + Error-Correction-Level-L SVG QR renderer `renderQrSvg` + pure-Rust `rqrr` RGBA QR decoder `decodeQrRgba` + `getVersion()` + optional on-demand `jam-audio` Opus streaming) with a framework-agnostic **Web Component** (`<jam-connect-modal>` in Shadow DOM, working directly in Vanilla JS, React, Vue, or Svelte) and reusable `AudioMixerEngine` + pure audio/VU math helpers (`faderToGain`, `gainToDb`, `formatDb`, `computeRmsAndPeak`, `levelToVuNorm`, `vuSegmentState`, and VU constants) so any embedding app can mount Mixer controls whenever its local user holds the Mixer role regardless of `appType`.
* **State Controller & Mixer Helpers (`JamConnectController` & `AudioMixerEngine`):** Tracks `audioRouting: AudioRoutingState` on `ModalViewState` (synced via `connector.getAudioRouting()` on attach/`welcomeReceived`, updated on `audioRoutingChanged`, reset on `disconnect()`/`hostDisconnected`), exposes `isLocalMixer` (`connected && assignedPeerId !== null && audioRouting.enabled && audioRouting.mixerPeerId === assignedPeerId`), and provides Host-only `setAudioRouting(enabled, mixerPeerId)` and `assignMixerRole(peerId | null)` helpers. `AudioMixerEngine` wires a per-channel `DelayNode` (`source -> delay -> gain -> analyser -> masterGain -> masterAnalyser -> destination`) with `0`–`500 ms` latency-compensation delay (`MIN_CHANNEL_DELAY_MS`, `MAX_CHANNEL_DELAY_MS`, `clampChannelDelayMs`, `formatDelayMs`, `setChannelDelayMs`, and `delayMs` in `getChannelStates()`).
* **Host UI Flow:** Invite button -> displays WASM-rendered SVG QR code + copyable `JC1:` text -> opens webcam scanner (`getUserMedia` + native `BarcodeDetector`, with automatic built-in canvas + WASM `decodeQrRgba` fallback for Firefox/Safari or caller-supplied `QrFrameDecoder`) or paste box for Guest `JA1:` Answer -> displays XSS-safe text-node peer list (`renderPeerRosterSafe()`, with optional `RenderPeerRosterOptions`) featuring per-peer permission toggles (including `CAN_STREAM_AUDIO` / `Audio`), active `MIXER` badge, one-click Host `Assign Mixer` / `Unassign Mixer` button on every row (including Host self, independent of `appType`), kick button, connector version badge, and sync indicator (`ms`).
* **Guest UI Flow:** Join button -> opens QR scanner (or text input for pasting `JC1:` invite) -> displays `JA1:` Answer SVG QR code + copyable text back to the Host -> shows connection/sync status, connector version badge, active `MIXER` badge (regardless of `appType`), permission-gated transport controls, and audio latency compensation slider (`-200 ms` to `+200 ms`).
* **Live Profile & App-Type Switching:** Editing the display name or switching the active app profile (`jam303`, `jam909`, `jam-fm`, `controller`, `visualizer`) while connected calls `updatePeerProfile(...)` to broadcast the new identity, `app_type`, `supported_cc`, and `pattern_schema` immediately; all views (roster, status text, Dynamic Remote Controller, Mixer labels, and Music Visualizer parameter list) refresh from `RosterUpdated` strictly via `textContent`.
* **Music Visualizer Per-User Parameter Mapping:** Groups each connected peer's advertised `supported_cc` parameters (`displayName [appType]`, strictly via `textContent`) so the Visualizer user can independently enable/disable parameters and map `(peerId, cc) -> visualTarget` (`brightness`, `symmetry`, `trailDecay`, `hueShift`, `beatColor`, `beatGlow`). The central beat indicator supports independent color (`beatColor`) and radial glow (`beatGlow`) modulation driven by broadcast `MidiCC` telemetry (`is_targeted: false`) with verified `sender` intact, distinguishing peers running the same `app_type` without bypassing `#47` instrument consent gating. Stale mappings prune automatically on disconnect or `app_type` switches.

* **Jam Sessions, Persistent Username & Auto-Save (`#84`, evolving `#81`):**
  * On first visit, the web client generates a persistent random username (`user<7 digits>`, e.g. `user1357486`) stored in `localStorage` under `jamconnect.username.v1` and shared across all 5 instrument apps; users can edit it anytime.
  * Saved Rooms are renamed to **Jam Sessions** (`jamconnect.sessions.v1` storage & export schema, with seamless one-time migration from `jamconnect.rooms.v1` and backwards-compatible bundle import). Default session names use local creation timestamps (`"Jam Session YYYY-MM-DD HH:mm"`), and list rows render participants alongside the session name (e.g., `"Jam Session 2026-12-25 21:30 - Pete, Sam, Tom"`, strictly via `textContent`).
  * **Additive Host -> Guest Session Identity Sync (`SessionMetadata`):** `Welcome` carries an optional `session_meta: SessionMetadata` (`session_id`, `session_name`; omitted on the wire when empty via `skip_serializing_if`) and `WireMessage::SessionMetaUpdate(SessionMetadata)` (`t: "session_meta"`) propagates live Host renames over `jam-reliable` (`LocalCommand::SetSessionMeta`, `AppEvent::SessionMetaChanged`, keeping `PROTOCOL_VERSION = 1`). Guest-originated updates are rejected with `ErrorCode::PermissionDenied`. Guests automatically adopt the Host's `(sessionId, sessionName)` locally while preserving their own app snapshots.
  * **Zero-Glitch Auto-Save:** Starting as Host auto-creates a Jam Session if not reopening an existing one. When stopped, changes debounce into `localStorage` (`~1.5 s`, plus immediate flush on `pagehide` / `visibilitychange`). While playing, **zero `localStorage` writes occur** — dirty changes flush immediately when playback stops.
  * **Record Arm & `JamSessionRun` Automation Recording/Replay (`#85`):**
    * All 5 instrument apps (`jam303`, `jam909`, `jamFM`, `jamBREAKZ`, `jamBASS`) expose a Record Arm toggle (`#rec-arm-btn`, `aria-pressed`) next to Play/Stop.
    * **Always-On In-Memory Buffering:** Pressing Play starts an in-memory `AutomationRecorder` (zero storage I/O while playing) seeded with `initialSnapshot` (+ `initialMixer` when local peer is Mixer) at beat `0.0` (`0:0:0`). Full-change beat-stamped event tuples are captured for synth/FX parameters (`'p'`, including local UI, local MIDI, and accepted `#47` targeted remote CC), BPM (`'b'`), swing (`'w'`), master volume (`'v'`), pattern/mute/solo/preset state (`'pat'`), and mixer fader/mute/solo/delay (`'m'`), with consecutive duplicate suppression, `1/64`-beat continuous coalescing, and a `MAX_RUN_EVENTS = 100_000` safety cap (`truncated: true`).
    * **Pre-Arming & Retroactive Mid-Run Arming:** Users may arm before pressing Play or toggle Record Arm mid-run; if Record Arm is active when Stop is pressed, the buffered `JamSessionRun` is persisted asynchronously to **IndexedDB** (`RunStore`, DB `jamconnect-runs-v1`, object store `'runs'`, index `'bySessionId'`, with automatic in-memory fallback), a lightweight `SavedRunSummary` is appended to the Jam Session in `localStorage`, and the latest snapshot flushes. If unarmed on Stop, the buffer is discarded.
    * **Beat-Locked Replay, Echo Suppression & Touch Override:** Loading a run (`Load Run` / `Clear Run` / `Delete Run` inside each session row) restores `initialSnapshot` and arms `AutomationPlayer`, driven by `ClockLookaheadScheduler.onBeatTick`. Replayed events apply strictly locally (suppressing re-recording and `#47` CC/pattern network echo; Host `'b'` BPM changes still drive transport). Manually moving any control during replay marks it touched (`markTouched`) so live tweaks override automation for the remainder of that playback pass.
    * **Export / Import With Runs:** Optional `"Include Runs"` checkbox bundles full IndexedDB runs alongside `jamconnect.sessions.v1` JSON exports and imports up to `MAX_IMPORT_BUNDLE_WITH_RUNS_BYTES` (`16 MiB`), sanitized against prototype pollution and malformed events.

### 7.3 `JamConnect Android Client`
* **Rust Bindings (`jamconnector-bindings-uniffi`, `#29`):** Pure proc-macro **Mozilla UniFFI `0.33`** crate (`cdylib` + `rlib`, Kotlin package `com.jamconnect.uniffi`, `android = true`, `android_cleaner = true`, `java_8_compatible = true`, `generate_immutable_records = true`) wrapping `jamconnector-core` + `jamconnector-transport-native`. Exposes `JamConnector`, lock-free `JamClockHandle` (sharing the driver's monotonic epoch for Oboe audio callbacks), `JamAudioTrackHandle`, foreign traits `JamEventListener` and `AudioPacketListener`, `render_qr_svg`, `decode_qr_rgba`, `permission_flags`, and `get_version`. Built for `arm64-v8a`, `armeabi-v7a`, and `x86_64` (API 24+) via `scripts/build-android-uniffi.sh` (`cargo-ndk` + `uniffi-bindgen`).
* **Delivery:**
  * **Kotlin (`clients/android-kotlin/`, `#30`):** Android Archive (`jamconnect-release.aar`, `com.jamconnect.android`, `minSdk = 24`, `compileSdk = 35`) bundling `arm64-v8a`, `armeabi-v7a`, and `x86_64` `.so` libraries + generated `com.jamconnect.uniffi` bindings (`buildRustUniFFI` Gradle task wrapping `scripts/build-android-uniffi.sh`). Provides `JamSessionController` (`StateFlow<JamSessionUiState>`, Host/Guest pairing, Mixer assignment, `#47` param control consent, Host→Guest session metadata sync), Material 3 Compose `JamConnectBottomSheet` / `JamConnectPanel`, `CameraXQrScanner` + ZXing `QrCodeCodec` (EC-L QR generation & Y-plane decoding), and `AndroidSessionPowerLocks` (`PARTIAL_WAKE_LOCK` + `WIFI_MODE_FULL_LOW_LATENCY`).
  * **Flutter (`clients/android-flutter/`, `#31`):** Zero-dependency Flutter plugin (`jamconnect_android_flutter`) calling the shared Rust library via **`dart:ffi`** (`jamconnect_ffi_*` C symbols in `crates/jamconnector-bindings-uniffi/src/ffi.rs` for version, permissions, EC-L QR matrix encoding, and `rqrr` RGBA decoding) paired with an Android `MethodChannel`/`EventChannel` host (`JamConnectFlutterPlugin` wrapping `com.jamconnect.uniffi.JamConnector` with automatic `PARTIAL_WAKE_LOCK` + `WIFI_MODE_FULL_LOW_LATENCY`). Ships reusable `JamConnectPanel`, `showJamConnectBottomSheet`, and `JamQrMatrixView` widgets.
* **Audio Engine Architecture Decision (Android):** Native Android synth/drum apps recreating Jam303, Jam909, JamFM, JamBREAKZ, and JamBASS will use **Google Oboe** (low-latency AAudio / OpenSL ES audio I/O, Apache-2.0 licensed) driving real-time DSP callbacks rather than committing to AGPLv3/commercial JUCE dependencies. Every DSP primitive used across the five web apps (oscillators, ladder/SVF/biquad filters, envelopes, LFOs, waveshapers, delays, reverbs, dynamics, sample playback, sidechain Dynamic EQ, and FFT) maps cleanly to lightweight real-time C++/Rust DSP rendered through Oboe's `onAudioReady` callback.
  * **Reference Test App (`clients/android-kotlin/oboe-testapp/`, `#93`):** Gradle application module (`com.jamconnect.oboe.testapp`) using **Oboe `1.10.0`** Prefab (`LowLatency` / `Exclusive` stereo float stream with `AudioStreamErrorCallback` disconnect recovery) driving a pure C++17 lock-free, zero-allocation DSP engine (303-style acid voice + 909-style sync kick/tick + 16-step sequencer + 64-slot SPSC MIDI ring buffer) paired with a dark Material 3 Compose UI and `JamConnectBottomSheet`.
  * **Full Native JAM303 App (`clients/android-kotlin/jam303/`, `#97`):** Complete native port of the web Jam303 (`com.jamconnect.jam303`, **Oboe `1.10.0`**) featuring a PolyBLEP Saw/Square oscillator, 80 ms slide glide, 4-pole (-24 dB/oct) resonant ladder filter, Cutoff/Resonance LFOs (17 musical divisions), 1x/2x/4x oversampled distortion, tempo-synced stereo ping-pong delay, soft-knee compressor, master limiter, 128-sample oscilloscope, exact 35-byte `jam303.full.v1` codec, all 7 MIDI CCs (`94, 74, 71, 1, 80, 11, 77`), all 7 factory presets + custom `SharedPreferences` JSON presets, and a 4-tab brushed-silver/OLED Compose UI (`SOUND`, `SEQUENCER`, `JAM`, `AUDIO`).
* **UI Module:** Reusable screens/bottom sheets (Jetpack Compose for Kotlin; Widgets for Flutter) with built-in **CameraX + ML Kit / ZXing** QR scanner and QR generator.
* **Android-Specific Requirement:** Support for `WakeLock` / `WifiLock` during active sessions to prevent Android from throttling WebRTC connections or introducing jitter in power-saving mode.

### 7.4 `JamConnect Windows Client`
* **Delivery:**
  * **C++:** Native `jamconnector.dll` (x64 & ARM64) + `jamconnector.lib` + `jamconnector.h` (directly usable in JUCE VST3/Standalone apps and C++ engines).
  * **C# / .NET:** NuGet package with a safe managed wrapper around the C-ABI (usable in WPF, WinUI 3, Avalonia, Unity).
* **Windows-Specific UI Adaptation:** Desktops often lack a webcam or have one that is awkward to aim. The Windows Client therefore primarily supports:
  1. **Large on-screen QR display** (allowing phones to scan the desktop).
  2. **Clipboard Copy/Paste** for text invites and answers (ideal for local testing or sharing over chat).
  3. **Optional webcam scan** (via Windows Media Foundation) for scanning a phone's QR code.
  4. **Optional LAN discovery** for one-click joining of a Host on the same network.

---

## 8. Non-Functional Requirements & Acceptance Criteria

| Category | Requirements / Target Values |
|---|---|
| **Sync Accuracy** | Internal clock drift less than **5 ms** on local Wi-Fi (95th percentile), with no audible phasing after 30 minutes of continuous playback. |
| **QR Payload Size** | Compressed Offer/Answer string under **600 characters** (without audio track), ensuring QR codes scan within 1 second on phones in moderate lighting. |
| **CPU & Memory** | `JamConnector` consumes less than **2% CPU** on an average smartphone and performs zero memory allocations on the audio thread. |
| **Fault Tolerance** | If a Guest disconnects, the remaining peers continue unaffected. If the Host disconnects, all Guests receive a `HostDisconnected` event within 5 seconds and their local audio optionally continues (free-run) without crashing. |
| **Testability** | `jamconnector-core` must be fully unit- and integration-testable against a simulated network (configurable latency, jitter, and packet loss) without real WebRTC sockets. |

---

## 9. Recommended Implementation Phases

1. **Phase 1 – Core, Protocol & Simulator (`jamconnector-core`, `jamconnector-sim`):** Implement the Sans-IO state machine, CBOR protocol, permissions engine, SDP compression (IPv4/IPv6/mDNS), `SignalingProvider` trait (Serverless QR/text-blob provider), clock synchronization with slewing, and deterministic network simulation tests in Rust.
2. **Phase 2 – Web/WASM Parity:** Build `jamconnector-transport-wasm` + Web Client UI (Serverless QR/text-blob via `SignalingProvider`) and migrate the existing demo apps (303, 909, FM) onto the Rust/WASM core.
3. **Phase 3 – Native Transport & Windows:** Build `jamconnector-transport-native` + C-ABI/C# wrapper and test cross-platform sync between a browser Host and a Windows Client.
4. **Phase 4 – Android (Kotlin & Flutter) & Optional Rendezvous:** Add `cargo-ndk` + UniFFI/Flutter bindings and CameraX QR UI, including Wi-Fi jitter and latency tests on physical phones, plus optional Rendezvous `SignalingProvider` implementations (stateless relay / LAN mDNS).

---

## 10. Release Build, Versioning & Distribution

### 10.1 Automated `main` Release Pipeline
While `CI` (`.github/workflows/ci.yml`) gates every pull request and push on formatting, Clippy, unit/simulation tests, WASM compilation, and Web Client / release script tests, a dedicated **Release** workflow (`.github/workflows/release.yml`) runs automatically on every push/merge to `main` (and supports manual `workflow_dispatch` with an optional `patch` / `minor` / `major` increment selector).

### 10.2 Incrementing SemVer Strategy
Because `main` is protected by a pull-request ruleset, release versions are tracked via Git tags (`vMAJOR.MINOR.PATCH`) rather than direct commits to `main`:
1. Inspect existing `vMAJOR.MINOR.PATCH` tags and the workspace `[workspace.package].version` in `Cargo.toml`.
2. If no release tags exist yet, start at the `Cargo.toml` workspace version (e.g., `0.1.0`).
3. If tags exist and a PR intentionally raised `Cargo.toml` above the highest tag (e.g., `0.2.0` or `1.0.0`), adopt the higher `Cargo.toml` version; otherwise increment the highest tag (`patch` by default on `push`, or `minor`/`major` via `workflow_dispatch`).
4. Before building artifacts in the release runner, stamp the computed SemVer into `Cargo.toml`, `Cargo.lock` (workspace members only), `clients/web/package.json`, and the `JAMCONNECTOR_VERSION` build environment variable.
5. Verify the compiled WASM binary directly in Node by calling `getVersion()` and asserting it matches the computed release version.

### 10.3 Compile-Time Version Embedding in `JamConnector`
* `jamconnector-core` defines `pub const JAMCONNECTOR_VERSION: &str` using `option_env!("JAMCONNECTOR_VERSION")` with a fallback to `env!("CARGO_PKG_VERSION")`, exposed via `connector_version()` as well as `HostCore::version()`, `GuestCore::version()`, and `JamCore::version()` (all `const fn` returning `&'static str`, preserving the zero-allocation audio-thread invariant).
* `jamconnector-bindings-wasm` exposes `getVersion()` both as a module-level export and as an instance method on `JamConnector`.
* `@jamconnect/web-client` exposes `getVersion()` on `JamConnectorLike` / `JamConnectorWasmModule` and surfaces the attached connector version in `JamConnectController` (`ModalViewState.connectorVersion`) and `<jam-connect-modal>`.

### 10.4 Published Release Outputs (GitHub Releases & GitHub Pages)
Each successful `main` release publishes to both:
1. **GitHub Releases (`https://github.com/darzid/JamConnect-Rust/releases`):**
   * Annotated/lightweight Git tag `v<VERSION>` and corresponding GitHub Release with attached archives (`jamconnect-web-v<VERSION>.tgz`, `jamconnect-wasm-v<VERSION>.tar.gz`, and `SHA256SUMS.txt`).
2. **GitHub Pages (`https://darzid.github.io/JamConnect-Rust/`):**
   * Landing page (`index.html`) listing the latest version, commit SHA, wire protocol version, a prominent link to the interactive mobile-ready browser demo (`/demo/`), copyable webapp import snippets, live browser WASM version verification, all downloadable artifacts with sizes and SHA-256 checksums, and platform roadmap status.
   * Interactive 303/909 Rust/WASM studio demo at `/demo/` backed by the compiled WASM package at `/pkg/` (served over HTTPS so phone camera QR scanning, Web Audio, and WebRTC work out of the box), displaying the live `JamConnector` version badge.
   * Migrated standalone JamConnect-Rust instrument apps (`Jam303`, `Jam909`, `JamFM`, `JamBREAKZ`, `JamBASS`) at `/apps/` backed by the unified shared shell in `clients/web/apps/shared/` — including the inheritance-based `JamConnectApp`, the composition-based `JamSessionBridge` + `createMasterAudioTap` adapter (`#74`), and serverless **Jam Hibernation** (`#81`, `RoomStore` / `jamconnect.rooms.v1` JSON export/import + returning-peer permission & mixer auto-rehydration) — compiled to `clients/web/apps/dist/` with zero PeerJS/SystemJS/`eruda` dependencies; see [ADR-004](ADR-004-migrated-demo-apps.md). Canonical schemas for standalone apps: `jam-breakz` (`jam-breakz.full.v1`) and `jam-bass` (`jam-bass.full.v1`). `/apps/` deploys to GitHub Pages automatically via `.github/workflows/release.yml` on `main` (following retirement of the `rust-dev` branch).
   * Directly importable ES Module web package at `/web/latest/index.js` (and version-pinned `/web/v<VERSION>/index.js`) with sibling `pkg/jamconnector_bindings_wasm.js` + `pkg/jamconnector_bindings_wasm_bg.wasm` and `.d.ts` type declarations.
   * Machine-readable release manifest at `/manifest.json` and downloadable packages under `/downloads/`.
   * Future Windows (`.dll` / NuGet) and Android (`.aar` / Flutter) release jobs plug directly into the same release manifest and Pages index as Phases 3–4 land.
