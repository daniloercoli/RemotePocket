package com.ercoliconsulting.mydesk

import android.content.ClipData
import android.content.ClipboardManager
import android.os.Build
import android.view.View
import android.widget.TextView
import android.widget.Toast

internal fun View.showDeviceFingerprint(fingerprint: String?) {
    val identity = findViewById<TextView>(R.id.identity)
    val copy = findViewById<View>(R.id.copy_fingerprint)
    if (fingerprint == null) {
        identity.setText(R.string.e2ee_identity_unavailable)
        copy.setOnClickListener(null)
        copy.visibility = View.GONE
        findViewById<View>(R.id.browser_guide).visibility = View.GONE
        return
    }

    identity.text = fingerprint.chunked(4).joinToString(" ")
    findViewById<View>(R.id.browser_guide).visibility = View.VISIBLE
    copy.visibility = View.VISIBLE
    copy.setOnClickListener {
        // Keep the grouping for visual comparison only. Paste just the phone's hash.
        val clip = ClipData.newPlainText(context.getString(R.string.e2ee_device_fingerprint), fingerprint)
        try {
            val clipboard = checkNotNull(context.getSystemService(ClipboardManager::class.java))
            clipboard.setPrimaryClip(clip)
        } catch (_: RuntimeException) {
            Toast.makeText(context, R.string.fingerprint_copy_failed, Toast.LENGTH_LONG).show()
            return@setOnClickListener
        }
        // Android 13 and later show their own clipboard confirmation.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            Toast.makeText(context, R.string.fingerprint_copied, Toast.LENGTH_SHORT).show()
        }
    }
}
