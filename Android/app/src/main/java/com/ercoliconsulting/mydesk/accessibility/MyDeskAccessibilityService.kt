package com.ercoliconsulting.mydesk.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.ercoliconsulting.mydesk.AgentController
import com.ercoliconsulting.mydesk.WakeScreenActivity
import com.ercoliconsulting.mydesk.network.DeviceWebSocketClient
import com.ercoliconsulting.mydesk.network.AgentConnectionManager
import java.util.concurrent.Executors

class MyDeskAccessibilityService : AccessibilityService() {
    private val gestureHandler = Handler(Looper.getMainLooper())
    private var screenshots: JpegScreenCapture? = null
    private val screenshotExecutor = Executors.newSingleThreadExecutor()
    val connection by lazy { AgentConnectionManager(this) }
    private val wsClient: DeviceWebSocketClient? get() = connection.client
    private var activeSessionId: String? = null
    private var preparedSessionId: String? = null
    private val gestureConsent = GestureConsentBarrier()
    private var nextWakeTime = 0L

    override fun onServiceConnected() {
        super.onServiceConnected()
        AgentController.attach(this)
    }

    fun applyConfiguration() {
        connection.refresh()
    }

    fun stopControl(reason: String) {
        if (reason == "local_paused" || reason == "local_removed") {
            wsClient?.send(org.json.JSONObject().put("type", "device_local_stop").put("reason", reason))
        }
        (activeSessionId ?: preparedSessionId)?.let { wsClient?.send(org.json.JSONObject().put("type", "session_end").put("sessionId", it).put("reason", reason)) }
        connection.stop(reason)
    }

    override fun onDestroy() {
        stopControl("service_destroyed")
        gestureHandler.removeCallbacksAndMessages(null)
        AgentController.detach(this)
        screenshotExecutor.shutdown()
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit

    override fun onInterrupt() { stopControl("accessibility_interrupted"); AgentController.publish(AgentController.State.ACCESSIBILITY_DISABLED) }

    fun prepareRemoteSession(sessionId: String, client: DeviceWebSocketClient) {
        if (client !== wsClient || !connection.isAllowed()) return
        endRemoteSession("session_replaced")
        preparedSessionId = sessionId
        connection.sessionStarted()
        AgentController.publish(AgentController.state)
    }

    fun startRemoteSession(sessionId: String, client: DeviceWebSocketClient, video: Boolean = false) {
        if (client !== wsClient || activeSessionId == sessionId || preparedSessionId != sessionId ||
            !client.isSecureForSession(sessionId) || !connection.isAllowed()) return
        AgentController.publish(AgentController.State.ACTIVE)
        activeSessionId = sessionId
        android.util.Log.i("AccessibilityService", "Starting remote session: $sessionId")
        if (!video) {
            val capture = JpegScreenCapture(this, screenshotExecutor)
            screenshots = capture
            capture.captureLoop(client, sessionId)
        }
    }

    fun endRemoteSession(reason: String) {
        android.util.Log.i("AccessibilityService", "Ending remote session: $reason")
        val wasActive = activeSessionId != null || preparedSessionId != null
        activeSessionId = null
        preparedSessionId = null
        screenshots?.stop()
        screenshots = null
        if (wasActive) connection.sessionEnded()
    }

    fun isCurrentSession(sessionId: String) = activeSessionId != null && activeSessionId == sessionId

    fun tap(x: Int, y: Int) {
        if (!secureControlAllowed()) return
        val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        dispatchRemoteGesture(
            GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0, 80))
                .build(),
        )
    }

    fun swipe(fromX: Int, fromY: Int, toX: Int, toY: Int, durationMs: Long) {
        if (!secureControlAllowed()) return
        val path = Path().apply {
            moveTo(fromX.toFloat(), fromY.toFloat())
            lineTo(toX.toFloat(), toY.toFloat())
        }
        dispatchRemoteGesture(
            GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs))
                .build(),
        )
    }

    fun globalAction(action: String) {
        if (!secureControlAllowed()) return
        if (action == "WAKE_SCREEN") {
            wakeScreen()
            return
        }
        gestureConsent.actionDispatched(SystemClock.elapsedRealtime())
        val globalAction = globalActionId(action) ?: return
        performGlobalAction(globalAction)
    }

    private fun wakeScreen() {
        val now = SystemClock.elapsedRealtime()
        if (screenshots == null || Build.VERSION.SDK_INT < 30 || now < nextWakeTime ||
            getSystemService(PowerManager::class.java).isInteractive) return
        nextWakeTime = now + 3000
        try {
            startActivity(Intent(this, WakeScreenActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (error: SecurityException) {
            android.util.Log.w("AccessibilityService", "Screen wake denied", error)
        }
    }

    fun inputText(text: String) {
        if (!secureControlAllowed()) return
        // MVP: invio testo best-effort sul nodo attualmente focalizzato.
        val focused = rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return
        val args = android.os.Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun secureControlAllowed(): Boolean = activeSessionId?.let {
        wsClient?.isSecureForSession(it) == true && connection.isAllowed()
    } == true

    private fun dispatchRemoteGesture(description: GestureDescription) {
        val id = gestureConsent.begin()
        fun finished() {
            gestureConsent.completed(id, SystemClock.elapsedRealtime())
        }
        try {
            val accepted = dispatchGesture(description, object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription) { finished() }
                override fun onCancelled(gestureDescription: GestureDescription) { finished() }
            }, gestureHandler)
            if (!accepted) finished()
        } catch (_: Exception) { /* Unknown native delivery: only a terminal callback can release approval. */ }
    }

    // Poll until actual native completion/cancellation; no estimated gesture duration can
    // re-enable approval. Missing callbacks leave approval blocked until session timeout.
    fun remoteConsentDelayMs(): Long = gestureConsent.delayMs(SystemClock.elapsedRealtime())
}
