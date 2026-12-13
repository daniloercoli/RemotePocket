package com.ercoliconsulting.mydesk.network

import org.junit.Assert.*
import org.junit.Test

class IceAnswerWindowTest {
    private val host = "a=candidate:1 1 udp 100 192.0.2.1 5555 typ host"
    private val srflx = "a=candidate:2 1 udp 90 198.51.100.1 7777 typ srflx raddr 192.0.2.1 rport 5555"
    private val relay = "a=candidate:3 1 udp 80 203.0.113.1 8888 typ relay raddr 198.51.100.1 rport 7777"
    private val all = "$host\r\n$srflx\r\n$relay\r\n"
    private val urls = listOf("stun:example.org", "turn:example.org?transport=udp")

    @Test fun pixelReportsCompleteBeforePublicAndRelayCandidates() {
        // Replay the delays measured on Pixel 5 with an iPhone hotspot.
        for ((stunAt, turnAt) in listOf(26L to 106L, 51L to 120L)) {
            val window = IceAnswerWindow(urls, false)
            assertNull(window.delayMs("v=0\r\n", 0))
            assertEquals(3000L, window.delayMs(host, 0))
            assertEquals(3000L - stunAt, window.delayMs("$host\r\n$srflx", stunAt))
            assertEquals(250L, window.delayMs(all, turnAt))
            assertEquals(1L, window.delayMs(all, turnAt + 249))
            assertEquals(0L, window.delayMs(all, turnAt + 250))
        }
    }

    @Test fun localOnlyDeploymentsKeepTheFastPath() {
        val window = IceAnswerWindow(emptyList(), false)
        assertNull(window.delayMs("v=0\r\n", 0))
        assertEquals(0L, window.delayMs(host, 0))
    }

    @Test fun timeoutPreservesDirectFallbackAndDoesNotSignEmptyAnswers() {
        val window = IceAnswerWindow(urls, false)
        assertEquals(3000L, window.delayMs(host, 42))
        assertEquals(1L, window.delayMs(host, 3041))
        assertNull(window.delayMs("", 3042))
        assertEquals(0L, window.delayMs(host, 3043))
    }

    @Test fun newCandidatesRestartSettlingButNeverExtendDeadline() {
        val window = IceAnswerWindow(urls, false)
        assertEquals(250L, window.delayMs(all, 1))
        assertEquals(250L, window.delayMs(all + relay, 201))
        assertEquals(50L, window.delayMs(all + relay, 401))
        assertEquals(1L, window.delayMs(all, 3000))
        assertEquals(0L, window.delayMs(all, 3001))
    }

    @Test fun whenOnlyOneServiceIsConfiguredDoNotWaitForTheOther() {
        val stun = IceAnswerWindow(listOf("stuns:example.org"), false)
        assertEquals(250L, stun.delayMs("$host\n$srflx", 0))
        assertEquals(0L, stun.delayMs("$host\n$srflx", 250))
        val turn = IceAnswerWindow(listOf("turns:example.org"), false)
        assertEquals(250L, turn.delayMs("$host\n$relay", 0))
        assertEquals(0L, turn.delayMs("$host\n$relay", 250))
    }

    @Test fun relayOnlyNeverFallsBackToDirectCandidates() {
        val window = IceAnswerWindow(urls, true)
        assertNull(window.delayMs(host, 0))
        assertNull(window.delayMs(all, 3001))
        assertEquals(250L, window.delayMs(relay, 3002))
        assertEquals(0L, window.delayMs(relay, 3252))
        assertNull(window.delayMs(host, 10000))
    }
}
