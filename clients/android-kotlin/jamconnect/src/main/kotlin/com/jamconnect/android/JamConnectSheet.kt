package com.jamconnect.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import com.jamconnect.uniffi.UniffiPeerInfo
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/**
 * Reusable Material 3 bottom sheet wrapping [JamConnectPanel].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun JamConnectBottomSheet(
    controller: JamSessionController,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        sheetState = sheetState,
        modifier = modifier,
    ) {
        JamConnectPanel(
            controller = controller,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 8.dp),
        )
        Spacer(Modifier.height(16.dp))
    }
}

/**
 * Reusable Compose panel for Host/Guest pairing, QR display/scan, peer permissions,
 * Mixer role assignment, `#47` parameter control consent, and latency compensation.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun JamConnectPanel(
    controller: JamSessionController,
    modifier: Modifier = Modifier,
    scrollable: Boolean = true,
) {
    val state by controller.state.collectAsState()
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current

    var showScanner by remember { mutableStateOf(false) }
    var pasteInput by remember { mutableStateOf("") }
    var displayNameDraft by remember(state.displayName) { mutableStateOf(state.displayName) }
    var sessionNameDraft by remember(state.sessionName) { mutableStateOf(state.sessionName) }

    val columnModifier = if (scrollable) {
        modifier.verticalScroll(rememberScrollState())
    } else {
        modifier
    }

    Column(
        modifier = columnModifier,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Header status row
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column {
                Text(
                    text = "JamConnect",
                    style = MaterialTheme.typography.titleLarge,
                )
                Text(
                    text = "Role: ${state.role.name} · v${state.connectorVersion}",
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (state.isLocalMixer) {
                    StatusBadge("MIXER")
                }
                if (state.powerLocksHeld) {
                    StatusBadge("LOCK")
                }
                state.syncQuality?.let { q ->
                    StatusBadge("${q.rttUs.toLong() / 1000L} ms")
                }
            }
        }

        // Error banner
        state.errorMessage?.let { errorText ->
            Card(modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = errorText,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = { controller.clearError() }) {
                        Text("Dismiss")
                    }
                }
            }
        }

        // Display name & Host session name
        OutlinedTextField(
            value = displayNameDraft,
            onValueChange = { displayNameDraft = it },
            label = { Text("Display Name") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
            trailingIcon = {
                TextButton(onClick = { controller.updateDisplayName(displayNameDraft) }) {
                    Text("Save")
                }
            },
        )

        if (state.role == JamRole.HOST || state.role == JamRole.IDLE) {
            OutlinedTextField(
                value = sessionNameDraft,
                onValueChange = { sessionNameDraft = it },
                label = { Text("Jam Session Name") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                trailingIcon = {
                    if (state.role == JamRole.HOST) {
                        TextButton(onClick = { controller.setSessionName(sessionNameDraft) }) {
                            Text("Sync")
                        }
                    }
                },
            )
        } else if (state.sessionName.isNotEmpty()) {
            Text(
                text = "Session: ${state.sessionName}",
                style = MaterialTheme.typography.bodyMedium,
            )
        }

        // Start / Disconnect controls
        if (state.role == JamRole.IDLE) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(
                    onClick = { controller.startHost() },
                    modifier = Modifier.weight(1f),
                ) {
                    Text("Host Jam")
                }
                OutlinedButton(
                    onClick = { controller.startGuest() },
                    modifier = Modifier.weight(1f),
                ) {
                    Text("Join Jam")
                }
            }
        } else {
            OutlinedButton(
                onClick = {
                    showScanner = false
                    controller.disconnect()
                },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("Disconnect")
            }
        }

        // Signaling (QR Display / Scan / Paste)
        if (state.role == JamRole.HOST || state.role == JamRole.GUEST) {
            HorizontalDivider()
            val expectedPrefix = if (state.role == JamRole.HOST) {
                QrCodeCodec.ANSWER_PREFIX
            } else {
                QrCodeCodec.INVITE_PREFIX
            }

            if (state.role == JamRole.HOST) {
                Button(
                    onClick = { scope.launch { controller.createInvite() } },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Create Invite (JC1)")
                }
            }

            val qrPayload = if (state.role == JamRole.HOST) {
                state.pendingInvitePayload
            } else {
                state.pendingAnswerPayload
            }
            qrPayload?.let { payload ->
                QrPayloadCard(
                    label = if (state.role == JamRole.HOST) "Share Invite QR (JC1)" else "Show Answer QR (JA1)",
                    payload = payload,
                    onCopy = { clipboard.setText(AnnotatedString(payload)) },
                )
            }

            if (showScanner) {
                CameraXQrScanner(
                    expectedPrefix = expectedPrefix,
                    onScanned = { scanned ->
                        showScanner = false
                        scope.launch {
                            if (state.role == JamRole.HOST) {
                                controller.completeHandshake(scanned)
                            } else {
                                controller.acceptInvite(scanned)
                            }
                        }
                    },
                    onClose = { showScanner = false },
                )
            } else {
                OutlinedButton(
                    onClick = { showScanner = true },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (state.role == JamRole.HOST) "Scan Guest Answer QR" else "Scan Host Invite QR")
                }
            }

            OutlinedTextField(
                value = pasteInput,
                onValueChange = { pasteInput = it },
                label = {
                    Text(
                        if (state.role == JamRole.HOST) {
                            "Paste Guest Answer (JA1:...)"
                        } else {
                            "Paste Host Invite (JC1:...)"
                        },
                    )
                },
                modifier = Modifier.fillMaxWidth(),
            )
            Button(
                onClick = {
                    val value = pasteInput
                    pasteInput = ""
                    scope.launch {
                        if (state.role == JamRole.HOST) {
                            controller.completeHandshake(value)
                        } else {
                            controller.acceptInvite(value)
                        }
                    }
                },
                enabled = pasteInput.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (state.role == JamRole.HOST) "Complete Handshake" else "Accept Invite")
            }
        }

        // Audio Latency Compensation (-200..+200 ms)
        HorizontalDivider()
        Text(
            text = "Audio Latency Compensation: ${state.latencyCompMs.roundToInt()} ms",
            style = MaterialTheme.typography.bodyMedium,
        )
        Slider(
            value = state.latencyCompMs,
            onValueChange = { controller.setAudioLatencyCompMs(it) },
            valueRange = JamSessionController.MIN_LATENCY_MS..JamSessionController.MAX_LATENCY_MS,
        )

        // Pending #47 parameter control consent requests
        if (state.pendingParamRequests.isNotEmpty()) {
            HorizontalDivider()
            Text(
                text = "Parameter Control Requests",
                style = MaterialTheme.typography.titleSmall,
            )
            state.pendingParamRequests.forEach { requesterId ->
                val requesterName = state.peers.firstOrNull { it.peerId == requesterId }?.displayName
                    ?: "Peer #$requesterId"
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(text = requesterName, style = MaterialTheme.typography.bodyMedium)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { controller.respondParamControl(requesterId, true) }) {
                            Text("Accept")
                        }
                        OutlinedButton(onClick = { controller.respondParamControl(requesterId, false) }) {
                            Text("Decline")
                        }
                    }
                }
            }
        }

        // Peer roster
        if (state.peers.isNotEmpty() || state.role == JamRole.HOST) {
            HorizontalDivider()
            Text(
                text = "Peers (${state.peers.size})",
                style = MaterialTheme.typography.titleSmall,
            )
            state.peers.forEach { peer ->
                PeerRosterCard(
                    peer = peer,
                    isHost = state.role == JamRole.HOST,
                    isMixer = state.audioRouting.enabled && state.audioRouting.mixerPeerId == peer.peerId,
                    onAssignMixer = { assign ->
                        controller.assignMixerRole(if (assign) peer.peerId else null)
                    },
                    onTogglePermission = { flag, enabled ->
                        controller.setPeerPermissionFlag(peer.peerId, flag, enabled)
                    },
                    onKick = { controller.kickPeer(peer.peerId) },
                )
            }
        }
    }
}

@Composable
private fun StatusBadge(label: String) {
    Surface(
        tonalElevation = 2.dp,
        shape = MaterialTheme.shapes.small,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun QrPayloadCard(
    label: String,
    payload: String,
    onCopy: () -> Unit,
) {
    val bitmap = remember(payload) { QrCodeCodec.generateQrBitmap(payload, 512) }
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(text = label, style = MaterialTheme.typography.titleSmall)
            bitmap?.let {
                Image(
                    bitmap = it.asImageBitmap(),
                    contentDescription = label,
                    modifier = Modifier.size(220.dp),
                )
            }
            OutlinedButton(onClick = onCopy) {
                Text("Copy Text Payload")
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PeerRosterCard(
    peer: UniffiPeerInfo,
    isHost: Boolean,
    isMixer: Boolean,
    onAssignMixer: (Boolean) -> Unit,
    onTogglePermission: (UInt, Boolean) -> Unit,
    onKick: () -> Unit,
) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = peer.displayName,
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        text = "${peer.appType} · ${peer.rttUs.toLong() / 1000L} ms",
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                if (isMixer) {
                    StatusBadge("MIXER")
                }
            }

            if (isHost) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (peer.peerId != 0u) {
                        val flags = listOf(
                            "Transport" to JamPermissions.CAN_TRANSPORT,
                            "Tempo" to JamPermissions.CAN_TEMPO,
                            "CC" to JamPermissions.CAN_SEND_CC,
                            "Notes" to JamPermissions.CAN_SEND_NOTES,
                            "Pattern" to JamPermissions.CAN_SEND_PATTERN,
                            "Audio" to JamPermissions.CAN_STREAM_AUDIO,
                        )
                        flags.forEach { (label, bit) ->
                            val enabled = (peer.permissions and bit) != 0u
                            FilterChip(
                                selected = enabled,
                                onClick = { onTogglePermission(bit, !enabled) },
                                label = { Text(label) },
                            )
                        }
                    }
                    OutlinedButton(onClick = { onAssignMixer(!isMixer) }) {
                        Text(if (isMixer) "Unassign Mixer" else "Assign Mixer")
                    }
                    if (peer.peerId != 0u) {
                        TextButton(onClick = onKick) {
                            Text("Kick")
                        }
                    }
                }
            }
        }
    }
}
