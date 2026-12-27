@file:Suppress("DEPRECATION")

package com.ercoliconsulting.mydesk

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.test.InstrumentationTestCase
import android.view.View
import android.widget.TextView
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class SupportDialogTest : InstrumentationTestCase() {
    private lateinit var activity: Activity

    override fun setUp() {
        super.setUp()
        val intent = Intent(instrumentation.targetContext, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity = instrumentation.startActivitySync(intent)
    }

    override fun tearDown() {
        instrumentation.runOnMainSync { activity.finish() }
        super.tearDown()
    }

    fun testAccessibilityDialogOnlyOpensTheChosenSettings() {
        val intents = mutableListOf<Intent>()
        instrumentation.runOnMainSync {
            fun choose(id: Int) {
                val dialog = SupportDialog.accessibility(activity) { intents.add(it) }
                dialog.show()
                assertTrue(dialog.findViewById<TextView>(R.id.accessibility_guide).text
                    .contains(activity.getString(R.string.accessibility_service_name)))
                assertEquals(Build.VERSION.SDK_INT >= 33, dialog.findViewById<View>(R.id.restricted_settings).isShown)
                dialog.findViewById<View>(id).performClick()
                assertFalse(dialog.isShowing)
            }
            choose(R.id.decline)
            choose(R.id.confirm)
            if (Build.VERSION.SDK_INT >= 33) choose(R.id.app_info)
        }
        instrumentation.waitForIdleSync()
        assertEquals(if (Build.VERSION.SDK_INT >= 33) 2 else 1, intents.size)
        assertEquals(Settings.ACTION_ACCESSIBILITY_SETTINGS, intents.first().action)
        if (Build.VERSION.SDK_INT >= 33) {
            assertEquals(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, intents.last().action)
            assertEquals("package:${activity.packageName}", intents.last().dataString)
        }
    }

    fun testConnectionRequiresExplicitChoice() {
        val decisions = mutableListOf<Boolean>()
        val address = "https://assistenza.example.org/ufficio"
        instrumentation.runOnMainSync {
            val dialog = SupportDialog.connection(activity, address) { decisions.add(it) }
            dialog.show()
            assertEquals(address, dialog.findViewById<TextView>(R.id.connection_address).text.toString())
            dialog.dismiss() // Lifecycle dismissal must not count as a user response.
            assertTrue(decisions.isEmpty())
            dialog.show()
            dialog.findViewById<View>(R.id.decline).performClick()
        }
        instrumentation.waitForIdleSync()
        assertEquals(listOf(false), decisions)
        instrumentation.runOnMainSync {
            val dialog = SupportDialog.connection(activity, address) { decisions.add(it) }
            dialog.show()
            dialog.findViewById<View>(R.id.confirm).performClick()
            assertFalse(dialog.isShowing)
        }
        assertEquals(listOf(false, true), decisions)
    }

    fun testPersistentConnectionExplainsRestartInsteadOfTemporaryDeadlines() {
        instrumentation.runOnMainSync {
            val dialog = SupportDialog.connection(activity, "https://example.org", persistent = true) {}
            dialog.show()
            assertEquals(activity.getString(R.string.connect_persistent_message),
                dialog.findViewById<TextView>(R.id.connection_message).text.toString())
            dialog.dismiss()
        }
    }

    fun testFingerprintsAreCompleteAndDistinct() {
        val browser = "fedcba9876543210".repeat(4)
        val phone = "0123456789abcdef".repeat(4)
        val request = E2eeConsentController.Request("request", "session", browser, phone)
        var accepted: Boolean? = null
        instrumentation.runOnMainSync {
            val dialog = SupportDialog.consent(activity, request) { ok, _ -> accepted = ok }
            dialog.show()
            for ((id, hash) in listOf(R.id.browser_fingerprint to browser, R.id.device_fingerprint to phone)) {
                val text = dialog.findViewById<TextView>(id).text.toString()
                assertEquals(4, text.lines().size)
                assertEquals(hash, text.filterNot { it.isWhitespace() })
            }
            assertNull(accepted)
            dialog.findViewById<View>(R.id.decline).performClick()
        }
        instrumentation.waitForIdleSync()
        assertEquals(false, accepted)
    }

    fun testOnlyApprovalReturnsBrowserName() {
        val request = E2eeConsentController.Request("request", "session", "a".repeat(64), "b".repeat(64))
        val decisions = mutableListOf<Pair<Boolean, String>>()
        for (action in listOf(R.id.decline, R.id.confirm)) {
            instrumentation.runOnMainSync {
                val dialog = SupportDialog.consent(activity, request) { ok, name -> decisions.add(ok to name) }
                dialog.show()
                dialog.findViewById<TextView>(R.id.browser_name).text = "  PC ufficio  "
                dialog.findViewById<View>(action).performClick()
            }
            instrumentation.waitForIdleSync()
        }
        assertEquals(listOf(false to "", true to "PC ufficio"), decisions)
    }

    fun testExpiredRequestClosesWithoutApproval() {
        val closed = CountDownLatch(1)
        var accepted: Boolean? = null
        instrumentation.runOnMainSync {
            val request = E2eeConsentController.Request("expired", "session", "a".repeat(64), "b".repeat(64),
                expiresAt = SystemClock.elapsedRealtime() - 1)
            SupportDialog.consent(activity, request) { ok, _ ->
                accepted = ok
                closed.countDown()
            }.show()
        }
        assertTrue(closed.await(3, TimeUnit.SECONDS))
        assertEquals(false, accepted)
    }
}
