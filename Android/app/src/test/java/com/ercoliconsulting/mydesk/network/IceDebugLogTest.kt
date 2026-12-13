package com.ercoliconsulting.mydesk.network

import java.io.File
import java.util.concurrent.Executor
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class IceDebugLogTest {
    @get:Rule val folder = TemporaryFolder()
    private var now = 1234L
    private val log = IceDebugLog({ now }, Executor { it.run() })
    private val file get() = File(folder.root, IceDebugLog.FILE_NAME)
    private val host = "a=candidate:1 1 udp 123 192.0.2.1 5555 typ host"
    private val relay = "a=candidate:2 1 udp 456 192.0.2.2 5556 typ relay raddr 192.0.2.3 rport 1234"

    @Test fun startsDisabledAndStopsEvenWithoutAnActivity() {
        assertNull(log.peer(false))
        assertFalse(file.exists())
        log.start(folder.root)
        val peer = log.peer(false)!!
        now += IceDebugLog.DURATION_MS - 1
        peer.snapshot(host)
        val before = file.readText()
        now++
        peer.snapshot(relay, closing = true)
        assertEquals(IceDebugLog.Status.EXPIRED, log.status())
        assertNull(log.peer(false))
        assertEquals(before, file.readText())
    }

    @Test fun recordsOnlyTimingCountsAndFixedCategoriesEvenForUntrustedStrings() {
        log.start(folder.root)
        val peer = log.peer(false)!!
        val url = "turn:user:password@relay.invalid:3478?transport=tcp"
        peer.candidate(host, null)
        peer.snapshot("v=0\r\na=ice-pwd:secret\r\n$host\r\n")
        now += 60
        peer.candidate(relay, url)
        peer.candidate("typ password typ secret", "secret")
        peer.selected(host, relay)
        peer.error(url, 701)
        peer.snapshot("$host\r\n$relay\r\n$relay", closing = true)
        assertEquals(listOf(
            "+0ms start",
            "+0ms peer=1 begin relayOnly=false",
            "+0ms peer=1 candidate=host source=unknown",
            "+0ms peer=1 answer host=1",
            "+60ms peer=1 candidate=relay source=turn-tcp",
            "+60ms peer=1 candidate=unknown source=unknown",
            "+60ms peer=1 selected=host/relay",
            "+60ms peer=1 error=turn-tcp code=701",
            "+60ms peer=1 close host=1 relay=2"
        ), file.readLines())
    }

    @Test fun newRecordingIgnoresOldPeersAndDeletionFollowsPendingWrites() {
        val queue = ArrayDeque<Runnable>()
        val pending = IceDebugLog({ now }, Executor { queue.add(it) })
        pending.start(folder.root)
        val old = pending.peer(false)!!
        pending.stop()
        assertNull(pending.peer(false))
        pending.start(folder.root)
        old.snapshot(host)
        pending.peer(true)!!.snapshot(relay)
        assertFalse(file.exists())
        while (queue.isNotEmpty()) queue.removeFirst().run()
        assertFalse(file.readText().contains("host"))
        assertTrue(file.readText().contains("relay=1"))
        pending.stop()
        pending.delete(folder.root)
        old.snapshot(host)
        while (queue.isNotEmpty()) queue.removeFirst().run()
        assertEquals(IceDebugLog.Status.DELETED, pending.status())
        assertFalse(file.exists())
    }

    @Test fun capsFileAndCanStartAfresh() {
        log.start(folder.root)
        val peer = log.peer(true)!!
        repeat(5_000) { peer.candidate(relay, "turn:relay.invalid") }
        assertEquals(IceDebugLog.Status.FULL, log.status())
        assertTrue(file.length() in 1L..IceDebugLog.MAX_BYTES.toLong())
        log.start(folder.root)
        assertEquals("+0ms start\n", file.readText())
    }

    @Test fun storageFailureOnlyDisablesTracing() {
        log.start(null)
        assertEquals(IceDebugLog.Status.ERROR, log.status())
        log.start(folder.newFile())
        assertEquals(IceDebugLog.Status.ERROR, log.status())
        assertNull(log.peer(false))
    }
}
