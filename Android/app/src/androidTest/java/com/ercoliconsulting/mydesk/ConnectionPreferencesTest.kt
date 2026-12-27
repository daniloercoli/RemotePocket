@file:Suppress("DEPRECATION")

package com.ercoliconsulting.mydesk

import android.content.ContextWrapper
import android.test.InstrumentationTestCase
import com.ercoliconsulting.mydesk.storage.DeviceConfig
import com.ercoliconsulting.mydesk.storage.DeviceConfigStore
import java.util.UUID

class ConnectionPreferencesTest : InstrumentationTestCase() {
    private val prefsName = "connection-test-" + UUID.randomUUID()
    private val context by lazy {
        object : ContextWrapper(instrumentation.targetContext) {
            override fun getSharedPreferences(ignored: String, mode: Int) =
                baseContext.getSharedPreferences(prefsName, mode)
        }
    }

    override fun tearDown() {
        instrumentation.targetContext.deleteSharedPreferences(prefsName)
        super.tearDown()
    }

    fun testRestartRestoresOnlyAnEstablishedPersistentConnection() {
        val store = DeviceConfigStore(context)
        store.save(DeviceConfig("https://server.example", "dev_test", "test-token", "Test"))
        assertFalse(store.keepConnected)
        assertFalse(store.wakeEnabled)
        store.setKeepConnected(true, online = false)
        assertFalse(DeviceConfigStore(context).resumeConnection)
        store.resumeConnection = true
        store.wakeEnabled = true
        assertTrue(DeviceConfigStore(context).resumeConnection)
        store.wakeEnabled = false
        assertTrue(DeviceConfigStore(context).resumeConnection)
        store.resumeConnection = false
        val restarted = DeviceConfigStore(context)
        assertFalse(restarted.resumeConnection)
        assertTrue(restarted.keepConnected)
        assertFalse(restarted.wakeEnabled)
        restarted.setKeepConnected(false, online = true)
        restarted.resumeConnection = true
        assertFalse(DeviceConfigStore(context).resumeConnection)
    }

    fun testUpgradePreservesPauseAndMigratesOnlyOnce() {
        val prefs = context.getSharedPreferences(prefsName, 0)
        prefs.edit().putString("device_id", "legacy").putBoolean("keep_connected", true)
            .putBoolean("paused", true).commit()
        val store = DeviceConfigStore(context)
        assertFalse(store.resumeConnection)
        assertFalse(store.wakeEnabled)
        assertTrue(store.keepConnected)
        assertFalse(prefs.contains("paused"))
        assertFalse(DeviceConfigStore(context).resumeConnection)
    }

    fun testUpgradeKeepsPreviousContinuousConnectionUntilDisconnected() {
        context.getSharedPreferences(prefsName, 0).edit().putString("device_id", "legacy")
            .putBoolean("keep_connected", true).commit()
        val store = DeviceConfigStore(context)
        assertTrue(store.resumeConnection)
        store.resumeConnection = false
        assertFalse(DeviceConfigStore(context).resumeConnection)
    }
}
