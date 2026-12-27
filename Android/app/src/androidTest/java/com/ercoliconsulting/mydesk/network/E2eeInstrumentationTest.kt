@file:Suppress("DEPRECATION")

package com.ercoliconsulting.mydesk.network

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.UiAutomation
import android.graphics.Rect
import android.os.Bundle
import android.test.InstrumentationTestCase
import android.test.InstrumentationTestRunner
import com.ercoliconsulting.mydesk.AgentController
import com.ercoliconsulting.mydesk.E2eeConsentController
import com.ercoliconsulting.mydesk.storage.DeviceConfig
import com.ercoliconsulting.mydesk.storage.DeviceConfigStore
import com.ercoliconsulting.mydesk.storage.E2eeIdentityStore
import com.ercoliconsulting.mydesk.storage.E2eeTrustStore
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/** Real Android Keystore and native DTLS/SCTP checks; the browser harness is opt-in via arguments. */
class E2eeInstrumentationTest : InstrumentationTestCase() {
    fun testReplacedConsentCannotApproveAStaleSession() {
        checkStaleConsent()
    }

    private fun checkStaleConsent() {
        instrumentation.runOnMainSync {
            var oldDecision: Boolean? = null
            var newDecision: Boolean? = null
            E2eeConsentController.request("ses_old", "a".repeat(64), "d".repeat(64)) { ok, _ -> oldDecision = ok }
            val oldId = E2eeConsentController.pending!!.id
            E2eeConsentController.request("ses_new", "b".repeat(64), "d".repeat(64)) { ok, name ->
                newDecision = ok
                assertEquals("Ufficio", name)
            }
            assertEquals(false, oldDecision)
            E2eeConsentController.respond(oldId, true)
            assertNull(newDecision)
            E2eeConsentController.respond(E2eeConsentController.pending!!.id, true, "Ufficio")
            assertEquals(true, newDecision)
            assertNull(E2eeConsentController.pending)
        }
    }

    fun testConsoleTrustIsScopedAndRevocableLocally() {
        val deviceId = "instrumentation-" + UUID.randomUUID()
        val identity = E2eeIdentityStore(deviceId)
        val trust = E2eeTrustStore(instrumentation.targetContext, deviceId)
        try {
            assertFalse(trust.isTrusted(identity.publicKey))
            trust.approve(identity.publicKey)
            assertTrue(E2eeTrustStore(instrumentation.targetContext, deviceId).isTrusted(identity.publicKey))
            assertFalse(E2eeTrustStore(instrumentation.targetContext, deviceId + "-other").isTrusted(identity.publicKey))
            trust.revokeAll()
            assertFalse(trust.isTrusted(identity.publicKey))
        } finally { trust.revokeAll(); identity.delete() }
    }

    fun testBrowsersSurviveUpgradeAndOnlySelectedApprovalIsRevoked() {
        val device = "instrumentation-" + UUID.randomUUID()
        val first = E2eeIdentityStore(device + "-a")
        val second = E2eeIdentityStore(device + "-b")
        val context = instrumentation.targetContext
        val trust = E2eeTrustStore(context, device)
        try {
            // Version 0.3.3 only stored the fingerprint and public key.
            context.getSharedPreferences("remotepocket_e2ee_trust_$device", 0).edit()
                .putString(first.fingerprint, first.publicKey).commit()
            assertEquals("", trust.browsers().single().name)
            trust.approve(second.publicKey, "  Ufficio  ")
            trust.rename(first.fingerprint, "Casa")
            val reopened = E2eeTrustStore(context, device)
            assertEquals(setOf("Casa", "Ufficio"), reopened.browsers().map { it.name }.toSet())
            assertTrue(reopened.isTrusted(first.publicKey) && reopened.isTrusted(second.publicKey))
            reopened.revoke(first.fingerprint)
            assertFalse(trust.isTrusted(first.publicKey))
            assertTrue(trust.isTrusted(second.publicKey))
            assertEquals("Ufficio", trust.browsers().single().name)
            trust.approve(first.publicKey)
            assertEquals("", trust.browsers().first { it.fingerprint == first.fingerprint }.name)
            trust.revokeAll()
            assertTrue(trust.browsers().isEmpty())
        } finally { trust.revokeAll(); first.delete(); second.delete() }
    }

    fun testAndroidKeystoreIdentitySignsBoundTranscript() {
        val deviceId = "instrumentation-" + UUID.randomUUID()
        val identity = E2eeIdentityStore(deviceId)
        try {
            val message = E2eeProtocol.transcript("offer", "dev_test", "ses_test", "a".repeat(64),
                "b".repeat(64), "c".repeat(64), "test SDP\r\n")
            val signature = identity.sign(message)
            val publicKey = E2eeIdentityCrypto.publicKey(identity.publicKey)
            assertEquals(91, publicKey.encoded.size)
            assertTrue(E2eeIdentityCrypto.verify(publicKey, message, signature))
            assertFalse(E2eeIdentityCrypto.verify(publicKey, message + byteArrayOf(0), signature))
            assertEquals(identity.fingerprint, E2eeIdentityCrypto.fingerprint(publicKey.encoded))
            val reloaded = E2eeIdentityStore(deviceId)
            assertEquals(identity.publicKey, reloaded.publicKey)
        } finally { identity.delete() }
    }

    fun testNativeDataChannelUsesDtlsAndDeliversBinaryAndText() {
        val textReceived = CountDownLatch(1)
        val binaryReceived = CountDownLatch(1)
        val error = AtomicReference<String?>(null)
        var answerer: WebRtcDataTransport? = null
        var offerer: PeerConnection? = null
        var factory: PeerConnectionFactory? = null
        var channel: DataChannel? = null
        var offerSent = false
        val context = instrumentation.targetContext
        instrumentation.runOnMainSync {
            answerer = WebRtcDataTransport(context, emptyList(), E2eeProtocol.NAME,
                onAnswer = { sdp -> offerer!!.setRemoteDescription(sdpObserver(error), SessionDescription(SessionDescription.Type.ANSWER, sdp)) },
                onOpen = { assertTrue(answerer!!.sendBinary(byteArrayOf(1, 2, 3, 4))) },
                onInput = { raw -> if (raw == "{\"probe\":true}") textReceived.countDown() },
                onFailure = { error.set(it); textReceived.countDown(); binaryReceived.countDown() },
            )
            factory = PeerConnectionFactory.builder().createPeerConnectionFactory()
            offerer = factory!!.createPeerConnection(PeerConnection.RTCConfiguration(emptyList()), object : PeerConnection.Observer {
                override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
                override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) = Unit
                override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
                override fun onIceCandidate(candidate: IceCandidate) = Unit
                override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
                override fun onAddStream(stream: MediaStream) = Unit
                override fun onRemoveStream(stream: MediaStream) = Unit
                override fun onDataChannel(channel: DataChannel) = Unit
                override fun onRenegotiationNeeded() = Unit
                override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
                    if (state == PeerConnection.IceGatheringState.COMPLETE) android.os.Handler(android.os.Looper.getMainLooper()).post {
                        if (!offerSent) {
                            offerSent = true
                            val sdp = offerer!!.localDescription.description
                            E2eeProtocol.validateSdp(sdp)
                            answerer!!.acceptOffer(sdp)
                        }
                    }
                }
            })
            channel = offerer!!.createDataChannel(E2eeProtocol.NAME, DataChannel.Init())
            channel!!.registerObserver(object : DataChannel.Observer {
                override fun onBufferedAmountChange(previousAmount: Long) = Unit
                override fun onStateChange() {
                    if (channel!!.state() == DataChannel.State.OPEN) {
                        channel!!.send(DataChannel.Buffer(ByteBuffer.wrap("{\"probe\":true}".toByteArray()), false))
                    }
                }
                override fun onMessage(buffer: DataChannel.Buffer) {
                    val bytes = ByteArray(buffer.data.remaining()); buffer.data.get(bytes)
                    if (buffer.binary && bytes.contentEquals(byteArrayOf(1, 2, 3, 4))) binaryReceived.countDown()
                }
            })
            offerer!!.createOffer(sdpObserver(error, onCreate = { description -> offerer!!.setLocalDescription(sdpObserver(error), description) }), MediaConstraints())
        }
        try {
            assertTrue("Text did not cross native DTLS/SCTP: ${error.get()}", textReceived.await(45, TimeUnit.SECONDS))
            assertTrue("Binary did not cross native DTLS/SCTP: ${error.get()}", binaryReceived.await(15, TimeUnit.SECONDS))
            assertNull(error.get())
        } finally {
            instrumentation.runOnMainSync {
                answerer?.close()
                channel?.unregisterObserver(); channel?.close(); channel?.dispose()
                offerer?.close(); offerer?.dispose(); factory?.dispose()
            }
        }
    }

    // A standalone uiautomator dump would disconnect the accessibility agent under test.
    // Report coordinates to the emulator driver without exposing screen contents.
    private fun reportVideoControls(vararg controls: String) {
        val ui = instrumentation.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
        ui.serviceInfo = ui.serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS }
        val app = instrumentation.targetContext.packageName
        val pending = controls.map { if (it.startsWith("android:")) it else "$app:id/$it" }.toMutableList()
        val deadline = android.os.SystemClock.elapsedRealtime() + 90_000
        val previous = mutableMapOf<String, Rect>()
        while (pending.isNotEmpty() && android.os.SystemClock.elapsedRealtime() < deadline) {
            Thread.sleep(250)
            val root = ui.rootInActiveWindow ?: continue
            for (id in pending.toList()) {
                val pkg = if (id.startsWith("android:")) "com.android.systemui" else app
                if (root.packageName?.toString() != pkg) continue
                val node = root.findAccessibilityNodeInfosByViewId(id).firstOrNull {
                    it.isVisibleToUser && it.isEnabled && it.isClickable
                } ?: continue
                val rect = Rect().also { node.getBoundsInScreen(it) }
                if (rect.height() < 60 || previous.put(id, rect) != rect) continue
                instrumentation.sendStatus(2, Bundle().apply {
                    putString("stream", "E2EE_BUTTON $id ${rect.centerX()} ${rect.centerY()}\n")
                })
                pending.remove(id)
            }
        }
    }

    /** Test-only setup for root's real browser/backend/emulator harness; no production bypass exists. */
    fun testBrowserInteropHarness() {
        val args = (instrumentation as InstrumentationTestRunner).arguments
        val token = args.getString("deviceToken") ?: return
        val deviceId = args.getString("deviceId") ?: error("deviceId missing")
        val backend = args.getString("backendUrl") ?: "http://10.0.2.2:8765"
        val browser = args.getString("browserPublicKey") ?: error("browserPublicKey missing")
        E2eeIdentityCrypto.publicKey(browser)
        val context = instrumentation.targetContext
        val active = CountDownLatch(1)
        val listener: (AgentController.State) -> Unit = { if (it == AgentController.State.ACTIVE) active.countDown() }
        instrumentation.runOnMainSync {
            AgentController.clear(context)
            DeviceConfigStore(context).apply {
                save(DeviceConfig(backend, deviceId, token, "E2EE emulator test"))
                setKeepConnected(true, online = true)
            }
            // Explicit test fixture approval, outside shipped app source sets.
            E2eeTrustStore(context, deviceId).approve(browser)
            AgentController.observe(listener)
            AgentController.refresh(context)
        }
        val identity = E2eeIdentityStore(deviceId)
        instrumentation.sendStatus(2, Bundle().apply {
            putString("devicePublicKey", identity.publicKey)
            putString("deviceFingerprint", identity.fingerprint)
            putString("stream", "E2EE_HARNESS_READY ${identity.fingerprint}\n")
        })
        try {
            if (args.getString("video") == "1") {
                reportVideoControls("mode_live", "projection_allow", "android:id/button1", "android:id/button2")
            }
            assertTrue("Real browser did not authenticate WebRTC within deadline", active.await(120, TimeUnit.SECONDS))
            instrumentation.sendStatus(2, Bundle().apply { putString("stream", "E2EE_HARNESS_ACTIVE\n") })
            if (args.getString("repeat") == "1") {
                reportVideoControls("projection_stop")
                reportVideoControls("projection_deny")
            }
            Thread.sleep(args.getString("holdSeconds", "20").toLong().coerceIn(1, 120) * 1000L)
        } finally {
            instrumentation.runOnMainSync { AgentController.remove(listener); AgentController.clear(context) }
        }
    }

    private fun sdpObserver(error: AtomicReference<String?>, onCreate: (SessionDescription) -> Unit = {}): SdpObserver = object : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) = onCreate(description)
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(message: String) { error.set(message) }
        override fun onSetFailure(message: String) { error.set(message) }
    }
}
