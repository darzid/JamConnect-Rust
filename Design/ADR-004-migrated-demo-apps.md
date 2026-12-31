# ADR-004: Unified Migration Architecture for DemoApps (`/apps/`)

- **Status:** Accepted
- **Date:** 2026-12-25
- **Related Issues:** `#64`, `#65`, `#66`, `#67`, `#74`, `#75`, `#76`, `#81`, `#105`, `#112`, `#115`

## Context
The original `darzid/JamConnectDemoApps` repository hosts **Jam303**, **Jam909**, and **JamFM** (inheriting legacy `JamConnectApp`), plus standalone Tone.js apps **JamBREAKZ** and **JamBASS**, all built on legacy PeerJS, runtime SystemJS + TS4 transpilation, `qrcodejs`, `html5-qrcode`, `eruda`, and `Tone.Transport`-driven sync. Migrating each app independently would duplicate `JamConnector` session wiring, QR/text-blob pairing, latency compensation, parameter control consent, and Audio Mixer UI across five codebases.

## Decision
1. **Branch & Deployment Strategy (`rust-dev` → merged to `main` and retired):**
   - Migration PRs targeted a dedicated `rust-dev` branch branched from `main`; now that all five apps and Jam Hibernation are approved, `rust-dev` has been merged into `main` and retired, and future platform integration work proceeds on `rust-android-dev` and `rust-windows-dev`.
   - `darzid/JamConnectDemoApps` remains read-only and untouched.
   - `.github/workflows/release.yml` on `main` now builds and deploys `/apps/` alongside `/demo/` and `/web/latest/` to GitHub Pages (replacing the retired `.github/workflows/pages-rust-dev.yml` preview workflow).
   - `eruda` is removed completely from all migrated HTML files, and legacy service workers are not registered during migration to avoid stale Pages caches.

2. **Unified Shared Shell (`clients/web/apps/shared/`):**
   - `sdk.ts` re-exports `@jamconnect/web-client` (`../../src/index.ts`), compiled via `clients/web/tsconfig.apps.json` to self-contained browser ESM under `clients/web/apps/dist/` with sibling WASM `apps/dist/src/pkg/` (zero bundlers, zero `node_modules`).
   - `clients/web/package.json` keeps `"files": ["dist", "README.md"]` so demo apps are never bundled into the NPM package tarball.
   - `controls/` ports `Knob`, `Switch`, `Toggle`, `TabControl`, `VisualizerBase`, `Visualizer`, `LevelMeter`, and `ReductionMeter` to strict TypeScript 5.8.
   - `audiograph-base.ts` splits `masterLevel` into a mutable local speaker gain (`localSpeakerGain`) and a lazy `MediaStreamAudioDestinationNode` tap so local monitoring can mute without interrupting outbound WebRTC `jam-audio` streaming or the local Mixer strip.
   - `sequencer-base.ts` removes all legacy `JamConnectClient` coupling and renders preset/instrument `<option>` labels strictly with `textContent`.
   - `jam-session-bridge.ts` (`#74`) provides the composition-based `JamSessionBridge` adapter and `createMasterAudioTap(masterNode, rawCtx)` helper for standalone Tone.js apps that do not extend `JamConnectApp` / `AudioGraphBase` / `SequencerBase` (JamBREAKZ and JamBASS). It reuses `JamConnectController`, `JamTabController`, `ClockLookaheadScheduler`, `ParameterCcBridge`, `HardwareMidiManager`, and `isPatternTargetCompatible`, keeping cross-app `SchemaMismatch` protection, `#47` targeted CC consent gating, `#62`/mixer `jam-audio` lifecycle, and Web MIDI I/O identical across all five apps.

3. **Unified Clock & Lookahead Scheduler (`clock-scheduler.ts`):**
   - Drives 16th-note playback and 24-PPQN MIDI Timing Clock (`0xF8`) + Start/Continue/Stop (`0xFA`/`0xFB`/`0xFC`) transitions from `JamConnector.getClockReading()` (falling back to a monotonic local clock when offline).
   - Applies 16th-note swing and `audioLatencyCompUs` (`-200..+200 ms`) when computing Web Audio schedule times.
   - Mirrors session `bpm` into `Tone.Transport.bpm.value` so tempo-synced Tone LFOs and delays remain locked.

4. **Automatic CC Parameter Bridge (`param-cc-bridge.ts`):**
   - Derives `CcParameterSpec[]` (`<= 128` slots, matching `MAX_SUPPORTED_CC_LEN` in `jamconnector-core`) directly from each app's `audioGraph.params`.
   - Pass 1 reserves every explicit hardware `midiControlMapping` (`0..127`); Pass 2 deterministically assigns remaining free CCs on channel `0`.
   - Incoming `MidiCC` messages mutate local parameters **only** when `isTargeted === true` (preserving `#47` peer-to-peer parameter control consent).

5. **Unified Reworked `JAM` Tab (`jam-tab.ts`):**
   - Replaces legacy `#invite-btn`, `#join-btn`, `#resync-btn`, and `#jamconnect` with a single `JamTabController` mounted into `#jam-tab-root`, preserving each app's existing `MIDI INPUT`/`MIDI OUTPUT` selectors.
   - Renders Host/Guest controls, live `displayName` updates, `JC1:`/`JA1:` QR SVG + paste + `BrowserQrScanner` (with WASM fallback), `-200..+200 ms` **Audio Latency Compensation** slider, sync telemetry (`RTT`, `Jitter`, `Offset`), XSS-safe peer roster (`renderPeerRosterSafe`), parameter control consent actions, and the embedded **Audio Mixer Console** (`AudioMixerEngine`, including `#62` per-channel `0–500 ms` track delay).

6. **Standardized App Types & Binary Pattern Schemas:**
   - **Jam303 (`#65`):** `appType: "jam303"`, `patternSchema: "jam303.full.v1"` (16 steps × `note`/`octave`/`gate`/`accent`/`slide` + `swing`).
   - **Jam909 (`#66`):** `appType: "jam909"`, `patternSchema: "jam909.full.v1"` (compact bit-packed 10 tracks × 16 steps × `gate`/`accent` + `swing`).
   - **JamFM (`#67`):** `appType: "jam-fm"` (aligned with `/demo/` and `jamconnector-sim`), `patternSchema: "jam-fm.full.v1"` (accepts `"jamfm.full.v1"` on decode; 16 steps × `note`/`octave`/`gate`/`duration`/`velocity`/`accent`/`slide` + `swing`).
   - **JamBREAKZ (`#75`):** `appType: "jam-breakz"`, `patternSchema: "jam-breakz.full.v1"` (6 tracks × length/muted/solo/recipe + 16 P-Lock steps + `swingPct`).
   - **JamBASS (`#76`):** `appType: "jam-bass"`, `patternSchema: "jam-bass.full.v1"` (`rootKey`, `octave`, `kickEnabled`, `swingPct`, 16 steps × `active`/`accent`/`semitone`/`gate`).

7. **Serverless Jam Hibernation (`#81`, `clients/web/src/room-store.ts`):**
   - Adds a zero-server `localStorage`-backed `RoomStore` and versioned `jamconnect.rooms.v1` JSON export/import bundle (2 MiB ceiling, strict sanitization, prototype-pollution key rejection, `textContent`-only rendering).
   - Hibernates room metadata, persistent local `clientId`, audio latency compensation, Host peer permission bitmasks & Mixer assignment, Audio Mixer Console strips (master + local + per-peer fader/mute/solo/`#62` delay), and per-app musical snapshots across Jam303, Jam909, JamFM, JamBREAKZ, and JamBASS.
   - Reopening a room restores local state immediately and initiates fresh serverless Host/Guest signaling; as returning peers reconnect (matched by `displayName::appType`, with `displayName` fallback), the Host automatically restores their saved permissions, Mixer assignment, and channel strips. Partial-session updates preserve offline peers and their mixer strips.

8. **Unified Hardware Web MIDI I/O & 24-PPQN MIDI Clock (`#105`, `clients/web/apps/shared/hardware-midi.ts`):**
   - Uses native browser Web MIDI API (`navigator.requestMIDIAccess({ sysex: false })`) with zero external CDN scripts and strict `textContent`-only `<option>` rendering across all five apps (`#midi-input-select`, `#midi-output-select`, `#latency-compensation`).
   - Auto-selects the first available MIDI Input and matching-name (or first) MIDI Output, respects explicit user clearing, and handles hot-plug `statechange` disconnects/reconnects cleanly.
   - **Outgoing MIDI:** `ClockLookaheadScheduler` drives 24-PPQN Timing Clock (`0xF8`), Start (`0xFA`, shifted `-0.1 ms` before pulse 0), mid-song SPP (`0xF2`) + Continue (`0xFB`), and Stop (`0xFC`, flushing active notes first) in both offline and connected JamConnect sessions, offset by the per-app MIDI Latency Compensation slider. Sequencer/live notes and parameter changes (7-bit CC via `ParameterCcBridge`) are sent to the selected MIDI Output with AudioContext-to-Web-MIDI timestamp conversion.
   - **Incoming MIDI:** Handles 1-byte System Real-Time messages (`0xFA` Start, `0xFB` Continue, `0xFC` Stop, `0xF8` 24-PPQN Clock with smoothed BPM estimation and outlier filtering) as well as channel Note On/Off (`0x90`/`0x80`) and Control Change (`0xB0`), with loopback and CC echo suppression so hardware input never feeds back into the same output port.

9. **Shared Live Record-to-WAV Capture (`#112`, `#115`, `clients/web/apps/shared/wav-recorder.ts`):**
   - Captures real-time stereo PCM directly from each app's active Web Audio master tap (`AudioGraphBase.getMixerSourceNode()` for Jam303/Jam909/JamFM, and `MasterAudioTap.getMixerSourceNode()` for JamBREAKZ/JamBASS) — never an `OfflineAudioContext` — so live knob tweaks, fills, and FX changes are recorded faithfully.
   - Uses an inline `AudioWorkletProcessor` (`jamconnect-wav-recorder-processor`) loaded through `Tone.getContext().addAudioWorkletModule()` / `createAudioWorkletNode()` under Tone.js 15's `standardized-audio-context` (or native `AudioWorkletNode` when standalone), routed through a silent zero-gain sink for sample-accurate start slicing, with an automatic `ScriptProcessorNode` fallback for non-secure HTTP LAN contexts.
   - Owned and wired centrally in `JamConnectApp` and `JamSessionBridge` (coupled to `ClockLookaheadScheduler`'s `onPlayingChanged` and `onStep` hooks): arming while stopped starts capture immediately when Play triggers (local, remote JamConnect, or MIDI Start), while pressing Record during playback queues capture (`waiting` / `BAR 1`) to start sample-accurately on the next bar boundary (`stepIdx === 0`), latching onto an upcoming lookahead Step 1 when lead time permits.
   - Stopping via Record (while playback continues) or Stop encodes 16-bit stereo RIFF/WAVE PCM (`encodePcmToWav`) and opens the shared **Save Recording** dialog (`showSaveRecordingDialog`) with `<audio controls>` playback preview, editable filename, and a user-gesture **Save to Disk** action (`saveWavToDisk`: native File System Access `showSaveFilePicker` when supported, with synchronous `<a download>` fallback for mobile browsers).
   - Individual apps stack compact half-height PLAY/STOP above REC (`#record-btn` / `#btn-record` with shared `.jc-record-btn` CSS states) so horizontal sliders retain full width on mobile screens.

## Consequences
- Adding or updating sync, consent, mixer, hibernation, hardware MIDI, live WAV recording, or pairing behavior updates all five migrated apps from a single shared module.
- All five apps interoperate seamlessly with each other, external Web MIDI hardware/DAWs, `/demo/` studio instruments, Remote CC Controller, and Music Visualizer.
- Zero external bundler, relay server, or `node_modules` dependencies are introduced into `clients/web/`.
