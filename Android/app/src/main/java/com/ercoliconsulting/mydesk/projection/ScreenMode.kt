package com.ercoliconsulting.mydesk.projection

import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt

internal enum class VideoQuality(val shortEdge: Int, val fps: Int, val maxBitrate: Int) {
    AUTO(720, 30, 4_000_000),
    ECONOMY(540, 15, 2_000_000),
    SMOOTH(720, 60, 6_000_000);

    fun captureSize(display: ScreenSize): ScreenSize {
        val scale = min(1.0, min(shortEdge.toDouble() / minOf(display.width, display.height),
            1920.0 / maxOf(display.width, display.height)))
        fun even(value: Int) = ((value * scale / 2).roundToInt() * 2).coerceAtLeast(2)
        return ScreenSize(even(display.width), even(display.height))
    }
}

internal data class ScreenSize(val width: Int, val height: Int) {
    init { require(width in 1..16384 && height in 1..16384) }

    // Encoders round to even/macroblock sizes. Reject gestures from a previous orientation.
    fun matches(other: ScreenSize): Boolean =
        abs(width.toDouble() * other.height / (height * other.width) - 1.0) <= 0.035

    fun projectX(x: Int, target: ScreenSize) = scale(x, width, target.width)
    fun projectY(y: Int, target: ScreenSize) = scale(y, height, target.height)
    private fun scale(value: Int, from: Int, to: Int): Int {
        require(value in 0 until from)
        return (value.toDouble() * (to - 1) / (from - 1).coerceAtLeast(1)).roundToInt()
    }
}
