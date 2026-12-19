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

    // Keep the original fingerprint -> public key entries intact across upgrades.
    // Friendly names are local metadata and never participate in authentication.
    data class Browser(val fingerprint: String, val name: String)

    fun approve(publicKey: String, name: String = "") {
        val fingerprint = E2eeIdentityCrypto.fingerprint(E2eeIdentityCrypto.publicKey(publicKey).encoded)
        check(prefs.edit().putString(fingerprint, publicKey)
            .putString("name:$fingerprint", name.trim().take(40)).commit())
    }

    fun browsers(): List<Browser> {
        val entries = prefs.all
        return entries.keys.filter { FINGERPRINT.matches(it) }.sorted().map {
            Browser(it, entries["name:$it"] as? String ?: "")
        }
    }

    fun rename(fingerprint: String, name: String) {
        require(FINGERPRINT.matches(fingerprint) && prefs.contains(fingerprint))
        check(prefs.edit().putString("name:$fingerprint", name.trim().take(40)).commit())
    }

    fun revoke(fingerprint: String) {
        require(FINGERPRINT.matches(fingerprint))
        check(prefs.edit().remove(fingerprint).remove("name:$fingerprint").commit())
    }

    fun revokeAll() { check(prefs.edit().clear().commit()) }

    private companion object {
        val FINGERPRINT = Regex("[0-9a-f]{64}")
    }
}
