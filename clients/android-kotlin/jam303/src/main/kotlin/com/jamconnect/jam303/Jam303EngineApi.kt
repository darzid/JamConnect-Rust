package com.jamconnect.jam303

import java.io.Closeable

data class Jam303Telemetry(
    val sampleRate: Int = 48_000,
    val framesPerBurst: Int = 0,
    val isAAudio: Boolean = false,
    val isExclusive: Boolean = false,
    val xRunCount: Int = 0,
    val activeStep: Int = -1,
    val peakLevel: Float = 0f,
    val compReductionDb: Float = 0f,
    val limiterReductionDb: Float = 0f,
    val isRunning: Boolean = false,
    val callbackCount: Long = 0L,
)

interface Jam303EngineApi : Closeable {
    fun start(): Boolean
    fun stop()
    fun setTransport(isPlaying: Boolean, bpm: Double, beat: Double)
    fun setAudioState(state: Jam303AudioState)
    fun setStep(index: Int, step: Jam303Step)
    fun setAllSteps(steps: List<Jam303Step>)
    fun pushNote(midiNote: Int, velocity: Int, isOn: Boolean)
    fun getTelemetry(): Jam303Telemetry
    fun getScope(): FloatArray
}

class NativeJam303Engine : Jam303EngineApi {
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

    override fun setAudioState(state: Jam303AudioState) {
        val h = handle
        if (h == 0L) return
        nativeSetSynthParams(
            h,
            state.synth.tuneCents,
            state.synth.cutoffHz,
            state.synth.resonance,
            state.synth.envMod,
            state.synth.decaySec,
            state.synth.accent,
            state.synth.waveform.id,
            state.masterLevel,
            state.swingPct.toFloat(),
        )
        nativeSetModParams(
            h,
            state.cutoffLfo.amount,
            state.cutoffLfo.phaseDeg,
            state.cutoffLfo.rateBeats,
            state.resonanceLfo.amount,
            state.resonanceLfo.phaseDeg,
            state.resonanceLfo.rateBeats,
        )
        nativeSetFxParams(
            h,
            state.delay.rateBeats,
            state.delay.feedback,
            state.delay.amount,
            state.distortion.oversample.factor,
            state.distortion.drive,
            state.distortion.dryWet,
            state.compressor.thresholdDb,
            state.compressor.kneeDb,
            state.compressor.ratio,
            state.compressor.attackSec,
            state.compressor.releaseSec,
            state.limiter.thresholdDb,
            state.limiter.makeup,
        )
    }

    override fun setStep(index: Int, step: Jam303Step) {
        val h = handle
        if (h != 0L) nativeSetStep(h, index, step.packForNative())
    }

    override fun setAllSteps(steps: List<Jam303Step>) {
        val h = handle
        if (h == 0L) return
        val packed = IntArray(Jam303PatternCodec.NUM_STEPS) { i ->
            (steps.getOrNull(i) ?: Jam303Step()).packForNative()
        }
        nativeSetAllSteps(h, packed)
    }

    override fun pushNote(midiNote: Int, velocity: Int, isOn: Boolean) {
        val h = handle
        if (h != 0L) nativePushNote(h, midiNote, velocity, isOn)
    }

    override fun getTelemetry(): Jam303Telemetry {
        val h = handle
        if (h == 0L) return Jam303Telemetry()
        val r = nativeGetTelemetry(h)
        if (r.size < 11) return Jam303Telemetry()
        return Jam303Telemetry(
            sampleRate = r[0].toInt(),
            framesPerBurst = r[1].toInt(),
            isAAudio = r[2] >= 0.5f,
            isExclusive = r[3] >= 0.5f,
            xRunCount = r[4].toInt(),
            activeStep = r[5].toInt(),
            peakLevel = r[6].coerceIn(0f, 1f),
            compReductionDb = r[7].coerceAtLeast(0f),
            limiterReductionDb = r[8].coerceAtLeast(0f),
            isRunning = r[9] >= 0.5f,
            callbackCount = r[10].toLong(),
        )
    }

    override fun getScope(): FloatArray {
        val h = handle
        return if (h != 0L) nativeGetScope(h) else FloatArray(128)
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
    private external fun nativeSetSynthParams(
        handle: Long,
        tuneCents: Float,
        cutoffHz: Float,
        resonanceQ: Float,
        envMod: Float,
        decaySec: Float,
        accent: Float,
        waveform: Int,
        masterLevel: Float,
        swingPct: Float,
    )
    private external fun nativeSetModParams(
        handle: Long,
        cutoffLfoAmount: Float,
        cutoffLfoPhaseDeg: Float,
        cutoffLfoRateBeats: Float,
        resLfoAmount: Float,
        resLfoPhaseDeg: Float,
        resLfoRateBeats: Float,
    )
    private external fun nativeSetFxParams(
        handle: Long,
        delayBeats: Float,
        delayFeedback: Float,
        delayAmount: Float,
        distOversample: Int,
        distDrive: Float,
        distDryWet: Float,
        compThresholdDb: Float,
        compKneeDb: Float,
        compRatio: Float,
        compAttackSec: Float,
        compReleaseSec: Float,
        limThresholdDb: Float,
        limMakeup: Float,
    )
    private external fun nativeSetStep(handle: Long, index: Int, packed: Int)
    private external fun nativeSetAllSteps(handle: Long, packedSteps: IntArray)
    private external fun nativePushNote(handle: Long, midiNote: Int, velocity: Int, isOn: Boolean)
    private external fun nativeGetTelemetry(handle: Long): FloatArray
    private external fun nativeGetScope(handle: Long): FloatArray

    companion object {
        init {
            System.loadLibrary("jamconnect_jam303")
        }
    }
}
