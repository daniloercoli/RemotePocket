package com.ercoliconsulting.mydesk.projection

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.Display
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpParameters
import org.webrtc.RtpSender
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack

/** Only v2 allocates an EGL context. Negotiate a silent source before asking Android to capture. */
internal class ScreenVideo(private val context: Context, private val failure: (String) -> Unit) :
    DisplayManager.DisplayListener {
    private val egl = EglBase.create()
    private val main = Handler(Looper.getMainLooper())
    private val displays = context.getSystemService(DisplayManager::class.java)
    private var source: VideoSource? = null
    private var track: VideoTrack? = null
    private var sender: RtpSender? = null
    private var texture: SurfaceTextureHelper? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var quality = VideoQuality.AUTO
    private var captureSize: ScreenSize? = null

    fun encoderFactory() = DefaultVideoEncoderFactory(egl.eglBaseContext, true, false)

    fun attach(factory: PeerConnectionFactory, peer: PeerConnection) {
        val videoSource = factory.createVideoSource(true)
        source = videoSource
        val videoTrack = factory.createVideoTrack("screen", videoSource)
        track = videoTrack
        sender = checkNotNull(peer.addTrack(videoTrack, listOf("remotepocket")))
    }

    @Suppress("DEPRECATION")
    fun displaySize(): ScreenSize {
        val point = Point()
        checkNotNull(displays.getDisplay(Display.DEFAULT_DISPLAY)).getRealSize(point)
        return ScreenSize(point.x, point.y)
    }

    fun start(service: ProjectionService, permission: Intent, profile: VideoQuality) {
        check(capturer == null && service.getSystemService(PowerManager::class.java).isInteractive &&
            !service.getSystemService(KeyguardManager::class.java).isKeyguardLocked)
        quality = profile
        val size = profile.captureSize(displaySize())
        val output = checkNotNull(sender)
        val params = output.parameters
        params.degradationPreference = RtpParameters.DegradationPreference.BALANCED
        for (encoding in params.encodings) {
            encoding.maxBitrateBps = profile.maxBitrate
            encoding.maxFramerate = profile.fps
        }
        check(output.setParameters(params))
        val helper = checkNotNull(SurfaceTextureHelper.create("RemotePocketScreen", egl.eglBaseContext))
        texture = helper
        val video = checkNotNull(source)
        val capture = ScreenCapturerAndroid(permission, object : MediaProjection.Callback() {
            override fun onStop() { main.post { if (capturer != null) failure("projection_stopped") } }
            override fun onCapturedContentResize(width: Int, height: Int) {
                main.post { if (capturer != null) resize() }
            }
        })
        capture.initialize(helper, service, video.capturerObserver)
        capturer = capture
        video.adaptOutputFormat(size.width, size.height, profile.fps)
        capture.startCapture(size.width, size.height, profile.fps)
        captureSize = size
        displays.registerDisplayListener(this, main)
    }

    override fun onDisplayAdded(id: Int) = Unit
    override fun onDisplayRemoved(id: Int) {
        if (id == Display.DEFAULT_DISPLAY) failure("projection_stopped")
    }
    override fun onDisplayChanged(id: Int) { if (id == Display.DEFAULT_DISPLAY) resize() }

    private fun resize() {
        val capture = capturer ?: return
        try {
            val size = quality.captureSize(displaySize())
            if (size == captureSize) return
            source?.adaptOutputFormat(size.width, size.height, quality.fps)
            capture.changeCaptureFormat(size.width, size.height, quality.fps)
            captureSize = size
        } catch (_: Exception) { failure("projection_failed") }
    }

    fun stop() {
        displays.unregisterDisplayListener(this)
        val capture = capturer
        capturer = null
        if (capture != null) {
            try { capture.stopCapture() } catch (_: Exception) { capture.mediaProjection?.stop() }
            capture.dispose()
        }
        main.removeCallbacksAndMessages(null)
    }

    fun dispose() {
        track?.dispose()
        source?.dispose()
        texture?.dispose()
        egl.release()
    }
}
