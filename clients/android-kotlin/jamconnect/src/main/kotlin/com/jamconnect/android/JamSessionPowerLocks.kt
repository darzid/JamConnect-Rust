package com.jamconnect.android

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager

/**
 * Manages CPU WakeLock and low-latency WifiLock acquisition tied to active
 * JamConnect sessions so Android does not throttle WebRTC sync traffic.
 */
interface SessionPowerLockManager {
    val isHeld: Boolean
    fun acquire()
    fun release()
}

/**
 * Android implementation managing `PARTIAL_WAKE_LOCK` and `WIFI_MODE_FULL_LOW_LATENCY`
 * (falling back to `WIFI_MODE_FULL_HIGH_PERF` below API 29).
 *
 * All operations are idempotent and safe when system services are absent.
 */
class AndroidSessionPowerLocks(
    context: Context,
) : SessionPowerLockManager {
    private val appContext: Context = context.applicationContext ?: context
    private val lock = Any()

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    @Volatile
    private var held: Boolean = false

    override val isHeld: Boolean
        get() = held

    override fun acquire() {
        synchronized(lock) {
            if (held) return

            val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
            if (pm != null && wakeLock == null) {
                wakeLock = pm.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "JamConnect:SessionWakeLock",
                ).apply {
                    setReferenceCounted(false)
                }
            }
            wakeLock?.takeIf { !it.isHeld }?.acquire(MAX_SESSION_LOCK_TIMEOUT_MS)

            val wm = appContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            if (wm != null && wifiLock == null) {
                @Suppress("DEPRECATION")
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm.createWifiLock(mode, "JamConnect:SessionWifiLock").apply {
                    setReferenceCounted(false)
                }
            }
            wifiLock?.takeIf { !it.isHeld }?.acquire()

            held = (wakeLock?.isHeld == true) || (wifiLock?.isHeld == true)
        }
    }

    override fun release() {
        synchronized(lock) {
            try {
                wakeLock?.takeIf { it.isHeld }?.release()
            } catch (_: RuntimeException) {
                // Ignore already-released WakeLock.
            }
            try {
                wifiLock?.takeIf { it.isHeld }?.release()
            } catch (_: RuntimeException) {
                // Ignore already-released WifiLock.
            }
            held = false
        }
    }

    companion object {
        // Safety cap (4 hours) so a leaked lock never drains a device indefinitely.
        private const val MAX_SESSION_LOCK_TIMEOUT_MS: Long = 4L * 60L * 60L * 1_000L
    }
}

/**
 * No-op implementation useful in JVM unit tests or headless environments.
 */
object NoOpPowerLocks : SessionPowerLockManager {
    override val isHeld: Boolean = false
    override fun acquire() {}
    override fun release() {}
}
