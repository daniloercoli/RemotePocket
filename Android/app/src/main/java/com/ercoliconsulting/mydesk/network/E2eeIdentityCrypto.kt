package com.ercoliconsulting.mydesk.network

import java.math.BigInteger
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.PublicKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

/** Wire primitives for endpoint identity signatures; session encryption belongs to WebRTC. */
internal object E2eeIdentityCrypto {
    fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun decode(value: String, maximum: Int): ByteArray {
        require(value.isNotEmpty() && value.length <= (maximum * 4 + 2) / 3)
        require(value.matches(Regex("[A-Za-z0-9_-]+")))
        return Base64.getUrlDecoder().decode(value).also {
            require(it.size <= maximum && encode(it) == value)
        }
    }

    fun fingerprint(spki: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(spki).joinToString("") { "%02x".format(it.toInt() and 255) }

    fun publicKey(encoded: String): ECPublicKey {
        val bytes = decode(encoded, 256)
        require(bytes.size == 91)
        val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(bytes)) as ECPublicKey
        require(key.params.curve.field.fieldSize == 256)
        // Field size alone would also accept other 256-bit curves.
        val expected = java.security.AlgorithmParameters.getInstance("EC").apply {
            init(java.security.spec.ECGenParameterSpec("secp256r1"))
        }.getParameterSpec(java.security.spec.ECParameterSpec::class.java)
        require(key.params.order == expected.order && key.params.generator == expected.generator &&
            key.params.curve == expected.curve && key.params.cofactor == expected.cofactor)
        require(key.encoded.contentEquals(bytes))
        return key
    }

    fun verify(key: PublicKey, message: ByteArray, signature: String): Boolean = try {
        val raw = decode(signature, 64)
        require(raw.size == 64)
        Signature.getInstance("SHA256withECDSA").run {
            initVerify(key)
            update(message)
            verify(rawToDer(raw))
        }
    } catch (_: Exception) { false }

    fun derToRaw(der: ByteArray): ByteArray {
        require(der.size in 8..72 && der[0] == 0x30.toByte() && (der[1].toInt() and 255) == der.size - 2)
        var offset = 2
        fun integer(): ByteArray {
            require(offset + 2 <= der.size && der[offset++] == 2.toByte())
            val length = der[offset++].toInt() and 255
            require(length in 1..33 && offset + length <= der.size)
            val value = der.copyOfRange(offset, offset + length)
            offset += length
            require(value[0].toInt() >= 0)
            require(length == 1 || value[0] != 0.toByte() || value[1].toInt() < 0)
            val magnitude = if (length == 33) {
                require(value[0] == 0.toByte())
                value.copyOfRange(1, value.size)
            } else value
            require(BigInteger(1, magnitude).signum() > 0)
            return ByteArray(32 - magnitude.size) + magnitude
        }
        val raw = integer() + integer()
        require(offset == der.size)
        return raw
    }

    fun rawToDer(raw: ByteArray): ByteArray {
        require(raw.size == 64)
        fun integer(value: ByteArray): ByteArray {
            require(BigInteger(1, value).signum() > 0)
            val first = value.indexOfFirst { it != 0.toByte() }
            var magnitude = value.copyOfRange(first, value.size)
            if (magnitude[0].toInt() < 0) magnitude = byteArrayOf(0) + magnitude
            return byteArrayOf(2, magnitude.size.toByte()) + magnitude
        }
        val body = integer(raw.copyOfRange(0, 32)) + integer(raw.copyOfRange(32, 64))
        return byteArrayOf(0x30, body.size.toByte()) + body
    }
}
