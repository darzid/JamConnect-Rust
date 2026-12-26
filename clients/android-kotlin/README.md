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
