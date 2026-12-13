package com.ercoliconsulting.mydesk.network

import android.os.SystemClock
import java.io.File
import java.io.IOException
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import org.webrtc.PeerConnection

internal val iceDebugLog = IceDebugLog({ SystemClock.elapsedRealtime() }, Executors.newSingleThreadExecutor())

/** Opt-in, process-local recording. The writer must serialize all file operations. */
internal class IceDebugLog(private val now: () -> Long, private val writer: Executor) {
    companion object {
        const val FILE_NAME = "remotepocket-ice.log"
        const val DURATION_MS = 15 * 60_000L
        const val MAX_BYTES = 128 * 1024
    }

    enum class Status { OFF, RECORDING, EXPIRED, FULL, ERROR, DELETING, DELETED }
    private var state = Status.OFF
    private var started = 0L
    private var used = 0
    private var generation = 0
    private var peerCount = 0
    private var target: File? = null

    @Synchronized fun status(): Status {
        if (state == Status.RECORDING && now() - started >= DURATION_MS) state = Status.EXPIRED
        return state
    }

    @Synchronized fun start(directory: File?) {
        generation++
        if (directory == null) { state = Status.ERROR; return }
        target = File(directory, FILE_NAME)
        started = now()
        used = 0
        peerCount = 0
        state = Status.RECORDING
        write("start", reset = true)
    }

    @Synchronized fun stop() {
        if (status() != Status.RECORDING) return
        write("stop")
        if (state == Status.RECORDING) state = Status.OFF
    }

    @Synchronized fun delete(directory: File?) {
        val current = ++generation
        state = Status.DELETING
        if (directory == null) { state = Status.ERROR; return }
        val file = File(directory, FILE_NAME)
        writer.execute {
            val deleted = runCatching { file.delete() || !file.exists() }.getOrDefault(false)
            synchronized(this) {
                if (current == generation) state = if (deleted) Status.DELETED else Status.ERROR
            }
        }
    }

    @Synchronized fun peer(relayOnly: Boolean): Peer? {
        if (status() != Status.RECORDING) return null
        val number = ++peerCount
        val current = generation
        write("peer=$number begin relayOnly=$relayOnly")
        return Peer { event -> synchronized(this) {
            if (generation == current && status() == Status.RECORDING) write("peer=$number $event")
        } }
    }

    // Reserve space before queuing I/O. Never perform file operations on a WebRTC callback thread.
    private fun write(event: String, reset: Boolean = false) {
        val file = target ?: return
        val current = generation
        val bytes = ("+" + (now() - started) + "ms " + event + "\n").toByteArray()
        if (used + bytes.size > MAX_BYTES) { state = Status.FULL; return }
        used += bytes.size
        writer.execute {
            try {
                if (reset) file.writeBytes(bytes) else file.appendBytes(bytes)
            } catch (_: IOException) {
                failed(current)
            } catch (_: SecurityException) {
                failed(current)
            }
        }
    }

    @Synchronized private fun failed(current: Int) {
        if (generation == current) state = Status.ERROR
    }

    /** Only allowlisted types, enum names, counts and numeric error codes reach the writer. */
    class Peer(private val record: (String) -> Unit) {
        private fun source(url: String?): String = when (url?.substringBefore(':')) {
            "stun", "stuns" -> "stun"
            "turns" -> "turn-tls"
            "turn" -> if (url.contains("transport=tcp")) "turn-tcp" else "turn-udp"
            else -> "unknown"
        }

        fun candidate(sdp: String, url: String?) = record("candidate=${iceCandidateKind(sdp)} source=${source(url)}")
        fun removed(count: Int) = record("removed=$count")
        fun error(url: String?, code: Int) = record("error=${source(url)} code=$code")
        fun selected(local: String, remote: String) = record("selected=${iceCandidateKind(local)}/${iceCandidateKind(remote)}")
        fun gathering(state: PeerConnection.IceGatheringState) = record("gathering=${state.name}")
        fun ice(state: PeerConnection.IceConnectionState) = record("ice=${state.name}")
        fun connection(state: PeerConnection.PeerConnectionState) = record("connection=${state.name}")
        fun snapshot(sdp: String, closing: Boolean = false) {
            val counts = sdp.lineSequence().filter { it.startsWith("a=candidate:") }
                .groupingBy(::iceCandidateKind).eachCount()
            val summary = counts.entries.joinToString(" ") { "${it.key}=${it.value}" }
            record((if (closing) "close " else "answer ") + summary.ifEmpty { "empty" })
        }
    }
}
