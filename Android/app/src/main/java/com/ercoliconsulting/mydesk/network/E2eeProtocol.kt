package com.ercoliconsulting.mydesk.network

import java.nio.ByteBuffer
import java.nio.ByteOrder

internal object E2eeProtocol {
    const val NAME = "rp-e2ee-v1"
    const val VIDEO = "rp-e2ee-v2"
    const val MAX_SDP_BYTES = 32_768
    const val MAX_PACKET_BYTES = 8 * 1024 * 1024
    const val CHUNK_BYTES = 16_384
    const val CHUNK_HEADER_BYTES = 16
    const val BUFFER_BYTES = 2L * 1024 * 1024
    val HEX = Regex("[a-f0-9]{64}")

    fun hash(value: String): String = E2eeIdentityCrypto.fingerprint(value.toByteArray(Charsets.UTF_8))

    fun transcript(kind: String, deviceId: String, sessionId: String, browserKeyId: String,
                   nonce: String, offerHash: String, sdp: String, video: Boolean = false): ByteArray {
        require(kind == "offer" || kind == "answer")
        for (id in listOf(deviceId, sessionId)) require(id.isNotEmpty() && id.length <= 80 && id.all { it.code in 33..126 })
        require(HEX.matches(browserKeyId) && HEX.matches(nonce) && HEX.matches(offerHash))
        val version = if (video) 2 else 1
        return "RP-E2EE-SDP-$version\n$kind\n$deviceId\n$sessionId\n$browserKeyId\n$nonce\n$offerHash\n${hash(sdp)}\n"
            .toByteArray(Charsets.UTF_8)
    }

    fun validateSdp(sdp: String, video: Boolean = false, offer: Boolean = true) {
        require(sdp.toByteArray(Charsets.UTF_8).size in 1..MAX_SDP_BYTES)
        require(!sdp.contains('\u0000'))
        val lines = sdp.split(Regex("\r?\n"))
        val media = lines.filter { it.startsWith("m=") }
        require(media.size == (if (video) 2 else 1))
        val data = requireNotNull(media.singleOrNull { it.startsWith("m=application ") })
        require(data.contains("UDP/DTLS/SCTP webrtc-datachannel"))
        if (video) {
            val track = requireNotNull(media.singleOrNull { it.startsWith("m=video ") })
            require(track.matches(Regex("m=video [1-9][0-9]* UDP/TLS/RTP/SAVPF [0-9 ]+")))
            require(data.matches(Regex("m=application [1-9][0-9]* UDP/DTLS/SCTP webrtc-datachannel")))
            val directions = setOf("a=sendrecv", "a=recvonly", "a=sendonly", "a=inactive")
            val section = lines.dropWhile { it != track }.drop(1).takeWhile { !it.startsWith("m=") }
            val required = if (offer) "a=recvonly" else "a=sendonly"
            require(section.filter { it in directions } == listOf(required))
            require(lines.count { it in directions } == 1)
            val mids = lines.filter { it.startsWith("a=mid:") }.map { it.substringAfter(':') }
            require(mids.size == 2 && mids.distinct().size == 2 && mids.all { it.isNotBlank() })
            require(lines.singleOrNull { it.startsWith("a=group:BUNDLE ") } == "a=group:BUNDLE " + mids.joinToString(" "))
        }
        val fingerprints = lines.filter { it.startsWith("a=fingerprint:") }
        require(fingerprints.isNotEmpty() && fingerprints.distinct().size == 1)
        require(fingerprints.first().matches(Regex("a=fingerprint:sha-256 (?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}")))
    }

    fun wireSize(packetBytes: Int): Long {
        require(packetBytes in 1..MAX_PACKET_BYTES)
        val count = (packetBytes + CHUNK_BYTES - CHUNK_HEADER_BYTES - 1) / (CHUNK_BYTES - CHUNK_HEADER_BYTES)
        return packetBytes.toLong() + count.toLong() * CHUNK_HEADER_BYTES
    }

    fun chunks(frameId: Long, packet: ByteArray): Sequence<ByteArray> {
        require(frameId in 1..0xffff_ffffL && packet.size in 1..MAX_PACKET_BYTES)
        return sequence {
            var offset = 0
            while (offset < packet.size) {
                val count = minOf(CHUNK_BYTES - CHUNK_HEADER_BYTES, packet.size - offset)
                val chunk = ByteBuffer.allocate(CHUNK_HEADER_BYTES + count).order(ByteOrder.LITTLE_ENDIAN)
                    .put(byteArrayOf('R'.code.toByte(), 'P'.code.toByte(), 'F'.code.toByte(), '1'.code.toByte()))
                    .putInt(frameId.toInt()).putInt(packet.size).putInt(offset)
                    .put(packet, offset, count).array()
                yield(chunk)
                offset += count
            }
        }
    }
}
