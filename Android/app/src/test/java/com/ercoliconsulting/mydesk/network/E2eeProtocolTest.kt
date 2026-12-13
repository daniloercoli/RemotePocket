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

    @Test fun onlyBoundedDtlsDataDescriptionsAreAccepted() {
        val sdp = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 " +
            List(32) { "AB" }.joinToString(":") + "\r\n"
        E2eeProtocol.validateSdp(sdp)
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp + "m=video 9 RTP/SAVPF 96\r\n") }
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp.replace("sha-256", "sha-1")) }
        assertThrows(IllegalArgumentException::class.java) { E2eeProtocol.validateSdp(sdp + "a=" + "x".repeat(32_768)) }
    }
}
