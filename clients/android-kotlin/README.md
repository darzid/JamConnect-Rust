# JamConnect Android Kotlin Client (`.aar`)

Reusable Android library module (`com.jamconnect.android`) bundling:
- `jamconnector-bindings-uniffi` native `.so` libraries for **`arm64-v8a`**, **`armeabi-v7a`**, and **`x86_64`** (API 24+)
- Generated **Mozilla UniFFI `0.33`** Kotlin bindings (`com.jamconnect.uniffi`)
- **`JamSessionController`** (`StateFlow<JamSessionUiState>`, permissions, Mixer role assignment, `#47` param control consent, Host→Guest session metadata sync)
- **`JamConnectBottomSheet` / `JamConnectPanel`** (Material 3 Jetpack Compose UI)
- **`CameraXQrScanner` & `QrCodeCodec`** (CameraX + ZXing QR scanning & EC-L QR generation for `JC1:` / `JA1:`)
- **`AndroidSessionPowerLocks`** (automatic `PARTIAL_WAKE_LOCK` + `WIFI_MODE_FULL_LOW_LATENCY` tied to session lifecycle)

## Build `.aar` & Run Unit Tests

Requires Android SDK, NDK (`ANDROID_NDK_HOME`), `cargo-ndk`, and Rust targets (`aarch64-linux-android`, `armv7-linux-androideabi`, `x86_64-linux-android`).

```bash
cd clients/android-kotlin
gradle :jamconnect:testDebugUnitTest :jamconnect:assembleRelease
```

Output `.aar`:
```text
clients/android-kotlin/jamconnect/build/outputs/aar/jamconnect-release.aar
```

If native libraries and Kotlin bindings were already generated into `jamconnect/build/generated/`, pass `-PskipRustBuild=true` to iterate on Kotlin/Compose quickly without invoking `cargo-ndk`.

## Embedding in an Android / Oboe App

```kotlin
val controller = remember {
    JamSessionController(
        powerLocks = AndroidSessionPowerLocks(context),
        initialDisplayName = "Pixel303",
        appType = "jam303",
        patternSchema = "jam303.full.v1",
    )
}

// Pass the lock-free clock handle to your Google Oboe audio thread / JNI bridge:
val clockHandle = controller.clockHandle

if (showJamSheet) {
    JamConnectBottomSheet(
        controller = controller,
        onDismissRequest = { showJamSheet = false },
    )
}
```

## Oboe Android Test App (`:oboe-testapp`)

Low-latency **Google Oboe `1.10.0`** (`AAudio` / `OpenSL ES`, `LowLatency`, `Exclusive`, stereo float) test app with a lock-free, zero-allocation C++17 DSP engine (303-style acid voice, 909-style sync kick/click, 16-step sequencer, SPSC MIDI trigger queue) connected to `:jamconnect`.

```bash
# Run host C++ DSP unit tests (zero Android/Oboe dependencies)
g++ -std=c++17 -O2 -Wall -Wextra -Werror \
  oboe-testapp/src/main/cpp/dsp_engine.cpp \
  oboe-testapp/src/test/cpp/dsp_engine_test.cpp \
  -o /tmp/dsp_engine_test -lm && /tmp/dsp_engine_test

# Run Kotlin controller unit tests & build single-ABI debug APK
gradle :oboe-testapp:testDebugUnitTest :oboe-testapp:assembleDebug \
  -PskipRustBuild=true -PabiFilter=arm64-v8a

# Install onto a connected device
adb install -r oboe-testapp/build/outputs/apk/debug/oboe-testapp-debug.apk
```

Omit `-PabiFilter=...` to package all three ABIs (`arm64-v8a`, `armeabi-v7a`, `x86_64`). Configure `sdk.dir` (and `cmake.dir` if using system CMake) in the gitignored `local.properties`.

### Pre-built Preview APK (GitHub Actions)

The **Android Oboe Preview APK** workflow (`.github/workflows/android-apk.yml`) builds the debug APK on `rust-android-dev` pushes (or via manual `workflow_dispatch` with `arm64-v8a` or `all` ABIs) and publishes it to the `android-oboe-preview` GitHub Pre-release as well as a workflow artifact.


