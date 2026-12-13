package com.ercoliconsulting.mydesk.accessibility

import org.junit.Assert.*
import org.junit.Test

class GestureConsentBarrierTest {
    @Test fun missingNativeCallbackNeverReenablesApprovalThroughElapsedTime() {
        val barrier = GestureConsentBarrier()
        val gesture = barrier.begin()
        assertTrue(barrier.delayMs(1_000_000L) > 0)
        barrier.completed(gesture, 1_000_000L)
        assertTrue(barrier.delayMs(1_000_499L) > 0)
        assertEquals(0L, barrier.delayMs(1_000_500L))
    }

    @Test fun shortNewGestureCannotReleaseAnEarlierGesture() {
        val barrier = GestureConsentBarrier()
        val old = barrier.begin()
        val recent = barrier.begin()
        barrier.completed(recent, 10L)
        assertTrue(barrier.delayMs(99_000L) > 0)
        barrier.completed(old, 99_000L)
        assertEquals(0L, barrier.delayMs(99_500L))
    }
}
