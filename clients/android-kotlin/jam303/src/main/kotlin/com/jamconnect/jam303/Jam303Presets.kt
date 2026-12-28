package com.jamconnect.jam303

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class Jam303Preset(
    val name: String,
    val bpm: Double = 124.0,
    val swingPct: Int = 0,
    val steps: List<Jam303Step>,
    val synth: Jam303SynthParams? = null,
    val drive: Float? = null,
    val isFactory: Boolean = false,
) {
    fun toJson(): String {
        val root = JSONObject()
        root.put("name", name)
        root.put("bpm", bpm)
        root.put("swing", swingPct)

        val stepsArr = JSONArray()
        for (i in 0 until Jam303PatternCodec.NUM_STEPS) {
            val s = steps.getOrNull(i) ?: Jam303Step()
            val obj = JSONObject()
            obj.put("note", s.note)
            obj.put("octave", s.octave)
            obj.put("gate", s.gate)
            obj.put("accent", s.accent)
            obj.put("slide", s.slide)
            stepsArr.put(obj)
        }
        val patterns = JSONObject()
        patterns.put("tb303", stepsArr)
        root.put("patterns", patterns)

        if (synth != null || drive != null) {
            val params = JSONObject()
            val tb = JSONObject()
            synth?.let {
                tb.put("tune", it.tuneCents.toDouble())
                tb.put("cutoff", it.cutoffHz.toDouble())
                tb.put("resonance", it.resonance.toDouble())
                tb.put("envMod", it.envMod.toDouble())
                tb.put("decay", it.decaySec.toDouble())
                tb.put("accent", it.accent.toDouble())
                tb.put("waveform", if (it.waveform == Jam303Waveform.SQUARE) "square" else "sawtooth")
            }
            drive?.let { tb.put("drive", it.toDouble()) }
            params.put("tb303", tb)
            root.put("parameters", params)
        }
        return root.toString(2)
    }

    companion object {
        fun fromJson(json: String, fallbackName: String = "Custom"): Jam303Preset? {
            return runCatching {
                val root = JSONObject(json)
                val name = root.optString("name", fallbackName)
                    .removePrefix("jam303-")
                    .ifBlank { fallbackName }
                val bpm = root.optDouble("bpm", 124.0).coerceIn(60.0, 200.0)
                val swing = root.optInt("swing", 0).coerceIn(0, 50)

                val tbArr = root.optJSONObject("patterns")?.optJSONArray("tb303")
                    ?: return null
                val steps = ArrayList<Jam303Step>(Jam303PatternCodec.NUM_STEPS)
                for (i in 0 until Jam303PatternCodec.NUM_STEPS) {
                    val obj = tbArr.optJSONObject(i)
                    if (obj == null) {
                        steps.add(Jam303Step())
                    } else {
                        val octStr = obj.optString("octave", "2")
                        val oct = octStr.toIntOrNull()?.coerceIn(0, 7) ?: 2
                        val note = obj.optString("note", "C").uppercase()
                        steps.add(
                            Jam303Step(
                                note = if (note in Jam303PatternCodec.NOTES) note else "C",
                                octave = oct,
                                gate = obj.optBoolean("gate", false),
                                accent = obj.optBoolean("accent", false),
                                slide = obj.optBoolean("slide", false),
                            ),
                        )
                    }
                }

                val tbParams = root.optJSONObject("parameters")?.optJSONObject("tb303")
                val synth = tbParams?.let {
                    val waveStr = it.optString("waveform", "sawtooth").lowercase()
                    Jam303SynthParams(
                        tuneCents = it.optDouble("tune", 0.0).toFloat().coerceIn(-1200f, 1200f),
                        cutoffHz = it.optDouble("cutoff", 400.0).toFloat().coerceIn(100f, 8000f),
                        resonance = it.optDouble("resonance", 7.0).toFloat().coerceIn(1f, 20f),
                        envMod = it.optDouble("envMod", 0.6).toFloat().coerceIn(0f, 1f),
                        decaySec = it.optDouble("decay", 0.3).toFloat().coerceIn(0.1f, 1.2f),
                        accent = it.optDouble("accent", 0.8).toFloat().coerceIn(0f, 1f),
                        waveform = if (waveStr == "square") Jam303Waveform.SQUARE else Jam303Waveform.SAW,
                    )
                }
                val drive = if (tbParams != null && tbParams.has("drive")) {
                    tbParams.optDouble("drive", 0.35).toFloat().coerceIn(0f, 1f)
                } else {
                    null
                }

                Jam303Preset(
                    name = name,
                    bpm = bpm,
                    swingPct = swing,
                    steps = steps,
                    synth = synth,
                    drive = drive,
                    isFactory = false,
                )
            }.getOrNull()
        }
    }
}

interface PresetRepository {
    fun loadCustomPresets(): List<Jam303Preset>
    fun saveCustomPreset(preset: Jam303Preset)
    fun deleteCustomPreset(name: String)
}

class InMemoryPresetRepository : PresetRepository {
    private val map = LinkedHashMap<String, Jam303Preset>()
    override fun loadCustomPresets(): List<Jam303Preset> = map.values.toList()
    override fun saveCustomPreset(preset: Jam303Preset) {
        map[preset.name] = preset.copy(isFactory = false)
    }
    override fun deleteCustomPreset(name: String) {
        map.remove(name)
    }
}

class SharedPrefsPresetRepository(context: Context) : PresetRepository {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun loadCustomPresets(): List<Jam303Preset> {
        val raw = prefs.getString(KEY_PRESETS, null) ?: return emptyList()
        return runCatching {
            val arr = JSONArray(raw)
            val list = mutableListOf<Jam303Preset>()
            for (i in 0 until arr.length()) {
                val p = Jam303Preset.fromJson(arr.getString(i))
                if (p != null) list.add(p)
            }
            list
        }.getOrDefault(emptyList())
    }

    override fun saveCustomPreset(preset: Jam303Preset) {
        val list = loadCustomPresets().filterNot { it.name == preset.name }.toMutableList()
        list.add(preset.copy(isFactory = false))
        persist(list)
    }

    override fun deleteCustomPreset(name: String) {
        persist(loadCustomPresets().filterNot { it.name == name })
    }

    private fun persist(list: List<Jam303Preset>) {
        val arr = JSONArray()
        list.forEach { arr.put(it.toJson()) }
        prefs.edit().putString(KEY_PRESETS, arr.toString()).apply()
    }

    companion object {
        private const val PREFS_NAME = "jam303_presets"
        private const val KEY_PRESETS = "custom_presets_v1"
    }
}

private fun st(n: String, o: Int, g: Boolean, a: Boolean, s: Boolean) = Jam303Step(n, o, g, a, s)

/**
 * All 7 factory presets ported verbatim from `clients/web/apps/jam303/`:
 * 4 sequencer presets + 3 full JSON presets (`Emotional Acid`, `Lows`, `Slider`).
 */
object Jam303FactoryPresets {
    val ALL: List<Jam303Preset> = listOf(
        Jam303Preset(
            name = "Phuture Acid",
            bpm = 124.0,
            isFactory = true,
            steps = listOf(
                st("C", 2, true, true, false), st("C", 3, true, false, true),
                st("C", 2, true, false, false), st("D#", 2, true, true, false),
                st("C", 2, false, false, false), st("F", 2, true, false, true),
                st("G", 2, true, true, false), st("A#", 2, true, false, false),
                st("C", 3, true, true, true), st("C", 2, true, false, false),
                st("D#", 3, true, true, false), st("C", 2, false, false, false),
                st("F", 2, true, false, true), st("G", 2, true, true, false),
                st("A#", 2, true, false, false), st("G#", 2, true, true, false),
            ),
        ),
        Jam303Preset(
            name = "Higher State Drive",
            bpm = 128.0,
            isFactory = true,
            steps = listOf(
                st("C", 1, true, true, false), st("C", 1, true, false, false),
                st("C", 2, true, true, true), st("C", 1, true, false, false),
                st("C", 1, true, true, false), st("D#", 2, true, false, true),
                st("C", 1, true, false, false), st("G", 1, true, true, false),
                st("C", 1, true, true, false), st("C", 2, true, false, true),
                st("A#", 1, true, true, false), st("G#", 1, true, false, false),
                st("G", 1, true, true, true), st("F", 1, true, false, false),
                st("D#", 1, true, true, false), st("D", 1, true, false, false),
            ),
        ),
        Jam303Preset(
            name = "Da Funk Bounce",
            bpm = 111.0,
            isFactory = true,
            steps = listOf(
                st("G", 2, true, true, false), st("G", 2, false, false, false),
                st("A#", 2, true, false, true), st("C", 3, true, true, false),
                st("G", 2, true, false, false), st("F", 2, true, true, false),
                st("G", 2, false, false, false), st("D#", 2, true, false, true),
                st("F", 2, true, true, false), st("D", 2, true, false, false),
                st("C", 2, true, true, false), st("A#", 1, true, false, false),
                st("C", 2, true, true, true), st("D#", 2, true, false, false),
                st("F", 2, true, true, false), st("G", 2, true, false, false),
            ),
        ),
        Jam303Preset(
            name = "Hypnotic Squelch",
            bpm = 126.0,
            isFactory = true,
            steps = listOf(
                st("E", 2, true, true, true), st("E", 3, true, false, false),
                st("E", 2, true, false, true), st("G", 2, true, true, false),
                st("E", 2, true, false, false), st("A", 2, true, true, true),
                st("B", 2, true, false, false), st("D", 3, true, true, false),
                st("E", 2, true, false, true), st("E", 3, true, true, false),
                st("D", 3, true, false, true), st("B", 2, true, true, false),
                st("A", 2, true, false, false), st("G", 2, true, true, true),
                st("F#", 2, true, false, false), st("D", 2, true, false, false),
            ),
        ),
        Jam303Preset(
            name = "Emotional Acid",
            bpm = 120.0,
            swingPct = 0,
            isFactory = true,
            synth = Jam303SynthParams(0f, 400f, 7f, 0.6f, 0.3f, 0.8f, Jam303Waveform.SAW),
            drive = 0.35f,
            steps = listOf(
                st("C", 2, true, false, false), st("C", 2, false, false, false),
                st("C", 2, false, false, false), st("C", 2, true, false, false),
                st("C", 2, false, false, false), st("C", 2, false, false, false),
                st("C", 2, true, true, false), st("A#", 2, true, false, true),
                st("C", 2, false, false, false), st("C", 2, false, false, false),
                st("C", 2, false, false, false), st("C", 2, true, false, true),
                st("G", 3, true, false, true), st("G", 1, true, false, true),
                st("C", 3, true, true, true), st("F#", 1, true, false, false),
            ),
        ),
        Jam303Preset(
            name = "Lows",
            bpm = 120.0,
            swingPct = 0,
            isFactory = true,
            synth = Jam303SynthParams(0f, 400f, 7f, 0.6f, 0.3f, 0.8f, Jam303Waveform.SAW),
            drive = 0.35f,
            steps = listOf(
                st("C", 0, true, false, false), st("C", 2, true, true, false),
                st("C", 1, true, false, false), st("C", 2, true, false, false),
                st("C", 0, true, true, true), st("C", 2, true, false, false),
                st("C", 1, true, false, false), st("D#", 2, true, true, true),
                st("C", 0, true, false, false), st("C", 2, true, false, false),
                st("G", 3, true, true, true), st("G", 1, true, true, true),
                st("C", 0, true, false, false), st("C", 2, true, false, false),
                st("C", 1, true, false, false), st("C", 2, true, false, false),
            ),
        ),
        Jam303Preset(
            name = "Slider",
            bpm = 130.0,
            swingPct = 0,
            isFactory = true,
            synth = Jam303SynthParams(0f, 1223.56f, 11.70f, 0.839f, 0.599f, 0.8f, Jam303Waveform.SAW),
            drive = 0.35f,
            steps = listOf(
                st("G", 2, true, false, false), st("G", 2, true, false, false),
                st("A#", 3, true, false, false), st("A#", 3, true, false, false),
                st("C", 2, false, false, false), st("E", 2, true, false, false),
                st("C#", 2, true, false, false), st("B", 4, true, false, true),
                st("F", 3, true, false, true), st("F#", 3, true, false, true),
                st("G", 3, true, false, true), st("C", 2, false, false, false),
                st("C", 2, false, false, false), st("C", 2, false, false, false),
                st("C", 2, false, false, false), st("C", 2, false, false, false),
            ),
        ),
    )
}
