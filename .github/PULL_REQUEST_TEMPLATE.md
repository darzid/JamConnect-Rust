## What Is Being Built

_Describe in one sentence what this Pull Request builds._

## Related Issue

- Closes `#<issue-number>` _(or `Related to #<issue-number>` — every feature, bug, or change must have a GitHub Issue)_

## Summary

- _Key implementation details and architectural notes._

## Design Documentation

- [ ] Updated `Design/Technical Specification JamConnect.md` (or added an ADR in `Design/`) if behavior, architecture, or wire protocol changed — or verified no design doc change is needed.

## Verification Checklist

- [ ] Created or linked the corresponding GitHub Issue (`Closes #<issue>`)
- [ ] Targeted a feature branch (no direct commits to `main`)
- [ ] Added or updated unit / simulation tests where applicable
- [ ] `cargo fmt --all -- --check` passes
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` passes
- [ ] `cargo test --workspace --locked` passes
- [ ] `cargo check -p jamconnector-core -p jamconnector-transport-wasm -p jamconnector-bindings-wasm --target wasm32-unknown-unknown --locked` passes
- [ ] `(cd clients/web && npm test)` passes
