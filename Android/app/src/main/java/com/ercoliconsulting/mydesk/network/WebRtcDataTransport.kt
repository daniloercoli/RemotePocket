package com.ercoliconsulting.mydesk.network

import android.content.Context
import android.content.Intent
import com.ercoliconsulting.mydesk.projection.ProjectionService
import com.ercoliconsulting.mydesk.projection.ScreenVideo
import com.ercoliconsulting.mydesk.projection.VideoQuality
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.webrtc.CandidatePairChangeEvent
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.IceCandidateErrorEvent
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/** Native WebRTC owns ICE, DTLS and SCTP. No screen or input passes through signaling. */
internal class WebRtcDataTransport(
    context: Context,
    iceServers: List<PeerConnection.IceServer>,
    private val label: String,
    private val onAnswer: (String) -> Unit,
    private val onOpen: () -> Unit,
    private val onInput: (String) -> Unit,
    private val onFailure: (String) -> Unit,
    relayOnly: Boolean = false,
) {
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var closed = false
    private val failureQueued = AtomicBoolean(false)
    private val trace = iceDebugLog.peer(relayOnly)
    private val answerWindow = IceAnswerWindow(iceServers.flatMap { it.urls }, relayOnly)
    private val recheckAnswer = Runnable { publishAnswer() }
    private val queuedInputMessages = AtomicInteger(0)
    private val queuedInputBytes = AtomicInteger(0)
    private var answerPublished = false
    private var opened = false
    private var channel: DataChannel? = null
    private val factory: PeerConnectionFactory
    private val peer: PeerConnection
    private val screen: ScreenVideo?

    init {
        initialize(context)
        screen = if (label == E2eeProtocol.VIDEO) ScreenVideo(context.applicationContext, ::fail) else null
        factory = try {
            PeerConnectionFactory.builder().apply {
                screen?.let { setVideoEncoderFactory(it.encoderFactory()) }
            }.createPeerConnectionFactory()
        } catch (error: Exception) {
            screen?.dispose()
            throw error
        }
        val configuration = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
            if (relayOnly) iceTransportsType = PeerConnection.IceTransportsType.RELAY
        }
        peer = factory.createPeerConnection(configuration, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
            override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
            override fun onIceCandidate(candidate: IceCandidate) {
                trace?.candidate(candidate.sdp, candidate.serverUrl)
                main.post { publishAnswer() }
            }
            override fun onIceCandidateError(event: IceCandidateErrorEvent) {
                trace?.error(event.url, event.errorCode)
            }
            override fun onSelectedCandidatePairChanged(event: CandidatePairChangeEvent) {
                trace?.selected(event.local.sdp, event.remote.sdp)
            }
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {
                trace?.removed(candidates.size)
                main.post(recheckAnswer)
            }
            override fun onAddStream(stream: MediaStream) { fail("unexpected_media") }
            override fun onRemoveStream(stream: MediaStream) = Unit
            override fun onRenegotiationNeeded() = Unit
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
                trace?.ice(state)
                if (state == PeerConnection.IceConnectionState.FAILED || state == PeerConnection.IceConnectionState.DISCONNECTED ||
                    state == PeerConnection.IceConnectionState.CLOSED) fail("peer_disconnected")
            }
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                trace?.connection(state)
                if (state == PeerConnection.PeerConnectionState.FAILED || state == PeerConnection.PeerConnectionState.DISCONNECTED ||
                    state == PeerConnection.PeerConnectionState.CLOSED) fail("peer_disconnected")
            }
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
                trace?.gathering(state)
                if (state == PeerConnection.IceGatheringState.COMPLETE) main.post { publishAnswer() }
            }
            override fun onDataChannel(value: DataChannel) {
                main.post {
                    if (closed) { value.close(); value.dispose(); return@post }
                    if (channel != null || value.label() != label) {
                        value.close(); value.dispose(); fail("unexpected_channel"); return@post
                    }
                    channel = value
                    value.registerObserver(object : DataChannel.Observer {
                        override fun onBufferedAmountChange(previousAmount: Long) = Unit
                        override fun onStateChange() { main.post { channelState() } }
                        override fun onMessage(buffer: DataChannel.Buffer) {
                            if (closed || failureQueued.get()) return
                            // Copy while native storage is valid; reject binary/control payloads from the browser.
                            if (buffer.binary || buffer.data.remaining() > MAX_INPUT_BYTES) { fail("invalid_input"); return }
                            val size = buffer.data.remaining()
                            val messages = queuedInputMessages.incrementAndGet()
                            val queuedBytes = queuedInputBytes.addAndGet(size)
                            if (messages > 32 || queuedBytes > 256 * 1024) {
                                queuedInputMessages.decrementAndGet(); queuedInputBytes.addAndGet(-size)
                                fail("input_backpressure"); return
                            }
                            val bytes = ByteArray(size)
                            buffer.data.get(bytes)
                            main.post {
                                try {
                                    if (!closed && !failureQueued.get() && opened) {
                                        val decoder = Charsets.UTF_8.newDecoder()
                                        try { onInput(decoder.decode(ByteBuffer.wrap(bytes)).toString()) }
                                        catch (_: Exception) { fail("invalid_input") }
                                    }
                                } finally { queuedInputMessages.decrementAndGet(); queuedInputBytes.addAndGet(-size) }
                            }
                        }
                    })
                    channelState()
                }
            }
        }) ?: run { factory.dispose(); screen?.dispose(); error("Unable to create WebRTC peer") }
        main.postDelayed({ if (!closed && !opened) fail("peer_timeout") }, 60_000L)
    }

    fun startProjection(service: ProjectionService, permission: Intent, quality: VideoQuality) {
        check(opened && !closed && !failureQueued.get())
        checkNotNull(screen).start(service, permission, quality)
    }

    fun displaySize() = checkNotNull(screen).displaySize()

    fun acceptOffer(sdp: String) {
        check(!closed)
        peer.setRemoteDescription(observer(onSet = {
            try { screen?.attach(factory, peer) }
            catch (_: Exception) { fail("projection_failed"); return@observer }
            peer.createAnswer(observer(onCreate = { description ->
                peer.setLocalDescription(observer(onSet = { publishAnswer() }), description)
            }), MediaConstraints())
        }), SessionDescription(SessionDescription.Type.OFFER, sdp))
    }

    private fun observer(onCreate: (SessionDescription) -> Unit = {}, onSet: () -> Unit = {}): SdpObserver = object : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) { main.post { if (!closed) onCreate(description) } }
        override fun onSetSuccess() { main.post { if (!closed) onSet() } }
        override fun onCreateFailure(error: String) { fail("sdp_failure") }
        override fun onSetFailure(error: String) { fail("sdp_failure") }
    }

    private fun publishAnswer() {
        main.removeCallbacks(recheckAnswer)
        if (closed || failureQueued.get() || answerPublished ||
            peer.iceGatheringState() != PeerConnection.IceGatheringState.COMPLETE) return
        val description = peer.localDescription ?: return
        if (description.type != SessionDescription.Type.ANSWER) return
        val delay = answerWindow.delayMs(description.description, SystemClock.elapsedRealtime()) ?: return
        if (delay > 0) {
            main.postDelayed(recheckAnswer, delay)
            return
        }
        answerPublished = true
        trace?.snapshot(description.description)
        onAnswer(description.description)
        channelState()
    }

    private fun channelState() {
        if (closed) return
        when (channel?.state()) {
            DataChannel.State.OPEN -> if (!opened && answerPublished) { opened = true; onOpen() }
            DataChannel.State.CLOSING, DataChannel.State.CLOSED -> fail("peer_closed")
            else -> Unit
        }
    }

    fun canStartFrame(bytes: Int): Boolean = !closed && !failureQueued.get() && opened &&
        bytes in 1..E2eeProtocol.BUFFER_BYTES && channel?.state() == DataChannel.State.OPEN &&
        channel?.bufferedAmount() == 0L

    fun sendBinary(bytes: ByteArray): Boolean = !closed && !failureQueued.get() && opened && channel?.state() == DataChannel.State.OPEN &&
        channel?.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), true)) == true

    private fun fail(reason: String) {
        if (!failureQueued.compareAndSet(false, true)) return
        main.post { if (!closed) { close(); onFailure(reason) } }
    }

    fun close() {
        if (closed) return
        closed = true
        opened = false
        screen?.stop()
        main.removeCallbacksAndMessages(null)
        channel?.run { unregisterObserver(); close(); dispose() }
        channel = null
        trace?.snapshot(peer.localDescription?.description.orEmpty(), closing = true)
        peer.close()
        peer.dispose()
        screen?.dispose()
        factory.dispose()
    }

    companion object {
        const val MAX_INPUT_BYTES = 65_536
        private var initialized = false
        @Synchronized private fun initialize(context: Context) {
            if (initialized) return
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                .setEnableInternalTracer(false).createInitializationOptions())
            initialized = true
        }
    }
}
