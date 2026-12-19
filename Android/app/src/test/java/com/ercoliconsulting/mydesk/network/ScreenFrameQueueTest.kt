package com.ercoliconsulting.mydesk.network

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.ceil

class ScreenFrameQueueTest {
    private var drained = true
    private val sent = mutableListOf<Long>()
    private val frames = ScreenFrameQueue({ drained }) { id, packet ->
        assertEquals(id.toByte(), packet.first())
        sent.add(id)
    }

    private fun capture(id: Long) {
        frames.offer(id, byteArrayOf(id.toByte()))
    }

    @Test fun noReplayAfterThirtyCapturesWithoutReceipts() {
        capture(1)
        frames.acknowledge(1)
        capture(2)
        for (id in 3L..32L) capture(id)
        assertEquals(listOf(1L, 2L), sent)
        frames.acknowledge(2)
        assertEquals(listOf(1L, 2L, 32L), sent)
        frames.acknowledge(32)
        capture(33)
        assertEquals(listOf(1L, 2L, 32L, 33L), sent)
    }

    @Test fun nativeBufferMustDrainAndClosingDiscardsThePendingFrame() {
        capture(1)
        capture(2)
        drained = false
        frames.acknowledge(1)
        capture(3)
        assertEquals(listOf(1L), sent)
        drained = true
        capture(4)
        capture(5)
        frames.close()
        frames.acknowledge(4)
        capture(6)
        assertEquals(listOf(1L, 4L), sent)
    }

    @Test fun rejectOversizedPacketsAndInvalidReceiptsWithoutReleasingPendingFrames() {
        capture(1)
        capture(2)
        frames.offer(3, ByteArray(E2eeProtocol.BUFFER_BYTES.toInt()))
        frames.acknowledge(1)
        assertEquals(listOf(1L), sent)
        capture(4)
        capture(6)
        capture(5)
        assertThrows(IllegalArgumentException::class.java) { frames.acknowledge(1) }
        assertThrows(IllegalArgumentException::class.java) { frames.acknowledge(6) }
        assertEquals(listOf(1L, 4L), sent)
        frames.acknowledge(4)
        assertEquals(listOf(1L, 4L, 6L), sent)
    }

    @Test fun onlyTheExactFirstReceiptReleasesTheLatestPendingCapture() {
        assertThrows(IllegalArgumentException::class.java) { frames.acknowledge(1) }
        for (id in 1L..40L) capture(id)
        assertEquals(listOf(1L), sent)
        assertThrows(IllegalArgumentException::class.java) { frames.acknowledge(39) }
        frames.acknowledge(1)
        assertEquals(listOf(1L, 40L), sent)
        capture(41)
        assertThrows(IllegalArgumentException::class.java) { frames.acknowledge(39) }
        frames.acknowledge(40)
        frames.acknowledge(41)
        assertThrows(IllegalArgumentException::class.java) { frames.acknowledge(41) }
        assertEquals(listOf(1L, 40L, 41L), sent)
    }

    @Test fun slowLinkDoesNotAccumulateDelayOverTwoMinutesAndTwentySeconds() {
        // Simulate 100 kB captures at 350 ms intervals, 1.3 Mbit/s and a 105 ms RTT.
        val packet = ByteArray(100_000)
        var now = 0L
        val roundTripMs = ceil(E2eeProtocol.wireSize(packet.size) * 8.0 / 1300).toLong() + 105
        var nextReceipt = Long.MAX_VALUE
        var lastSent = 0L
        var maxAge = 0L
        val stopTime = 140_000L
        var stopConfirmedAt: Long? = null
        val queue = ScreenFrameQueue({ true }) { id, _ ->
            assertEquals(Long.MAX_VALUE, nextReceipt)
            lastSent = id
            nextReceipt = now + roundTripMs
        }
        for (tick in 0L..stopTime + 3_000) {
            now = tick
            if (tick == nextReceipt) {
                val capturedAt = (lastSent - 1) * 350
                maxAge = maxOf(maxAge, tick - capturedAt)
                if (capturedAt >= stopTime && stopConfirmedAt == null) stopConfirmedAt = tick
                nextReceipt = Long.MAX_VALUE
                queue.acknowledge(lastSent)
            }
            if (tick % 350 == 0L) queue.offer(tick / 350 + 1, packet)
        }
        val stopDelay = checkNotNull(stopConfirmedAt) - stopTime
        assertTrue(maxAge in roundTripMs..roundTripMs + 350)
        assertTrue(stopDelay in roundTripMs..2 * roundTripMs)
        println("Simulated maximum age at ACK: ${maxAge}ms, first stopped capture acknowledged after ${stopDelay}ms")
    }
}
