package com.ercoliconsulting.mydesk.accessibility

/** Approval waits for terminal native callbacks, even when a gesture takes longer than requested. */
internal class GestureConsentBarrier {
    private val pending = mutableSetOf<Long>()
    private var nextId = 0L
    private var quietUntil = 0L
    fun begin(): Long = (++nextId).also { pending.add(it) }
    fun completed(id: Long, now: Long) {
        if (pending.remove(id)) quietUntil = maxOf(quietUntil, now + 500L)
    }
    fun actionDispatched(now: Long) { quietUntil = maxOf(quietUntil, now + 1_000L) }
    fun delayMs(now: Long): Long = if (pending.isNotEmpty()) 100L else (quietUntil - now).coerceAtLeast(0L)
}
