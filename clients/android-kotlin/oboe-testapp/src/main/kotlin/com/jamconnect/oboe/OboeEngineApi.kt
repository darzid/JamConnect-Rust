package com.jamconnect.oboe

import java.io.Closeable
import kotlin.math.pow

enum class SynthWaveform(val nativeId: Int, val label: String) {
    SAW(0, "Saw"),
    SQUARE(1, "Square"),
}

data class SynthParams(
    val cutoffHz: Float = 900f,
    val resonance: Float = 0.45f,
    val decayMs: Float = 240f,
    val waveform: SynthWaveform = SynthWaveform.SAW,
    val masterGain: Float = 0.65f,
    val metronomeEnabled: Boolean = true,
    val patternEnabled: Boolean = true,
) {
    /**
     * Returns an updated [SynthParams] if [cc] matches a supported parameter
     * (`74` Cutoff, `71` Resonance, `72` Decay), or `null` otherwise.
     */
    fun applyCc(cc: Int, rawValue: Int, is14Bit: Boolean = false): SynthParams? {
        val norm = if (is14Bit) {
            (rawValue.coerceIn(0, 16_383) / 16_383f)
        } else {
            (rawValue.coerceIn(0, 127) / 127f)
        }
        return when (cc) {
            CC_CUTOFF -> copy(
                cutoffHz = MIN_CUTOFF_HZ * (MAX_CUTOFF_HZ / MIN_CUTOFF_HZ).pow(norm),
            )
            CC_RESONANCE -> copy(
                resonance = MIN_RESONANCE + norm * (MAX_RESONANCE - MIN_RESONANCE),
            )
            CC_DECAY -> copy(
                decayMs = MIN_DECAY_MS + norm * (MAX_DECAY_MS - MIN_DECAY_MS),
            )
            else -> null
        }
    }

    companion object {
        const val CC_CUTOFF = 74
        const val CC_RESONANCE = 71
        const val CC_DECAY = 72

        const val MIN_CUTOFF_HZ = 80f
        const val MAX_CUTOFF_HZ = 6000f
        const val MIN_RESONANCE = 0.05f
        const val MAX_RESONANCE = 0.92f
        const val MIN_DECAY_MS = 40f
        const val MAX_DECAY_MS = 900f
    }
}

data class OboeTelemetry(
    val sampleRate: Int = 48_000,
    val framesPerBurst: Int = 0,
    val isAAudio: Boolean = false,
    val isExclusive: Boolean = false,
    val xRunCount: Int = 0,
    val activeStep: Int = -1,
    val peakLevel: Float = 0f,
    val isRunning: Boolean = false,
    val callbackCount: Long = 0L,
)

interface OboeEngineApi : Closeable {
    fun start(): Boolean
    fun stop()
    fun setTransport(isPlaying: Boolean, bpm: Double, beat: Double)
    fun setParams(params: SynthParams)
    fun setStepMask(mask: Int)
    fun triggerNote(midiNote: Int, velocity: Int = 110)
    fun getTelemetry(): OboeTelemetry
}

/**
 * JNI wrapper backed by `libjamconnect_oboe.so` (Google Oboe + real-time C++17 DSP).
 */
class NativeOboeEngine : OboeEngineApi {
    private var handle: Long = nativeCreate()

    override fun start(): Boolean {
        val h = handle
        return h != 0L && nativeStart(h)
    }

    override fun stop() {
        val h = handle
        if (h != 0L) nativeStop(h)
    }

    override fun setTransport(isPlaying: Boolean, bpm: Double, beat: Double) {
        val h = handle
        if (h != 0L) nativeSetTransport(h, isPlaying, bpm, beat)
    }

    override fun setParams(params: SynthParams) {
        val h = handle
        if (h != 0L) {
            nativeSetParams(
                h,
                params.cutoffHz,
                params.resonance,
                params.decayMs,
                params.waveform.nativeId,
                params.masterGain,
                params.metronomeEnabled,
                params.patternEnabled,
            )
        }
    }

    override fun setStepMask(mask: Int) {
        val h = handle
        if (h != 0L) nativeSetStepMask(h, mask)
    }

    override fun triggerNote(midiNote: Int, velocity: Int) {
        val h = handle
        if (h != 0L) nativeTriggerNote(h, midiNote, velocity)
    }

    override fun getTelemetry(): OboeTelemetry {
        val h = handle
        if (h == 0L) return OboeTelemetry()
        val raw = nativeGetTelemetry(h)
        if (raw.size < 9) return OboeTelemetry()
        return OboeTelemetry(
            sampleRate = raw[0].toInt(),
            framesPerBurst = raw[1].toInt(),
            isAAudio = raw[2] >= 0.5f,
            isExclusive = raw[3] >= 0.5f,
            xRunCount = raw[4].toInt(),
            activeStep = raw[5].toInt(),
            peakLevel = raw[6].coerceIn(0f, 1f),
            isRunning = raw[7] >= 0.5f,
            callbackCount = raw[8].toLong(),
        )
    }

    override fun close() {
        val h = handle
        if (h != 0L) {
            handle = 0L
            nativeStop(h)
            nativeDestroy(h)
        }
    }

    private external fun nativeCreate(): Long
    private external fun nativeDestroy(handle: Long)
    private external fun nativeStart(handle: Long): Boolean
    private external fun nativeStop(handle: Long)
    private external fun nativeSetTransport(handle: Long, isPlaying: Boolean, bpm: Double, beat: Double)
    private external fun nativeSetParams(
        handle: Long,
        cutoffHz: Float,
        resonance: Float,
        decayMs: Float,
        waveform: Int,
        masterGain: Float,
        metronome: Boolean,
        pattern: Boolean,
    )
    private external fun nativeSetStepMask(handle: Long, mask: Int)
    private external fun nativeTriggerNote(handle: Long, midiNote: Int, velocity: Int)
    private external fun nativeGetTelemetry(handle: Long): FloatArray

    companion object {
        init {
            System.loadLibrary("jamconnect_oboe")
        }
    }
}
