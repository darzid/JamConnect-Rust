# JamConnect-Rust

Cross-platform, peer-to-peer synchronized collaborative music framework built around a single Sans-IO Rust core (`jamconnector-core`) targeting Web (WASM), Android (Kotlin / Flutter), and Windows (C++ / C#).

## Documentation

- [Technical Specification (`Design/Technical Specification JamConnect.md`)](Design/Technical%20Specification%20JamConnect.md) — leading architecture, protocol, clock sync, and roadmap specification.
- [Development Rules (`Design/DEVELOPMENT_RULES.md`)](Design/DEVELOPMENT_RULES.md) — branching, PR, design-doc, CI, and Rust engineering rules.

## Live Demo & Published Releases

Every merge to `main` runs the **Release** workflow (`.github/workflows/release.yml`), automatically incrementing the SemVer tag (`vMAJOR.MINOR.PATCH`), embedding the version into `JamConnector`, publishing archives to **GitHub Releases**, and deploying to **GitHub Pages**:

- **Release Outputs & Webapp Integration:** `https://darzid.github.io/JamConnect-Rust/`
- **Live 303/909 Studio Demo (Mobile & Desktop):** `https://darzid.github.io/JamConnect-Rust/demo/`
- **Direct Webapp ES Module:** `https://darzid.github.io/JamConnect-Rust/web/latest/index.js`

## Browser Studio Demo (Local)

Build the Rust WASM package and serve the interactive 303/909 WebRTC demo locally (open two browser tabs to test Host ↔ Guest sync via `JC1:`/`JA1:` copy/paste or QR):

```bash
cd clients/web
npm run build:wasm   # requires wasm-pack
npm run serve:demo   # serves http://localhost:8080/demo/
```

## Local Checks

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --locked
cargo check -p jamconnector-core -p jamconnector-transport-wasm -p jamconnector-bindings-wasm --target wasm32-unknown-unknown --locked
(cd clients/web && npm test)
node --test scripts/test/release-scripts.test.mjs
```