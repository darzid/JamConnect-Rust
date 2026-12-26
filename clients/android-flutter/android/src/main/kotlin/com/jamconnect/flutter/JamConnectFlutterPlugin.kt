package com.jamconnect.flutter

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import com.jamconnect.uniffi.JamConnector
import com.jamconnect.uniffi.JamEventListener
import com.jamconnect.uniffi.UniffiAppEvent
import com.jamconnect.uniffi.UniffiDisconnectReason
import com.jamconnect.uniffi.UniffiGuestConfig
import com.jamconnect.uniffi.UniffiHostConfig
import com.jamconnect.uniffi.UniffiPeerInfo
import com.jamconnect.uniffi.UniffiPeerProfileUpdate
import com.jamconnect.uniffi.UniffiQuantizeGrid
import com.jamconnect.uniffi.UniffiTargetPeer
import com.jamconnect.uniffi.getVersion
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Android Flutter plugin host exposing `JamConnector` (UniFFI) + `WakeLock`/`WifiLock`
 * lifecycle management alongside direct `dart:ffi` helpers in `libjamconnector_bindings_uniffi.so`.
 */
class JamConnectFlutterPlugin :
    FlutterPlugin,
    MethodChannel.MethodCallHandler,
    EventChannel.StreamHandler {

    private lateinit var methodChannel: MethodChannel
    private lateinit var eventChannel: EventChannel
    private var appContext: Context? = null
    private var eventSink: EventChannel.EventSink? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private var connector: JamConnector? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private val lockGuard = Any()

    @Volatile
    private var powerLocksHeld = false

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        appContext = binding.applicationContext
        methodChannel = MethodChannel(binding.binaryMessenger, METHOD_CHANNEL)
        methodChannel.setMethodCallHandler(this)
        eventChannel = EventChannel(binding.binaryMessenger, EVENT_CHANNEL)
        eventChannel.setStreamHandler(this)
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        methodChannel.setMethodCallHandler(null)
        eventChannel.setStreamHandler(null)
        eventSink = null
        teardownConnector()
        releasePowerLocks()
        scope.cancel()
        appContext = null
    }

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        eventSink = events
    }

    override fun onCancel(arguments: Any?) {
        eventSink = null
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        try {
            when (call.method) {
                "getVersion" -> result.success(getVersion())
                "acquirePowerLocks" -> result.success(acquirePowerLocks())
                "releasePowerLocks" -> {
                    releasePowerLocks()
                    result.success(false)
                }
                "arePowerLocksHeld" -> result.success(powerLocksHeld)
                "startHost" -> {
                    val displayName = call.argument<String>("displayName") ?: "FlutterHost"
                    val appType = call.argument<String>("appType") ?: "flutter"
                    val appVersion = call.argument<String>("appVersion") ?: "0.1.0"
                    val patternSchema = call.argument<String>("patternSchema")
                    val initialBpm = call.argument<Double>("initialBpm") ?: 120.0
                    val sessionId = call.argument<String>("sessionId")
                    val sessionName = call.argument<String>("sessionName")
                    val perms = (call.argument<Int>("defaultGuestPermissions") ?: 0x2C).toUInt()
                    val latencyMs = call.argument<Double>("audioLatencyCompMs") ?: 0.0
                    val iceServers = call.argument<List<String>>("iceServers")
                        ?: listOf("stun:stun.l.google.com:19302")

                    teardownConnector()
                    val host = JamConnector.createHost(
                        UniffiHostConfig(
                            displayName = displayName,
                            appType = appType,
                            appVersion = appVersion,
                            supportedCc = emptyList(),
                            patternSchema = patternSchema,
                            initialBpm = initialBpm,
                            quantum = 4u,
                            defaultGuestPermissions = perms,
                            audioLatencyCompMs = latencyMs,
                            sessionId = sessionId,
                            sessionName = sessionName,
                            iceServers = iceServers,
                            iceGatherTimeoutMs = 1_500u,
                        ),
                    )
                    attachConnector(host)
                    acquirePowerLocks()
                    result.success(
                        mapOf(
                            "version" to host.getVersion(),
                            "powerLocksHeld" to powerLocksHeld,
                        ),
                    )
                }
                "startGuest" -> {
                    val displayName = call.argument<String>("displayName") ?: "FlutterGuest"
                    val appType = call.argument<String>("appType") ?: "flutter"
                    val appVersion = call.argument<String>("appVersion") ?: "0.1.0"
                    val patternSchema = call.argument<String>("patternSchema")
                    val latencyMs = call.argument<Double>("audioLatencyCompMs") ?: 0.0
                    val iceServers = call.argument<List<String>>("iceServers")
                        ?: listOf("stun:stun.l.google.com:19302")

                    teardownConnector()
                    val guest = JamConnector.createGuest(
                        UniffiGuestConfig(
                            displayName = displayName,
                            appType = appType,
                            appVersion = appVersion,
                            supportedCc = emptyList(),
                            patternSchema = patternSchema,
                            audioLatencyCompMs = latencyMs,
                            iceServers = iceServers,
                            iceGatherTimeoutMs = 1_500u,
                        ),
                    )
                    attachConnector(guest)
                    acquirePowerLocks()
                    result.success(
                        mapOf(
                            "version" to guest.getVersion(),
                            "powerLocksHeld" to powerLocksHeld,
                        ),
                    )
                }
                "createInvite" -> {
                    val c = connector ?: return result.error("NO_SESSION", "No active Host session", null)
                    scope.launch {
                        runCatching { c.createInvite() }
                            .onSuccess { inv ->
                                mainHandler.post {
                                    result.success(
                                        mapOf(
                                            "peerId" to inv.peerId.toInt(),
                                            "payload" to inv.payload,
                                            "qrSvg" to inv.qrSvg,
                                        ),
                                    )
                                }
                            }
                            .onFailure { err ->
                                mainHandler.post {
                                    result.error("INVITE_FAILED", err.message, null)
                                }
                            }
                    }
                }
                "acceptInvite" -> {
                    val c = connector ?: return result.error("NO_SESSION", "No active Guest session", null)
                    val invite = call.argument<String>("payload")
                        ?: return result.error("BAD_ARG", "Missing invite payload", null)
                    scope.launch {
                        runCatching { c.acceptInvite(invite) }
                            .onSuccess { ans ->
                                mainHandler.post {
                                    result.success(
                                        mapOf(
                                            "payload" to ans.payload,
                                            "qrSvg" to ans.qrSvg,
                                        ),
                                    )
                                }
                            }
                            .onFailure { err ->
                                mainHandler.post {
                                    result.error("ACCEPT_FAILED", err.message, null)
                                }
                            }
                    }
                }
                "completeHandshake" -> {
                    val c = connector ?: return result.error("NO_SESSION", "No active Host session", null)
                    val peerId = call.argument<Int>("peerId")
                        ?: return result.error("BAD_ARG", "Missing peerId", null)
                    val answer = call.argument<String>("payload")
                        ?: return result.error("BAD_ARG", "Missing answer payload", null)
                    scope.launch {
                        runCatching { c.completeHandshake(peerId.toUInt(), answer) }
                            .onSuccess { mainHandler.post { result.success(true) } }
                            .onFailure { err ->
                                mainHandler.post {
                                    result.error("HANDSHAKE_FAILED", err.message, null)
                                }
                            }
                    }
                }
                "play" -> {
                    connector?.play(parseQuantize(call.argument("quantize")))
                    result.success(null)
                }
                "pause" -> {
                    connector?.pause(parseQuantize(call.argument("quantize")))
                    result.success(null)
                }
                "stop" -> {
                    connector?.stop(parseQuantize(call.argument("quantize")))
                    result.success(null)
                }
                "setBpm" -> {
                    val bpm = call.argument<Double>("bpm") ?: 120.0
                    connector?.setBpm(bpm, parseQuantize(call.argument("quantize")))
                    result.success(null)
                }
                "setAudioLatencyCompMs" -> {
                    val ms = call.argument<Double>("compMs") ?: 0.0
                    connector?.setAudioLatencyCompMs(ms)
                    result.success(null)
                }
                "setPeerPermissions" -> {
                    val peerId = call.argument<Int>("peerId")
                        ?: return result.error("BAD_ARG", "Missing peerId", null)
                    val perms = call.argument<Int>("permissions")
                        ?: return result.error("BAD_ARG", "Missing permissions", null)
                    connector?.setPeerPermissions(peerId.toUInt(), perms.toUInt())
                    result.success(null)
                }
                "kickPeer" -> {
                    val peerId = call.argument<Int>("peerId")
                        ?: return result.error("BAD_ARG", "Missing peerId", null)
                    val reason = call.argument<String>("reason") ?: "Removed by Host"
                    connector?.kickPeer(peerId.toUInt(), reason)
                    result.success(null)
                }
                "setAudioRouting" -> {
                    val enabled = call.argument<Boolean>("enabled") ?: false
                    val mixerPeerId = call.argument<Int>("mixerPeerId")?.toUInt()
                    connector?.setAudioRouting(enabled, mixerPeerId)
                    result.success(null)
                }
                "setSessionMeta" -> {
                    val sessionId = call.argument<String>("sessionId") ?: ""
                    val sessionName = call.argument<String>("sessionName") ?: ""
                    connector?.setSessionMeta(sessionId, sessionName)
                    result.success(null)
                }
                "updatePeerProfile" -> {
                    val displayName = call.argument<String>("displayName") ?: "FlutterJammer"
                    val appType = call.argument<String>("appType") ?: "flutter"
                    val patternSchema = call.argument<String>("patternSchema")
                    connector?.updatePeerProfile(
                        UniffiPeerProfileUpdate(
                            displayName = displayName,
                            appType = appType,
                            supportedCc = emptyList(),
                            patternSchema = patternSchema,
                        ),
                    )
                    result.success(null)
                }
                "requestParamControl" -> {
                    val targetId = call.argument<Int>("targetPeerId") ?: 0
                    val target = if (targetId == 0) UniffiTargetPeer.Host else UniffiTargetPeer.Peer(targetId.toUInt())
                    connector?.requestParamControl(target)
                    result.success(null)
                }
                "respondParamControl" -> {
                    val requester = call.argument<Int>("requesterPeerId") ?: 0
                    val accepted = call.argument<Boolean>("accepted") ?: false
                    connector?.respondParamControl(requester.toUInt(), accepted)
                    result.success(null)
                }
                "revokeParamControl" -> {
                    val peerId = call.argument<Int>("peerId") ?: 0
                    connector?.revokeParamControl(peerId.toUInt())
                    result.success(null)
                }
                "getClockReading" -> {
                    val reading = connector?.getClockReading()
                    result.success(
                        reading?.let {
                            mapOf(
                                "effectiveHostTimeUs" to it.effectiveHostTimeUs.toLong(),
                                "isPlaying" to it.isPlaying,
                                "beat" to it.beat,
                                "phase" to it.phase,
                                "bpm" to it.bpm,
                                "quantum" to it.quantum.toInt(),
                            )
                        },
                    )
                }
                "disconnect" -> {
                    teardownConnector()
                    releasePowerLocks()
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        } catch (t: Throwable) {
            result.error("PLUGIN_ERROR", t.message ?: t.toString(), null)
        }
    }

    private fun attachConnector(instance: JamConnector) {
        connector = instance
        instance.setEventListener(
            object : JamEventListener {
                override fun onEvent(event: UniffiAppEvent) {
                    if (event is UniffiAppEvent.HostDisconnected) {
                        releasePowerLocks()
                    }
                    val mapped = eventToMap(event)
                    mainHandler.post { eventSink?.success(mapped) }
                }
            },
        )
    }

    private fun teardownConnector() {
        val old = connector ?: return
        connector = null
        old.setEventListener(null)
        runCatching { old.disconnect() }
        scope.launch {
            runCatching {
                old.shutdown()
                old.close()
            }
        }
    }

    private fun acquirePowerLocks(): Boolean {
        val ctx = appContext ?: return false
        synchronized(lockGuard) {
            if (powerLocksHeld) return true
            val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
            if (pm != null && wakeLock == null) {
                wakeLock = pm.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "JamConnect:FlutterWakeLock",
                ).apply { setReferenceCounted(false) }
            }
            wakeLock?.takeIf { !it.isHeld }?.acquire(MAX_SESSION_LOCK_TIMEOUT_MS)

            val wm = ctx.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            if (wm != null && wifiLock == null) {
                @Suppress("DEPRECATION")
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm.createWifiLock(mode, "JamConnect:FlutterWifiLock").apply {
                    setReferenceCounted(false)
                }
            }
            wifiLock?.takeIf { !it.isHeld }?.acquire()
            powerLocksHeld = (wakeLock?.isHeld == true) || (wifiLock?.isHeld == true)
            return powerLocksHeld
        }
    }

    private fun releasePowerLocks() {
        synchronized(lockGuard) {
            runCatching { wakeLock?.takeIf { it.isHeld }?.release() }
            runCatching { wifiLock?.takeIf { it.isHeld }?.release() }
            powerLocksHeld = false
        }
    }

    private fun parseQuantize(raw: String?): UniffiQuantizeGrid = when (raw) {
        "nextBeat" -> UniffiQuantizeGrid.NEXT_BEAT
        "nextBar" -> UniffiQuantizeGrid.NEXT_BAR
        else -> UniffiQuantizeGrid.IMMEDIATE
    }

    private fun peerToMap(peer: UniffiPeerInfo): Map<String, Any?> = mapOf(
        "peerId" to peer.peerId.toInt(),
        "displayName" to peer.displayName,
        "appType" to peer.appType,
        "permissions" to peer.permissions.toInt(),
        "rttUs" to peer.rttUs.toInt(),
        "patternSchema" to peer.patternSchema,
    )

    private fun reasonToString(reason: UniffiDisconnectReason): String = when (reason) {
        UniffiDisconnectReason.Closed -> "closed"
        UniffiDisconnectReason.Goodbye -> "goodbye"
        UniffiDisconnectReason.TimedOut -> "timedOut"
        is UniffiDisconnectReason.Kicked -> "kicked:${reason.reason}"
    }

    private fun eventToMap(event: UniffiAppEvent): Map<String, Any?> = when (event) {
        is UniffiAppEvent.WelcomeReceived -> mapOf(
            "type" to "welcomeReceived",
            "assignedPeerId" to event.assignedPeerId.toInt(),
            "permissions" to event.permissions.toInt(),
        )
        is UniffiAppEvent.PeerJoined -> mapOf(
            "type" to "peerJoined",
            "peer" to peerToMap(event.peer),
        )
        is UniffiAppEvent.PeerLeft -> mapOf(
            "type" to "peerLeft",
            "peerId" to event.peerId.toInt(),
            "reason" to reasonToString(event.reason),
        )
        is UniffiAppEvent.HostDisconnected -> mapOf(
            "type" to "hostDisconnected",
            "reason" to reasonToString(event.reason),
        )
        is UniffiAppEvent.RosterUpdated -> mapOf(
            "type" to "rosterUpdated",
            "peers" to event.peers.map(::peerToMap),
        )
        is UniffiAppEvent.PermissionsChanged -> mapOf(
            "type" to "permissionsChanged",
            "peerId" to event.peerId.toInt(),
            "permissions" to event.permissions.toInt(),
        )
        is UniffiAppEvent.AudioRoutingChanged -> mapOf(
            "type" to "audioRoutingChanged",
            "enabled" to event.routing.enabled,
            "mixerPeerId" to event.routing.mixerPeerId?.toInt(),
        )
        is UniffiAppEvent.SessionMetaChanged -> mapOf(
            "type" to "sessionMetaChanged",
            "sessionId" to event.sessionId,
            "sessionName" to event.sessionName,
        )
        is UniffiAppEvent.SyncQualityChanged -> mapOf(
            "type" to "syncQualityChanged",
            "locked" to event.quality.locked,
            "rttUs" to event.quality.rttUs.toInt(),
            "jitterUs" to event.quality.jitterUs.toInt(),
            "offsetUs" to event.quality.offsetUs,
        )
        is UniffiAppEvent.ParamControlRequested -> mapOf(
            "type" to "paramControlRequested",
            "requesterPeerId" to event.requester.toInt(),
        )
        is UniffiAppEvent.ParamControlResponded -> mapOf(
            "type" to "paramControlResponded",
            "requesterPeerId" to event.requester.toInt(),
            "targetPeerId" to event.target.toInt(),
            "accepted" to event.accepted,
        )
        is UniffiAppEvent.ParamControlRevoked -> mapOf(
            "type" to "paramControlRevoked",
            "requesterPeerId" to event.requester.toInt(),
            "targetPeerId" to event.target.toInt(),
        )
        is UniffiAppEvent.ProtocolError -> mapOf(
            "type" to "protocolError",
            "detail" to "${event.error.code}: ${event.error.detail}",
        )
        else -> mapOf("type" to "other")
    }

    companion object {
        const val METHOD_CHANNEL = "com.jamconnect/methods"
        const val EVENT_CHANNEL = "com.jamconnect/events"
        private const val MAX_SESSION_LOCK_TIMEOUT_MS: Long = 4L * 60L * 60L * 1_000L
    }
}
