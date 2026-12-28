package com.jamconnect.jam303

import com.jamconnect.uniffi.UniffiCcParameterSpec
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.roundToInt

enum class Jam303Waveform(val id: Int, val label: String) {
    SAW(0, "SAW"),
    SQUARE(1, "SQR"),
}

enum class Jam303Oversample(val factor: Int, val label: String) {
    NONE(1, "none"),
    X2(2, "2x"),
    X4(4, "4x"),
}

data class MusicalDivision(val code: String, val label: String, val beats: Float)

val LFO_DIVISIONS = listOf(
    MusicalDivision("16t", "1/16t", 1f / 6f),
    MusicalDivision("16n", "1/16", 0.25f),
    MusicalDivision("8t", "1/8t", 1f / 3f),
    MusicalDivision("16n.", "1/16.", 0.375f),
    MusicalDivision("8n", "1/8", 0.5f),
    MusicalDivision("4t", "1/4t", 2f / 3f),
    MusicalDivision("8n.", "1/8.", 0.75f),
    MusicalDivision("4n", "1/4", 1f),
    MusicalDivision("2t", "1/2t", 4f / 3f),
    MusicalDivision("4n.", "1/4.", 1.5f),
    MusicalDivision("2n", "1/2", 2f),
    MusicalDivision("2n.", "1/2.", 3f),
    MusicalDivision("1m", "1/1", 4f),
    MusicalDivision("2m", "2/1", 8f),
    MusicalDivision("3m", "3/1", 12f),
    MusicalDivision("4m", "4/1", 16f),
    MusicalDivision("128m", "128/1", 512f),
)

val DELAY_DIVISIONS = listOf(
    MusicalDivision("16t", "1/16t", 1f / 6f),
    MusicalDivision("32n.", "1/32.", 0.1875f),
    MusicalDivision("16n", "1/16", 0.25f),
    MusicalDivision("8t", "1/8t", 1f / 3f),
    MusicalDivision("16n.", "1/16.", 0.375f),
    MusicalDivision("8n", "1/8", 0.5f),
    MusicalDivision("4t", "1/4t", 2f / 3f),
    MusicalDivision("8n.", "1/8.", 0.75f),
    MusicalDivision("4n", "1/4", 1f),
    MusicalDivision("2t", "1/2t", 4f / 3f),
    MusicalDivision("4n.", "1/4.", 1.5f),
    MusicalDivision("2n", "1/2", 2f),
    MusicalDivision("2n.", "1/2.", 3f),
    MusicalDivision("1m", "1/1", 4f),
    MusicalDivision("2m", "2/1", 8f),
    MusicalDivision("3m", "3/1", 12f),
    MusicalDivision("4m", "4/1", 16f),
)

data class Jam303SynthParams(
    val tuneCents: Float = 0f,
    val cutoffHz: Float = 400f,
    val resonance: Float = 7f,
    val envMod: Float = 0.6f,
    val decaySec: Float = 0.3f,
    val accent: Float = 0.8f,
    val waveform: Jam303Waveform = Jam303Waveform.SAW,
)

data class LfoParams(
    val amount: Float = 0f,
    val phaseDeg: Float = 0f,
    val rateCode: String = "4n",
) {
    val rateBeats: Float
        get() = LFO_DIVISIONS.firstOrNull { it.code == rateCode }?.beats ?: 1f
}

data class DelayParams(
    val rateCode: String = "8n.",
    val feedback: Float = 0.3f,
    val amount: Float = 0.25f,
) {
    val rateBeats: Float
        get() = DELAY_DIVISIONS.firstOrNull { it.code == rateCode }?.beats ?: 0.75f
}

data class DistortionParams(
    val oversample: Jam303Oversample = Jam303Oversample.NONE,
    val drive: Float = 0.35f,
    val dryWet: Float = 0.6f,
)

data class CompressorParams(
    val thresholdDb: Float = 0f,
    val kneeDb: Float = 0f,
    val ratio: Float = 1f,
    val attackSec: Float = 0.02f,
    val releaseSec: Float = 0.2f,
)

data class LimiterParams(
    val thresholdDb: Float = -1f,
    val makeup: Float = 2f,
)

/**
 * Full Jam303 parameter state matching `clients/web/apps/jam303/jam303-audiograph-params.ts`
 * including exact inbound/outbound MIDI CC mappings (`94, 74, 71, 1, 80, 11, 77`).
 */
data class Jam303AudioState(
    val synth: Jam303SynthParams = Jam303SynthParams(),
    val cutoffLfo: LfoParams = LfoParams(),
    val resonanceLfo: LfoParams = LfoParams(),
    val delay: DelayParams = DelayParams(),
    val distortion: DistortionParams = DistortionParams(),
    val compressor: CompressorParams = CompressorParams(),
    val limiter: LimiterParams = LimiterParams(),
    val masterLevel: Float = 0.85f,
    val swingPct: Int = 0,
) {
    fun applyCc(cc: Int, rawValue: Int, is14Bit: Boolean = false): Jam303AudioState? {
        val norm = if (is14Bit) {
            rawValue.coerceIn(0, 16_383) / 16_383f
        } else {
            rawValue.coerceIn(0, 127) / 127f
        }
        return when (cc) {
            CC_TUNE -> copy(synth = synth.copy(tuneCents = -1200f + norm * 2400f))
            CC_CUTOFF -> copy(synth = synth.copy(cutoffHz = 100f * (8000f / 100f).pow(norm)))
            CC_RESONANCE -> copy(synth = synth.copy(resonance = 1f + norm * 19f))
            CC_ENV_MOD -> copy(synth = synth.copy(envMod = norm))
            CC_DECAY -> copy(synth = synth.copy(decaySec = 0.1f + norm * 1.1f))
            CC_ACCENT -> copy(synth = synth.copy(accent = norm))
            CC_DRIVE -> copy(distortion = distortion.copy(drive = norm))
            else -> null
        }
    }

    fun toCcValue(cc: Int): Int? {
        val norm = when (cc) {
            CC_TUNE -> (synth.tuneCents + 1200f) / 2400f
            CC_CUTOFF -> ln(synth.cutoffHz.coerceIn(100f, 8000f) / 100f) / ln(80f)
            CC_RESONANCE -> (synth.resonance - 1f) / 19f
            CC_ENV_MOD -> synth.envMod
            CC_DECAY -> (synth.decaySec - 0.1f) / 1.1f
            CC_ACCENT -> synth.accent
            CC_DRIVE -> distortion.drive
            else -> return null
        }
        return (norm.coerceIn(0f, 1f) * 127f).roundToInt()
    }

    companion object {
        const val CC_TUNE = 94
        const val CC_CUTOFF = 74
        const val CC_RESONANCE = 71
        const val CC_ENV_MOD = 1
        const val CC_DECAY = 80
        const val CC_ACCENT = 11
        const val CC_DRIVE = 77

        val SUPPORTED_CC_SPECS: List<UniffiCcParameterSpec> = listOf(
            UniffiCcParameterSpec(CC_TUNE.toUByte(), "Tune", 0u, 127u, false),
            UniffiCcParameterSpec(CC_CUTOFF.toUByte(), "Cutoff", 0u, 127u, false),
            UniffiCcParameterSpec(CC_RESONANCE.toUByte(), "Resonance", 0u, 127u, false),
            UniffiCcParameterSpec(CC_ENV_MOD.toUByte(), "Env Mod", 0u, 127u, false),
            UniffiCcParameterSpec(CC_DECAY.toUByte(), "Decay", 0u, 127u, false),
            UniffiCcParameterSpec(CC_ACCENT.toUByte(), "Accent", 0u, 127u, false),
            UniffiCcParameterSpec(CC_DRIVE.toUByte(), "Drive", 0u, 127u, false),
        )
    }
}
