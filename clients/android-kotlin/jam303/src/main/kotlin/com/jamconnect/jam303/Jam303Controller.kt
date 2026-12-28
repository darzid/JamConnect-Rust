package com.jamconnect.jam303

import com.jamconnect.android.JamSessionController
import com.jamconnect.uniffi.UniffiAppEvent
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
import kotlin.math.roundToInt
import kotlin.random.Random

data class Jam303UiState(
    val isPlaying: Boolean = false,
    val bpm: Double = 124.0,
    val beat: Double = 0.0,
    val audio: Jam303AudioState = Jam303AudioState(),
    val steps: List<Jam303Step> = Jam303FactoryPresets.ALL.first().steps,
    val selectedPresetName: String = Jam303FactoryPresets.ALL.first().name,
    val presets: List<Jam303Preset> = Jam303FactoryPresets.ALL,
    val editStepIndex: Int = 0, // 0..15
    val isStepRecording: Boolean = false,
    val currentOctave: Int = 2,
    val keepScreenOn: Boolean = true,
    val telemetry: Jam303Telemetry = Jam303Telemetry(),
    val scopeSamples: FloatArray = FloatArray(128),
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

    val currentStep: Jam303Step
        get() = steps.getOrNull(editStepIndex) ?: Jam303Step()
}

/**
 * Full JAM303 application controller bridging [Jam303EngineApi] (Google Oboe C++17 DSP),
 * [PresetRepository], and [JamSessionController] (`jam303.full.v1` + 7 MIDI CCs + Notes).
 */
class Jam303Controller(
    val jamController: JamSessionController,
    private val engine: Jam303EngineApi,
    private val presetRepo: PresetRepository = InMemoryPresetRepository(),
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val autoStartPump: Boolean = true,
) : Closeable {

    private val _state = MutableStateFlow(
        Jam303UiState(
            presets = Jam303FactoryPresets.ALL + presetRepo.loadCustomPresets(),
        ),
    )
    val state: StateFlow<Jam303UiState> = _state.asStateFlow()

    private var pumpJob: Job? = null
    private var localBeat: Double = 0.0
    private var lastTickNanos: Long = System.nanoTime()
    private val tapTimestampsMs = mutableListOf<Long>()

    init {
        engine.setAudioState(_state.value.audio)
        engine.setAllSteps(_state.value.steps)

        // Incoming JamConnect pattern updates apply cleanly without echoing back.
        jamController.onPatternReceived = { event ->
            handleRemotePattern(event)
        }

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

    fun setKeepScreenOn(enabled: Boolean) {
        _state.update { it.copy(keepScreenOn = enabled) }
    }

    fun togglePlay() {
        if (jamController.state.value.connected) {
            val playing = jamController.state.value.transport?.isPlaying ?: _state.value.isPlaying
            if (playing) jamController.stop(UniffiQuantizeGrid.IMMEDIATE)
            else jamController.play(UniffiQuantizeGrid.IMMEDIATE)
        } else {
            val next = !_state.value.isPlaying
            if (!next) localBeat = 0.0
            lastTickNanos = System.nanoTime()
            _state.update { it.copy(isPlaying = next, beat = localBeat) }
            engine.setTransport(next, _state.value.bpm, localBeat)
        }
    }

    fun stopTransport() {
        if (jamController.state.value.connected) {
            jamController.stop(UniffiQuantizeGrid.IMMEDIATE)
        } else {
            localBeat = 0.0
            _state.update { it.copy(isPlaying = false, beat = 0.0) }
            engine.setTransport(false, _state.value.bpm, 0.0)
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

    /**
     * Tap Tempo with IQR outlier filtering matching `clients/web/apps/jam303/jam303-app.ts`.
     */
    fun tapTempo(nowMs: Long = System.currentTimeMillis()): Double? {
        val last = tapTimestampsMs.lastOrNull()
        if (last != null && nowMs - last > 1500L) {
            tapTimestampsMs.clear()
        }
        tapTimestampsMs.add(nowMs)
        if (tapTimestampsMs.size > 8) {
            tapTimestampsMs.removeAt(0)
        }
        if (tapTimestampsMs.size < 2) return null

        val intervals = mutableListOf<Double>()
        for (i in 1 until tapTimestampsMs.size) {
            val dt = (tapTimestampsMs[i] - tapTimestampsMs[i - 1]).toDouble()
            if (dt > 100.0 && dt < 2000.0) intervals.add(dt)
        }
        if (intervals.isEmpty()) return null

        val filtered = if (intervals.size >= 4) {
            val sorted = intervals.sorted()
            val q1 = sorted[sorted.size / 4]
            val q3 = sorted[(sorted.size * 3) / 4]
            val iqr = q3 - q1
            val lo = q1 - 1.5 * iqr
            val hi = q3 + 1.5 * iqr
            sorted.filter { it in lo..hi }.ifEmpty { sorted }
        } else {
            intervals
        }

        val avgMs = filtered.average()
        if (avgMs <= 0.0) return null
        val bpm = (60_000.0 / avgMs).roundToInt().toDouble().coerceIn(60.0, 200.0)
        setBpm(bpm)
        return bpm
    }

    fun updateAudioState(
        ccToSend: Int? = null,
        broadcastSwing: Boolean = false,
        transform: (Jam303AudioState) -> Jam303AudioState,
    ) {
        val next = transform(_state.value.audio)
        _state.update { it.copy(audio = next) }
        engine.setAudioState(next)

        if (jamController.state.value.connected) {
            if (ccToSend != null) {
                next.toCcValue(ccToSend)?.let { value ->
                    jamController.sendMidiCc(
                        channel = 0u,
                        cc = ccToSend.toUByte(),
                        value = value.toUShort(),
                        is14bit = false,
                    )
                }
            }
            if (broadcastSwing) {
                broadcastCurrentPattern()
            }
        }
    }

    fun setSwing(swingPct: Int) {
        val clamped = swingPct.coerceIn(0, 50)
        updateAudioState(broadcastSwing = true) { it.copy(swingPct = clamped) }
    }

    fun setStep(index: Int, broadcast: Boolean = true, transform: (Jam303Step) -> Jam303Step) {
        if (index !in 0 until Jam303PatternCodec.NUM_STEPS) return
        val current = _state.value.steps.toMutableList()
        val updated = transform(current[index])
        current[index] = updated
        _state.update { it.copy(steps = current, selectedPresetName = "") }
        engine.setStep(index, updated)
        if (broadcast && jamController.state.value.connected) {
            broadcastCurrentPattern()
        }
    }

    fun randomizePattern(seed: Int? = null) {
        val rng = if (seed != null) Random(seed) else Random.Default
        val acidNotes = listOf("C", "D#", "F", "F#", "G", "A#")
        val nextSteps = List(Jam303PatternCodec.NUM_STEPS) {
            Jam303Step(
                note = acidNotes[rng.nextInt(acidNotes.size)],
                octave = when {
                    rng.nextFloat() > 0.6f -> 3
                    rng.nextFloat() > 0.3f -> 2
                    else -> 1
                },
                gate = rng.nextFloat() > 0.25f,
                accent = rng.nextFloat() > 0.65f,
                slide = rng.nextFloat() > 0.70f,
            )
        }
        _state.update { it.copy(steps = nextSteps, selectedPresetName = "") }
        engine.setAllSteps(nextSteps)
        if (jamController.state.value.connected) broadcastCurrentPattern()
    }

    fun clearPattern() {
        val empty = Jam303PatternCodec.emptySteps()
        _state.update { it.copy(steps = empty, selectedPresetName = "") }
        engine.setAllSteps(empty)
        if (jamController.state.value.connected) broadcastCurrentPattern()
    }

    fun loadPreset(preset: Jam303Preset) {
        val nextAudio = _state.value.audio.let { a ->
            a.copy(
                synth = preset.synth ?: a.synth,
                distortion = if (preset.drive != null) a.distortion.copy(drive = preset.drive) else a.distortion,
                swingPct = preset.swingPct.coerceIn(0, 50),
            )
        }
        _state.update {
            it.copy(
                steps = preset.steps,
                selectedPresetName = preset.name,
                audio = nextAudio,
                bpm = preset.bpm.coerceIn(60.0, 200.0),
            )
        }
        engine.setAllSteps(preset.steps)
        engine.setAudioState(nextAudio)
        setBpm(preset.bpm)
        if (jamController.state.value.connected) {
            broadcastCurrentPattern()
        }
    }

    fun saveCustomPreset(rawName: String): Boolean {
        val name = rawName.trim().take(40)
        if (name.isEmpty()) return false
        val current = _state.value
        val preset = Jam303Preset(
            name = name,
            bpm = current.bpm,
            swingPct = current.audio.swingPct,
            steps = current.steps,
            synth = current.audio.synth,
            drive = current.audio.distortion.drive,
            isFactory = false,
        )
        presetRepo.saveCustomPreset(preset)
        _state.update {
            it.copy(
                presets = Jam303FactoryPresets.ALL + presetRepo.loadCustomPresets(),
                selectedPresetName = name,
            )
        }
        return true
    }

    fun deleteCustomPreset(name: String) {
        presetRepo.deleteCustomPreset(name)
        _state.update {
            it.copy(presets = Jam303FactoryPresets.ALL + presetRepo.loadCustomPresets())
        }
    }

    // --- Step record & piano ---
    fun toggleStepRecord() {
        _state.update { it.copy(isStepRecording = !it.isStepRecording) }
    }

    fun prevEditStep() {
        _state.update { it.copy(editStepIndex = (it.editStepIndex + 15) % 16) }
    }

    fun nextEditStep() {
        _state.update { it.copy(editStepIndex = (it.editStepIndex + 1) % 16) }
    }

    fun selectEditStep(index: Int) {
        if (index in 0..15) {
            _state.update { it.copy(editStepIndex = index) }
        }
    }

    fun recordRestStep() {
        if (!_state.value.isStepRecording) return
        setStep(_state.value.editStepIndex) { it.copy(gate = false) }
        nextEditStep()
    }

    fun toggleCurrentAccent() {
        setStep(_state.value.editStepIndex) { it.copy(accent = !it.accent) }
    }

    fun toggleCurrentSlide() {
        setStep(_state.value.editStepIndex) { it.copy(slide = !it.slide) }
    }

    fun cycleOctaveUp() {
        val nextOct = when (_state.value.currentOctave) {
            2 -> 3
            3 -> 4
            else -> 2
        }
        _state.update { it.copy(currentOctave = nextOct) }
        if (_state.value.isStepRecording) {
            setStep(_state.value.editStepIndex) { it.copy(octave = nextOct) }
        }
    }

    fun cycleOctaveDown() {
        val nextOct = when (_state.value.currentOctave) {
            2 -> 1
            1 -> 0
            else -> 2
        }
        _state.update { it.copy(currentOctave = nextOct) }
        if (_state.value.isStepRecording) {
            setStep(_state.value.editStepIndex) { it.copy(octave = nextOct) }
        }
    }

    fun noteDown(noteName: String, velocity: Int = 112) {
        val idx = Jam303PatternCodec.NOTES.indexOf(noteName.uppercase()).takeIf { it >= 0 } ?: 0
        val oct = _state.value.currentOctave.coerceIn(0, 7)
        val midi = ((oct + 1) * 12 + idx).coerceIn(0, 127)
        engine.pushNote(midi, velocity, true)

        if (jamController.state.value.connected) {
            jamController.sendMidiNote(0u, midi.toUByte(), velocity.toUByte(), true)
        }

        if (_state.value.isStepRecording) {
            val stepIdx = _state.value.editStepIndex
            setStep(stepIdx) { cur ->
                cur.copy(note = Jam303PatternCodec.NOTES[idx], octave = oct, gate = true)
            }
            nextEditStep()
        }
    }

    fun noteUp(noteName: String) {
        val idx = Jam303PatternCodec.NOTES.indexOf(noteName.uppercase()).takeIf { it >= 0 } ?: 0
        val oct = _state.value.currentOctave.coerceIn(0, 7)
        val midi = ((oct + 1) * 12 + idx).coerceIn(0, 127)
        engine.pushNote(midi, 0, false)
        if (jamController.state.value.connected) {
            jamController.sendMidiNote(0u, midi.toUByte(), 0u, false)
        }
    }

    fun broadcastCurrentPattern() {
        val payload = Jam303PatternCodec.encode(
            Jam303PatternPayload(
                steps = _state.value.steps,
                swingPct = _state.value.audio.swingPct,
            ),
        )
        jamController.sendPattern(
            payload = payload,
            schemaVersion = Jam303PatternCodec.SCHEMA_VERSION,
            appTypeOverride = APP_TYPE,
        )
    }

    internal fun handleRemotePattern(event: UniffiAppEvent.PatternReceived) {
        val decoded = Jam303PatternCodec.decode(event.payload, event.schemaVersion) ?: return
        val nextAudio = _state.value.audio.copy(swingPct = decoded.swingPct.coerceIn(0, 50))
        _state.update {
            it.copy(
                steps = decoded.steps,
                audio = nextAudio,
                selectedPresetName = "",
            )
        }
        engine.setAllSteps(decoded.steps)
        engine.setAudioState(nextAudio)
    }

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
            if (isPlaying) localBeat += dtSec * (bpm / 60.0) else localBeat = 0.0
            beat = localBeat
        } else {
            isPlaying = _state.value.isPlaying
            bpm = _state.value.bpm
            if (isPlaying) localBeat += dtSec * (bpm / 60.0)
            beat = localBeat
        }

        engine.setTransport(isPlaying, bpm, beat)

        if (jamState.connected) {
            val events = jamController.pollMidiEvents(64u)
            var audio = _state.value.audio
            var dirty = false
            for (ev in events) {
                when (val payload = ev.payload) {
                    is UniffiScheduledMidiPayload.Note -> {
                        engine.pushNote(
                            payload.note.toInt(),
                            payload.velocity.toInt(),
                            payload.isOn && payload.velocity > 0u,
                        )
                    }
                    is UniffiScheduledMidiPayload.ControlChange -> {
                        val updated = audio.applyCc(
                            cc = payload.cc.toInt(),
                            rawValue = payload.value.toInt(),
                            is14Bit = payload.is14bit,
                        )
                        if (updated != null) {
                            audio = updated
                            dirty = true
                        }
                    }
                }
            }
            if (dirty) {
                engine.setAudioState(audio)
                _state.update { it.copy(audio = audio) }
            }
        }

        val tel = engine.getTelemetry()
        val scopeData = engine.getScope()
        _state.update {
            it.copy(
                isPlaying = isPlaying,
                bpm = bpm,
                beat = beat,
                telemetry = tel,
                scopeSamples = scopeData,
            )
        }
    }

    override fun close() {
        pumpJob?.cancel()
        pumpJob = null
        jamController.onPatternReceived = null
        engine.close()
        jamController.close()
        scope.cancel()
    }

    companion object {
        const val APP_TYPE = "jam303"
        private const val PUMP_INTERVAL_MS = 16L
    }
}
