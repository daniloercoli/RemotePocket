package com.ercoliconsulting.mydesk.network

import com.ercoliconsulting.mydesk.storage.DeviceConfig
import org.junit.Assert.*
import org.junit.Test

class DeviceRemovalTest {
    private val config = DeviceConfig("https://server.example/sub/", "dev_Ab-12_3", "sample-token", "Phone")

    @Test fun checkIsSentOnlyToThePairedDeviceEndpoint() {
        val request = removalRequest(config)!!
        assertEquals("POST", request.method)
        assertEquals("https://server.example/sub/api/devices/dev_Ab-12_3/removal-status", request.url.toString())
        assertEquals("Bearer sample-token", request.header("Authorization"))
        assertEquals("no-store", request.header("Cache-Control"))
        assertEquals(0L, request.body!!.contentLength())
    }

    @Test fun disallowUntrustedDestinationsAndMissingCredentials() {
        listOf("http://server.example", "https://user@server.example", "https://server.example/?x=1",
            "https://server.example/#url", "ftp://server.example").forEach {
            assertNull(removalRequest(config.copy(backendUrl = it)))
        }
        assertNull(removalRequest(config.copy(deviceId = "dev_one/../two")))
        assertNull(removalRequest(config.copy(deviceToken = "")))
    }
}
