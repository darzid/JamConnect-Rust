package com.jamconnect.oboe

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.jamconnect.android.JamConnectBottomSheet
import kotlin.math.roundToInt

private val BgDark = Color(0xFF0F1117)
private val CardDark = Color(0xFF1A1D27)
private val Accent = Color(0xFF4ADE80)
private val AccentWarn = Color(0xFFF59E0B)
private val StepOff = Color(0xFF282D3B)
private val StepOn = Color(0xFF2563EB)

private data class PianoKey(val label: String, val midiNote: Int, val isSharp: Boolean)

private val OCTAVE_KEYS = listOf(
    PianoKey("C2", 36, false),
    PianoKey("C#", 37, true),
    PianoKey("D", 38, false),
    PianoKey("D#", 39, true),
    PianoKey("E", 40, false),
    PianoKey("F", 41, false),
    PianoKey("F#", 42, true),
    PianoKey("G", 43, false),
    PianoKey("G#", 44, true),
    PianoKey("A", 45, false),
    PianoKey("A#", 46, true),
    PianoKey("B", 47, false),
    PianoKey("C3", 48, false),
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OboeTestScreen(controller: OboeTestController) {
    val ui by controller.state.collectAsState()
    val jam by controller.jamController.state.collectAsState()
    var showJamSheet by remember { mutableStateOf(false) }

    Surface(
        modifier = Modifier
            .fillMaxSize()
            .safeDrawingPadding(),
        color = BgDark,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Header
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column {
                    Text(
                        text = "JamConnect Oboe",
                        style = MaterialTheme.typography.titleLarge,
                        color = Color.White,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        text = if (jam.connected) {
                            "Synced · ${jam.role.name} · ${jam.peers.size} peer(s)"
                        } else {
                            "Standalone local clock"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (jam.connected) Accent else Color(0xFF94A3B8),
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        onClick = {
                            if (ui.telemetry.isRunning) {
                                controller.stopAudio()
                            } else {
                                controller.startAudio()
                            }
                        },
                    ) {
                        Text(if (ui.telemetry.isRunning) "Audio On" else "Audio Off")
                    }
                    Button(onClick = { showJamSheet = true }) {
                        Text("JamConnect")
                    }
                }
            }

            // Error banner
            ui.lastError?.let { err ->
                Card(
                    colors = CardDefaults.cardColors(containerColor = Color(0xFF451A1A)),
                ) {
                    Text(
                        text = err,
                        color = Color(0xFFFCA5A5),
                        modifier = Modifier.padding(12.dp),
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }

            // Oboe Telemetry & VU meter
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(containerColor = CardDark),
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    val t = ui.telemetry
                    val apiLabel = if (t.isAAudio) "AAudio" else "OpenSL ES"
                    val modeLabel = if (t.isExclusive) "Exclusive" else "Shared"
                    Text(
                        text = "$apiLabel · $modeLabel · ${t.sampleRate} Hz · Burst ${t.framesPerBurst} · XRuns ${t.xRunCount}",
                        color = Color(0xFFE2E8F0),
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.sp,
                    )
                    Text(
                        text = "Callbacks: ${t.callbackCount} · Peak: ${(t.peakLevel * 100f).roundToInt()}%",
                        color = Color(0xFF94A3B8),
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                    )
                    LinearProgressIndicator(
                        progress = { t.peakLevel },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(8.dp)
                            .clip(RoundedCornerShape(4.dp)),
                        color = if (t.peakLevel > 0.85f) AccentWarn else Accent,
                        trackColor = Color(0xFF282D3B),
                    )
                }
            }

            // Transport
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(containerColor = CardDark),
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Button(
                            onClick = { controller.togglePlay() },
                            colors = ButtonDefaults.buttonColors(
                                containerColor = if (ui.isPlaying) AccentWarn else Accent,
                                contentColor = Color.Black,
                            ),
                        ) {
                            Text(if (ui.isPlaying) "Stop" else "Play", fontWeight = FontWeight.Bold)
                        }
                        Text(
                            text = ui.barBeatSixteenth,
                            color = Color.White,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            text = "${ui.bpm.roundToInt()} BPM",
                            color = Accent,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 16.sp,
                        )
                    }
                    Slider(
                        value = ui.bpm.toFloat(),
                        onValueChange = { controller.setBpm(it.toDouble()) },
                        valueRange = 60f..200f,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(
                            selected = ui.params.metronomeEnabled,
                            onClick = {
                                controller.updateParams { it.copy(metronomeEnabled = !it.metronomeEnabled) }
                            },
                            label = { Text("Metronome") },
                        )
                        FilterChip(
                            selected = ui.params.patternEnabled,
                            onClick = {
                                controller.updateParams { it.copy(patternEnabled = !it.patternEnabled) }
                            },
                            label = { Text("Pattern") },
                        )
                    }
                }
            }

            // 16-step sequencer strip
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(containerColor = CardDark),
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "16-Step Acid Pattern",
                        color = Color.White,
                        style = MaterialTheme.typography.titleSmall,
                    )
                    for (row in 0..1) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            for (col in 0..7) {
                                val step = row * 8 + col
                                val enabled = ui.isStepActive(step)
                                val current = ui.telemetry.activeStep == step
                                Box(
                                    modifier = Modifier
                                        .weight(1f)
                                        .height(36.dp)
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(if (enabled) StepOn else StepOff)
                                        .border(
                                            width = if (current) 2.dp else 0.dp,
                                            color = if (current) Accent else Color.Transparent,
                                            shape = RoundedCornerShape(6.dp),
                                        )
                                        .clickable { controller.toggleStep(step) },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "${step + 1}",
                                        color = if (current) Accent else Color.White,
                                        fontSize = 11.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Synth parameters
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(containerColor = CardDark),
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("303 Voice", color = Color.White, style = MaterialTheme.typography.titleSmall)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            for (wf in SynthWaveform.entries) {
                                FilterChip(
                                    selected = ui.params.waveform == wf,
                                    onClick = { controller.updateParams { it.copy(waveform = wf) } },
                                    label = { Text(wf.label) },
                                )
                            }
                        }
                    }

                    LabeledSlider(
                        label = "Cutoff (CC 74): ${ui.params.cutoffHz.roundToInt()} Hz",
                        value = ui.params.cutoffHz,
                        range = SynthParams.MIN_CUTOFF_HZ..SynthParams.MAX_CUTOFF_HZ,
                        onValueChange = { v -> controller.updateParams { it.copy(cutoffHz = v) } },
                    )
                    LabeledSlider(
                        label = "Resonance (CC 71): ${(ui.params.resonance * 100f).roundToInt()}%",
                        value = ui.params.resonance,
                        range = SynthParams.MIN_RESONANCE..SynthParams.MAX_RESONANCE,
                        onValueChange = { v -> controller.updateParams { it.copy(resonance = v) } },
                    )
                    LabeledSlider(
                        label = "Decay (CC 72): ${ui.params.decayMs.roundToInt()} ms",
                        value = ui.params.decayMs,
                        range = SynthParams.MIN_DECAY_MS..SynthParams.MAX_DECAY_MS,
                        onValueChange = { v -> controller.updateParams { it.copy(decayMs = v) } },
                    )
                    LabeledSlider(
                        label = "Master Gain: ${(ui.params.masterGain * 100f).roundToInt()}%",
                        value = ui.params.masterGain,
                        range = 0f..1f,
                        onValueChange = { v -> controller.updateParams { it.copy(masterGain = v) } },
                    )
                }
            }

            // Playable 1-octave keyboard (C2..C3)
            Card(
                modifier = Modifier.fillMaxWidth(),
                colors = CardDefaults.cardColors(containerColor = CardDark),
            ) {
                Column(
                    modifier = Modifier.padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Touch Trigger (C2–C3)",
                        color = Color.White,
                        style = MaterialTheme.typography.titleSmall,
                    )
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (key in OCTAVE_KEYS) {
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(if (key.isSharp) Color(0xFF111827) else Color(0xFFE2E8F0))
                                    .border(1.dp, Color(0xFF475569), RoundedCornerShape(8.dp))
                                    .clickable { controller.triggerNote(key.midiNote, 118) }
                                    .padding(horizontal = 12.dp, vertical = 14.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = key.label,
                                    color = if (key.isSharp) Color.White else Color.Black,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(12.dp))
        }
    }

    if (showJamSheet) {
        JamConnectBottomSheet(
            controller = controller.jamController,
            onDismissRequest = { showJamSheet = false },
        )
    }
}

@Composable
private fun LabeledSlider(
    label: String,
    value: Float,
    range: ClosedFloatingPointRange<Float>,
    onValueChange: (Float) -> Unit,
) {
    Column {
        Text(
            text = label,
            color = Color(0xFFCBD5E1),
            fontSize = 12.sp,
            fontFamily = FontFamily.Monospace,
        )
        Slider(
            value = value,
            onValueChange = onValueChange,
            valueRange = range,
        )
    }
}
