@file:Suppress("DEPRECATION")

package com.ercoliconsulting.mydesk

import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Intent
import android.test.InstrumentationTestCase
import android.view.View
import android.widget.TextView

class DeviceFingerprintTest : InstrumentationTestCase() {
    fun testCopyUsesOnlyCurrentPhoneHashAndDisablesOnError() {
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val activity = instrumentation.startActivitySync(intent)
        try {
            instrumentation.waitForIdleSync()
            instrumentation.runOnMainSync {
                val dashboard = activity.findViewById<View>(R.id.dashboard)
                val copy = dashboard.findViewById<View>(R.id.copy_fingerprint)
                val identity = dashboard.findViewById<TextView>(R.id.identity)
                val clipboard = checkNotNull(activity.getSystemService(ClipboardManager::class.java))

                for (hash in listOf("0123456789abcdef".repeat(4), "fedcba9876543210".repeat(4))) {
                    dashboard.showDeviceFingerprint(hash)
                    assertEquals(View.VISIBLE, copy.visibility)
                    assertEquals(hash.chunked(4).joinToString(" "), identity.text.toString())
                    assertTrue(copy.performClick())
                    val clip = checkNotNull(clipboard.primaryClip)
                    assertEquals(1, clip.itemCount)
                    assertTrue(clip.description.hasMimeType(ClipDescription.MIMETYPE_TEXT_PLAIN))
                    assertEquals(hash, clip.getItemAt(0).text.toString())
                    dashboard.showDeviceFingerprint(null)
                    assertEquals(View.GONE, copy.visibility)
                    assertFalse(copy.hasOnClickListeners())
                }
            }
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
