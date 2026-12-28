package com.jamconnect.jam303

import kotlin.math.floor
import kotlin.math.roundToInt

/**
 * Single step in a 16-step `jam303.full.v1` sequence.
 */
data class Jam303Step(
    val note: String = "C",
    val octave: Int = 2,
    val gate: Boolean = false,
    val accent: Boolean = false,
    val slide: Boolean = false,
) {
    val noteIndex: Int
        get() = Jam303PatternCodec.NOTES.indexOf(note.uppercase()).let { if (it >= 0) it else 0 }

    val midiNote: Int
        get() = ((octave.coerceIn(0, 7) + 1) * 12 + noteIndex).coerceIn(0, 127)

    /**
     * Bit-packed integer passed to native C++ `Jam303Dsp::setStep`:
     * `(noteIdx & 0x0F) | ((octave & 0x07) << 4) | (gate << 8) | (accent << 9) | (slide << 10)`.
     */
    fun packForNative(): Int {
        var v = (noteIndex and 0x0F) or ((octave.coerceIn(0, 7) and 0x07) shl 4)
        if (gate) v = v or (1 shl 8)
        if (accent) v = v or (1 shl 9)
        if (slide) v = v or (1 shl 10)
        return v
    }
}

data class Jam303PatternPayload(
    val steps: List<Jam303Step>,
    val swingPct: Int = 0,
)

/**
 * Exact 35-byte binary codec for `jam303.full.v1`, byte-for-byte compatible with
 * `clients/web/apps/jam303/jam303-codec.ts`:
 * - Byte 0: magic `0x33`
 * - Byte 1: format version `0x01`
 * - Byte 2: `swingPct` (`0..100`)
 * - Bytes 3..34 (16 steps × 2 bytes):
 *   - byte 0: `(noteIndex & 0x0F) | ((octave & 0x07) << 4)`
 *   - byte 1: bit 0 = gate, bit 1 = accent, bit 2 = slide
 */
object Jam303PatternCodec {
    const val SCHEMA_VERSION = "jam303.full.v1"
    const val NUM_STEPS = 16
    const val HEADER_MAGIC = 0x33
    const val HEADER_VERSION = 0x01
    const val HEADER_BYTES = 3
    const val BYTES_PER_STEP = 2
    const val PAYLOAD_BYTE_LENGTH = HEADER_BYTES + NUM_STEPS * BYTES_PER_STEP // 35

    private const val FLAG_GATE = 0x01
    private const val FLAG_ACCENT = 0x02
    private const val FLAG_SLIDE = 0x04
    private const val VALID_FLAGS_MASK = FLAG_GATE or FLAG_ACCENT or FLAG_SLIDE

    val NOTES = listOf("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")

    fun emptySteps(): List<Jam303Step> = List(NUM_STEPS) { Jam303Step() }

    fun encode(payload: Jam303PatternPayload): ByteArray {
        val out = ByteArray(PAYLOAD_BYTE_LENGTH)
        out[0] = HEADER_MAGIC.toByte()
        out[1] = HEADER_VERSION.toByte()
        out[2] = payload.swingPct.coerceIn(0, 100).toByte()

        for (i in 0 until NUM_STEPS) {
            val step = payload.steps.getOrNull(i) ?: Jam303Step()
            val noteIdx = step.noteIndex and 0x0F
            val octave = step.octave.coerceIn(0, 7) and 0x07
            var flags = 0
            if (step.gate) flags = flags or FLAG_GATE
            if (step.accent) flags = flags or FLAG_ACCENT
            if (step.slide) flags = flags or FLAG_SLIDE

            val offset = HEADER_BYTES + i * BYTES_PER_STEP
            out[offset] = (noteIdx or (octave shl 4)).toByte()
            out[offset + 1] = flags.toByte()
        }
        return out
    }

    fun decode(bytes: ByteArray, schemaVersion: String? = null): Jam303PatternPayload? {
        if (schemaVersion != null && schemaVersion != SCHEMA_VERSION) return null
        if (bytes.size != PAYLOAD_BYTE_LENGTH) return null
        if ((bytes[0].toInt() and 0xFF) != HEADER_MAGIC) return null
        if ((bytes[1].toInt() and 0xFF) != HEADER_VERSION) return null

        val swingPct = (bytes[2].toInt() and 0xFF).coerceIn(0, 100)
        val steps = ArrayList<Jam303Step>(NUM_STEPS)

        for (i in 0 until NUM_STEPS) {
            val offset = HEADER_BYTES + i * BYTES_PER_STEP
            val pitchByte = bytes[offset].toInt() and 0xFF
            val flagsByte = bytes[offset + 1].toInt() and 0xFF

            if ((pitchByte and 0x80) != 0 || (flagsByte and VALID_FLAGS_MASK.inv()) != 0) {
                return null
            }

            val noteIdx = pitchByte and 0x0F
            val octave = (pitchByte shr 4) and 0x07
            if (noteIdx >= NOTES.size || octave > 7) {
                return null
            }

            steps.add(
                Jam303Step(
                    note = NOTES[noteIdx],
                    octave = octave,
                    gate = (flagsByte and FLAG_GATE) != 0,
                    accent = (flagsByte and FLAG_ACCENT) != 0,
                    slide = (flagsByte and FLAG_SLIDE) != 0,
                ),
            )
        }
        return Jam303PatternPayload(steps = steps, swingPct = swingPct)
    }

    fun midiNoteToName(midiNote: Int): String {
        val clamped = midiNote.coerceIn(0, 127)
        val noteName = NOTES[clamped % 12]
        val octave = floor(clamped / 12.0).roundToInt() - 1
        return "$noteName$octave"
    }
}
