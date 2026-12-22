package com.ercoliconsulting.mydesk.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityService.ScreenshotResult
import android.accessibilityservice.AccessibilityService.TakeScreenshotCallback
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.ercoliconsulting.mydesk.network.CapturedFrame
import com.ercoliconsulting.mydesk.network.DeviceWebSocketClient
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executor

/** Standard mode only. A late capture cannot enter the next session. */
internal class JpegScreenCapture(
    private val service: MyDeskAccessibilityService,
    private val screenshotExecutor: Executor,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var frameId = 0L
    private var stopped = false

    fun stop() {
        stopped = true
        mainHandler.removeCallbacksAndMessages(null)
    }

    fun captureLoop(client: DeviceWebSocketClient, sessionId: String) {
        if (stopped || !service.isCurrentSession(sessionId) || !client.isSecureForSession(sessionId) || Build.VERSION.SDK_INT < 30) return
        val startTime = SystemClock.uptimeMillis()
        captureFrame { frame ->
            if (stopped || !service.isCurrentSession(sessionId) || !client.isSecureForSession(sessionId)) return@captureFrame
            if (frame != null) {
                client.sendScreenFrameBinary(sessionId, ++frameId, frame)
            }
            val elapsed = SystemClock.uptimeMillis() - startTime
            val delay = screenshotDelayMs(Build.VERSION.SDK_INT, elapsed, frame == null)
            mainHandler.postDelayed({ captureLoop(client, sessionId) }, delay)
        }
    }

    private fun captureFrame(onFrame: (CapturedFrame?) -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            android.util.Log.w("AccessibilityService", "Screenshot capture not supported on this Android version")
            onFrame(null)
            return
        }

        service.takeScreenshot(
            android.view.Display.DEFAULT_DISPLAY,
            screenshotExecutor,
            object : TakeScreenshotCallback {
                override fun onSuccess(screenshot: ScreenshotResult) {
                    val bitmap = Bitmap.wrapHardwareBuffer(
                        screenshot.hardwareBuffer,
                        screenshot.colorSpace,
                    )
                    screenshot.hardwareBuffer.close()

                    if (bitmap == null) {
                        mainHandler.post { onFrame(null) }
                        return
                    }

                    val width = bitmap.width
                    val height = bitmap.height
                    val softwareBitmap = bitmap.copy(Bitmap.Config.ARGB_8888, false)
                    bitmap.recycle()
                    if (softwareBitmap == null) {
                        mainHandler.post { onFrame(null) }
                        return
                    }
                    val output = ByteArrayOutputStream()
                    val quality = 60
                    val compressed = try {
                        softwareBitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)
                    } finally {
                        softwareBitmap.recycle()
                    }
                    if (!compressed) {
                        mainHandler.post { onFrame(null) }
                        return
                    }
                    val jpegBytes = output.toByteArray()

                    android.util.Log.d("AccessibilityService", "Frame captured: ${width}x${height}")

                    mainHandler.post {
                        onFrame(
                            CapturedFrame(
                                width = width,
                                height = height,
                                quality = quality,
                                jpegBytes = jpegBytes,
                            )
                        )
                    }
                }

                override fun onFailure(errorCode: Int) {
                    if (errorCode == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) {
                        android.util.Log.w("AccessibilityService", "Screenshot throttled; retrying later")
                    } else {
                        android.util.Log.e("AccessibilityService", "Screenshot capture failed: $errorCode")
                    }
                    mainHandler.post { onFrame(null) }
                }
            },
        )
    }
}
