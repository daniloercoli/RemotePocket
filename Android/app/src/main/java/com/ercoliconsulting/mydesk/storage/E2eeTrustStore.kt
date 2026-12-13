package com.ercoliconsulting.mydesk.storage

import android.content.Context
import com.ercoliconsulting.mydesk.network.E2eeIdentityCrypto

/** Only explicit on-device approval can add a browser identity to this local allowlist. */
internal class E2eeTrustStore(context: Context, deviceId: String) {
    private val prefs = context.getSharedPreferences("remotepocket_e2ee_trust_$deviceId", Context.MODE_PRIVATE)

    fun isTrusted(publicKey: String): Boolean {
        val fingerprint = E2eeIdentityCrypto.fingerprint(E2eeIdentityCrypto.publicKey(publicKey).encoded)
        return prefs.getString(fingerprint, null) == publicKey
    }

    fun approve(publicKey: String) {
        val fingerprint = E2eeIdentityCrypto.fingerprint(E2eeIdentityCrypto.publicKey(publicKey).encoded)
        check(prefs.edit().putString(fingerprint, publicKey).commit())
    }

    fun fingerprints(): List<String> = prefs.all.keys.sorted()
    fun revokeAll() { check(prefs.edit().clear().commit()) }
}
