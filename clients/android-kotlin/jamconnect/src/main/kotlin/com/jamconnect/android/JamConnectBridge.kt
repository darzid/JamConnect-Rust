package com.jamconnect.android

import com.jamconnect.uniffi.JamClockHandle
import com.jamconnect.uniffi.JamConnector
import com.jamconnect.uniffi.JamEventListener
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
import com.jamconnect.uniffi.UniffiTargetPeer
import com.jamconnect.uniffi.getVersion

/**
 * Testable abstraction over the UniFFI-generated [JamConnector].
 */
interface JamConnectBridge {
    val isHost: Boolean
    val version: String

    fun setEventListener(listener: ((UniffiAppEvent) -> Unit)?)
    suspend fun createInvite(): UniffiInvitePayload
    suspend fun acceptInvite(inviteJc1: String): UniffiAnswerPayload
    suspend fun completeHandshake(peerId: UInt, answerJa1: String)

    fun play(quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE)
    fun pause(quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE)
    fun stop(quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE)
    fun setBpm(bpm: Double, quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE)
    fun setAudioLatencyCompMs(compMs: Double)

    fun setPeerPermissions(peerId: UInt, permissions: UInt)
    fun setDefaultGuestPermissions(permissions: UInt)
    fun kickPeer(peerId: UInt, reason: String)

    fun getAudioRouting(): UniffiAudioRoutingState
    fun setAudioRouting(enabled: Boolean, mixerPeerId: UInt?)
    fun setSessionMeta(sessionId: String, sessionName: String)
    fun updatePeerProfile(profile: UniffiPeerProfileUpdate)

    fun requestParamControl(target: UniffiTargetPeer)
    fun respondParamControl(requester: UInt, accepted: Boolean)
    fun revokeParamControl(peerId: UInt)

    fun getClockState(): UniffiClockSnapshot
    fun getClockReading(): UniffiClockReading
    fun clockHandle(): JamClockHandle?
    fun pollMidiEvents(maxEvents: UInt = 64u): List<UniffiScheduledMidiEvent>

    fun sendMidiNote(
        target: UniffiTargetPeer,
        channel: UByte,
        note: UByte,
        velocity: UByte,
        isOn: Boolean,
        scheduledBeat: Double? = null,
    ) {}

    fun sendMidiCc(
        target: UniffiTargetPeer,
        channel: UByte,
        cc: UByte,
        value: UShort,
        is14bit: Boolean = false,
    ) {}

    fun sendPattern(
        target: UniffiTargetPeer,
        appType: String,
        schemaVersion: String,
        payload: ByteArray,
        applyAtBeat: Double? = null,
    ) {}

    fun disconnect()
    suspend fun shutdown()
}

interface JamConnectBridgeFactory {
    val libraryVersion: String
    fun createHost(config: UniffiHostConfig): JamConnectBridge
    fun createGuest(config: UniffiGuestConfig): JamConnectBridge
}

/**
 * Production bridge backed directly by the UniFFI-generated [JamConnector].
 */
class UniFFIJamConnectBridge(
    private val connector: JamConnector,
) : JamConnectBridge {
    override val isHost: Boolean get() = connector.isHost()
    override val version: String get() = connector.getVersion()

    override fun setEventListener(listener: ((UniffiAppEvent) -> Unit)?) {
        if (listener == null) {
            connector.setEventListener(null)
        } else {
            connector.setEventListener(object : JamEventListener {
                override fun onEvent(event: UniffiAppEvent) {
                    listener(event)
                }
            })
        }
    }

    override suspend fun createInvite(): UniffiInvitePayload = connector.createInvite()

    override suspend fun acceptInvite(inviteJc1: String): UniffiAnswerPayload =
        connector.acceptInvite(inviteJc1)

    override suspend fun completeHandshake(peerId: UInt, answerJa1: String) =
        connector.completeHandshake(peerId, answerJa1)

    override fun play(quantize: UniffiQuantizeGrid) = connector.play(quantize)
    override fun pause(quantize: UniffiQuantizeGrid) = connector.pause(quantize)
    override fun stop(quantize: UniffiQuantizeGrid) = connector.stop(quantize)
    override fun setBpm(bpm: Double, quantize: UniffiQuantizeGrid) = connector.setBpm(bpm, quantize)
    override fun setAudioLatencyCompMs(compMs: Double) = connector.setAudioLatencyCompMs(compMs)

    override fun setPeerPermissions(peerId: UInt, permissions: UInt) =
        connector.setPeerPermissions(peerId, permissions)

    override fun setDefaultGuestPermissions(permissions: UInt) =
        connector.setDefaultGuestPermissions(permissions)

    override fun kickPeer(peerId: UInt, reason: String) = connector.kickPeer(peerId, reason)

    override fun getAudioRouting(): UniffiAudioRoutingState = connector.getAudioRouting()

    override fun setAudioRouting(enabled: Boolean, mixerPeerId: UInt?) =
        connector.setAudioRouting(enabled, mixerPeerId)

    override fun setSessionMeta(sessionId: String, sessionName: String) =
        connector.setSessionMeta(sessionId, sessionName)

    override fun updatePeerProfile(profile: UniffiPeerProfileUpdate) =
        connector.updatePeerProfile(profile)

    override fun requestParamControl(target: UniffiTargetPeer) =
        connector.requestParamControl(target)

    override fun respondParamControl(requester: UInt, accepted: Boolean) =
        connector.respondParamControl(requester, accepted)

    override fun revokeParamControl(peerId: UInt) =
        connector.revokeParamControl(peerId)

    override fun getClockState(): UniffiClockSnapshot = connector.getClockState()
    override fun getClockReading(): UniffiClockReading = connector.getClockReading()
    override fun clockHandle(): JamClockHandle = connector.clockHandle()
    override fun pollMidiEvents(maxEvents: UInt): List<UniffiScheduledMidiEvent> =
        connector.pollMidiEvents(maxEvents)

    override fun sendMidiNote(
        target: UniffiTargetPeer,
        channel: UByte,
        note: UByte,
        velocity: UByte,
        isOn: Boolean,
        scheduledBeat: Double?,
    ) = connector.sendMidiNote(target, channel, note, velocity, isOn, scheduledBeat)

    override fun sendMidiCc(
        target: UniffiTargetPeer,
        channel: UByte,
        cc: UByte,
        value: UShort,
        is14bit: Boolean,
    ) = connector.sendMidiCc(target, channel, cc, value, is14bit)

    override fun sendPattern(
        target: UniffiTargetPeer,
        appType: String,
        schemaVersion: String,
        payload: ByteArray,
        applyAtBeat: Double?,
    ) = connector.sendPattern(target, appType, schemaVersion, payload, applyAtBeat)

    override fun disconnect() = connector.disconnect()

    override suspend fun shutdown() {
        connector.shutdown()
        connector.close()
    }
}

object DefaultJamConnectBridgeFactory : JamConnectBridgeFactory {
    override val libraryVersion: String
        get() = try {
            getVersion()
        } catch (_: Throwable) {
            "unknown"
        }

    override fun createHost(config: UniffiHostConfig): JamConnectBridge =
        UniFFIJamConnectBridge(JamConnector.createHost(config))

    override fun createGuest(config: UniffiGuestConfig): JamConnectBridge =
        UniFFIJamConnectBridge(JamConnector.createGuest(config))
}
