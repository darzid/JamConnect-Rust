# JamConnect Android Flutter Plugin (`jamconnect_android_flutter`)

Reusable Flutter plugin connecting Android Flutter apps to the shared Rust `JamConnector` core via:
- **Zero-dependency `dart:ffi`** (`JamConnectNativeFfi` binding directly to `jamconnect_ffi_*` symbols on `libjamconnector_bindings_uniffi.so` for version introspection, permission constants, EC-Level-L QR matrix encoding, and `rqrr` RGBA8 QR decoding)
- **Android `MethodChannel` / `EventChannel`** (`JamConnectFlutterPlugin` wrapping `com.jamconnect.uniffi.JamConnector` with automatic `PARTIAL_WAKE_LOCK` + `WIFI_MODE_FULL_LOW_LATENCY` management)
- **Reusable Material 3 widgets** (`JamConnectPanel`, `showJamConnectBottomSheet`, `JamQrMatrixView`)

## Usage

```dart
final controller = JamConnectController(
  initialDisplayName: 'Flutter303',
  appType: 'jam303',
  patternSchema: 'jam303.full.v1',
);

// Embed inline or show as modal bottom sheet:
await showJamConnectBottomSheet(
  context,
  controller,
  onScanQr: (expectedPrefix) async {
    // Wire any Flutter camera scanner returning the decoded JC1:/JA1: string.
    return null;
  },
);
```

## Verify Locally

```bash
# 1. Build the host shared library for real dart:ffi unit tests
cargo build -p jamconnector-bindings-uniffi --lib

# 2. Analyze & run Flutter widget + dart:ffi tests
cd clients/android-flutter
flutter pub get
flutter analyze
flutter test
```

For Android builds, Gradle automatically runs `scripts/build-android-uniffi.sh` to compile `arm64-v8a`, `armeabi-v7a`, and `x86_64` `.so` libraries and generate UniFFI Kotlin bindings.
