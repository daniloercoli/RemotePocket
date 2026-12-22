package com.ercoliconsulting.mydesk.network

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.*
import org.junit.Test

class E2eeProtocolTest {
    @Test fun transcriptIncludesExactUtf8HashContextAndFinalLf() {
        val id = "a".repeat(64)
        val nonce = "b".repeat(64)
        val offerHash = "c".repeat(64)
        val expected = "RP-E2EE-SDP-1\noffer\ndev_test\nses_test\n$id\n$nonce\n$offerHash\n" +
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n"
        assertArrayEquals(expected.toByteArray(), E2eeProtocol.transcript("offer", "dev_test", "ses_test", id, nonce, offerHash, "abc"))
        assertThrows(IllegalArgumentException::class.java) {
            E2eeProtocol.transcript("offer", "dev\nattacker", "ses_test", id, nonce, offerHash, "abc")
        }
        assertNotEquals(E2eeProtocol.hash("abc\n"), E2eeProtocol.hash("abc\r\n"))
    }

    @Test fun chunkWireReassemblesExactlyAndBoundsEachMessage() {
        val packet = ByteArray(150_000) { (it % 251).toByte() }
        val chunks = E2eeProtocol.chunks(0x80000001L, packet).toList()
        val rebuilt = java.io.ByteArrayOutputStream()
        var offset = 0
        for (chunk in chunks) {
            assertTrue(chunk.size <= 16_384)
            val buffer = ByteBuffer.wrap(chunk).order(ByteOrder.LITTLE_ENDIAN)
            val magic = ByteArray(4); buffer.get(magic)
            assertArrayEquals("RPF1".toByteArray(), magic)
            assertEquals(0x80000001L, buffer.int.toLong() and 0xffff_ffffL)
            assertEquals(packet.size, buffer.int)
            assertEquals(offset, buffer.int)
            val payload = ByteArray(buffer.remaining()); buffer.get(payload)
            rebuilt.write(payload)
            offset += payload.size
        }
        assertArrayEquals(packet, rebuilt.toByteArray())
        assertEquals(chunks.sumOf { it.size }.toLong(), E2eeProtocol.wireSize(packet.size))
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.chunks(0, packet) }
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.chunks(1, ByteArray(0)) }
    }

    @Test fun videoRequiresOneWayTrackBundledWithAuthenticatedControl() {
        val sdp = listOf("v=0", "a=group:BUNDLE 0 1", "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=mid:0", "a=recvonly", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "a=mid:1",
            "a=fingerprint:sha-256 " + List(32) { "12" }.joinToString(":"), "").joinToString("\r\n")
        val id = "a".repeat(64)
        val signed = E2eeProtocol.transcript("offer", "dev", "ses", id, id, id, sdp, video = true)
        assertTrue(signed.decodeToString().startsWith("RP-E2EE-SDP-2\noffer\n"))
        E2eeProtocol.validateSdp(sdp, video = true)
        E2eeProtocol.validateSdp(sdp.replace("recvonly", "sendonly"), video = true, offer = false)
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp) }
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp, true, false) }
        for (invalid in listOf(sdp.replace("recvonly", "sendrecv"), sdp.replace("BUNDLE 0 1", "BUNDLE 1"),
            sdp.replace("mid:0", "mid:1"), sdp.replace("video 9", "video 0"), sdp.replace("video", "audio"),
            sdp.replace("UDP/TLS/RTP/SAVPF", "RTP/AVP"), sdp + "a=fingerprint:sha-256 FF\r\n",
            sdp + "m=audio 9 UDP/TLS/RTP/SAVPF 96\r\n")) {
            assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(invalid, true) }
        }
    }

    @Test fun onlyBoundedDtlsDataDescriptionsAreAccepted() {
        val sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 " +
            List(32) { "AB" }.joinToString(":") + "\r\n"
        E2eeProtocol.validateSdp(sdp)
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp + "m=video 9 RTP/SAVPF 96\r\n") }
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp.replace("sha-256", "sha-1")) }
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp + "a=" + "x".repeat(32_768)) }
    }
}
