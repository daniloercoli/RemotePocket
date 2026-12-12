package com.aetnagroup.mydesk

import android.os.Handler
import android.os.Looper
import java.util.UUID

/** Main-thread, expiring requests; no Activity reference is retained by the connection. */
internal object E2eeConsentController {
    data class Request(val id: String, val sessionId: String, val browserFingerprint: String, val deviceFingerprint: String)
    private val main = Handler(Looper.getMainLooper())
    private val listeners = mutableSetOf<(Request?) -> Unit>()
    private var decision: ((Boolean) -> Unit)? = null
    var pending: Request? = null
        private set

    fun observe(listener: (Request?) -> Unit) { listeners.add(listener); listener(pending) }
    fun remove(listener: (Request?) -> Unit) { listeners.remove(listener) }

    fun request(sessionId: String, browserFingerprint: String, deviceFingerprint: String, callback: (Boolean) -> Unit) {
        cancel()
        val request = Request(UUID.randomUUID().toString(), sessionId, browserFingerprint, deviceFingerprint)
        pending = request
        decision = callback
        notifyListeners()
        main.postDelayed({ if (pending?.id == request.id) respond(request.id, false) }, 90_000L)
    }

    fun respond(id: String, approved: Boolean) {
        if (pending?.id != id) return
        val callback = decision
        pending = null
        decision = null
        main.removeCallbacksAndMessages(null)
        notifyListeners()
        callback?.invoke(approved)
    }

    fun cancel() { pending?.let { respond(it.id, false) } }
    private fun notifyListeners() { listeners.toList().forEach { it(pending) } }
}
