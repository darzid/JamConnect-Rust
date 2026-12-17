#!/usr/bin/env bash
# Idempotent, non-interactive environment setup for JamConnect-Rust
# (and companion JamConnect JS/TS workflows).
#
# Secrets policy:
#   NEVER hardcode credentials, tokens, or private keys in this script or repo.
#   Runtime / publishing / TURN / signing secrets must be supplied via
#   environment secrets (environment variables injected out-of-band).

set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

NDK_VERSION="28.2.13676358"
BASHRC="${HOME}/.bashrc"

ensure_bashrc_export() {
  local line="$1"
  touch "${BASHRC}"
  grep -qxF "${line}" "${BASHRC}" || printf '%s\n' "${line}" >> "${BASHRC}"
}

# Ensure non-interactive bash shells (via BASH_ENV) evaluate exports appended to ~/.bashrc.
if [ -f "${BASHRC}" ]; then
  sed -i '/case \$- in/,/esac/d' "${BASHRC}" 2>/dev/null || true
fi

# 1. System packages for cross-compilation (Windows MinGW, WASM wasm-opt, native C/FFI).
if command -v apt-get >/dev/null 2>&1; then
  APT_PACKAGES=(
    mingw-w64
    binaryen
    libssl-dev
    libclang-dev
    pkg-config
    lld
    protobuf-compiler
  )
  MISSING_APT=()
  for pkg in "${APT_PACKAGES[@]}"; do
    if ! dpkg -s "${pkg}" >/dev/null 2>&1; then
      MISSING_APT+=("${pkg}")
    fi
  done
  if [ "${#MISSING_APT[@]}" -gt 0 ]; then
    if [ "$(id -u)" -eq 0 ]; then
      apt-get update -qq
      apt-get install -y -qq "${MISSING_APT[@]}"
    elif command -v sudo >/dev/null 2>&1; then
      sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${MISSING_APT[@]}"
    else
      echo "Warning: cannot install missing apt packages (${MISSING_APT[*]}) without root/sudo." >&2
    fi
  fi
fi

# 2. Rust toolchain targets (Web/WASM, Android ABIs, Windows GNU).
if command -v rustup >/dev/null 2>&1; then
  RUST_TARGETS=(
    wasm32-unknown-unknown
    aarch64-linux-android
    armv7-linux-androideabi
    x86_64-linux-android
    x86_64-pc-windows-gnu
  )
  INSTALLED_TARGETS="$(rustup target list --installed)"
  MISSING_TARGETS=()
  for target in "${RUST_TARGETS[@]}"; do
    if ! printf '%s\n' "${INSTALLED_TARGETS}" | grep -qxF "${target}"; then
      MISSING_TARGETS+=("${target}")
    fi
  done
  if [ "${#MISSING_TARGETS[@]}" -gt 0 ]; then
    rustup target add "${MISSING_TARGETS[@]}"
  fi
fi

# 3. Rust bindgen / packaging CLIs via cargo-binstall (fast prebuilt binaries).
if command -v cargo >/dev/null 2>&1; then
  declare -A CARGO_BIN_TO_CRATE=(
    [wasm-pack]="wasm-pack"
    [wasm-bindgen]="wasm-bindgen-cli"
    [cargo-ndk]="cargo-ndk"
    [cbindgen]="cbindgen"
    [flutter_rust_bridge_codegen]="flutter_rust_bridge_codegen"
  )
  MISSING_CRATES=()
  for bin in "${!CARGO_BIN_TO_CRATE[@]}"; do
    if ! command -v "${bin}" >/dev/null 2>&1; then
      MISSING_CRATES+=("${CARGO_BIN_TO_CRATE[${bin}]}")
    fi
  done

  if [ "${#MISSING_CRATES[@]}" -gt 0 ]; then
    if ! command -v cargo-binstall >/dev/null 2>&1; then
      curl -L --proto '=https' --tlsv1.2 -sSf \
        https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh \
        | bash
    fi
    cargo binstall -y "${MISSING_CRATES[@]}"
  fi
fi

# 4. Android NDK matching Flutter's default ndkVersion (for cargo-ndk / Android builds).
ANDROID_SDK_DIR="${ANDROID_HOME:-/opt/android-sdk}"
if [ -d "${ANDROID_SDK_DIR}" ] && command -v sdkmanager >/dev/null 2>&1; then
  NDK_DIR="${ANDROID_SDK_DIR}/ndk/${NDK_VERSION}"
  if [ ! -d "${NDK_DIR}" ]; then
    yes | sdkmanager --licenses >/dev/null 2>&1 || true
    sdkmanager --install "ndk;${NDK_VERSION}"
  fi
  if [ -d "${NDK_DIR}" ]; then
    ensure_bashrc_export "export ANDROID_NDK_HOME=\"${NDK_DIR}\""
    ensure_bashrc_export "export ANDROID_NDK_ROOT=\"${NDK_DIR}\""
  fi
fi

# 5. Windows GNU cross-linker configuration for Cargo.
if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1; then
  ensure_bashrc_export 'export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER="x86_64-w64-mingw32-gcc"'
fi

# 6. TypeScript compiler for Web Client & JamConnect TS workflows.
if command -v npm >/dev/null 2>&1 && ! command -v tsc >/dev/null 2>&1; then
  npm install -g typescript
fi

# 7. Pre-fetch Cargo workspace dependencies if Cargo.lock is present.
if command -v cargo >/dev/null 2>&1 && [ -f "Cargo.lock" ]; then
  cargo fetch --locked
fi
