package com.jamconnect.android

import com.jamconnect.uniffi.JamClockHandle
import com.jamconnect.uniffi.UniffiAppEvent
import com.jamconnect.uniffi.UniffiAudioRoutingState
import com.jamconnect.uniffi.UniffiCcParameterSpec
import com.jamconnect.uniffi.UniffiGuestConfig
import com.jamconnect.uniffi.UniffiHostConfig
import com.jamconnect.uniffi.UniffiPeerProfileUpdate
import com.jamconnect.uniffi.UniffiQuantizeGrid
import com.jamconnect.uniffi.UniffiScheduledMidiEvent
import com.jamconnect.uniffi.UniffiTargetPeer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.Closeable
import java.util.UUID

/**
 * High-level Kotlin state controller coordinating [JamConnectBridge],
 * [SessionPowerLockManager] (`WakeLock` / `WifiLock`), permissions, Mixer role
 * assignment, `#47` parameter control consent, and Host→Guest session metadata sync.
 */
class JamSessionController(
    private val bridgeFactory: JamConnectBridgeFactory = DefaultJamConnectBridgeFactory,
    private val powerLocks: SessionPowerLockManager = NoOpPowerLocks,
    initialDisplayName: String = "AndroidJammer",
    private val appType: String = "android",
    private val appVersion: String = "0.1.0",
    private val supportedCc: List<UniffiCcParameterSpec> = emptyList(),
    private val patternSchema: String? = null,
    private val iceServers: List<String> = DEFAULT_ICE_SERVERS,
    private val iceGatherTimeoutMs: UInt = 1_500u,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
) : Closeable {

    private var activeBridge: JamConnectBridge? = null

    private val _state = MutableStateFlow(
        JamSessionUiState(
            displayName = initialDisplayName.ifBlank { "AndroidJammer" },
            appType = appType,
            appVersion = appVersion,
            patternSchema = patternSchema,
            connectorVersion = bridgeFactory.libraryVersion,
        ),
    )
    val state: StateFlow<JamSessionUiState> = _state.asStateFlow()

    val clockHandle: JamClockHandle?
        get() = activeBridge?.clockHandle()

    var onPatternReceived: ((UniffiAppEvent.PatternReceived) -> Unit)? = null

    fun clearError() {
        _state.update { it.copy(errorMessage = null) }
    }

    fun updateDisplayName(name: String) {
        val clean = name.trim().ifEmpty { "AndroidJammer" }.take(64)
        _state.update { it.copy(displayName = clean) }
        val bridge = activeBridge ?: return
        runSafely {
            bridge.updatePeerProfile(
                UniffiPeerProfileUpdate(
                    displayName = clean,
                    appType = appType,
                    supportedCc = supportedCc,
                    patternSchema = patternSchema,
                ),
            )
        }
    }

    fun setSessionName(name: String) {
        val clean = name.trim().take(64)
        _state.update { it.copy(sessionName = clean) }
        val bridge = activeBridge ?: return
        if (bridge.isHost && _state.value.sessionId.isNotEmpty()) {
            runSafely { bridge.setSessionMeta(_state.value.sessionId, clean) }
        }
    }

    fun startHost(
        sessionId: String = "sess-${UUID.randomUUID().toString().take(8)}",
        sessionName: String = _state.value.sessionName.ifBlank { "Android Jam Session" },
        initialBpm: Double = 120.0,
        quantum: UByte = 4u,
        defaultGuestPermissions: UInt = JamPermissions.DEFAULT_GUEST or JamPermissions.CAN_STREAM_AUDIO,
    ) {
        if (activeBridge != null) return
        runSafely {
            val current = _state.value
            val bridge = bridgeFactory.createHost(
                UniffiHostConfig(
                    displayName = current.displayName,
                    appType = appType,
                    appVersion = appVersion,
                    supportedCc = supportedCc,
                    patternSchema = patternSchema,
                    initialBpm = initialBpm,
                    quantum = quantum,
                    defaultGuestPermissions = defaultGuestPermissions,
                    audioLatencyCompMs = current.latencyCompMs.toDouble(),
                    sessionId = sessionId,
                    sessionName = sessionName,
                    iceServers = iceServers,
                    iceGatherTimeoutMs = iceGatherTimeoutMs,
                ),
            )
            attachBridge(bridge, JamRole.HOST, sessionId, sessionName)
        }
    }

    fun startGuest() {
        if (activeBridge != null) return
        runSafely {
            val current = _state.value
            val bridge = bridgeFactory.createGuest(
                UniffiGuestConfig(
                    displayName = current.displayName,
                    appType = appType,
                    appVersion = appVersion,
                    supportedCc = supportedCc,
                    patternSchema = patternSchema,
                    audioLatencyCompMs = current.latencyCompMs.toDouble(),
                    iceServers = iceServers,
                    iceGatherTimeoutMs = iceGatherTimeoutMs,
                ),
            )
            attachBridge(bridge, JamRole.GUEST, "", "")
        }
    }

    private fun attachBridge(
        bridge: JamConnectBridge,
        role: JamRole,
        sessionId: String,
        sessionName: String,
    ) {
        activeBridge = bridge
        powerLocks.acquire()
        bridge.setEventListener { event -> handleEvent(event) }
        _state.update {
            it.copy(
                role = role,
                connected = true,
                assignedPeerId = if (role == JamRole.HOST) 0u else null,
                localPermissions = if (role == JamRole.HOST) JamPermissions.ALL else JamPermissions.NONE,
                sessionId = sessionId,
                sessionName = sessionName,
                audioRouting = bridge.getAudioRouting(),
                connectorVersion = bridge.version,
                powerLocksHeld = powerLocks.isHeld,
                pendingInvitePeerId = null,
                pendingInvitePayload = null,
                pendingAnswerPayload = null,
                pendingParamRequests = emptySet(),
                activeParamGrants = emptySet(),
                errorMessage = null,
            )
        }
    }

    suspend fun createInvite(): String? {
        val bridge = activeBridge ?: return null
        return try {
            val invite = bridge.createInvite()
            _state.update {
                it.copy(
                    pendingInvitePeerId = invite.peerId,
                    pendingInvitePayload = invite.payload,
                    errorMessage = null,
                )
            }
            invite.payload
        } catch (t: Throwable) {
            _state.update { it.copy(errorMessage = t.message ?: t.toString()) }
            null
        }
    }

    suspend fun acceptInvite(rawInvite: String): String? {
        val bridge = activeBridge ?: return null
        val payload = QrCodeCodec.extractJamPayload(rawInvite, QrCodeCodec.INVITE_PREFIX)
        if (payload == null) {
            _state.update { it.copy(errorMessage = "Invalid invite: expected JC1: payload.") }
            return null
        }
        return try {
            val answer = bridge.acceptInvite(payload)
            _state.update {
                it.copy(
                    pendingAnswerPayload = answer.payload,
                    errorMessage = null,
                )
            }
            answer.payload
        } catch (t: Throwable) {
            _state.update { it.copy(errorMessage = t.message ?: t.toString()) }
            null
        }
    }

    suspend fun completeHandshake(rawAnswer: String): Boolean {
        val bridge = activeBridge ?: return false
        val peerId = _state.value.pendingInvitePeerId
        if (peerId == null) {
            _state.update { it.copy(errorMessage = "Create an invite (JC1) before completing a handshake.") }
            return false
        }
        val payload = QrCodeCodec.extractJamPayload(rawAnswer, QrCodeCodec.ANSWER_PREFIX)
        if (payload == null) {
            _state.update { it.copy(errorMessage = "Invalid answer: expected JA1: payload.") }
            return false
        }
        return try {
            bridge.completeHandshake(peerId, payload)
            _state.update {
                it.copy(
                    pendingInvitePeerId = null,
                    pendingInvitePayload = null,
                    errorMessage = null,
                )
            }
            true
        } catch (t: Throwable) {
            _state.update { it.copy(errorMessage = t.message ?: t.toString()) }
            false
        }
    }

    fun play(quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE) {
        runSafely { activeBridge?.play(quantize) }
    }

    fun pause(quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE) {
        runSafely { activeBridge?.pause(quantize) }
    }

    fun stop(quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE) {
        runSafely { activeBridge?.stop(quantize) }
    }

    fun setBpm(bpm: Double, quantize: UniffiQuantizeGrid = UniffiQuantizeGrid.IMMEDIATE) {
        runSafely { activeBridge?.setBpm(bpm, quantize) }
    }

    fun setAudioLatencyCompMs(compMs: Float) {
        val clamped = compMs.coerceIn(MIN_LATENCY_MS, MAX_LATENCY_MS)
        _state.update { it.copy(latencyCompMs = clamped) }
        runSafely { activeBridge?.setAudioLatencyCompMs(clamped.toDouble()) }
    }

    fun setPeerPermissionFlag(peerId: UInt, flag: UInt, enabled: Boolean) {
        val peer = _state.value.peers.firstOrNull { it.peerId == peerId } ?: return
        val next = if (enabled) peer.permissions or flag else peer.permissions and flag.inv()
        runSafely { activeBridge?.setPeerPermissions(peerId, next) }
    }

    fun kickPeer(peerId: UInt, reason: String = "Removed by Host") {
        runSafely { activeBridge?.kickPeer(peerId, reason) }
    }

    /**
     * Host-only: assigns the Mixer role to any peer (`0u` = Host, `>0u` = Guest),
     * independent of `appType`, or disables audio routing when `null`.
     */
    fun assignMixerRole(mixerPeerId: UInt?) {
        val enabled = mixerPeerId != null
        runSafely { activeBridge?.setAudioRouting(enabled, mixerPeerId) }
    }

    fun requestParamControl(targetPeerId: UInt) {
        val target = if (targetPeerId == 0u) UniffiTargetPeer.Host else UniffiTargetPeer.Peer(targetPeerId)
        runSafely { activeBridge?.requestParamControl(target) }
    }

    fun respondParamControl(requesterPeerId: UInt, accepted: Boolean) {
        runSafely { activeBridge?.respondParamControl(requesterPeerId, accepted) }
        _state.update { it.copy(pendingParamRequests = it.pendingParamRequests - requesterPeerId) }
    }

    fun revokeParamControl(peerId: UInt) {
        runSafely { activeBridge?.revokeParamControl(peerId) }
        _state.update { it.copy(activeParamGrants = it.activeParamGrants - peerId) }
    }

    fun pollMidiEvents(maxEvents: UInt = 64u): List<UniffiScheduledMidiEvent> =
        activeBridge?.pollMidiEvents(maxEvents) ?: emptyList()

    fun sendMidiNote(
        channel: UByte,
        note: UByte,
        velocity: UByte,
        isOn: Boolean,
        target: UniffiTargetPeer = UniffiTargetPeer.Broadcast,
        scheduledBeat: Double? = null,
    ) {
        runSafely {
            activeBridge?.sendMidiNote(target, channel, note, velocity, isOn, scheduledBeat)
        }
    }

    fun sendMidiCc(
        channel: UByte,
        cc: UByte,
        value: UShort,
        is14bit: Boolean = false,
        target: UniffiTargetPeer = UniffiTargetPeer.Broadcast,
    ) {
        runSafely {
            activeBridge?.sendMidiCc(target, channel, cc, value, is14bit)
        }
    }

    fun sendPattern(
        payload: ByteArray,
        schemaVersion: String = patternSchema ?: "",
        appTypeOverride: String = appType,
        target: UniffiTargetPeer = UniffiTargetPeer.Broadcast,
        applyAtBeat: Double? = null,
    ) {
        if (schemaVersion.isEmpty()) return
        runSafely {
            activeBridge?.sendPattern(target, appTypeOverride, schemaVersion, payload, applyAtBeat)
        }
    }

    fun disconnect() {
        val bridge = activeBridge
        activeBridge = null
        powerLocks.release()
        if (bridge != null) {
            bridge.setEventListener(null)
            runSafely { bridge.disconnect() }
            scope.launch {
                runCatching { bridge.shutdown() }
            }
        }
        resetState()
    }

    private fun resetState() {
        _state.update {
            it.copy(
                role = JamRole.IDLE,
                connected = false,
                assignedPeerId = null,
                localPermissions = JamPermissions.ALL,
                peers = emptyList(),
                pendingInvitePeerId = null,
                pendingInvitePayload = null,
                pendingAnswerPayload = null,
                transport = null,
                syncQuality = null,
                audioRouting = UniffiAudioRoutingState(enabled = false, mixerPeerId = null),
                pendingParamRequests = emptySet(),
                activeParamGrants = emptySet(),
                powerLocksHeld = powerLocks.isHeld,
            )
        }
    }

    internal fun handleEvent(event: UniffiAppEvent) {
        when (event) {
            is UniffiAppEvent.WelcomeReceived -> _state.update {
                it.copy(
                    connected = true,
                    assignedPeerId = event.assignedPeerId,
                    localPermissions = event.permissions,
                    transport = event.transport,
                )
            }
            is UniffiAppEvent.PeerJoined -> _state.update {
                val filtered = it.peers.filterNot { p -> p.peerId == event.peer.peerId }
                it.copy(peers = filtered + event.peer)
            }
            is UniffiAppEvent.PeerLeft -> _state.update {
                it.copy(
                    peers = it.peers.filterNot { p -> p.peerId == event.peerId },
                    pendingParamRequests = it.pendingParamRequests - event.peerId,
                    activeParamGrants = it.activeParamGrants - event.peerId,
                )
            }
            is UniffiAppEvent.HostDisconnected -> {
                activeBridge?.setEventListener(null)
                val oldBridge = activeBridge
                activeBridge = null
                powerLocks.release()
                if (oldBridge != null) {
                    scope.launch { runCatching { oldBridge.shutdown() } }
                }
                resetState()
            }
            is UniffiAppEvent.RosterUpdated -> _state.update {
                val selfId = it.assignedPeerId
                val updatedPerms = if (selfId != null) {
                    event.peers.firstOrNull { p -> p.peerId == selfId }?.permissions ?: it.localPermissions
                } else {
                    it.localPermissions
                }
                it.copy(peers = event.peers, localPermissions = updatedPerms)
            }
            is UniffiAppEvent.TransportChanged -> _state.update {
                it.copy(transport = event.transport)
            }
            is UniffiAppEvent.PermissionsChanged -> _state.update {
                val updatedPeers = it.peers.map { peer ->
                    if (peer.peerId == event.peerId) peer.copy(permissions = event.permissions) else peer
                }
                val updatedLocal = if (it.assignedPeerId == event.peerId) event.permissions else it.localPermissions
                it.copy(peers = updatedPeers, localPermissions = updatedLocal)
            }
            is UniffiAppEvent.AudioRoutingChanged -> _state.update {
                it.copy(audioRouting = event.routing)
            }
            is UniffiAppEvent.SessionMetaChanged -> _state.update {
                it.copy(sessionId = event.sessionId, sessionName = event.sessionName)
            }
            is UniffiAppEvent.ParamControlRequested -> _state.update {
                it.copy(pendingParamRequests = it.pendingParamRequests + event.requester)
            }
            is UniffiAppEvent.ParamControlResponded -> _state.update {
                val pending = it.pendingParamRequests - event.requester
                val grants = if (event.accepted) {
                    it.activeParamGrants + event.target + event.requester
                } else {
                    it.activeParamGrants
                }
                it.copy(pendingParamRequests = pending, activeParamGrants = grants)
            }
            is UniffiAppEvent.ParamControlRevoked -> _state.update {
                it.copy(
                    pendingParamRequests = it.pendingParamRequests - event.requester - event.target,
                    activeParamGrants = it.activeParamGrants - event.requester - event.target,
                )
            }
            is UniffiAppEvent.SyncQualityChanged -> _state.update {
                it.copy(syncQuality = event.quality)
            }
            is UniffiAppEvent.ProtocolError -> _state.update {
                it.copy(errorMessage = "${event.error.code}: ${event.error.detail}")
            }
            is UniffiAppEvent.PatternReceived -> onPatternReceived?.invoke(event)
            is UniffiAppEvent.AudioSignalReceived,
            is UniffiAppEvent.MidiReceived,
            -> Unit
        }
    }

    private inline fun runSafely(block: () -> Unit) {
        try {
            block()
        } catch (t: Throwable) {
            _state.update { it.copy(errorMessage = t.message ?: t.toString()) }
        }
    }

    override fun close() {
        disconnect()
        scope.cancel()
    }

    companion object {
        const val MIN_LATENCY_MS: Float = -200f
        const val MAX_LATENCY_MS: Float = 200f
        val DEFAULT_ICE_SERVERS: List<String> = listOf("stun:stun.l.google.com:19302")
    }
}
