#!/usr/bin/env bash
set -euo pipefail

# Build jamconnector-bindings-uniffi for Android (arm64-v8a, armeabi-v7a, x86_64)
# via cargo-ndk and generate Kotlin UniFFI bindings (com.jamconnect.uniffi).
#
# Usage:
#   scripts/build-android-uniffi.sh [JNILIBS_OUT_DIR] [KOTLIN_OUT_DIR]

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JNILIBS_DIR="${1:-${REPO_ROOT}/clients/android-kotlin/jamconnect/src/main/jniLibs}"
KOTLIN_OUT_DIR="${2:-${REPO_ROOT}/clients/android-kotlin/jamconnect/src/main/generated/uniffi}"
MIN_SDK="${ANDROID_MIN_SDK:-24}"

mkdir -p "${JNILIBS_DIR}" "${KOTLIN_OUT_DIR}"

echo "==> Building libjamconnector_bindings_uniffi.so for arm64-v8a, armeabi-v7a, x86_64 (API ${MIN_SDK}+)"
(
  cd "${REPO_ROOT}"
  cargo ndk \
    -t arm64-v8a \
    -t armeabi-v7a \
    -t x86_64 \
    -P "${MIN_SDK}" \
    -o "${JNILIBS_DIR}" \
    build --release -p jamconnector-bindings-uniffi --lib
)

LIB_FOR_BINDGEN="${JNILIBS_DIR}/arm64-v8a/libjamconnector_bindings_uniffi.so"
if [[ ! -f "${LIB_FOR_BINDGEN}" ]]; then
  echo "ERROR: expected compiled library not found at ${LIB_FOR_BINDGEN}" >&2
  exit 1
fi

echo "==> Generating Kotlin UniFFI bindings into ${KOTLIN_OUT_DIR}"
(
  cd "${REPO_ROOT}"
  cargo run -p jamconnector-bindings-uniffi --features cli --bin uniffi-bindgen -- \
    generate \
    --library "${LIB_FOR_BINDGEN}" \
    --language kotlin \
    --out-dir "${KOTLIN_OUT_DIR}"
)

echo "==> Done:"
find "${JNILIBS_DIR}" -name "libjamconnector_bindings_uniffi.so" -exec ls -lh {} +
find "${KOTLIN_OUT_DIR}" -name "*.kt" -exec ls -lh {} +
