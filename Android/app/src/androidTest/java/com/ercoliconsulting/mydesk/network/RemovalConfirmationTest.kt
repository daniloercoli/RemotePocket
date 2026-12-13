@file:Suppress("DEPRECATION")

package com.ercoliconsulting.mydesk.network

import android.content.ContextWrapper
import android.test.InstrumentationTestCase
import com.ercoliconsulting.mydesk.storage.DeviceConfig
import com.ercoliconsulting.mydesk.storage.DeviceConfigStore
import java.util.UUID
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody

class RemovalConfirmationTest : InstrumentationTestCase() {
    private val config = DeviceConfig("https://server.example", "dev_previous", "sample", "Test")
    private val ok = """{"device_id":"dev_previous","status":"deleted"}"""

    private fun accepted(raw: String, code: Int = 200, mime: String = "application/json"): Boolean {
        return Response.Builder().request(removalRequest(config)!!).protocol(Protocol.HTTP_1_1)
            .code(code).message("test").body(raw.toResponseBody(mime.toMediaType())).build().use {
                it.confirmsRemoval(config.deviceId)
            }
    }

    fun testOnlyExplicitMatchingConfirmationCanRemoveLocalData() {
        assertTrue(accepted(ok))
        assertTrue(accepted("""{"status":"deleted","device_id":"dev_previous"}"""))
        for (code in listOf(204, 301, 401, 403, 404, 429, 500, 503)) assertFalse(accepted(ok, code))
        assertFalse(accepted(ok, mime = "text/html"))
        assertFalse(accepted(ok.replace("deleted", "revoked")))
        assertFalse(accepted(ok.replace("previous", "replacement")))
        assertFalse(accepted("""{"status":"deleted"}"""))
        assertFalse(accepted("""{"status":"revoked","status":"deleted","device_id":"dev_previous"}"""))
        assertFalse(accepted(ok + " garbage"))
        assertFalse(accepted(ok + " ".repeat(1100)))
    }

    fun testRemovedNoticeSurvivesRestartUntilPairingIsReplaced() {
        val name = "removal-test-" + UUID.randomUUID()
        val context = object : ContextWrapper(instrumentation.targetContext) {
            override fun getSharedPreferences(ignored: String, mode: Int) =
                baseContext.getSharedPreferences(name, mode)
        }
        try {
            DeviceConfigStore(context).apply {
                save(config)
                saveWakeKey("sample-wake", true)
                invalid = true
                markRemoved(config.backendUrl)
            }
            DeviceConfigStore(context).apply {
                assertNull(load())
                assertFalse(invalid)
                assertNull(wakeKey)
                assertEquals(config.backendUrl, removedServer)
                assertEquals(setOf("removed_server"), context.getSharedPreferences(name, 0).all.keys)
                val next = config.copy(deviceId = "dev_next")
                save(next)
                assertNull(removedServer)
                assertEquals(next, load())
            }
        } finally { instrumentation.targetContext.deleteSharedPreferences(name) }
    }
}
