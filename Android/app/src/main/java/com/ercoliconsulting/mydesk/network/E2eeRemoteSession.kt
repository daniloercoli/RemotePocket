package com.ercoliconsulting.mydesk.network

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.ercoliconsulting.mydesk.E2eeConsentController
import com.ercoliconsulting.mydesk.accessibility.MyDeskAccessibilityService
import com.ercoliconsulting.mydesk.accessibility.isSupportedAction
import com.ercoliconsulting.mydesk.storage.DeviceConfig
import com.ercoliconsulting.mydesk.storage.DeviceConfigStore
import com.ercoliconsulting.mydesk.projection.ProjectionConsent
import com.ercoliconsulting.mydesk.projection.ScreenSize
import com.ercoliconsulting.mydesk.storage.E2eeIdentityStore
import com.ercoliconsulting.mydesk.storage.E2eeTrustStore
import org.json.JSONObject
import org.webrtc.PeerConnection

/** One server-authorized session and exactly one authenticated, non-renegotiable WebRTC handshake. */
internal class E2eeRemoteSession(
    private val service: MyDeskAccessibilityService,
    private val config: DeviceConfig,
    val sessionId: String,
    start: JSONObject,
    private val current: () -> Boolean,
    private val send: (JSONObject) -> Boolean,
    private val onReady: () -> Unit,
    private val onInput: (JSONObject) -> Unit,
    private val onClosed: (String) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val preferences = DeviceConfigStore(service)
    val video = preferences.liveVideo
    private val protocol = if (video) E2eeProtocol.VIDEO else E2eeProtocol.NAME
    private val quality = preferences.videoQuality
    private val identity = E2eeIdentityStore(config.deviceId)
    private val trust = E2eeTrustStore(service, config.deviceId)
    private val iceServers = parseIceServers(start)
    private val relayOnly = start.optString("iceTransportPolicy", "all") == "relay"
    private var transport: WebRtcDataTransport? = null
    private val frames = ScreenFrameQueue(
        canStart = { bytes -> isAuthenticated() && transport?.canStartFrame(bytes) == true },
        write = ::writeFrame,
    )
    private var frameCount = 0L
    private var lastFrameTimeMs = 0L
    private var offerReceived = false
    var approvedBrowser: String? = null
        private set
    private var closed = false
    private var lastSequence = 0L
    private var inputWindowStarted = SystemClock.elapsedRealtime()
    private var inputWindowCount = 0
    private val handshakeDeadline = SystemClock.elapsedRealtime() + 120_000L
    private var leaseDeadline = SystemClock.elapsedRealtime() + 15_000L
    var ready = false
        private set

    init {
        require(start.optString("protocol") == protocol)
        require(start.optString("iceTransportPolicy", "all") in listOf("all", "relay"))
        require(start.optInt("leaseSeconds", 0) == 15)
        leaseDeadline = SystemClock.elapsedRealtime() + start.getInt("leaseSeconds") * 1000L
    }

    fun begin() {
        heartbeat()
        checkLease()
        main.postDelayed({ if (valid() && !ready) fail("handshake_timeout") }, 120_000L)
    }

    fun isAuthenticated(): Boolean = ready && valid()

    private fun valid(): Boolean {
        if (closed || !current() || !service.connection.isAllowed()) return false
        val now = SystemClock.elapsedRealtime()
        if (now >= leaseDeadline) { fail("authorization_expired"); return false }
        if (!ready && now >= handshakeDeadline) { fail("handshake_timeout"); return false }
        return true
    }

    fun acceptOffer(message: JSONObject) {
        if (!valid()) return
        try {
            require(!offerReceived)
            offerReceived = true
            val fields = setOf("type", "sessionId", "deviceId", "kind", "publicKey", "browserKeyId", "nonce", "offerHash", "sdp", "signature")
            require(message.keys().asSequence().toSet() == fields)
            require(fields.all { message.get(it) is String })
            require(message.getString("type") == "e2ee_signal" && message.getString("kind") == "offer")
            require(message.getString("sessionId") == sessionId && message.getString("deviceId") == config.deviceId)
            val publicKey = message.getString("publicKey")
            val key = E2eeIdentityCrypto.publicKey(publicKey)
            val keyId = E2eeIdentityCrypto.fingerprint(key.encoded)
            require(message.getString("browserKeyId") == keyId)
            val nonce = message.getString("nonce")
            val sdp = message.getString("sdp")
            E2eeProtocol.validateSdp(sdp, video)
            val offerHash = E2eeProtocol.hash(sdp)
            require(message.getString("offerHash") == offerHash)
            require(E2eeIdentityCrypto.verify(key, E2eeProtocol.transcript("offer", config.deviceId, sessionId,
                keyId, nonce, offerHash, sdp, video), message.getString("signature")))
            fun accepted() {
                if (!valid()) return
                approvedBrowser = keyId
                startPeer(sdp, keyId, nonce, offerHash)
            }
            if (trust.isTrusted(publicKey)) accepted() else {
                // No prior peer exists at this point; only physical/local UI can approve this identity.
                fun requestWhenQuiescent() {
                    if (!valid()) return
                    val delay = service.remoteConsentDelayMs()
                    if (delay > 0) { main.postDelayed({ requestWhenQuiescent() }, delay); return }
                    E2eeConsentController.request(sessionId, keyId, identity.fingerprint) { approved, name ->
                        if (!valid()) return@request
                        if (!approved) { fail("console_not_approved"); return@request }
                        try { trust.approve(publicKey, name); accepted() }
                        catch (_: Exception) { fail("trust_storage_failed") }
                    }
                }
                requestWhenQuiescent()
            }
        } catch (_: Exception) { fail("invalid_offer") }
    }

    private fun startPeer(offer: String, browserKeyId: String, nonce: String, offerHash: String) {
        if (!valid() || transport != null) return
        try {
            transport = WebRtcDataTransport(service, iceServers, protocol,
                onAnswer = { sdp ->
                    if (valid()) try {
                        E2eeProtocol.validateSdp(sdp, video, offer = false)
                        val answer = JSONObject().put("type", "e2ee_signal").put("sessionId", sessionId)
                            .put("deviceId", config.deviceId).put("kind", "answer").put("publicKey", identity.publicKey)
                            .put("browserKeyId", browserKeyId).put("nonce", nonce).put("offerHash", offerHash).put("sdp", sdp)
                            .put("signature", identity.sign(E2eeProtocol.transcript("answer", config.deviceId, sessionId,
                                browserKeyId, nonce, offerHash, sdp, video)))
                        if (!send(answer)) fail("signaling_lost")
                    } catch (_: Exception) { fail("invalid_answer") }
                },
                onOpen = { if (video) requestProjection(browserKeyId) else activate() },
                onInput = { raw -> if (valid() && ready) acceptInput(raw) },
                onFailure = { fail(it) },
                relayOnly = relayOnly,
            )
            transport?.acceptOffer(offer)
        } catch (_: Exception) { fail("peer_unavailable") }
    }

    private fun requestProjection(browserKeyId: String) {
        if (!valid()) return
        val delay = service.remoteConsentDelayMs()
        if (delay > 0) { main.postDelayed({ requestProjection(browserKeyId) }, delay); return }
        ProjectionConsent.request(ProjectionConsent.Request(sessionId, browserKeyId, start = { foreground, grant ->
            check(valid() && preferences.liveVideo && approvedBrowser == browserKeyId)
            checkNotNull(transport).startProjection(foreground, grant, quality)
            activate()
        }, stop = ::fail))
    }

    private fun activate() {
        if (!valid()) return
        if (!send(JSONObject().put("type", "e2ee_ready").put("sessionId", sessionId))) fail("signaling_lost")
        else { ready = true; onReady() }
    }

    private fun acceptInput(raw: String) {
        try {
            val message = JSONObject(raw)
            require(message.get("sessionId") is String && message.getString("sessionId") == sessionId)
            val value = message.get("seq")
            require(value is Number)
            val sequence = value.toLong()
            require(value.toDouble() == sequence.toDouble() && sequence in 1..9_007_199_254_740_991L && sequence > lastSequence)
            if (lastSequence == 0L) require(sequence == 1L)
            // Receipts share channel sequencing but never dispatch an accessibility action
            // or consume the user's input allowance.
            if (message.getString("type") == "frame_ack") {
                require(!video)
                require(message.keys().asSequence().toSet() == setOf("type", "sessionId", "seq", "frameId"))
                val frameId = message.get("frameId")
                require(frameId is Int || frameId is Long)
                frames.acknowledge(message.getLong("frameId"))
                lastSequence = sequence
                return
            }
            val now = SystemClock.elapsedRealtime()
            if (now - inputWindowStarted >= 1_000L) { inputWindowStarted = now; inputWindowCount = 0 }
            require(++inputWindowCount <= 60)
            val common = setOf("type", "sessionId", "seq")
            fun coordinate(container: JSONObject, field: String) {
                val coordinate = container.get(field)
                require(coordinate is Number && coordinate.toDouble() == coordinate.toInt().toDouble() && coordinate.toInt() in 0..16_383)
            }
            val fields = when (message.getString("type")) {
                "input_tap" -> {
                    coordinate(message, "x"); coordinate(message, "y")
                    for (field in listOf("screenWidth", "screenHeight")) {
                        val dimension = message.get(field)
                        require(dimension is Number && dimension.toDouble() == dimension.toInt().toDouble() && dimension.toInt() in 1..16_384)
                    }
                    require(message.getInt("x") < message.getInt("screenWidth") && message.getInt("y") < message.getInt("screenHeight"))
                    common + setOf("x", "y", "screenWidth", "screenHeight")
                }
                "input_swipe" -> {
                    for (field in listOf("from", "to")) {
                        val point = message.getJSONObject(field)
                        require(point.keys().asSequence().toSet() == setOf("x", "y"))
                        coordinate(point, "x"); coordinate(point, "y")
                    }
                    val duration = message.get("durationMs")
                    require(duration is Number && duration.toDouble() == duration.toInt().toDouble() && duration.toInt() in 80..10_000)
                    common + setOf("from", "to", "durationMs") +
                        (if (video) setOf("screenWidth", "screenHeight") else emptySet())
                }
                "input_global_action" -> {
                    val action = message.get("action")
                    require(action is String && isSupportedAction(action, video))
                    common + "action"
                }
                "input_text" -> {
                    require(message.get("text") is String && message.getString("text").length in 1..10_000)
                    common + "text"
                }
                else -> error("Unknown input")
            }
            require(message.keys().asSequence().toSet() == fields)
            lastSequence = sequence
            if (video && "screenWidth" in fields) {
                val frame = ScreenSize(message.get("screenWidth") as Int, message.get("screenHeight") as Int)
                val display = checkNotNull(transport).displaySize()
                if (!frame.matches(display)) return // stale gesture during rotation
                fun project(point: JSONObject) {
                    point.put("x", frame.projectX(point.getInt("x"), display))
                    point.put("y", frame.projectY(point.getInt("y"), display))
                }
                if (message.has("from")) { project(message.getJSONObject("from")); project(message.getJSONObject("to")) }
                else project(message)
            }
            onInput(message)
        } catch (_: Exception) { fail("invalid_input") }
    }

    fun sendFrame(frameId: Long, packet: ByteArray) {
        if (!video && isAuthenticated()) frames.offer(frameId, packet)
    }

    private fun writeFrame(frameId: Long, packet: ByteArray) {
        for (chunk in E2eeProtocol.chunks(frameId, packet)) {
            if (transport?.sendBinary(chunk) != true) { fail("channel_send_failed"); return }
        }
        val now = SystemClock.elapsedRealtime()
        if (lastFrameTimeMs == 0L) lastFrameTimeMs = now
        else frameCount++
        val elapsed = now - lastFrameTimeMs
        if (elapsed >= 1_000L) {
            val fps = frameCount * 1000.0 / elapsed
            android.util.Log.d("Streaming", "Enqueued FPS: ${"%.1f".format(fps)}, frameId: $frameId")
            lastFrameTimeMs = now
            frameCount = 0
        }
    }

    fun renewLease(message: JSONObject) {
        if (!valid() || message.optString("sessionId") != sessionId) return
        val seconds = message.optInt("leaseSeconds", 0)
        if (seconds != 15) { fail("invalid_lease"); return }
        leaseDeadline = SystemClock.elapsedRealtime() + seconds * 1000L
    }

    private fun heartbeat() {
        if (!valid()) return
        if (!send(JSONObject().put("type", "heartbeat").put("sessionId", sessionId))) { fail("signaling_lost"); return }
        main.postDelayed({ heartbeat() }, 5_000L)
    }

    private fun checkLease() {
        if (!valid()) return
        val remaining = leaseDeadline - SystemClock.elapsedRealtime()
        if (remaining <= 0) { fail("authorization_expired"); return }
        main.postDelayed({ checkLease() }, minOf(remaining, 1_000L))
    }

    fun close() {
        if (closed) return
        closed = true
        ready = false
        frames.close()
        main.removeCallbacksAndMessages(null)
        transport?.close()
        transport = null
        if (video) ProjectionConsent.close(sessionId)
        if (E2eeConsentController.pending?.sessionId == sessionId) E2eeConsentController.cancel()
    }

    private fun fail(reason: String) {
        if (closed) return
        ready = false
        // Let the client signal the local reason before tearing down DTLS.
        try { onClosed(reason) } finally { close() }
    }

    companion object {
        private fun parseIceServers(start: JSONObject): List<PeerConnection.IceServer> {
            val servers = start.getJSONArray("iceServers")
            require(servers.length() <= 16)
            return (0 until servers.length()).map { index ->
                val server = servers.getJSONObject(index)
                val urls = server.get("urls").let { value ->
                    if (value is String) listOf(value) else {
                        val array = server.getJSONArray("urls")
                        require(array.length() in 1..8)
                        (0 until array.length()).map { array.getString(it) }
                    }
                }
                require(urls.isNotEmpty() && urls.all { it.length <= 2048 && it.matches(Regex("(?:stun|stuns|turn|turns):[^\\s]+")) })
                val username = server.optString("username", "")
                val credential = server.optString("credential", "")
                require(username.length <= 512 && credential.length <= 2048)
                PeerConnection.IceServer.builder(urls).setUsername(username).setPassword(credential).createIceServer()
            }
        }
    }
}
