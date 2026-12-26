package com.jamconnect.android

import com.jamconnect.uniffi.UniffiAudioRoutingState
import com.jamconnect.uniffi.UniffiPeerInfo
import com.jamconnect.uniffi.UniffiSyncQuality
import com.jamconnect.uniffi.UniffiTransportState

/**
 * Local session role for [JamSessionController].
 */
enum class JamRole {
    IDLE,
    HOST,
    GUEST,
}

/**
 * Permission bitmask constants mirroring `jamconnector_core::Permissions`.
 */
object JamPermissions {
    const val NONE: UInt = 0u
    const val CAN_TRANSPORT: UInt = 0b0000_0001u
    const val CAN_TEMPO: UInt = 0b0000_0010u
    const val CAN_SEND_CC: UInt = 0b0000_0100u
    const val CAN_SEND_NOTES: UInt = 0b0000_1000u
    const val CAN_SEND_PATTERN: UInt = 0b0001_0000u
    const val CAN_STREAM_AUDIO: UInt = 0b0010_0000u
    const val DEFAULT_GUEST: UInt = 0b0000_1100u
    const val ALL: UInt = 0b0011_1111u
}

/**
 * Immutable UI state snapshot emitted by [JamSessionController].
 */
data class JamSessionUiState(
    val role: JamRole = JamRole.IDLE,
    val connected: Boolean = false,
    val displayName: String = "AndroidJammer",
    val appType: String = "android",
    val appVersion: String = "0.1.0",
    val patternSchema: String? = null,
    val sessionId: String = "",
    val sessionName: String = "",
    val assignedPeerId: UInt? = null,
    val localPermissions: UInt = JamPermissions.ALL,
    val peers: List<UniffiPeerInfo> = emptyList(),
    val pendingInvitePeerId: UInt? = null,
    val pendingInvitePayload: String? = null,
    val pendingAnswerPayload: String? = null,
    val transport: UniffiTransportState? = null,
    val syncQuality: UniffiSyncQuality? = null,
    val audioRouting: UniffiAudioRoutingState = UniffiAudioRoutingState(
        enabled = false,
        mixerPeerId = null,
    ),
    val latencyCompMs: Float = 0f,
    val pendingParamRequests: Set<UInt> = emptySet(),
    val activeParamGrants: Set<UInt> = emptySet(),
    val connectorVersion: String = "unknown",
    val powerLocksHeld: Boolean = false,
    val errorMessage: String? = null,
) {
    val isLocalMixer: Boolean
        get() = connected &&
            assignedPeerId != null &&
            audioRouting.enabled &&
            audioRouting.mixerPeerId == assignedPeerId
}
