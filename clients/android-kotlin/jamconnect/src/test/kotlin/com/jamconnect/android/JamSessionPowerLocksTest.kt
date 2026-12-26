package com.jamconnect.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class JamSessionPowerLocksTest {

    @Test
    fun noOpPowerLocksRemainSafeAndUnheld() {
        assertFalse(NoOpPowerLocks.isHeld)
        NoOpPowerLocks.acquire()
        assertFalse(NoOpPowerLocks.isHeld)
        NoOpPowerLocks.release()
        assertFalse(NoOpPowerLocks.isHeld)
    }

    @Test
    fun controllerCloseReleasesPowerLocksIdempotently() {
        var releases = 0
        val spyLocks = object : SessionPowerLockManager {
            override var isHeld: Boolean = false
            override fun acquire() {
                isHeld = true
            }
            override fun release() {
                releases += 1
                isHeld = false
            }
        }
        val controller = JamSessionController(
            bridgeFactory = object : JamConnectBridgeFactory {
                override val libraryVersion = "0.1.15"
                override fun createHost(config: com.jamconnect.uniffi.UniffiHostConfig): JamConnectBridge =
                    throw IllegalStateException("unused")
                override fun createGuest(config: com.jamconnect.uniffi.UniffiGuestConfig): JamConnectBridge =
                    throw IllegalStateException("unused")
            },
            powerLocks = spyLocks,
        )
        controller.close()
        assertEquals(1, releases)
        assertFalse(spyLocks.isHeld)
    }
}
