package com.jamconnect.jam303

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.jamconnect.android.JamConnectPanel
import kotlin.math.roundToInt

// Hardware palette mirroring clients/web/apps/jam303/index.html
private val RackBg = Color(0xFF0F131A)
private val MetalSilver = Color(0xFFCFD7E2)
private val MetalSilverRecess = Color(0xFFDCE2EB)
private val MetalBorder = Color(0xFF8E99A8)
private val OledSurface = Color(0xFF0A0E14)
private val OledElevated = Color(0xFF151B24)
private val OledOutline = Color(0xFF283242)
private val OledText = Color(0xFFE6ECF5)
private val OledGreen = Color(0xFF62DF7D)
private val OledGold = Color(0xFFFBBF24)
private val OledAmber = Color(0xFFFF8C56)
private val OledBlue = Color(0xFF7DD3FC)
private val OledPurple = Color(0xFFC084FC)
private val LightText = Color(0xFF1B1C1A)
private val AccentOrange = Color(0xFFF26411)

private val TAB_TITLES = listOf("SOUND", "SEQUENCER", "JAM", "AUDIO")
private val SHARP_NOTES = setOf("C#", "D#", "F#", "G#", "A#")

@Composable
fun Jam303Screen(controller: Jam303Controller) {
    val ui by controller.state.collectAsState()
    val jam by controller.jamController.state.collectAsState()
    var activeTab by remember { mutableIntStateOf(0) }

    Surface(
        modifier = Modifier
            .fillMaxSize()
            .safeDrawingPadding(),
        color = RackBg,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // 1. OLED Telemetry Header
            OledHeader(ui = ui, jamConnected = jam.connected)

            // 2. Brushed-Silver Hardware Chassis
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(MetalSilver)
                    .border(1.dp, MetalBorder, RoundedCornerShape(10.dp))
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TransportStrip(controller = controller, ui = ui)

                // 4-Tab Strip
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    TAB_TITLES.forEachIndexed { idx, title ->
                        val selected = activeTab == idx
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(6.dp))
                                .background(if (selected) OledSurface else MetalSilverRecess)
                                .border(
                                    1.dp,
                                    if (selected) OledGreen else MetalBorder,
                                    RoundedCornerShape(6.dp),
                                )
                                .clickable { activeTab = idx }
                                .padding(vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = title,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.Bold,
                                fontFamily = FontFamily.Monospace,
                                color = if (selected) OledGreen else LightText,
                                maxLines = 1,
                            )
                        }
                    }
                }

                // Active Tab Panel
                when (activeTab) {
                    0 -> SoundTab(controller = controller, ui = ui)
                    1 -> SequencerTab(controller = controller, ui = ui)
                    2 -> Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(OledElevated)
                            .padding(8.dp),
                    ) {
                        JamConnectPanel(
                            controller = controller.jamController,
                            modifier = Modifier.fillMaxWidth(),
                            scrollable = false,
                        )
                    }
                    3 -> AudioTab(controller = controller, ui = ui)
                }
            }

            // Footer
            Text(
                text = "JAM303 Native · Google Oboe 1.10.0 · JamConnect-Rust",
                color = OledText.copy(alpha = 0.55f),
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
                modifier = Modifier
                    .align(Alignment.CenterHorizontally)
                    .padding(vertical = 4.dp),
            )
        }
    }
}

@Composable
private fun OledHeader(ui: Jam303UiState, jamConnected: Boolean) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(OledSurface)
            .border(1.dp, OledOutline, RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(10.dp)
                        .clip(CircleShape)
                        .background(if (ui.isPlaying) OledGreen else Color(0xFF334155)),
                )
                OledBadge("JAM303", OledGreen)
                if (jamConnected) {
                    OledBadge("LIVE JAM", OledGold)
                }
                OledBadge(
                    text = if (ui.telemetry.isAAudio) "AAUDIO" else "OBOE",
                    color = if (ui.telemetry.isRunning) OledBlue else Color(0xFF64748B),
                )
            }
            Text(
                text = "${ui.bpm.roundToInt()} BPM",
                color = OledGreen,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                fontSize = 20.sp,
            )
        }

        // Real-time green Oscilloscope
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(OledElevated)
                .border(1.dp, OledOutline, RoundedCornerShape(6.dp)),
            contentAlignment = Alignment.Center,
        ) {
            if (!ui.telemetry.isRunning) {
                Text(
                    text = "[AUDIO ENGINE INACTIVE]",
                    color = OledGreen.copy(alpha = 0.55f),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                )
            } else {
                Canvas(modifier = Modifier.fillMaxSize()) {
                    val midY = size.height / 2f
                    drawLine(
                        color = OledOutline,
                        start = Offset(0f, midY),
                        end = Offset(size.width, midY),
                        strokeWidth = 1.dp.toPx(),
                    )
                    val samples = ui.scopeSamples
                    if (samples.size > 1) {
                        val path = Path()
                        val stepX = size.width / (samples.size - 1).toFloat()
                        for (i in samples.indices) {
                            val x = i * stepX
                            val y = midY - samples[i].coerceIn(-1f, 1f) * (size.height * 0.44f)
                            if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
                        }
                        drawPath(path = path, color = OledGreen, style = Stroke(width = 2.dp.toPx()))
                    }
                }
            }
        }

        // VU Meter & Step Counter
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            LinearProgressIndicator(
                progress = { ui.telemetry.peakLevel },
                modifier = Modifier
                    .weight(1f)
                    .height(8.dp)
                    .clip(RoundedCornerShape(4.dp)),
                color = if (ui.telemetry.peakLevel > 0.85f) OledAmber else OledGreen,
                trackColor = OledElevated,
            )
            val stepNum = if (ui.telemetry.activeStep >= 0) ui.telemetry.activeStep + 1 else 1
            Text(
                text = "STEP: ${stepNum.toString().padStart(2, '0')}/16 · ${ui.barBeatSixteenth}",
                color = OledText,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
            )
        }
    }
}

@Composable
private fun OledBadge(text: String, color: Color) {
    Text(
        text = text,
        color = color,
        fontSize = 10.sp,
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.Bold,
        modifier = Modifier
            .clip(RoundedCornerShape(4.dp))
            .background(OledElevated)
            .border(1.dp, color.copy(alpha = 0.6f), RoundedCornerShape(4.dp))
            .padding(horizontal = 5.dp, vertical = 2.dp),
    )
}

@Composable
private fun TransportStrip(controller: Jam303Controller, ui: Jam303UiState) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(MetalSilverRecess)
            .border(1.dp, MetalBorder, RoundedCornerShape(8.dp))
            .padding(8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Button(
                onClick = { controller.togglePlay() },
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (ui.isPlaying) OledGreen else OledSurface,
                    contentColor = if (ui.isPlaying) Color.Black else OledGreen,
                ),
                modifier = Modifier.weight(1f),
            ) {
                Text(if (ui.isPlaying) "PLAYING" else "PLAY", fontWeight = FontWeight.Bold, fontSize = 12.sp)
            }
            Button(
                onClick = { controller.stopTransport() },
                colors = ButtonDefaults.buttonColors(
                    containerColor = OledSurface,
                    contentColor = AccentOrange,
                ),
                modifier = Modifier.weight(1f),
            ) {
                Text("STOP", fontWeight = FontWeight.Bold, fontSize = 12.sp)
            }
            OutlinedButton(
                onClick = { controller.tapTempo() },
                modifier = Modifier.weight(0.8f),
            ) {
                Text("TAP", color = LightText, fontWeight = FontWeight.Bold, fontSize = 12.sp)
            }
        }

        CompactSliderRow(
            label = "LEVEL",
            readout = "${(ui.audio.masterLevel * 100f).roundToInt()}%",
            value = ui.audio.masterLevel,
            range = 0f..1f,
            onValueChange = { v -> controller.updateAudioState { it.copy(masterLevel = v) } },
        )
        CompactSliderRow(
            label = "TEMPO",
            readout = "${ui.bpm.roundToInt()}",
            value = ui.bpm.toFloat(),
            range = 60f..180f,
            onValueChange = { v -> controller.setBpm(v.toDouble()) },
        )
        CompactSliderRow(
            label = "SWING",
            readout = "${ui.audio.swingPct}%",
            value = ui.audio.swingPct.toFloat(),
            range = 0f..50f,
            onValueChange = { v -> controller.setSwing(v.roundToInt()) },
        )
    }
}

@Composable
private fun CompactSliderRow(
    label: String,
    readout: String,
    value: Float,
    range: ClosedFloatingPointRange<Float>,
    onValueChange: (Float) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = label,
            color = LightText,
            fontSize = 10.sp,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.width(46.dp),
        )
        Slider(
            value = value.coerceIn(range.start, range.endInclusive),
            onValueChange = onValueChange,
            valueRange = range,
            modifier = Modifier
                .weight(1f)
                .height(28.dp),
        )
        Text(
            text = readout,
            color = LightText,
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            modifier = Modifier.width(40.dp),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SoundTab(controller: Jam303Controller, ui: Jam303UiState) {
    val s = ui.audio.synth
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        // TB-303 Voice Module
        ModuleCard(title = "TB-303 BASS LINE", badge = "ANALOG", badgeColor = OledGold) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("WAVEFORM", fontSize = 10.sp, fontWeight = FontWeight.Bold, color = LightText)
                for (wf in Jam303Waveform.entries) {
                    FilterChip(
                        selected = s.waveform == wf,
                        onClick = {
                            controller.updateAudioState { it.copy(synth = it.synth.copy(waveform = wf)) }
                        },
                        label = { Text(wf.label, fontFamily = FontFamily.Monospace, fontSize = 11.sp) },
                    )
                }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RotaryKnob(
                    label = "Tune",
                    value = s.tuneCents,
                    range = -1200f..1200f,
                    defaultValue = 0f,
                    readout = "${s.tuneCents.roundToInt()} ct",
                    onValueChange = { v ->
                        controller.updateAudioState(ccToSend = Jam303AudioState.CC_TUNE) {
                            it.copy(synth = it.synth.copy(tuneCents = v))
                        }
                    },
                )
                RotaryKnob(
                    label = "Cutoff",
                    value = s.cutoffHz,
                    range = 100f..8000f,
                    defaultValue = 400f,
                    readout = "${s.cutoffHz.roundToInt()} Hz",
                    onValueChange = { v ->
                        controller.updateAudioState(ccToSend = Jam303AudioState.CC_CUTOFF) {
                            it.copy(synth = it.synth.copy(cutoffHz = v))
                        }
                    },
                )
                RotaryKnob(
                    label = "Res",
                    value = s.resonance,
                    range = 1f..20f,
                    defaultValue = 7f,
                    readout = "%.1f".format(s.resonance),
                    onValueChange = { v ->
                        controller.updateAudioState(ccToSend = Jam303AudioState.CC_RESONANCE) {
                            it.copy(synth = it.synth.copy(resonance = v))
                        }
                    },
                )
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RotaryKnob(
                    label = "Env Mod",
                    value = s.envMod,
                    range = 0f..1f,
                    defaultValue = 0.6f,
                    readout = "${(s.envMod * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState(ccToSend = Jam303AudioState.CC_ENV_MOD) {
                            it.copy(synth = it.synth.copy(envMod = v))
                        }
                    },
                )
                RotaryKnob(
                    label = "Decay",
                    value = s.decaySec,
                    range = 0.1f..1.2f,
                    defaultValue = 0.3f,
                    readout = "${(s.decaySec * 1000f).roundToInt()} ms",
                    onValueChange = { v ->
                        controller.updateAudioState(ccToSend = Jam303AudioState.CC_DECAY) {
                            it.copy(synth = it.synth.copy(decaySec = v))
                        }
                    },
                )
                RotaryKnob(
                    label = "Accent",
                    value = s.accent,
                    range = 0f..1f,
                    defaultValue = 0.8f,
                    indicatorColor = OledAmber,
                    readout = "${(s.accent * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState(ccToSend = Jam303AudioState.CC_ACCENT) {
                            it.copy(synth = it.synth.copy(accent = v))
                        }
                    },
                )
            }
        }

        // Cutoff LFO
        ModuleCard(title = "CUTOFF LFO", badge = "MOD", badgeColor = OledAmber) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RotaryKnob(
                    label = "Amount",
                    value = ui.audio.cutoffLfo.amount,
                    range = 0f..1f,
                    defaultValue = 0f,
                    indicatorColor = OledAmber,
                    readout = "${(ui.audio.cutoffLfo.amount * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(cutoffLfo = it.cutoffLfo.copy(amount = v)) }
                    },
                )
                RotaryKnob(
                    label = "Phase",
                    value = ui.audio.cutoffLfo.phaseDeg,
                    range = 0f..360f,
                    defaultValue = 0f,
                    indicatorColor = OledAmber,
                    readout = "${ui.audio.cutoffLfo.phaseDeg.roundToInt()}°",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(cutoffLfo = it.cutoffLfo.copy(phaseDeg = v)) }
                    },
                )
            }
            DivisionSelector(
                label = "RATE",
                options = LFO_DIVISIONS,
                selectedCode = ui.audio.cutoffLfo.rateCode,
                onSelect = { code ->
                    controller.updateAudioState { it.copy(cutoffLfo = it.cutoffLfo.copy(rateCode = code)) }
                },
            )
        }

        // Resonance LFO
        ModuleCard(title = "RESONANCE LFO", badge = "MOD", badgeColor = OledAmber) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RotaryKnob(
                    label = "Amount",
                    value = ui.audio.resonanceLfo.amount,
                    range = 0f..1f,
                    defaultValue = 0f,
                    indicatorColor = OledAmber,
                    readout = "${(ui.audio.resonanceLfo.amount * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(resonanceLfo = it.resonanceLfo.copy(amount = v)) }
                    },
                )
                RotaryKnob(
                    label = "Phase",
                    value = ui.audio.resonanceLfo.phaseDeg,
                    range = 0f..360f,
                    defaultValue = 0f,
                    indicatorColor = OledAmber,
                    readout = "${ui.audio.resonanceLfo.phaseDeg.roundToInt()}°",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(resonanceLfo = it.resonanceLfo.copy(phaseDeg = v)) }
                    },
                )
            }
            DivisionSelector(
                label = "RATE",
                options = LFO_DIVISIONS,
                selectedCode = ui.audio.resonanceLfo.rateCode,
                onSelect = { code ->
                    controller.updateAudioState { it.copy(resonanceLfo = it.resonanceLfo.copy(rateCode = code)) }
                },
            )
        }

        // Distortion
        ModuleCard(title = "DISTORTION", badge = "FX", badgeColor = OledPurple) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text("OVERSAMPLE", fontSize = 10.sp, fontWeight = FontWeight.Bold, color = LightText)
                for (os in Jam303Oversample.entries) {
                    FilterChip(
                        selected = ui.audio.distortion.oversample == os,
                        onClick = {
                            controller.updateAudioState {
                                it.copy(distortion = it.distortion.copy(oversample = os))
                            }
                        },
                        label = { Text(os.label, fontFamily = FontFamily.Monospace, fontSize = 11.sp) },
                    )
                }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RotaryKnob(
                    label = "Drive",
                    value = ui.audio.distortion.drive,
                    range = 0f..1f,
                    defaultValue = 0.35f,
                    indicatorColor = OledPurple,
                    readout = "${(ui.audio.distortion.drive * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState(ccToSend = Jam303AudioState.CC_DRIVE) {
                            it.copy(distortion = it.distortion.copy(drive = v))
                        }
                    },
                )
                RotaryKnob(
                    label = "Dry/Wet",
                    value = ui.audio.distortion.dryWet,
                    range = 0f..1f,
                    defaultValue = 0.6f,
                    indicatorColor = OledPurple,
                    readout = "${(ui.audio.distortion.dryWet * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState {
                            it.copy(distortion = it.distortion.copy(dryWet = v))
                        }
                    },
                )
            }
        }

        // Ping-Pong Delay
        ModuleCard(title = "PING-PONG DELAY", badge = "FX", badgeColor = OledPurple) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RotaryKnob(
                    label = "Feedback",
                    value = ui.audio.delay.feedback,
                    range = 0f..0.95f,
                    defaultValue = 0.3f,
                    indicatorColor = OledPurple,
                    readout = "${(ui.audio.delay.feedback * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(delay = it.delay.copy(feedback = v)) }
                    },
                )
                RotaryKnob(
                    label = "Amount",
                    value = ui.audio.delay.amount,
                    range = 0f..1f,
                    defaultValue = 0.25f,
                    indicatorColor = OledPurple,
                    readout = "${(ui.audio.delay.amount * 100f).roundToInt()}%",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(delay = it.delay.copy(amount = v)) }
                    },
                )
            }
            DivisionSelector(
                label = "TIME",
                options = DELAY_DIVISIONS,
                selectedCode = ui.audio.delay.rateCode,
                onSelect = { code ->
                    controller.updateAudioState { it.copy(delay = it.delay.copy(rateCode = code)) }
                },
            )
        }

        // Compressor with GR meter
        ModuleCard(
            title = "COMPRESSOR",
            badge = "GR -%.1f dB".format(ui.telemetry.compReductionDb),
            badgeColor = OledPurple,
        ) {
            GainReductionMeter(dbReduction = ui.telemetry.compReductionDb)
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                RotaryKnob(
                    label = "Thresh",
                    value = ui.audio.compressor.thresholdDb,
                    range = -90f..0f,
                    defaultValue = 0f,
                    knobSize = 48.dp,
                    indicatorColor = OledPurple,
                    readout = "${ui.audio.compressor.thresholdDb.roundToInt()} dB",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(compressor = it.compressor.copy(thresholdDb = v)) }
                    },
                )
                RotaryKnob(
                    label = "Knee",
                    value = ui.audio.compressor.kneeDb,
                    range = 0f..40f,
                    defaultValue = 0f,
                    knobSize = 48.dp,
                    indicatorColor = OledPurple,
                    readout = "${ui.audio.compressor.kneeDb.roundToInt()}",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(compressor = it.compressor.copy(kneeDb = v)) }
                    },
                )
                RotaryKnob(
                    label = "Ratio",
                    value = ui.audio.compressor.ratio,
                    range = 1f..20f,
                    defaultValue = 1f,
                    knobSize = 48.dp,
                    indicatorColor = OledPurple,
                    readout = "%.1f:1".format(ui.audio.compressor.ratio),
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(compressor = it.compressor.copy(ratio = v)) }
                    },
                )
                RotaryKnob(
                    label = "Attack",
                    value = ui.audio.compressor.attackSec,
                    range = 0.001f..1f,
                    defaultValue = 0.02f,
                    knobSize = 48.dp,
                    indicatorColor = OledPurple,
                    readout = "${(ui.audio.compressor.attackSec * 1000f).roundToInt()} ms",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(compressor = it.compressor.copy(attackSec = v)) }
                    },
                )
                RotaryKnob(
                    label = "Release",
                    value = ui.audio.compressor.releaseSec,
                    range = 0.01f..1f,
                    defaultValue = 0.2f,
                    knobSize = 48.dp,
                    indicatorColor = OledPurple,
                    readout = "${(ui.audio.compressor.releaseSec * 1000f).roundToInt()} ms",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(compressor = it.compressor.copy(releaseSec = v)) }
                    },
                )
            }
        }

        // Limiter with GR meter
        ModuleCard(
            title = "LIMITER",
            badge = "GR -%.1f dB".format(ui.telemetry.limiterReductionDb),
            badgeColor = OledPurple,
        ) {
            GainReductionMeter(dbReduction = ui.telemetry.limiterReductionDb)
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                RotaryKnob(
                    label = "Thresh",
                    value = ui.audio.limiter.thresholdDb,
                    range = -30f..0f,
                    defaultValue = -1f,
                    indicatorColor = OledPurple,
                    readout = "${ui.audio.limiter.thresholdDb.roundToInt()} dB",
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(limiter = it.limiter.copy(thresholdDb = v)) }
                    },
                )
                RotaryKnob(
                    label = "Makeup",
                    value = ui.audio.limiter.makeup,
                    range = 1f..10f,
                    defaultValue = 2f,
                    indicatorColor = OledPurple,
                    readout = "%.1fx".format(ui.audio.limiter.makeup),
                    onValueChange = { v ->
                        controller.updateAudioState { it.copy(limiter = it.limiter.copy(makeup = v)) }
                    },
                )
            }
        }
    }
}

@Composable
private fun ModuleCard(
    title: String,
    badge: String,
    badgeColor: Color,
    content: @Composable () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(MetalSilverRecess)
            .border(1.dp, MetalBorder, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(4.dp))
                .background(OledSurface)
                .border(1.dp, OledOutline, RoundedCornerShape(4.dp))
                .padding(horizontal = 8.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = title,
                color = badgeColor,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                fontSize = 11.sp,
                letterSpacing = 1.sp,
            )
            Text(
                text = badge,
                color = OledGreen,
                fontFamily = FontFamily.Monospace,
                fontSize = 10.sp,
            )
        }
        content()
    }
}

@Composable
private fun GainReductionMeter(dbReduction: Float) {
    val norm = (dbReduction / 24f).coerceIn(0f, 1f)
    LinearProgressIndicator(
        progress = { norm },
        modifier = Modifier
            .fillMaxWidth()
            .height(6.dp)
            .clip(RoundedCornerShape(3.dp)),
        color = if (norm > 0.5f) AccentOrange else OledAmber,
        trackColor = OledSurface,
    )
}

@Composable
private fun DivisionSelector(
    label: String,
    options: List<MusicalDivision>,
    selectedCode: String,
    onSelect: (String) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, fontSize = 10.sp, fontWeight = FontWeight.Bold, color = LightText)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            for (opt in options) {
                val selected = opt.code == selectedCode
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .background(if (selected) OledSurface else MetalSilver)
                        .border(1.dp, if (selected) OledAmber else MetalBorder, RoundedCornerShape(4.dp))
                        .clickable { onSelect(opt.code) }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    Text(
                        text = opt.label,
                        color = if (selected) OledAmber else LightText,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.sp,
                    )
                }
            }
        }
    }
}

@Composable
private fun SequencerTab(controller: Jam303Controller, ui: Jam303UiState) {
    var presetMenuOpen by remember { mutableStateOf(false) }
    var saveDialogOpen by remember { mutableStateOf(false) }
    var saveName by remember { mutableStateOf("") }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // Preset Selector
        Box {
            OutlinedButton(
                onClick = { presetMenuOpen = true },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    text = "PRESET: ${ui.selectedPresetName.ifBlank { "(Custom / Edited)" }}",
                    color = LightText,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                )
            }
            DropdownMenu(
                expanded = presetMenuOpen,
                onDismissRequest = { presetMenuOpen = false },
            ) {
                for (preset in ui.presets) {
                    DropdownMenuItem(
                        text = {
                            Text(
                                text = if (preset.isFactory) preset.name else "${preset.name} ★",
                                fontFamily = FontFamily.Monospace,
                            )
                        },
                        onClick = {
                            presetMenuOpen = false
                            controller.loadPreset(preset)
                        },
                    )
                }
            }
        }

        // Toolbar
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            OutlinedButton(
                onClick = { controller.randomizePattern() },
                modifier = Modifier.weight(1f),
            ) { Text("RND", color = LightText, fontSize = 11.sp) }
            OutlinedButton(
                onClick = { controller.clearPattern() },
                modifier = Modifier.weight(1f),
            ) { Text("CLR", color = LightText, fontSize = 11.sp) }
            OutlinedButton(
                onClick = {
                    saveName = ""
                    saveDialogOpen = true
                },
                modifier = Modifier.weight(1f),
            ) { Text("SAVE", color = LightText, fontSize = 11.sp) }
            Button(
                onClick = { controller.broadcastCurrentPattern() },
                colors = ButtonDefaults.buttonColors(containerColor = OledSurface, contentColor = OledGreen),
                modifier = Modifier.weight(1f),
            ) { Text("SYNC", fontSize = 11.sp) }
        }

        // 16-Step OLED Matrix (horizontally scrollable for crisp touch targets)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(OledSurface)
                .border(1.dp, OledOutline, RoundedCornerShape(8.dp))
                .horizontalScroll(rememberScrollState())
                .padding(8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            ui.steps.forEachIndexed { idx, step ->
                val isPlayingStep = ui.telemetry.activeStep == idx
                val isEditStep = ui.editStepIndex == idx
                Column(
                    modifier = Modifier
                        .width(46.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .background(if (isEditStep) Color(0xFF1E293B) else OledElevated)
                        .border(
                            width = if (isPlayingStep || isEditStep) 1.5.dp else 1.dp,
                            color = when {
                                isPlayingStep -> OledGreen
                                isEditStep -> OledBlue
                                else -> OledOutline
                            },
                            shape = RoundedCornerShape(6.dp),
                        )
                        .clickable { controller.selectEditStep(idx) }
                        .padding(4.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = "${idx + 1}",
                        color = if (isPlayingStep) OledGreen else OledText.copy(alpha = 0.6f),
                        fontSize = 10.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                    // Note cycle button
                    StepChip(
                        text = step.note,
                        active = true,
                        activeColor = OledGreen,
                        onClick = {
                            val nextIdx = (step.noteIndex + 1) % Jam303PatternCodec.NOTES.size
                            controller.setStep(idx) { it.copy(note = Jam303PatternCodec.NOTES[nextIdx]) }
                        },
                    )
                    // Octave cycle button
                    StepChip(
                        text = "O${step.octave}",
                        active = step.octave != 2,
                        activeColor = OledBlue,
                        onClick = {
                            val nextOct = (step.octave + 1) % 5
                            controller.setStep(idx) { it.copy(octave = nextOct) }
                        },
                    )
                    StepChip(
                        text = if (step.gate) "ON" else "--",
                        active = step.gate,
                        activeColor = OledGreen,
                        onClick = { controller.setStep(idx) { it.copy(gate = !it.gate) } },
                    )
                    StepChip(
                        text = "ACC",
                        active = step.accent,
                        activeColor = OledAmber,
                        onClick = { controller.setStep(idx) { it.copy(accent = !it.accent) } },
                    )
                    StepChip(
                        text = "SLD",
                        active = step.slide,
                        activeColor = OledPurple,
                        onClick = { controller.setStep(idx) { it.copy(slide = !it.slide) } },
                    )
                }
            }
        }

        // Step Record Controls
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Button(
                onClick = { controller.toggleStepRecord() },
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (ui.isStepRecording) AccentOrange else OledSurface,
                    contentColor = Color.White,
                ),
            ) {
                Text(if (ui.isStepRecording) "● REC" else "REC", fontSize = 11.sp, fontWeight = FontWeight.Bold)
            }
            OutlinedButton(onClick = { controller.prevEditStep() }) {
                Text("◀", color = LightText, fontSize = 12.sp)
            }
            Text(
                text = "STEP ${ui.editStepIndex + 1} · O${ui.currentOctave}",
                color = OledGreen,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.sp,
                modifier = Modifier
                    .clip(RoundedCornerShape(4.dp))
                    .background(OledSurface)
                    .padding(horizontal = 8.dp, vertical = 6.dp),
            )
            OutlinedButton(onClick = { controller.nextEditStep() }) {
                Text("▶", color = LightText, fontSize = 12.sp)
            }
        }

        // Playable 1-octave Piano (press-and-hold)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            for (note in Jam303PatternCodec.NOTES) {
                val sharp = note in SHARP_NOTES
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(54.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(if (sharp) OledSurface else Color(0xFFF1F5F9))
                        .border(1.dp, MetalBorder, RoundedCornerShape(4.dp))
                        .pointerInput(note) {
                            detectTapGestures(
                                onPress = {
                                    controller.noteDown(note)
                                    tryAwaitRelease()
                                    controller.noteUp(note)
                                },
                            )
                        },
                    contentAlignment = Alignment.BottomCenter,
                ) {
                    Text(
                        text = note,
                        color = if (sharp) OledText else LightText,
                        fontSize = 9.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(bottom = 6.dp),
                    )
                }
            }
        }

        // Step modifiers
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            ModifierBtn("REST", !ui.currentStep.gate, Modifier.weight(1f)) { controller.recordRestStep() }
            ModifierBtn("SLD", ui.currentStep.slide, Modifier.weight(1f)) { controller.toggleCurrentSlide() }
            ModifierBtn("ACC", ui.currentStep.accent, Modifier.weight(1f)) { controller.toggleCurrentAccent() }
            ModifierBtn("OCT+", ui.currentOctave > 2, Modifier.weight(1f)) { controller.cycleOctaveUp() }
            ModifierBtn("OCT-", ui.currentOctave < 2, Modifier.weight(1f)) { controller.cycleOctaveDown() }
        }
    }

    if (saveDialogOpen) {
        AlertDialog(
            onDismissRequest = { saveDialogOpen = false },
            title = { Text("Save Custom Preset") },
            text = {
                OutlinedTextField(
                    value = saveName,
                    onValueChange = { saveName = it },
                    label = { Text("Preset name") },
                    singleLine = true,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (controller.saveCustomPreset(saveName)) {
                            saveDialogOpen = false
                        }
                    },
                ) { Text("Save") }
            },
            dismissButton = {
                TextButton(onClick = { saveDialogOpen = false }) { Text("Cancel") }
            },
        )
    }
}

@Composable
private fun StepChip(text: String, active: Boolean, activeColor: Color, onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(4.dp))
            .background(if (active) activeColor.copy(alpha = 0.22f) else OledSurface)
            .border(1.dp, if (active) activeColor else OledOutline, RoundedCornerShape(4.dp))
            .clickable(onClick = onClick)
            .padding(vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = if (active) activeColor else OledText.copy(alpha = 0.4f),
            fontFamily = FontFamily.Monospace,
            fontSize = 9.sp,
            fontWeight = FontWeight.Bold,
        )
    }
}

@Composable
private fun ModifierBtn(label: String, active: Boolean, modifier: Modifier, onClick: () -> Unit) {
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(6.dp))
            .background(if (active) OledSurface else MetalSilverRecess)
            .border(1.dp, if (active) OledGreen else MetalBorder, RoundedCornerShape(6.dp))
            .clickable(onClick = onClick)
            .padding(vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (active) OledGreen else LightText,
            fontSize = 10.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.Monospace,
        )
    }
}

@Composable
private fun AudioTab(controller: Jam303Controller, ui: Jam303UiState) {
    val t = ui.telemetry
    ModuleCard(title = "OBOE AUDIO ENGINE", badge = if (t.isRunning) "RUNNING" else "STOPPED", badgeColor = OledBlue) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = if (t.isRunning) "Stop Audio Stream" else "Start Audio Stream",
                color = LightText,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
            )
            Button(
                onClick = { if (t.isRunning) controller.stopAudio() else controller.startAudio() },
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (t.isRunning) AccentOrange else OledGreen,
                    contentColor = Color.Black,
                ),
            ) {
                Text(if (t.isRunning) "STOP" else "START", fontWeight = FontWeight.Bold)
            }
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(6.dp))
                .background(OledSurface)
                .padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text("API: ${if (t.isAAudio) "AAudio" else "OpenSL ES"}", color = OledGreen, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
            Text("Sharing Mode: ${if (t.isExclusive) "Exclusive" else "Shared"}", color = OledText, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
            Text("Sample Rate: ${t.sampleRate} Hz", color = OledText, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
            Text("Frames / Burst: ${t.framesPerBurst}", color = OledText, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
            Text("XRuns: ${t.xRunCount}", color = if (t.xRunCount == 0) OledGreen else AccentOrange, fontFamily = FontFamily.Monospace, fontSize = 12.sp)
            Text("Callbacks: ${t.callbackCount}", color = OledText.copy(alpha = 0.7f), fontFamily = FontFamily.Monospace, fontSize = 11.sp)
            Text("Pattern Schema: ${Jam303PatternCodec.SCHEMA_VERSION} (35 bytes)", color = OledGold, fontFamily = FontFamily.Monospace, fontSize = 11.sp)
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Keep Screen On", color = LightText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            Switch(
                checked = ui.keepScreenOn,
                onCheckedChange = { controller.setKeepScreenOn(it) },
            )
        }

        Text(
            text = "MIDI CC Map: 94 Tune · 74 Cutoff · 71 Res · 1 EnvMod · 80 Decay · 11 Accent · 77 Drive",
            color = LightText.copy(alpha = 0.75f),
            fontFamily = FontFamily.Monospace,
            fontSize = 10.sp,
        )
    }
}
