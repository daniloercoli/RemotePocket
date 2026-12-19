package com.ercoliconsulting.mydesk.network

/**
 * Session-local, main-thread only. A packet already in SCTP cannot be replaced.
 * Keep only the most recent complete capture until the browser has received it.
 */
internal class ScreenFrameQueue(
    private val canStart: (Int) -> Boolean,
    private val write: (Long, ByteArray) -> Unit,
) {
    private class Frame(val id: Long, val packet: ByteArray, val wireBytes: Int)

    private var pending: Frame? = null
    private var lastSent = 0L
    private var awaitingReceipt = false
    private var closed = false

    fun offer(id: Long, packet: ByteArray) {
        if (closed || id <= (pending?.id ?: lastSent) || id > 0xffff_ffffL) return
        pending = null
        if (packet.size !in 1..E2eeProtocol.MAX_PACKET_BYTES) return
        val wireBytes = E2eeProtocol.wireSize(packet.size)
        if (wireBytes > E2eeProtocol.BUFFER_BYTES) return
        pending = Frame(id, packet, wireBytes.toInt())
        flush()
    }

    fun acknowledge(id: Long) {
        if (closed) return
        require(awaitingReceipt && id == lastSent)
        awaitingReceipt = false
        flush()
    }

    private fun flush() {
        val frame = pending ?: return
        if (awaitingReceipt || !canStart(frame.wireBytes)) return
        pending = null
        awaitingReceipt = true
        lastSent = frame.id
        write(frame.id, frame.packet)
    }

    fun close() {
        closed = true
        pending = null
    }
}
