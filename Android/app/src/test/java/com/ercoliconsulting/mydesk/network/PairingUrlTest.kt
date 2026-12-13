package com.ercoliconsulting.mydesk.network

import com.ercoliconsulting.mydesk.BuildConfig
import org.junit.Assert.*
import org.junit.Test

class PairingUrlTest {
    @Test fun bundledServerIsValidInRelease() {
        val url = BuildConfig.DEFAULT_SERVER_URL
        assertEquals(url, validatedBackendUrl(url, false))
        assertTrue(deviceWebSocketUrl(url, "test").startsWith("wss://"))
    }

    @Test fun releaseRequiresExplicitHttpsWithoutEmbeddedCredentials() {
        for (url in listOf("http://example.com", "example.com", ("https://" + "u:p@" + "example.com"), "https://example.com?token=x", "https://example.com#token", "file:///tmp/server", "")) {
            assertNull(url, validatedBackendUrl(url, false))
        }
        assertEquals("https://example.com", validatedBackendUrl(" https://example.com/ ", false))
    }
    @Test fun debugAllowsEmulatorHttpButNotInvalidSchemesOrSecrets() {
        assertEquals("http://10.0.2.2:8000", validatedBackendUrl("http://10.0.2.2:8000/", true))
        assertNull(validatedBackendUrl(("http://" + "owner:secret@" + "10.0.2.2:8000"), true))
        assertNull(validatedBackendUrl("javascript:alert(1)", true))
    }
}
