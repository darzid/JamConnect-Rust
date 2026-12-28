package com.jamconnect.jam303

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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakeJam303Engine : Jam303EngineApi {
    var running = false
    var lastPlaying = false
    var lastBpm = 124.0
    var lastBeat = 0.0
    var lastAudio = Jam303AudioState()
    var lastSteps: List<Jam303Step> = emptyList()
    val pushedNotes = mutableListOf<Triple<Int, Int, Boolean>>()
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

    override fun setAudioState(state: Jam303AudioState) {
        lastAudio = state
    }

    override fun setStep(index: Int, step: Jam303Step) {
        val m = lastSteps.toMutableList()
        if (index in m.indices) m[index] = step
        lastSteps = m
    }

    override fun setAllSteps(steps: List<Jam303Step>) {
        lastSteps = steps.toList()
    }

    override fun pushNote(midiNote: Int, velocity: Int, isOn: Boolean) {
        pushedNotes += Triple(midiNote, velocity, isOn)
    }

    override fun getTelemetry() = Jam303Telemetry(
        sampleRate = 48_000,
        framesPerBurst = 192,
        isAAudio = true,
        isExclusive = true,
        isRunning = running,
    )

    override fun getScope() = FloatArray(128)

    override fun close() {
        running = false
        closed = true
    }
}

private class FakeLocks : SessionPowerLockManager {
    override var isHeld = false
    override fun acquire() { isHeld = true }
    override fun release() { isHeld = false }
}

private class FakeBridge(override val isHost: Boolean) : JamConnectBridge {
    override val version = "0.1.15"
    private var listener: ((UniffiAppEvent) -> Unit)? = null
    val pendingMidi = mutableListOf<UniffiScheduledMidiEvent>()
    val sentNotes = mutableListOf<Triple<UByte, UByte, Boolean>>()
    val sentCcs = mutableListOf<Pair<UByte, UShort>>()
    val sentPatterns = mutableListOf<Pair<String, ByteArray>>()
    var lastBpm: Double? = null

    fun emit(event: UniffiAppEvent) = listener?.invoke(event)

    override fun setEventListener(listener: ((UniffiAppEvent) -> Unit)?) {
        this.listener = listener
    }

    override suspend fun createInvite() = UniffiInvitePayload(1u, "JC1:FAKE", "<svg/>")
    override suspend fun acceptInvite(inviteJc1: String) = UniffiAnswerPayload("JA1:FAKE", "<svg/>")
    override suspend fun completeHandshake(peerId: UInt, answerJa1: String) {}
    override fun play(quantize: UniffiQuantizeGrid) {}
    override fun pause(quantize: UniffiQuantizeGrid) {}
    override fun stop(quantize: UniffiQuantizeGrid) {}
    override fun setBpm(bpm: Double, quantize: UniffiQuantizeGrid) { lastBpm = bpm }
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
        UniffiTransportState(0uL, false, 124.0, 0uL, 0.0, 4u),
        null,
    )
    override fun getClockReading() = UniffiClockReading(0uL, false, 0.0, 0.0, 124.0, 4u)
    override fun clockHandle(): JamClockHandle? = null
    override fun pollMidiEvents(maxEvents: UInt) = pendingMidi.toList().also { pendingMidi.clear() }
    override fun sendMidiNote(
        target: UniffiTargetPeer,
        channel: UByte,
        note: UByte,
        velocity: UByte,
        isOn: Boolean,
        scheduledBeat: Double?,
    ) {
        sentNotes += Triple(note, velocity, isOn)
    }
    override fun sendMidiCc(
        target: UniffiTargetPeer,
        channel: UByte,
        cc: UByte,
        value: UShort,
        is14bit: Boolean,
    ) {
        sentCcs += cc to value
    }
    override fun sendPattern(
        target: UniffiTargetPeer,
        appType: String,
        schemaVersion: String,
        payload: ByteArray,
        applyAtBeat: Double?,
    ) {
        sentPatterns += schemaVersion to payload
    }
    override fun disconnect() {}
    override suspend fun shutdown() {}
}

private class FakeBridgeFactory : JamConnectBridgeFactory {
    override val libraryVersion = "0.1.15"
    var lastHost: FakeBridge? = null
    override fun createHost(config: UniffiHostConfig) = FakeBridge(true).also { lastHost = it }
    override fun createGuest(config: UniffiGuestConfig) = FakeBridge(false)
}

class Jam303Test {

    @Test
    fun patternCodecExact35ByteParityAndRejections() {
        val preset = Jam303FactoryPresets.ALL.first()
        val encoded = Jam303PatternCodec.encode(Jam303PatternPayload(preset.steps, swingPct = 22))
        assertEquals(35, encoded.size)
        assertEquals(0x33, encoded[0].toInt() and 0xFF)
        assertEquals(0x01, encoded[1].toInt() and 0xFF)
        assertEquals(22, encoded[2].toInt() and 0xFF)

        // Step 0 in Phuture Acid: C (0), oct 2, gate+accent -> pitch=(0 | 2<<4)=0x20, flags=0x03
        assertEquals(0x20, encoded[3].toInt() and 0xFF)
        assertEquals(0x03, encoded[4].toInt() and 0xFF)

        val decoded = Jam303PatternCodec.decode(encoded, Jam303PatternCodec.SCHEMA_VERSION)
        assertNotNull(decoded)
        assertEquals(22, decoded!!.swingPct)
        assertEquals(preset.steps, decoded.steps)

        // Reject wrong schema, bad length, bad magic, reserved high bit, unknown flag bit.
        assertNull(Jam303PatternCodec.decode(encoded, "jam909.full.v1"))
        assertNull(Jam303PatternCodec.decode(encoded.copyOf(34)))
        assertNull(Jam303PatternCodec.decode(encoded.copyOf().also { it[0] = 0x99.toByte() }))
        assertNull(Jam303PatternCodec.decode(encoded.copyOf().also { it[3] = (it[3].toInt() or 0x80).toByte() }))
        assertNull(Jam303PatternCodec.decode(encoded.copyOf().also { it[4] = (it[4].toInt() or 0x08).toByte() }))
    }

    @Test
    fun allSevenMidiCcMappingsRoundTrip() {
        val ccs = listOf(
            Jam303AudioState.CC_TUNE,
            Jam303AudioState.CC_CUTOFF,
            Jam303AudioState.CC_RESONANCE,
            Jam303AudioState.CC_ENV_MOD,
            Jam303AudioState.CC_DECAY,
            Jam303AudioState.CC_ACCENT,
            Jam303AudioState.CC_DRIVE,
        )
        val base = Jam303AudioState()
        for (cc in ccs) {
            val low = base.applyCc(cc, 0)!!
            val high = base.applyCc(cc, 127)!!
            assertEquals("CC $cc low", 0, low.toCcValue(cc))
            assertEquals("CC $cc high", 127, high.toCcValue(cc))
        }
        assertNull(base.applyCc(123, 64))
        assertNull(base.toCcValue(123))
    }

    @Test
    fun factoryPresetsAndJsonRoundTrip() {
        assertEquals(7, Jam303FactoryPresets.ALL.size)
        val slider = Jam303FactoryPresets.ALL.first { it.name == "Slider" }
        val json = slider.toJson()
        val parsed = Jam303Preset.fromJson(json)
        assertNotNull(parsed)
        assertEquals("Slider", parsed!!.name)
        assertEquals(130.0, parsed.bpm, 0.01)
        assertEquals(slider.steps, parsed.steps)
        assertEquals(slider.synth!!.cutoffHz, parsed.synth!!.cutoffHz, 0.1f)
        assertEquals(slider.drive!!, parsed.drive!!, 0.01f)
    }

    @Test
    fun controllerStepRecordTapTempoAndJamConnectSync() {
        val factory = FakeBridgeFactory()
        val scope = TestScope(StandardTestDispatcher())
        val jam = JamSessionController(
            bridgeFactory = factory,
            powerLocks = FakeLocks(),
            appType = Jam303Controller.APP_TYPE,
            patternSchema = Jam303PatternCodec.SCHEMA_VERSION,
            scope = scope,
        )
        val engine = FakeJam303Engine()
        val repo = InMemoryPresetRepository()
        val controller = Jam303Controller(jam, engine, presetRepo = repo, scope = scope, autoStartPump = false)

        // Tap tempo: 500 ms interval -> 120 BPM.
        assertNull(controller.tapTempo(1000L))
        assertEquals(120.0, controller.tapTempo(1500L)!!, 0.1)
        assertEquals(120.0, controller.tapTempo(2000L)!!, 0.1)

        // Step record advances step index and writes note.
        controller.toggleStepRecord()
        controller.noteDown("F#", velocity = 120)
        controller.noteUp("F#")
        assertEquals("F#", controller.state.value.steps[0].note)
        assertTrue(controller.state.value.steps[0].gate)
        assertEquals(1, controller.state.value.editStepIndex)

        // Save custom preset.
        assertTrue(controller.saveCustomPreset("MyAcid"))
        assertEquals(8, controller.state.value.presets.size)

        // Connect JamConnect session and test outbound/inbound pattern + MIDI CC/Note.
        jam.startHost(sessionId = "s303", sessionName = "Acid Room")
        val bridge = factory.lastHost!!

        controller.updateAudioState(ccToSend = Jam303AudioState.CC_CUTOFF) {
            it.copy(synth = it.synth.copy(cutoffHz = 8000f))
        }
        assertEquals(listOf(Jam303AudioState.CC_CUTOFF.toUByte() to 127.toUShort()), bridge.sentCcs)

        controller.broadcastCurrentPattern()
        assertEquals(1, bridge.sentPatterns.size)
        assertEquals(Jam303PatternCodec.SCHEMA_VERSION, bridge.sentPatterns[0].first)
        assertEquals(35, bridge.sentPatterns[0].second.size)

        // Inbound pattern update replaces steps WITHOUT echoing back.
        val incomingPreset = Jam303FactoryPresets.ALL.first { it.name == "Lows" }
        val incomingBytes = Jam303PatternCodec.encode(Jam303PatternPayload(incomingPreset.steps, swingPct = 18))
        bridge.emit(
            UniffiAppEvent.PatternReceived(
                sender = 1u,
                appType = "jam303",
                schemaVersion = Jam303PatternCodec.SCHEMA_VERSION,
                applyAtBeat = null,
                payload = incomingBytes,
            ),
        )
        assertEquals(1, bridge.sentPatterns.size) // no echo!
        assertEquals(incomingPreset.steps, controller.state.value.steps)
        assertEquals(18, controller.state.value.audio.swingPct)

        // Inbound MIDI Note + CC via 60 Hz pump.
        bridge.pendingMidi += UniffiScheduledMidiEvent(
            sender = 1u,
            scheduledLocalTimeUs = 0uL,
            payload = UniffiScheduledMidiPayload.Note(0u, 48u, 110u, isOn = true),
        )
        bridge.pendingMidi += UniffiScheduledMidiEvent(
            sender = 1u,
            scheduledLocalTimeUs = 0uL,
            payload = UniffiScheduledMidiPayload.ControlChange(0u, Jam303AudioState.CC_DRIVE.toUByte(), 127u, false, true),
        )
        controller.tickOnce(3_000_000_000L)
        assertTrue(engine.pushedNotes.any { it == Triple(48, 110, true) })
        assertEquals(1.0f, controller.state.value.audio.distortion.drive, 0.01f)

        controller.close()
        assertTrue(engine.closed)
        assertFalse(controller.state.value.telemetry.isRunning)
    }
}
