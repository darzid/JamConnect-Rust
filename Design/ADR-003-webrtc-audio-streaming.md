# ADR-003: Optional On-Demand WebRTC Audio Streaming (`jam-audio`)

- **Status:** Accepted
- **Related Issues:** `#35` (WebRTC `jam-audio` streaming), `#51` (Demo Audio Mixer console)
- **Wire Protocol Compatibility:** Additive to `PROTOCOL_VERSION = 1` (existing DataChannel-only peers remain unaffected)

---

## 1. Context

JamConnect synchronizes musical collaboration primarily via deterministic clock snapshots and compact CBOR MIDI/pattern events over WebRTC DataChannels (`jam-realtime` and `jam-reliable`). For live audio monitoring and mixing, users also want the Host to optionally enable live **Opus audio streaming** (`jam-audio`) so performers' audio feeds can be heard and mixed on a designated **Mixer** peer—completely independent of what `app_type` that peer runs (and optionally feeding spectrum data if that peer also happens to run a Music Visualizer).

Crucially, `Section 3.1` and `Section 8` of the Technical Specification mandate that **initial QR invite/answer payloads (`JC1:` / `JA1:`) stay under 600 characters**. Embedding `m=audio` media sections and codec/extmap lines in the initial QR SDP would blow past the 600-character QR limit.

---

## 2. Decision

### 2.1 Deferred On-Demand Audio Negotiation (`jam-audio`)
1. **Initial Connection Unchanged:** Initial `JC1:` / `JA1:` QR handshakes remain **DataChannel-only** (`jam-realtime` + `jam-reliable`), keeping QR strings at 180–360 characters.
2. **Host-Governed, App-Type-Agnostic Mixer Routing (`AudioRoutingState`):**
   - `HostCore` maintains `AudioRoutingState { enabled: bool, mixer_peer_id: Option<PeerId> }` (default: disabled).
   - Host broadcasts changes via `WireMessage::AudioRoutingUpdate` on `jam-reliable` (and embeds the active state in `Welcome` for late-joining Guests).
   - **Mixer role is completely independent of `app_type`:** The Host may assign or unassign the Mixer role to itself (`HOST_PEER_ID = 0`) or any connected Guest—regardless of whether that peer runs an instrument (`jam303`, `jam909`, `jam-fm`), `controller`, `visualizer`, or any custom app.
   - Whichever peer satisfies `enabled == true && assigned_peer_id == mixer_peer_id` holds the Mixer role and presents the Audio Mixer console. Switching a peer's `app_type` never grants, revokes, or interferes with the Mixer role or active remote audio streams.
   - Music Visualizer spectrum reactivity is strictly an **optional enhancement** when the active Mixer peer also happens to run a Visualizer.
3. **1-Hop Peer-to-Mixer Audio Connections (`WireMessage::AudioSignal`):**
   - When `enabled == true` and `mixer_peer_id == Some(M)`, each authorized sender `S != M` (`HOST_PEER_ID` or a Guest with `Permissions::CAN_STREAM_AUDIO`) opens a dedicated on-demand audio-only `RTCPeerConnection` directly to Mixer `M`.
   - `Offer`, `Answer`, `IceCandidate`, and `Stop` signals are relayed over the already-authenticated `jam-reliable` DataChannel via `WireMessage::AudioSignal`, so zero additional QR scans or external relay servers are needed.
   - Direct `S -> M` audio connections keep audio latency to 1 hop even when a Guest is the Mixer, avoid multi-stream SDP glare on the DataChannel connection, and associate each incoming `MediaStream` / RTP track 1:1 with `sender: PeerId`.

### 2.2 Permission & Lifecycle Enforcement
- `HostCore` strictly validates every `WireMessage::AudioSignal` (and Host-local `LocalCommand::SendAudioSignal`):
  - Requires `audio_routing.enabled == true` and `audio_routing.mixer_peer_id.is_some()`.
  - `Offer` is accepted **only** if the destination is `mixer_peer_id` and the sender is `HOST_PEER_ID` or holds `Permissions::CAN_STREAM_AUDIO` (otherwise returns `ErrorCode::PermissionDenied`).
  - `Answer` is accepted **only** from `mixer_peer_id` back to an authorized sender.
  - `IceCandidate` is accepted **only** between `mixer_peer_id` and an authorized sender.
  - `MAX_AUDIO_SDP_BYTES = 32_768` caps incoming SDP/candidate strings.
- **Live Revocation & Teardown:**
  - Revoking `Permissions::CAN_STREAM_AUDIO` from an active sender immediately emits `AudioSignalKind::Stop` to both that sender and the Mixer.
  - Changing `mixer_peer_id` or disabling audio streaming sends `AudioSignalKind::Stop` to all active endpoints before broadcasting the updated `AudioRoutingState`.
  - If the assigned Mixer disconnects, `HostCore` resets `audio_routing` to disabled, notifies active senders with `Stop`, and broadcasts `AudioRoutingUpdate`.

### 2.3 Musical Audio Configuration (Opus, Zero Speech Processing)
Because speech processing destroys musical transients, harmonic sustain, and stereo imaging:
- **Browser capture / constraints (`getMusicalAudioConstraints()`):**
  - `echoCancellation: false`
  - `autoGainControl: false`
  - `noiseSuppression: false`
  - `channelCount: 2`
  - `sampleRate: 48000`
- **SDP Opus preferences (`prefer_musical_opus_sdp`):**
  - Ensures `a=fmtp:<opus_pt>` includes `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000`.
- **Native transport (`jamconnector-transport-native`):**
  - Registers Opus (`audio/opus`, 48 kHz, 2 channels) on `MediaEngine` and streams frames via `TrackLocalStaticSample` without AEC/AGC/NS.

---

## 3. Consequences
- Default QR handshakes stay `< 600` characters (`<= 360` chars in practice).
- Both Web (`WasmWebRtcTransport` / `JamConnector`) and Native (`NativeWebRtcTransport` / `NativeJamConnector`) share identical `HostCore`/`GuestCore` signaling and permission enforcement.
- Any web application consuming `@jamconnect/web-client` can expose per-user Mixer role assignment via `JamConnectController` / `<jam-connect-modal>` and mount the reusable `AudioMixerEngine` whenever `isLocalMixer` is `true`, regardless of `appType`.
- Each `AudioMixerEngine` channel strip inserts a per-channel Web Audio `DelayNode` (`source -> delay -> gain -> analyser -> masterGain -> masterAnalyser -> destination`, clamped `0`–`500 ms` via `clampChannelDelayMs` / `setChannelDelayMs`, smoothed via `setTargetAtTime` with safe `.value` fallback) so operators can align local and remote streams to compensate for latency differences.
- Browser Mixer playback attaches a muted `<audio>` element sink alongside `MediaStreamAudioSourceNode` so Chromium pumps decoded remote WebRTC audio frames reliably through Web Audio mixing and VU metering (`crbug.com/933677`).
