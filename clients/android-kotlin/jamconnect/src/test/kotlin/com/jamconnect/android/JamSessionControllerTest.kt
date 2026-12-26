package com.jamconnect.android

import com.jamconnect.uniffi.JamClockHandle
import com.jamconnect.uniffi.UniffiAnswerPayload
import com.jamconnect.uniffi.UniffiAppEvent
import com.jamconnect.uniffi.UniffiAudioRoutingState
import com.jamconnect.uniffi.UniffiClockReading
import com.jamconnect.uniffi.UniffiClockSnapshot
import com.jamconnect.uniffi.UniffiDisconnectReason
import com.jamconnect.uniffi.UniffiGuestConfig
import com.jamconnect.uniffi.UniffiHostConfig
import com.jamconnect.uniffi.UniffiInvitePayload
import com.jamconnect.uniffi.UniffiPeerInfo
import com.jamconnect.uniffi.UniffiPeerProfileUpdate
import com.jamconnect.uniffi.UniffiQuantizeGrid
import com.jamconnect.uniffi.UniffiScheduledMidiEvent
import com.jamconnect.uniffi.UniffiTargetPeer
import com.jamconnect.uniffi.UniffiTransportState
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakePowerLocks : SessionPowerLockManager {
    var acquireCalls = 0
    var releaseCalls = 0
    override var isHeld: Boolean = false
        private set

    override fun acquire() {
        acquireCalls += 1
        isHeld = true
    }

    override fun release() {
        releaseCalls += 1
        isHeld = false
    }
}

private class FakeBridge(
    override val isHost: Boolean,
    override val version: String = "0.1.15",
) : JamConnectBridge {
    private var listener: ((UniffiAppEvent) -> Unit)? = null
    var lastLatencyCompMs: Double = 0.0
    var lastPermissionsSet: Pair<UInt, UInt>? = null
    var lastKicked: Pair<UInt, String>? = null
    var lastAudioRouting: UniffiAudioRoutingState = UniffiAudioRoutingState(false, null)
    var lastSessionMeta: Pair<String, String>? = null
    var disconnected = false
    var shutDown = false

    fun emit(event: UniffiAppEvent) {
        listener?.invoke(event)
    }

    override fun setEventListener(listener: ((UniffiAppEvent) -> Unit)?) {
        this.listener = listener
    }

    override suspend fun createInvite() = UniffiInvitePayload(1u, "JC1:FAKEINVITE", "<svg/>")
    override suspend fun acceptInvite(inviteJc1: String) = UniffiAnswerPayload("JA1:FAKEANSWER", "<svg/>")
    override suspend fun completeHandshake(peerId: UInt, answerJa1: String) {}
    override fun play(quantize: UniffiQuantizeGrid) {}
    override fun pause(quantize: UniffiQuantizeGrid) {}
    override fun stop(quantize: UniffiQuantizeGrid) {}
    override fun setBpm(bpm: Double, quantize: UniffiQuantizeGrid) {}
    override fun setAudioLatencyCompMs(compMs: Double) {
        lastLatencyCompMs = compMs
    }
    override fun setPeerPermissions(peerId: UInt, permissions: UInt) {
        lastPermissionsSet = peerId to permissions
    }
    override fun setDefaultGuestPermissions(permissions: UInt) {}
    override fun kickPeer(peerId: UInt, reason: String) {
        lastKicked = peerId to reason
    }
    override fun getAudioRouting(): UniffiAudioRoutingState = lastAudioRouting
    override fun setAudioRouting(enabled: Boolean, mixerPeerId: UInt?) {
        lastAudioRouting = UniffiAudioRoutingState(enabled, mixerPeerId)
        emit(UniffiAppEvent.AudioRoutingChanged(lastAudioRouting))
    }
    override fun setSessionMeta(sessionId: String, sessionName: String) {
        lastSessionMeta = sessionId to sessionName
    }
    override fun updatePeerProfile(profile: UniffiPeerProfileUpdate) {}
    override fun requestParamControl(target: UniffiTargetPeer) {}
    override fun respondParamControl(requester: UInt, accepted: Boolean) {}
    override fun revokeParamControl(peerId: UInt) {}
    override fun getClockState() = UniffiClockSnapshot(
        0L,
        0L,
        UniffiTransportState(0uL, false, 120.0, 0uL, 0.0, 4u),
        null,
    )
    override fun getClockReading() = UniffiClockReading(0uL, false, 0.0, 0.0, 120.0, 4u)
    override fun clockHandle(): JamClockHandle? = null
    override fun pollMidiEvents(maxEvents: UInt): List<UniffiScheduledMidiEvent> = emptyList()
    override fun disconnect() {
        disconnected = true
    }
    override suspend fun shutdown() {
        shutDown = true
    }
}

private class FakeBridgeFactory : JamConnectBridgeFactory {
    override val libraryVersion: String = "0.1.15"
    var lastHost: FakeBridge? = null
    var lastGuest: FakeBridge? = null

    override fun createHost(config: UniffiHostConfig): JamConnectBridge =
        FakeBridge(isHost = true).also { lastHost = it }

    override fun createGuest(config: UniffiGuestConfig): JamConnectBridge =
        FakeBridge(isHost = false).also { lastGuest = it }
}

class JamSessionControllerTest {

    @Test
    fun hostLifecycleManagesPowerLocksPermissionsMixerAndSessionMeta() = runTest {
        val factory = FakeBridgeFactory()
        val locks = FakePowerLocks()
        val controller = JamSessionController(
            bridgeFactory = factory,
            powerLocks = locks,
            initialDisplayName = "PixelHost",
            appType = "jam303",
            scope = TestScope(StandardTestDispatcher(testScheduler)),
        )

        controller.startHost(sessionId = "sess-1", sessionName = "Friday Jam")
        assertEquals(JamRole.HOST, controller.state.value.role)
        assertTrue(locks.isHeld)
        assertTrue(controller.state.value.powerLocksHeld)
        assertEquals("0.1.15", controller.state.value.connectorVersion)

        val bridge = factory.lastHost!!
        val invite = controller.createInvite()
        assertEquals("JC1:FAKEINVITE", invite)
        assertTrue(controller.completeHandshake("  JA1:FAKEANSWER  "))
        assertNull(controller.state.value.pendingInvitePayload)

        val guestPeer = UniffiPeerInfo(
            peerId = 1u,
            displayName = "Sam",
            appType = "jam909",
            permissions = JamPermissions.DEFAULT_GUEST,
            rttUs = 12_000u,
            patternSchema = "jam909.full.v1",
            supportedCc = emptyList(),
        )
        bridge.emit(UniffiAppEvent.PeerJoined(guestPeer))
        assertEquals(1, controller.state.value.peers.size)

        controller.setPeerPermissionFlag(1u, JamPermissions.CAN_TEMPO, true)
        assertEquals(
            1u to (JamPermissions.DEFAULT_GUEST or JamPermissions.CAN_TEMPO),
            bridge.lastPermissionsSet,
        )

        // Assign Mixer role to Host self (0u), then Guest (1u), then unassign
        controller.assignMixerRole(0u)
        assertTrue(controller.state.value.isLocalMixer)
        controller.assignMixerRole(1u)
        assertFalse(controller.state.value.isLocalMixer)
        assertEquals(1u, controller.state.value.audioRouting.mixerPeerId)
        controller.assignMixerRole(null)
        assertFalse(controller.state.value.audioRouting.enabled)

        controller.setSessionName("Updated Jam")
        assertEquals("sess-1" to "Updated Jam", bridge.lastSessionMeta)

        controller.kickPeer(1u, "Bye")
        assertEquals(1u to "Bye", bridge.lastKicked)

        controller.disconnect()
        assertEquals(JamRole.IDLE, controller.state.value.role)
        assertFalse(locks.isHeld)
        assertTrue(bridge.disconnected)
    }

    @Test
    fun guestAdoptsSessionMetaClampsLatencyTracksParamControlAndReleasesLocksOnDisconnect() = runTest {
        val factory = FakeBridgeFactory()
        val locks = FakePowerLocks()
        val controller = JamSessionController(
            bridgeFactory = factory,
            powerLocks = locks,
            initialDisplayName = "PixelGuest",
            appType = "jam909",
            scope = TestScope(StandardTestDispatcher(testScheduler)),
        )

        controller.startGuest()
        assertEquals(JamRole.GUEST, controller.state.value.role)
        assertTrue(locks.isHeld)

        val bridge = factory.lastGuest!!
        assertNull(controller.acceptInvite("JA1:WRONG_PREFIX"))
        assertEquals("JA1:FAKEANSWER", controller.acceptInvite("JC1:VALID"))

        bridge.emit(
            UniffiAppEvent.WelcomeReceived(
                assignedPeerId = 2u,
                permissions = JamPermissions.DEFAULT_GUEST,
                transport = UniffiTransportState(1uL, false, 128.0, 0uL, 0.0, 4u),
            ),
        )
        assertEquals(2u, controller.state.value.assignedPeerId)

        bridge.emit(UniffiAppEvent.SessionMetaChanged("sess-host", "Host Session"))
        assertEquals("sess-host", controller.state.value.sessionId)
        assertEquals("Host Session", controller.state.value.sessionName)

        bridge.emit(UniffiAppEvent.AudioRoutingChanged(UniffiAudioRoutingState(true, 2u)))
        assertTrue(controller.state.value.isLocalMixer)

        controller.setAudioLatencyCompMs(999f)
        assertEquals(200f, controller.state.value.latencyCompMs, 0.001f)
        assertEquals(200.0, bridge.lastLatencyCompMs, 0.001)
        controller.setAudioLatencyCompMs(-999f)
        assertEquals(-200f, controller.state.value.latencyCompMs, 0.001f)

        // #47 parameter control request -> accept -> revoke
        bridge.emit(UniffiAppEvent.ParamControlRequested(0u))
        assertTrue(controller.state.value.pendingParamRequests.contains(0u))
        bridge.emit(UniffiAppEvent.ParamControlResponded(0u, 2u, true))
        assertFalse(controller.state.value.pendingParamRequests.contains(0u))
        assertTrue(controller.state.value.activeParamGrants.contains(0u))
        bridge.emit(UniffiAppEvent.ParamControlRevoked(0u, 2u))
        assertFalse(controller.state.value.activeParamGrants.contains(0u))

        bridge.emit(UniffiAppEvent.HostDisconnected(UniffiDisconnectReason.TimedOut))
        advanceUntilIdle()
        assertEquals(JamRole.IDLE, controller.state.value.role)
        assertFalse(locks.isHeld)
        assertFalse(controller.state.value.isLocalMixer)
    }
}
