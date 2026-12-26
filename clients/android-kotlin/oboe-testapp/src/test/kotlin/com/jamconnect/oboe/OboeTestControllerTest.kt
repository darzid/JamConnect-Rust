package com.jamconnect.oboe

import com.jamconnect.android.JamConnectBridge
import com.jamconnect.android.JamConnectBridgeFactory
import com.jamconnect.android.JamSessionController
import com.jamconnect.android.SessionPowerLockManager
import com.jamconnect.uniffi.JamClockHandle
import com.jamconnect.uniffi.UniffiAnswerPayload
import com.jamconnect.uniffi.UniffiAppEvent
import com.jamconnect.uniffi.UniffiAudioRoutingState
import com.jamconnect.uniffi.UniffiClockReading
import com.jamconnect.uniffi.UniffiClockSnapshot
import com.jamconnect.uniffi.UniffiGuestConfig
import com.jamconnect.uniffi.UniffiHostConfig
import com.jamconnect.uniffi.UniffiInvitePayload
import com.jamconnect.uniffi.UniffiPeerProfileUpdate
import com.jamconnect.uniffi.UniffiQuantizeGrid
import com.jamconnect.uniffi.UniffiScheduledMidiEvent
import com.jamconnect.uniffi.UniffiScheduledMidiPayload
import com.jamconnect.uniffi.UniffiTargetPeer
import com.jamconnect.uniffi.UniffiTransportState
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakeOboeEngine : OboeEngineApi {
    var running = false
    var lastPlaying = false
    var lastBpm = 120.0
    var lastBeat = 0.0
    var lastParams = SynthParams()
    var lastStepMask = 0
    val triggeredNotes = mutableListOf<Pair<Int, Int>>()
    var closed = false

    override fun start(): Boolean {
        running = true
        return true
    }

    override fun stop() {
        running = false
    }

    override fun setTransport(isPlaying: Boolean, bpm: Double, beat: Double) {
        lastPlaying = isPlaying
        lastBpm = bpm
        lastBeat = beat
    }

    override fun setParams(params: SynthParams) {
        lastParams = params
    }

    override fun setStepMask(mask: Int) {
        lastStepMask = mask
    }

    override fun triggerNote(midiNote: Int, velocity: Int) {
        triggeredNotes += midiNote to velocity
    }

    override fun getTelemetry(): OboeTelemetry = OboeTelemetry(
        sampleRate = 48_000,
        framesPerBurst = 192,
        isAAudio = true,
        isExclusive = true,
        isRunning = running,
    )

    override fun close() {
        running = false
        closed = true
    }
}

private class FakeLocks : SessionPowerLockManager {
    override var isHeld: Boolean = false
    override fun acquire() { isHeld = true }
    override fun release() { isHeld = false }
}

private class FakeBridge(override val isHost: Boolean) : JamConnectBridge {
    override val version: String = "0.1.15"
    private var listener: ((UniffiAppEvent) -> Unit)? = null
    val pendingMidi = mutableListOf<UniffiScheduledMidiEvent>()
    var playCalls = 0
    var stopCalls = 0
    var lastSetBpm: Double? = null

    fun emit(event: UniffiAppEvent) {
        listener?.invoke(event)
    }

    override fun setEventListener(listener: ((UniffiAppEvent) -> Unit)?) {
        this.listener = listener
    }

    override suspend fun createInvite() = UniffiInvitePayload(1u, "JC1:FAKE", "<svg/>")
    override suspend fun acceptInvite(inviteJc1: String) = UniffiAnswerPayload("JA1:FAKE", "<svg/>")
    override suspend fun completeHandshake(peerId: UInt, answerJa1: String) {}
    override fun play(quantize: UniffiQuantizeGrid) { playCalls += 1 }
    override fun pause(quantize: UniffiQuantizeGrid) {}
    override fun stop(quantize: UniffiQuantizeGrid) { stopCalls += 1 }
    override fun setBpm(bpm: Double, quantize: UniffiQuantizeGrid) { lastSetBpm = bpm }
    override fun setAudioLatencyCompMs(compMs: Double) {}
    override fun setPeerPermissions(peerId: UInt, permissions: UInt) {}
    override fun setDefaultGuestPermissions(permissions: UInt) {}
    override fun kickPeer(peerId: UInt, reason: String) {}
    override fun getAudioRouting() = UniffiAudioRoutingState(false, null)
    override fun setAudioRouting(enabled: Boolean, mixerPeerId: UInt?) {}
    override fun setSessionMeta(sessionId: String, sessionName: String) {}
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
    override fun pollMidiEvents(maxEvents: UInt): List<UniffiScheduledMidiEvent> =
        pendingMidi.toList().also { pendingMidi.clear() }
    override fun disconnect() {}
    override suspend fun shutdown() {}
}

private class FakeBridgeFactory : JamConnectBridgeFactory {
    override val libraryVersion: String = "0.1.15"
    var lastHost: FakeBridge? = null
    override fun createHost(config: UniffiHostConfig): JamConnectBridge =
        FakeBridge(isHost = true).also { lastHost = it }
    override fun createGuest(config: UniffiGuestConfig): JamConnectBridge =
        FakeBridge(isHost = false)
}

class OboeTestControllerTest {

    @Test
    fun standaloneTransportStepToggleAndCcMapping() {
        val factory = FakeBridgeFactory()
        val scope = TestScope(StandardTestDispatcher())
        val jam = JamSessionController(bridgeFactory = factory, powerLocks = FakeLocks(), scope = scope)
        val engine = FakeOboeEngine()
        val controller = OboeTestController(jam, engine, scope = scope, autoStartPump = false)

        assertTrue(controller.startAudio())
        assertTrue(controller.state.value.telemetry.isRunning)

        // Toggle step 0 off and back on.
        val before = controller.state.value.isStepActive(0)
        controller.toggleStep(0)
        assertEquals(!before, controller.state.value.isStepActive(0))
        assertEquals(controller.state.value.stepMask, engine.lastStepMask)

        // Local free-run play & BPM progression.
        controller.setBpm(120.0)
        controller.togglePlay()
        assertTrue(controller.state.value.isPlaying)
        val t0 = 1_000_000_000L
        controller.tickOnce(t0)
        controller.tickOnce(t0 + 500_000_000L) // +0.5s at 120 BPM = +1.0 beat
        assertEquals(1.0, engine.lastBeat, 0.05)

        // Stop resets beat to 0.
        controller.togglePlay()
        assertFalse(controller.state.value.isPlaying)
        assertEquals(0.0, controller.state.value.beat, 0.001)

        // CC mapping helpers.
        val p = SynthParams()
        val minCut = p.applyCc(SynthParams.CC_CUTOFF, 0)!!
        val maxCut = p.applyCc(SynthParams.CC_CUTOFF, 127)!!
        assertEquals(SynthParams.MIN_CUTOFF_HZ, minCut.cutoffHz, 0.5f)
        assertEquals(SynthParams.MAX_CUTOFF_HZ, maxCut.cutoffHz, 0.5f)
        assertEquals(SynthParams.MAX_RESONANCE, p.applyCc(SynthParams.CC_RESONANCE, 127)!!.resonance, 0.01f)
        assertEquals(SynthParams.MAX_DECAY_MS, p.applyCc(SynthParams.CC_DECAY, 127)!!.decayMs, 0.5f)
        assertNull(p.applyCc(99, 64))

        controller.close()
        assertTrue(engine.closed)
    }

    @Test
    fun connectedJamSessionDispatchesTransportNotesAndCc() {
        val factory = FakeBridgeFactory()
        val scope = TestScope(StandardTestDispatcher())
        val jam = JamSessionController(bridgeFactory = factory, powerLocks = FakeLocks(), scope = scope)
        val engine = FakeOboeEngine()
        val controller = OboeTestController(jam, engine, scope = scope, autoStartPump = false)

        jam.startHost(sessionId = "s1", sessionName = "Oboe Jam")
        val bridge = factory.lastHost!!

        // Transport commands route through JamSessionController when connected.
        controller.togglePlay()
        assertEquals(1, bridge.playCalls)
        controller.setBpm(132.0)
        assertEquals(132.0, bridge.lastSetBpm!!, 0.01)

        bridge.emit(
            UniffiAppEvent.TransportChanged(
                UniffiTransportState(1uL, true, 132.0, 0uL, 0.0, 4u),
            ),
        )
        bridge.pendingMidi += UniffiScheduledMidiEvent(
            sender = 1u,
            scheduledLocalTimeUs = 0uL,
            payload = UniffiScheduledMidiPayload.Note(0u, 48u, 115u, isOn = true),
        )
        bridge.pendingMidi += UniffiScheduledMidiEvent(
            sender = 1u,
            scheduledLocalTimeUs = 0uL,
            payload = UniffiScheduledMidiPayload.Note(0u, 48u, 0u, isOn = false),
        )
        bridge.pendingMidi += UniffiScheduledMidiEvent(
            sender = 1u,
            scheduledLocalTimeUs = 0uL,
            payload = UniffiScheduledMidiPayload.ControlChange(
                channel = 0u,
                cc = SynthParams.CC_CUTOFF.toUByte(),
                value = 127u,
                is14bit = false,
                isTargeted = true,
            ),
        )

        controller.tickOnce(2_000_000_000L)

        assertTrue(engine.lastPlaying)
        assertEquals(132.0, engine.lastBpm, 0.01)
        assertEquals(listOf(48 to 115), engine.triggeredNotes)
        assertEquals(SynthParams.MAX_CUTOFF_HZ, engine.lastParams.cutoffHz, 0.5f)
        assertEquals(SynthParams.MAX_CUTOFF_HZ, controller.state.value.params.cutoffHz, 0.5f)

        controller.close()
    }
}
