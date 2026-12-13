package com.ercoliconsulting.mydesk.network

/** Returns only known types, never the address or an arbitrary part of the candidate. */
internal fun iceCandidateKind(line: String): String =
    when (val type = line.substringAfter(" typ ", "").substringBefore(' ').trimEnd()) {
        "host", "srflx", "prflx", "relay" -> type
        else -> "unknown"
    }

/**
 * Some Android network callbacks arrive after native ICE reports COMPLETE.
 * Only one SDP can be signed. Recheck the native description until the expected
 * paths settle, with a fixed budget even if callbacks keep arriving.
 */
internal class IceAnswerWindow(urls: List<String>, private val relayOnly: Boolean) {
    private val wantsRelay = relayOnly || urls.any { it.startsWith("turn:") || it.startsWith("turns:") }
    private val wantsReflexive = !relayOnly && urls.any { it.startsWith("stun:") || it.startsWith("stuns:") }
    private var deadline: Long? = null
    private var previous: List<String> = emptyList()
    private var stableAt = 0L

    /** Called only for a COMPLETE local answer. Null waits for another native event. */
    fun delayMs(sdp: String, now: Long): Long? {
        val kinds = sdp.lineSequence().filter { it.startsWith("a=candidate:") }.map(::iceCandidateKind).toList()
        if (kinds.isEmpty()) return null
        if (!wantsRelay && !wantsReflexive) return 0L
        if (relayOnly && kinds.any { it != "relay" }) return null
        val end = deadline ?: (now + MAX_WAIT_MS).also { deadline = it }
        if (now >= end) return 0L
        if (kinds != previous) {
            previous = kinds
            stableAt = now + STABLE_MS
        }
        val missing = (wantsRelay && "relay" !in kinds) || (wantsReflexive && "srflx" !in kinds)
        return if (missing) end - now else (minOf(stableAt, end) - now).coerceAtLeast(0L)
    }

    private companion object {
        const val MAX_WAIT_MS = 3_000L
        const val STABLE_MS = 250L
    }
}
