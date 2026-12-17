## Prompt / Command

> _Paste the originating user command/prompt verbatim here._

## Summary

- _Brief summary of what this PR changes and why._

## Design Documentation

- [ ] Updated `Design/Technical Specification JamConnect.md` (or added an ADR in `Design/`) if behavior, architecture, or wire protocol changed — or verified no design doc change is needed.

## Verification Checklist

- [ ] Targeted a feature branch (no direct commits to `main`)
- [ ] Added or updated unit / simulation tests where applicable
- [ ] `cargo fmt --all -- --check` passes
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` passes
- [ ] `cargo test --workspace` passes
- [ ] `cargo check -p jamconnector-core --target wasm32-unknown-unknown` passes
