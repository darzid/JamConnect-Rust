# JamConnect-Rust Development Rules

These rules govern all human and AI-assisted contributions to `JamConnect-Rust`.

---

## Core Repository Rules

1. **No Direct Commits to `main`:**
   All work must happen on a dedicated feature, fix, docs, or chore branch (e.g., `feat/clock-sync`, `fix/sdp-mdns`, `chore/ci-setup`). Never commit or push directly to `main`.
2. **One Pull Request per Command / Prompt:**
   Every user command or prompt that modifies the repository must be delivered via its own Pull Request against `main`. The PR description **must open with a single sentence describing what is being built** (not the literal prompt).
3. **Design-First Documentation in `Design/`:**
   Any architectural, protocol, timing, or API change must be documented in `Design/` (starting with `Design/Technical Specification JamConnect.md` and/or focused ADRs in `Design/`) within the same PR. The Technical Specification is the leading source of truth.
4. **CI Build & Unit Tests Gate Every Merge:**
   Every PR must include relevant unit and/or simulation tests and must pass the full GitHub Actions CI pipeline before merging. A PR **must not** be merged if CI fails.
5. **Track All Features, Bugs & Changes as GitHub Issues:**
   Every new feature, bug fix, or requested change must be registered as a GitHub Issue in `darzid/JamConnect-Rust` (assigned to the appropriate phase milestone and labels) so GitHub Issues serves as the live project backlog. Pull Requests must link the issue(s) they address (e.g., `Closes #<issue>` or `Related to #<issue>`), and completed issues must be closed once their work is merged.

---

## Additional Engineering Rules (Recommended Standards)

6. **Zero-Warning Rust Formatting & Linting (`rustfmt` + `clippy`):**
   All Rust code must pass `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets -- -D warnings`. Avoid `unwrap()`/`expect()` in library production paths (`jamconnector-core`); return typed errors instead.
7. **Continuous `wasm32-unknown-unknown` Gate for Core:**
   `jamconnector-core` must compile cleanly for `--target wasm32-unknown-unknown` on every PR. Never introduce OS sockets, threads, wall-clock calls (`Instant::now()`), or async runtimes into `jamconnector-core`.
8. **Lock-Free & Zero-Allocation Audio-Thread Invariant:**
   Any API callable from a real-time audio callback (such as `get_clock_state()` via `SeqLock` and SPSC MIDI queue consumers) must perform **zero heap allocations**, **zero mutex locks**, and **zero blocking syscalls**. Mark audio-thread-safe methods clearly in docstrings and verify with targeted unit tests.
9. **Wire Protocol & SDP Compatibility Discipline:**
   Every change to `WireEnvelope`, `WireMessage`, or `CompactSdp` must:
   - Update `Design/Technical Specification JamConnect.md`,
   - Include CBOR / Base45 round-trip and size-budget tests (`jam-realtime` datagrams `< 1,200` bytes; compressed QR payloads `< 600` chars), and
   - Increment `PROTOCOL_VERSION` for any breaking wire format change.
10. **Deterministic Simulation & Adversarial Testing (`jamconnector-sim`):**
    Clock sync, transport quantization, permission enforcement, rate limiting, and 5-second disconnect detection must be verified under deterministic virtual-clock simulation (latency, jitter, packet loss, out-of-order packets, spoofed sender IDs, and malformed CBOR inputs).
11. **Security, Privacy & Clean Git Hygiene:**
    Never commit credentials, private keys, or build artifacts (`/target/`). Render all remote peer strings (`display_name`, `app_type`) safely (plain text only in Web/UI clients — never raw HTML) and keep `main` protected with required CI status checks on GitHub.

---

## GitHub Branch Protection Checklist (Repository Admin Setting)

To have GitHub enforce Rules 1 and 4 automatically on `main`, configure a **Branch Protection Rule** (or **Repository Ruleset**) for `main` in **Settings → Branches / Rules**:
- Require a pull request before merging
- Require status checks to pass before merging (select `CI Gate` from the `CI` workflow, which gates on `Format`, `Clippy`, `Test`, `WASM Check`, and `Web Client Tests`)
- Block force pushes and branch deletions
