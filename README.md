# JamConnect-Rust

Cross-platform, peer-to-peer synchronized collaborative music framework built around a single Sans-IO Rust core (`jamconnector-core`) targeting Web (WASM), Android (Kotlin / Flutter), and Windows (C++ / C#).

## Documentation

- [Technical Specification (`Design/Technical Specification JamConnect.md`)](Design/Technical%20Specification%20JamConnect.md) — leading architecture, protocol, clock sync, and roadmap specification.
- [Development Rules (`Design/DEVELOPMENT_RULES.md`)](Design/DEVELOPMENT_RULES.md) — branching, PR, design-doc, CI, and Rust engineering rules.

## Local Checks

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo check -p jamconnector-core --target wasm32-unknown-unknown
```