## What Is Being Built

_Describe in one sentence what this Pull Request builds._

## Summary

- _Key implementation details and architectural notes._

## Design Documentation

- [ ] Updated `Design/Technical Specification JamConnect.md` (or added an ADR in `Design/`) if behavior, architecture, or wire protocol changed — or verified no design doc change is needed.

## Verification Checklist

- [ ] Targeted a feature branch (no direct commits to `main`)
- [ ] Added or updated unit / simulation tests where applicable
- [ ] `cargo fmt --all -- --check` passes
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` passes
- [ ] `cargo test --workspace --locked` passes
- [ ] `cargo check -p jamconnector-core --target wasm32-unknown-unknown --locked` passes
