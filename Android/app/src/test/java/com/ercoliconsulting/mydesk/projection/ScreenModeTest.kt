package com.ercoliconsulting.mydesk.projection

import org.junit.Assert.*
import org.junit.Test

class ScreenModeTest {
    @Test fun profilesPreserveOrientationAndDoNotUpscale() {
        val portrait = ScreenSize(1080, 2400)
        assertEquals(ScreenSize(720, 1600), VideoQuality.AUTO.captureSize(portrait))
        assertEquals(ScreenSize(540, 1200), VideoQuality.ECONOMY.captureSize(portrait))
        assertEquals(ScreenSize(1600, 720), VideoQuality.SMOOTH.captureSize(ScreenSize(2400, 1080)))
        val small = ScreenSize(480, 800)
        for (quality in VideoQuality.entries) {
            assertEquals(small, quality.captureSize(small))
            val folded = quality.captureSize(ScreenSize(640, 2733))
            assertEquals(1920, folded.height)
            assertEquals(0, folded.width % 2)
        }
    }

    @Test fun controlMapsPixelEdgesAndDiscardsOldRotation() {
        val display = ScreenSize(1080, 2400)
        val frame = ScreenSize(720, 1600)
        assertTrue(frame.matches(display))
        assertTrue(ScreenSize(368, 800).matches(display))
        assertFalse(ScreenSize(1600, 720).matches(display))
        assertEquals(0, frame.projectX(0, display))
        assertEquals(1079, frame.projectX(719, display))
        assertEquals(2399, frame.projectY(1599, display))
        assertEquals(1200, frame.projectY(800, display))
        assertThrows(IllegalArgumentException::class.java) { frame.projectY(1600, display) }
        assertThrows(IllegalArgumentException::class.java) { frame.projectX(-1, display) }
        assertThrows(IllegalArgumentException::class.java) { ScreenSize(0, 1000) }
    }
}
