package com.jamconnect.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class QrCodeCodecTest {

    @Test
    fun extractJamPayloadTrimsAndChecksPrefixes() {
        assertEquals(
            "JC1:ABC123",
            QrCodeCodec.extractJamPayload("  JC1:ABC123 \n", QrCodeCodec.INVITE_PREFIX),
        )
        assertEquals(
            "JA1:XYZ789",
            QrCodeCodec.extractJamPayload("JA1:XYZ789", QrCodeCodec.ANSWER_PREFIX),
        )
        assertEquals("JC1:ANY", QrCodeCodec.extractJamPayload("JC1:ANY"))
        assertNull(QrCodeCodec.extractJamPayload("JA1:WRONG", QrCodeCodec.INVITE_PREFIX))
        assertNull(QrCodeCodec.extractJamPayload("https://example.com"))
        assertNull(QrCodeCodec.extractJamPayload("   "))
    }

    @Test
    fun encodeAndDecodeYPlaneRoundTripsJc1AndJa1() {
        val payloads = listOf(
            "JC1:0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ$%*+-./:",
            "JA1:TEST-ANSWER-PAYLOAD-9876543210",
        )
        for (payload in payloads) {
            val matrix = QrCodeCodec.encodeQrMatrix(payload, 320)
            assertNotNull(matrix)
            val width = matrix!!.width
            val height = matrix.height
            val yPlane = ByteArray(width * height) { idx ->
                val x = idx % width
                val y = idx / width
                if (matrix.get(x, y)) 0.toByte() else 255.toByte()
            }
            val expectedPrefix = payload.substring(0, 4)
            assertEquals(
                payload,
                QrCodeCodec.decodeYPlaneQr(yPlane, width, height, width, expectedPrefix),
            )
        }
    }

    @Test
    fun decodeYPlaneRejectsInvalidBuffers() {
        assertNull(QrCodeCodec.decodeYPlaneQr(ByteArray(0), 0, 0))
        assertNull(QrCodeCodec.decodeYPlaneQr(ByteArray(10), 10, 10, 10))
    }
}
