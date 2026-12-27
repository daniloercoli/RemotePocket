package com.ercoliconsulting.mydesk.network

import android.app.KeyguardManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import com.ercoliconsulting.mydesk.AgentController
import com.ercoliconsulting.mydesk.BuildConfig
import com.ercoliconsulting.mydesk.accessibility.MyDeskAccessibilityService
import com.ercoliconsulting.mydesk.storage.DeviceConfig
import com.ercoliconsulting.mydesk.storage.DeviceConfigStore
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

class DeviceWebSocketClient(
    private val service: MyDeskAccessibilityService,
    private val config: DeviceConfig,
    private val wakeReceipt: Pair<String, String>? = null,
) {
    private val client = OkHttpClient.Builder().pingInterval(20, java.util.concurrent.TimeUnit.SECONDS).build()
    private val mainHandler = Handler(Looper.getMainLooper())
    private var webSocket: WebSocket? = null
    private val connection = DeviceConnectionState(config.deviceId)
    private var shouldReconnect = true
    private var secureSession: E2eeRemoteSession? = null
    private var advertisedVideo = false

    fun connect() {
        if (!shouldReconnect || webSocket != null || !service.connection.isAllowed()) return
        mainHandler.removeCallbacksAndMessages(null)
        connection.beginConnection()
        val request = Request.Builder()
            .url(deviceWebSocketUrl(config.backendUrl, config.deviceId))
            .header("Authorization", "Bearer ${config.deviceToken}")
            .build()

        webSocket = client.newWebSocket(request, listener)
    }

    fun disconnect() {
        shouldReconnect = false
        closeSecureSession("service_destroyed", notifyServer = false)
        mainHandler.removeCallbacksAndMessages(null)
        webSocket?.close(1000, "service_destroyed")
        // Cancel outstanding I/O as well: no background reconnect/close timeout in standby.
        webSocket?.cancel()
        webSocket = null
        client.connectionPool.evictAll()
        client.dispatcher.executorService.shutdown()
    }

    fun send(message: JSONObject): Boolean = webSocket?.send(message.toString()) == true

    fun isSecureForSession(sessionId: String): Boolean = secureSession?.let { it.sessionId == sessionId && it.isAuthenticated() } == true

    fun sendScreenFrameBinary(sessionId: String, frameId: Long, frame: CapturedFrame) {
        val now = System.currentTimeMillis()
        val displayState = when {
            !service.getSystemService(PowerManager::class.java).isInteractive -> "off"
            service.getSystemService(KeyguardManager::class.java).isKeyguardLocked -> "locked"
            else -> "on"
        }
        val header = JSONObject()
            .put("type", "screen_frame")
            .put("sessionId", sessionId)
            .put("frameId", frameId)
            .put("displayState", displayState)
            .put("timestamp", now)
            .put("width", frame.width)
            .put("height", frame.height)
            .put("format", "jpeg")
            .put("quality", frame.quality)
            .toString()

        val payload = encodeScreenFramePacket(header, frame.jpegBytes)
        val peer = secureSession ?: return
        if (peer.sessionId != sessionId || !peer.isAuthenticated()) return
        peer.sendFrame(frameId, payload.toByteArray())
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            mainHandler.post {
                if (!current(webSocket)) return@post
                sendHello()
            }
        }
        override fun onMessage(webSocket: WebSocket, text: String) {
            mainHandler.post {
                if (!current(webSocket)) return@post
                try { handleMessage(webSocket, JSONObject(text)) } catch (_: Exception) { /* Ignore malformed peer messages. */ }
            }
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, reason)
            lost(webSocket, deviceCredentialsInvalid(closeCode = code))
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            lost(webSocket, deviceCredentialsInvalid(closeCode = code))
        }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            lost(webSocket, deviceCredentialsInvalid(httpCode = response?.code))
            response?.close()
        }
    }

    private fun current(socket: WebSocket) = shouldReconnect && webSocket === socket
    private fun lost(socket: WebSocket, invalid: Boolean) {
        mainHandler.post {
            if (!current(socket)) return@post
            closeSecureSession("connection_lost", notifyServer = false)
            webSocket = null
            mainHandler.removeCallbacksAndMessages(null)
            service.connection.transportLost(invalid, connection.nextRetryDelayMs())
        }
    }

    private fun heartbeat(socket: WebSocket) {
        if (!current(socket)) return
        send(JSONObject().put("type", "heartbeat"))
        mainHandler.postDelayed({ heartbeat(socket) }, 30_000L)
    }

    fun sessionPendingOrActive() = secureSession != null

    fun refreshScreenMode() {
        if (connection.registered && secureSession == null) sendHello()
    }

    private fun sendHello() {
        val video = DeviceConfigStore(service).liveVideo
        advertisedVideo = video
        send(
            JSONObject()
                .put("type", "device_hello")
                .put("deviceId", config.deviceId)
                .put("agentVersion", BuildConfig.VERSION_NAME)
                .put("androidVersion", android.os.Build.VERSION.SDK_INT)
                .apply { wakeReceipt?.let { put("wake", JSONObject().put("channel", it.first).put("nonce", it.second)) } }
                .put(
                    "capabilities",
                    JSONObject()
                        .put("accessibilityGestures", true)
                        .put("accessibilityScreenshot", android.os.Build.VERSION.SDK_INT >= 30)
                        .put("globalActions", true)
                        .put("e2eeProtocol", if (video) E2eeProtocol.VIDEO else E2eeProtocol.NAME)
                        .put("mediaProjection", video),
                )
        )
        android.util.Log.i("WebSocket", "Sent device_hello")
    }

    private fun handleMessage(socket: WebSocket, message: JSONObject) {
        val type = message.optString("type")
        if (type == "device_registered") {
            if (connection.confirmRegistration(message.optString("deviceId"))) {
                if (advertisedVideo != DeviceConfigStore(service).liveVideo) sendHello()
                service.connection.registered()
                heartbeat(socket)
            }
            return
        }
        if (!connection.registered || !service.connection.isAllowed()) return
        android.util.Log.d("WebSocket", "Received: $type")
        when (type) {
            "session_start" -> {
                val sessionId = message.getString("sessionId")
                if (secureSession?.sessionId == sessionId) return
                closeSecureSession("session_replaced", notifyServer = true)
                try {
                    require(message.getString("deviceId") == config.deviceId)
                    lateinit var peer: E2eeRemoteSession
                    peer = E2eeRemoteSession(service, config, sessionId, message,
                        current = { current(socket) && secureSession === peer },
                        send = { current(socket) && send(it) },
                        onReady = { if (secureSession === peer) service.startRemoteSession(sessionId, this, peer.video) },
                        onInput = { if (secureSession === peer && isSecureForSession(sessionId)) handleInput(it) },
                        onClosed = { reason -> if (secureSession === peer) closeSecureSession(reason, notifyServer = true) },
                    )
                    secureSession = peer
                    service.prepareRemoteSession(sessionId, this)
                    peer.begin()
                } catch (_: Exception) {
                    closeSecureSession("e2ee_unavailable", notifyServer = false)
                    send(JSONObject().put("type", "session_end").put("sessionId", sessionId).put("reason", "e2ee_unavailable"))
                }
            }
            "session_end" -> {
                if (secureSession?.sessionId != message.optString("sessionId")) return
                android.util.Log.i("WebSocket", "Ending remote session: ${message.optString("reason")}")
                closeSecureSession(message.optString("reason", "backend_closed"), notifyServer = false)
            }
            "e2ee_signal" -> secureSession?.acceptOffer(message)
            "heartbeat_ack" -> secureSession?.renewLease(message)
            // Screen data and input_* are never accepted over WSS, including from the relay.
        }
    }

    fun browserRevoked(deviceId: String, fingerprint: String) {
        if (config.deviceId == deviceId && secureSession?.approvedBrowser == fingerprint) {
            closeSecureSession("console_trust_revoked", notifyServer = true)
        }
    }

    private fun closeSecureSession(reason: String, notifyServer: Boolean) {
        val peer = secureSession ?: return
        secureSession = null
        if (notifyServer) send(JSONObject().put("type", "session_end").put("sessionId", peer.sessionId).put("reason", reason))
        peer.close()
        service.endRemoteSession(reason)
        if (connection.registered && service.connection.isAllowed()) AgentController.publish(AgentController.State.ONLINE)
    }

    private fun handleInput(message: JSONObject) {
        if (!isSecureForSession(message.optString("sessionId")) || !service.isCurrentSession(message.optString("sessionId"))) return
        when (message.getString("type")) {
            "input_tap" -> service.tap(message.getInt("x"), message.getInt("y"))
            "input_swipe" -> {
                val from = message.getJSONObject("from")
                val to = message.getJSONObject("to")
                service.swipe(
                    from.getInt("x"),
                    from.getInt("y"),
                    to.getInt("x"),
                    to.getInt("y"),
                    message.optLong("durationMs", 450L),
                )
            }
            "input_global_action" -> service.globalAction(message.getString("action"))
            "input_text" -> service.inputText(message.optString("text"))
        }
    }

}

data class CapturedFrame(
    val width: Int,
    val height: Int,
    val quality: Int,
    val jpegBytes: ByteArray,
)
