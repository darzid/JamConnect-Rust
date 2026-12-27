package com.jamconnect.oboe

import com.jamconnect.android.JamSessionController
import com.jamconnect.uniffi.UniffiCcParameterSpec
import com.jamconnect.uniffi.UniffiQuantizeGrid
import com.jamconnect.uniffi.UniffiScheduledMidiPayload
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.Closeable
import kotlin.math.floor

data class OboeTestUiState(
    val isPlaying: Boolean = false,
    val bpm: Double = 120.0,
    val beat: Double = 0.0,
    val params: SynthParams = SynthParams(),
    val stepMask: Int = DEFAULT_STEP_MASK,
    val telemetry: OboeTelemetry = OboeTelemetry(),
    val lastError: String? = null,
) {
    val barBeatSixteenth: String
        get() {
            val totalSixteenths = floor(beat.coerceAtLeast(0.0) * 4.0).toLong()
            val bar = (totalSixteenths / 16L) + 1L
            val beatInBar = ((totalSixteenths / 4L) % 4L) + 1L
            val sixteenth = (totalSixteenths % 4L) + 1L
            return "$bar:$beatInBar:$sixteenth"
        }

    fun isStepActive(index: Int): Boolean = (stepMask and (1 shl index)) != 0

    companion object {
        const val DEFAULT_STEP_MASK: Int = 0b1010_1101_1011_0101
    }
}

/**
 * Coordinates the low-latency [OboeEngineApi] DSP stream with [JamSessionController].
 *
 * When connected to a JamConnect session, transport commands and beat clock come from
 * `JamSessionController`; when idle, the app runs a local free-run clock so audio and
 * sequencer latency can be tested standalone.
 */
class OboeTestController(
    val jamController: JamSessionController,
    private val engine: OboeEngineApi,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val autoStartPump: Boolean = true,
) : Closeable {

    private val _state = MutableStateFlow(OboeTestUiState())
    val state: StateFlow<OboeTestUiState> = _state.asStateFlow()

    private var pumpJob: Job? = null
    private var localBeat: Double = 0.0
    private var lastTickNanos: Long = System.nanoTime()

    init {
        engine.setParams(_state.value.params)
        engine.setStepMask(_state.value.stepMask)
        if (autoStartPump) {
            pumpJob = scope.launch {
                while (isActive) {
                    tickOnce()
                    delay(PUMP_INTERVAL_MS)
                }
            }
        }
    }

    fun startAudio(): Boolean {
        val ok = engine.start()
        _state.update {
            it.copy(
                telemetry = engine.getTelemetry(),
                lastError = if (ok) null else "Failed to open Oboe output stream",
            )
        }
        return ok
    }

    fun stopAudio() {
        engine.stop()
        _state.update { it.copy(telemetry = engine.getTelemetry()) }
    }

    fun togglePlay() {
        val connected = jamController.state.value.connected
        if (connected) {
            val currentlyPlaying = jamController.state.value.transport?.isPlaying ?: _state.value.isPlaying
            if (currentlyPlaying) {
                jamController.stop(UniffiQuantizeGrid.IMMEDIATE)
            } else {
                jamController.play(UniffiQuantizeGrid.IMMEDIATE)
            }
        } else {
            val nextPlaying = !_state.value.isPlaying
            if (!nextPlaying) {
                localBeat = 0.0
            }
            lastTickNanos = System.nanoTime()
            _state.update { it.copy(isPlaying = nextPlaying, beat = localBeat) }
            engine.setTransport(nextPlaying, _state.value.bpm, localBeat)
        }
    }

    fun setBpm(bpm: Double) {
        val clamped = bpm.coerceIn(60.0, 200.0)
        if (jamController.state.value.connected) {
            jamController.setBpm(clamped, UniffiQuantizeGrid.IMMEDIATE)
        }
        _state.update { it.copy(bpm = clamped) }
        engine.setTransport(_state.value.isPlaying, clamped, _state.value.beat)
    }

    fun updateParams(transform: (SynthParams) -> SynthParams) {
        val next = transform(_state.value.params)
        _state.update { it.copy(params = next) }
        engine.setParams(next)
    }

    fun toggleStep(index: Int) {
        if (index !in 0..15) return
        val nextMask = _state.value.stepMask xor (1 shl index)
        _state.update { it.copy(stepMask = nextMask) }
        engine.setStepMask(nextMask)
    }

    fun triggerNote(midiNote: Int, velocity: Int = 110) {
        engine.triggerNote(midiNote.coerceIn(0, 127), velocity.coerceIn(0, 127))
    }

    /**
     * Advances transport synchronization, drains queued JamConnect MIDI events,
     * and snapshots live Oboe telemetry. Exposed as `internal` for deterministic unit tests.
     */
    internal fun tickOnce(nowNanos: Long = System.nanoTime()) {
        val dtSec = ((nowNanos - lastTickNanos).coerceAtLeast(0L)) / 1_000_000_000.0
        lastTickNanos = nowNanos

        val jamState = jamController.state.value
        val reading = if (jamState.connected) jamController.clockHandle?.getClockReading() else null

        val isPlaying: Boolean
        val bpm: Double
        val beat: Double
        if (reading != null) {
            isPlaying = reading.isPlaying
            bpm = reading.bpm
            beat = reading.beat
            localBeat = beat
        } else if (jamState.connected && jamState.transport != null) {
            isPlaying = jamState.transport!!.isPlaying
            bpm = jamState.transport!!.bpm
            if (isPlaying) {
                localBeat += dtSec * (bpm / 60.0)
            } else {
                localBeat = 0.0
            }
            beat = localBeat
        } else {
            isPlaying = _state.value.isPlaying
            bpm = _state.value.bpm
            if (isPlaying) {
                localBeat += dtSec * (bpm / 60.0)
            }
            beat = localBeat
        }

        engine.setTransport(isPlaying, bpm, beat)

        if (jamState.connected) {
            val events = jamController.pollMidiEvents(64u)
            var currentParams = _state.value.params
            var paramsDirty = false
            for (ev in events) {
                when (val payload = ev.payload) {
                    is UniffiScheduledMidiPayload.Note -> {
                        if (payload.isOn && payload.velocity > 0u) {
                            engine.triggerNote(payload.note.toInt(), payload.velocity.toInt())
                        }
                    }
                    is UniffiScheduledMidiPayload.ControlChange -> {
                        val updated = currentParams.applyCc(
                            cc = payload.cc.toInt(),
                            rawValue = payload.value.toInt(),
                            is14Bit = payload.is14bit,
                        )
                        if (updated != null) {
                            currentParams = updated
                            paramsDirty = true
                        }
                    }
                }
            }
            if (paramsDirty) {
                engine.setParams(currentParams)
                _state.update { it.copy(params = currentParams) }
            }
        }

        val telemetry = engine.getTelemetry()
        _state.update {
            it.copy(
                isPlaying = isPlaying,
                bpm = bpm,
                beat = beat,
                telemetry = telemetry,
            )
        }
    }

    override fun close() {
        pumpJob?.cancel()
        pumpJob = null
        engine.close()
        jamController.close()
        scope.cancel()
    }

    companion object {
        const val APP_TYPE = "jam303-oboe"
        private const val PUMP_INTERVAL_MS = 16L // ~60 Hz

        val SUPPORTED_CC: List<UniffiCcParameterSpec> = listOf(
            UniffiCcParameterSpec(
                cc = SynthParams.CC_CUTOFF.toUByte(),
                name = "Cutoff",
                min = 0u,
                max = 127u,
                is14bit = false,
            ),
            UniffiCcParameterSpec(
                cc = SynthParams.CC_RESONANCE.toUByte(),
                name = "Resonance",
                min = 0u,
                max = 127u,
                is14bit = false,
            ),
            UniffiCcParameterSpec(
                cc = SynthParams.CC_DECAY.toUByte(),
                name = "Decay",
                min = 0u,
                max = 127u,
                is14bit = false,
            ),
        )
    }
}
