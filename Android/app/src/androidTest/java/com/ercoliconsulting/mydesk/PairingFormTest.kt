@file:Suppress("DEPRECATION")

package com.ercoliconsulting.mydesk

import android.test.InstrumentationTestCase
import android.text.method.PasswordTransformationMethod
import android.view.ContextThemeWrapper
import android.view.LayoutInflater
import android.view.View
import android.widget.EditText
import com.ercoliconsulting.mydesk.storage.DeviceConfig

/** Inflates the shipped layout without reading device credentials or contacting a server. */
class PairingFormTest : InstrumentationTestCase() {
    private fun layout(): View {
        val themed = ContextThemeWrapper(instrumentation.targetContext, R.style.AppTheme)
        return LayoutInflater.from(themed).inflate(R.layout.pairing, null)
    }

    fun testValidationAndSecretHandling() {
        instrumentation.runOnMainSync {
            val root = layout()
            var submissions = 0
            val form = PairingForm(root, null) { url, name, code, password ->
                assertEquals("https://example.org", url)
                assertEquals("Test phone", name)
                assertEquals("ABCDEFGH", code)
                assertEquals("Test-123", password)
                submissions++
            }
            val server = root.findViewById<EditText>(R.id.backend_url)
            val name = root.findViewById<EditText>(R.id.device_name)
            val code = root.findViewById<EditText>(R.id.pairing_code)
            val password = root.findViewById<EditText>(R.id.password)
            val pair = root.findViewById<View>(R.id.pair)
            assertFalse(password.isSaveEnabled)
            assertFalse(code.isSaveEnabled)
            assertTrue(code.transformationMethod is PasswordTransformationMethod)
            assertEquals(BuildConfig.DEFAULT_SERVER_URL, server.text.toString())
            server.setText("https://")
            pair.performClick()
            assertNotNull(server.error)
            server.setText("https://example.org/")
            name.setText("  Test phone  ")
            code.setText("ABC")
            pair.performClick()
            assertNotNull(code.error)
            code.setText("ABCDEFGH")
            password.setText("short")
            pair.performClick()
            assertNotNull(password.error)
            assertEquals(0, submissions)
            password.setText("Test-123")
            root.findViewById<View>(R.id.reveal).performClick()
            assertNull(password.transformationMethod)
            pair.performClick()
            assertEquals(1, submissions)
            assertFalse(pair.isEnabled)
            assertTrue(password.transformationMethod is PasswordTransformationMethod)
            form.complete(R.string.pairing_failed)
            assertTrue(pair.isEnabled)
            assertEquals(0, password.length())
            assertEquals(0, code.length())
            assertEquals(View.VISIBLE, root.findViewById<View>(R.id.pair_error).visibility)
        }
    }

    fun testReplacementRequiresExplicitEditing() {
        instrumentation.runOnMainSync {
            val root = layout()
            val device = DeviceConfig("https://example.org", "test", "token", "Test phone")
            val form = PairingForm(root, device) { _, _, _, _ -> fail("Unexpected request") }
            form.display(paired = true, editing = false)
            assertEquals(View.GONE, root.visibility)
            form.display(paired = true, editing = true)
            assertEquals(device.backendUrl, root.findViewById<EditText>(R.id.backend_url).text.toString())
            assertEquals(View.VISIBLE, root.visibility)
            assertEquals(View.VISIBLE, root.findViewById<View>(R.id.replace_warning).visibility)
            assertEquals(View.VISIBLE, root.findViewById<View>(R.id.cancel_pair).visibility)
            form.reset(null)
            form.display(paired = false, editing = false)
            assertEquals(View.VISIBLE, root.visibility)
            assertEquals(View.GONE, root.findViewById<View>(R.id.cancel_pair).visibility)
            assertEquals(BuildConfig.DEFAULT_SERVER_URL, root.findViewById<EditText>(R.id.backend_url).text.toString())
        }
    }
}
