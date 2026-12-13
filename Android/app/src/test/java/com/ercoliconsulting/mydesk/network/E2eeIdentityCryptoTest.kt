package com.ercoliconsulting.mydesk.network

import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import org.junit.Assert.*
import org.junit.Test

class E2eeIdentityCryptoTest {
    private fun keyPair() = KeyPairGenerator.getInstance("EC").apply {
        initialize(ECGenParameterSpec("secp256r1"))
    }.generateKeyPair()

    @Test fun javaSignaturesInteroperateWithP1363WireAndRejectAlterations() {
        val pair = keyPair()
        val message = "offer-bound-to-session-and-sdp".toByteArray()
        repeat(30) {
            val der = Signature.getInstance("SHA256withECDSA").run {
                initSign(pair.private); update(message); sign()
            }
            val raw = E2eeIdentityCrypto.derToRaw(der)
            assertEquals(64, raw.size)
            assertArrayEquals(der, E2eeIdentityCrypto.rawToDer(raw))
            val encoded = E2eeIdentityCrypto.encode(raw)
            assertTrue(Signature.getInstance("SHA256withECDSAinP1363Format").run {
                initVerify(pair.public); update(message); verify(raw)
            })
            assertTrue(E2eeIdentityCrypto.verify(pair.public, message, encoded))
            assertFalse(E2eeIdentityCrypto.verify(pair.public, message + byteArrayOf(0), encoded))
            assertFalse(E2eeIdentityCrypto.verify(keyPair().public, message, encoded))
        }
        val independent = Signature.getInstance("SHA256withECDSAinP1363Format").run {
            initSign(pair.private); update(message); sign()
        }
        assertTrue(E2eeIdentityCrypto.verify(pair.public, message, E2eeIdentityCrypto.encode(independent)))
    }

    @Test fun wireEncodingIsCanonicalAndFingerprintIsSha256OfSpki() {
        val key = keyPair().public
        val encoded = E2eeIdentityCrypto.encode(key.encoded)
        assertArrayEquals(key.encoded, E2eeIdentityCrypto.publicKey(encoded).encoded)
        assertEquals(64, E2eeIdentityCrypto.fingerprint(key.encoded).length)
        assertThrows(IllegalArgumentException::class.java) { E2eeIdentityCrypto.decode(encoded + "=", 256) }
        assertThrows(IllegalArgumentException::class.java) { E2eeIdentityCrypto.decode("+bad", 256) }
        assertThrows(IllegalArgumentException::class.java) { E2eeIdentityCrypto.decode(encoded, 4) }
    }

    @Test fun invalidDerAndZeroScalarsAreRejected() {
        val invalid = listOf(
            byteArrayOf(),
            byteArrayOf(0x30, 6, 2, 1, 0, 2, 1, 1),
            byteArrayOf(0x30, 6, 2, 1, -1, 2, 1, 1),
            byteArrayOf(0x30, 7, 2, 2, 0, 1, 2, 1, 1),
            byteArrayOf(0x30, 6, 2, 1, 1, 2, 1, 1, 0),
        )
        for (der in invalid) assertThrows(IllegalArgumentException::class.java) { E2eeIdentityCrypto.derToRaw(der) }
        assertThrows(IllegalArgumentException::class.java) { E2eeIdentityCrypto.rawToDer(ByteArray(64)) }
        assertFalse(E2eeIdentityCrypto.verify(keyPair().public, byteArrayOf(1), "AA"))
    }
}
