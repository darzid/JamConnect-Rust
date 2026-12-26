package com.jamconnect.android

import android.graphics.Bitmap
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.EncodeHintType
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.BitMatrix
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel

/**
 * Pure ZXing QR encoding/decoding helpers for compact `JC1:` / `JA1:` payloads.
 *
 * Matrix encoding and Y-plane decoding are pure JVM functions (unit-testable without
 * Robolectric or an Android device).
 */
object QrCodeCodec {
    const val INVITE_PREFIX = "JC1:"
    const val ANSWER_PREFIX = "JA1:"

    private const val DARK_COLOR = 0xFF0F172A.toInt()
    private const val LIGHT_COLOR = 0xFFFFFFFF.toInt()

    /**
     * Trims surrounding whitespace and validates optional signaling prefix (`JC1:` or `JA1:`).
     */
    fun extractJamPayload(raw: String, expectedPrefix: String? = null): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        if (expectedPrefix != null) {
            return if (trimmed.startsWith(expectedPrefix)) trimmed else null
        }
        return if (trimmed.startsWith(INVITE_PREFIX) || trimmed.startsWith(ANSWER_PREFIX)) {
            trimmed
        } else {
            null
        }
    }

    /**
     * Encodes [payload] as an Error Correction Level L QR [BitMatrix] (Section 3.1).
     */
    fun encodeQrMatrix(payload: String, sizePx: Int = 512): BitMatrix? {
        if (payload.isBlank() || sizePx <= 0) return null
        val hints = mapOf(
            EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.L,
            EncodeHintType.MARGIN to 2,
        )
        return try {
            QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, sizePx, sizePx, hints)
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Renders [payload] into a high-contrast Android [Bitmap] for display on screen.
     */
    fun generateQrBitmap(payload: String, sizePx: Int = 512): Bitmap? {
        val matrix = encodeQrMatrix(payload, sizePx) ?: return null
        val width = matrix.width
        val height = matrix.height
        val pixels = IntArray(width * height)
        for (y in 0 until height) {
            val offset = y * width
            for (x in 0 until width) {
                pixels[offset + x] = if (matrix.get(x, y)) DARK_COLOR else LIGHT_COLOR
            }
        }
        return Bitmap.createBitmap(pixels, width, height, Bitmap.Config.ARGB_8888)
    }

    /**
     * Decodes a QR code directly from a CameraX Y-plane grayscale buffer.
     */
    fun decodeYPlaneQr(
        yPlane: ByteArray,
        width: Int,
        height: Int,
        rowStride: Int = width,
        expectedPrefix: String? = null,
    ): String? {
        if (width <= 0 || height <= 0 || rowStride < width) return null
        val required = rowStride * (height - 1) + width
        if (yPlane.size < required) return null

        val source = PlanarYUVLuminanceSource(
            yPlane,
            rowStride,
            height,
            0,
            0,
            width,
            height,
            false,
        )
        val bitmap = BinaryBitmap(HybridBinarizer(source))
        val hints = mapOf(
            DecodeHintType.TRY_HARDER to true,
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        )
        return try {
            val text = QRCodeReader().decode(bitmap, hints).text ?: return null
            if (expectedPrefix != null) {
                extractJamPayload(text, expectedPrefix)
            } else {
                text.trim().takeIf { it.isNotEmpty() }
            }
        } catch (_: NotFoundException) {
            null
        } catch (_: Exception) {
            null
        }
    }
}
