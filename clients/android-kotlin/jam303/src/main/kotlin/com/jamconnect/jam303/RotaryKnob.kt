package com.jamconnect.jam303

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

/**
 * Tactile brushed-metal rotary knob matching the Jam303 hardware chassis:
 * - Vertical drag adjusts value smoothly
 * - Double-tap resets to [defaultValue]
 */
@Composable
fun RotaryKnob(
    label: String,
    value: Float,
    range: ClosedFloatingPointRange<Float>,
    readout: String,
    onValueChange: (Float) -> Unit,
    modifier: Modifier = Modifier,
    defaultValue: Float = value,
    indicatorColor: Color = Color(0xFF7DD3FC),
    labelColor: Color = Color(0xFF1B1C1A),
    readoutColor: Color = Color(0xFF1B1C1A),
    knobSize: Dp = 56.dp,
) {
    val span = (range.endInclusive - range.start).coerceAtLeast(1e-5f)
    val norm = ((value - range.start) / span).coerceIn(0f, 1f)
    val currentNorm by rememberUpdatedState(norm)
    val currentCallback by rememberUpdatedState(onValueChange)

    Column(
        modifier = modifier,
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label.uppercase(),
            fontSize = 10.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = 0.6.sp,
            color = labelColor,
            maxLines = 1,
        )
        Canvas(
            modifier = Modifier
                .size(knobSize)
                .pointerInput(range.start, range.endInclusive) {
                    detectDragGestures { change, dragAmount ->
                        change.consume()
                        val delta = -dragAmount.y / 180f
                        val nextNorm = (currentNorm + delta).coerceIn(0f, 1f)
                        currentCallback(range.start + nextNorm * span)
                    }
                }
                .pointerInput(defaultValue) {
                    detectTapGestures(
                        onDoubleTap = { currentCallback(defaultValue.coerceIn(range.start, range.endInclusive)) },
                    )
                },
        ) {
            val radius = size.minDimension / 2f
            val center = Offset(size.width / 2f, size.height / 2f)

            // Outer brushed metallic ring
            drawCircle(color = Color(0xFF8E99A8), radius = radius, center = center)
            // Inner OLED dial face
            drawCircle(color = Color(0xFF0A0E14), radius = radius * 0.84f, center = center)
            drawCircle(
                color = Color(0xFF283242),
                radius = radius * 0.84f,
                center = center,
                style = Stroke(width = 1.5.dp.toPx()),
            )

            // Progress arc (135° to 405°, 270° sweep)
            val arcInset = radius * 0.16f
            val arcSize = Size(size.width - arcInset * 2f, size.height - arcInset * 2f)
            drawArc(
                color = indicatorColor.copy(alpha = 0.25f),
                startAngle = 135f,
                sweepAngle = 270f,
                useCenter = false,
                topLeft = Offset(arcInset, arcInset),
                size = arcSize,
                style = Stroke(width = 3.dp.toPx(), cap = StrokeCap.Round),
            )
            drawArc(
                color = indicatorColor,
                startAngle = 135f,
                sweepAngle = 270f * norm,
                useCenter = false,
                topLeft = Offset(arcInset, arcInset),
                size = arcSize,
                style = Stroke(width = 3.dp.toPx(), cap = StrokeCap.Round),
            )

            // Pointer needle
            val angleDeg = 135f + 270f * norm
            val angleRad = angleDeg * (PI / 180.0)
            val innerR = radius * 0.24f
            val outerR = radius * 0.68f
            val start = Offset(
                center.x + (cos(angleRad) * innerR).toFloat(),
                center.y + (sin(angleRad) * innerR).toFloat(),
            )
            val end = Offset(
                center.x + (cos(angleRad) * outerR).toFloat(),
                center.y + (sin(angleRad) * outerR).toFloat(),
            )
            drawLine(
                color = indicatorColor,
                start = start,
                end = end,
                strokeWidth = 3.dp.toPx(),
                cap = StrokeCap.Round,
            )
        }
        Text(
            text = readout,
            fontSize = 10.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Medium,
            color = readoutColor,
            maxLines = 1,
        )
    }
}
