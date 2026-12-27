package com.ercoliconsulting.mydesk

import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import com.ercoliconsulting.mydesk.accessibility.MyDeskAccessibilityService
import com.ercoliconsulting.mydesk.network.WakeCommand
import com.ercoliconsulting.mydesk.network.WakeProtocol
import com.ercoliconsulting.mydesk.network.confirmsRemoval
import com.ercoliconsulting.mydesk.network.removalRequest
import com.ercoliconsulting.mydesk.storage.DeviceConfig
import com.ercoliconsulting.mydesk.storage.DeviceConfigStore
import com.ercoliconsulting.mydesk.storage.E2eeIdentityStore
import com.ercoliconsulting.mydesk.storage.E2eeTrustStore
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Main-thread coordinator. Configuration requests happen only on setup or explicit changes. */
object AgentController {
    enum class State { UNPAIRED, ACCESSIBILITY_DISABLED, WAITING, CONNECTING, ONLINE, ACTIVE, RECONNECTING, INVALID, REMOVED }
    var state = State.UNPAIRED
        private set
    private val listeners = mutableSetOf<(State) -> Unit>()
    private var service: MyDeskAccessibilityService? = null
    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder().callTimeout(15, TimeUnit.SECONDS).build()
    private val checks = http.newBuilder().followRedirects(false).followSslRedirects(false).build()
    private var removalCall: Call? = null
    private var configurationCall: Call? = null
    private var attemptedConfiguration: String? = null
    private data class PendingWake(val command: WakeCommand, val channel: String, val receivedAt: Long)
    private var pendingWake: PendingWake? = null

    fun observe(listener: (State) -> Unit) { listeners.add(listener); listener(state) }
    fun remove(listener: (State) -> Unit) { listeners.remove(listener) }
    fun publish(value: State) { state = value; listeners.toList().forEach { it(value) } }
    fun attach(value: MyDeskAccessibilityService) {
        service = value
        refresh(value)
        pendingWake?.let {
            pendingWake = null
            if (SystemClock.elapsedRealtime() - it.receivedAt < 600_000L) activate(value, it)
        }
    }
    fun detach(value: MyDeskAccessibilityService) {
        if (service === value) { service = null; publish(State.ACCESSIBILITY_DISABLED) }
    }

    fun refresh(context: Context) {
        val store = DeviceConfigStore(context)
        val config = store.load()
        when {
            store.corrupt || store.invalid -> { service?.stopControl("invalid_credentials"); publish(State.INVALID) }
            config == null -> {
                service?.stopControl("unpaired")
                publish(if (store.removedServer != null) State.REMOVED else State.UNPAIRED)
            }
            else -> {
                if (store.configurationPending) configure(context.applicationContext, config, store.keepConnected)
                if (service == null) publish(State.ACCESSIBILITY_DISABLED) else {
                    service?.applyConfiguration()
                    publish(state) // Setup details can change without a socket state change.
                }
            }
        }
    }

    private fun cancelConfiguration() {
        configurationCall?.cancel()
        configurationCall = null
        attemptedConfiguration = null
    }

    fun credentialsRejected(context: Context) {
        val store = DeviceConfigStore(context)
        val config = store.load() ?: return
        store.invalid = true
        cancelConfiguration()
        pendingWake = null
        service?.stopControl("invalid_credentials")
        publish(State.INVALID)
        checkRemoval(context.applicationContext, config)
    }

    fun recheckRejectedPairing(context: Context) {
        val store = DeviceConfigStore(context)
        if (store.invalid) store.load()?.let { checkRemoval(context.applicationContext, it) }
    }

    private fun cancelRemovalCheck() {
        removalCall?.cancel()
        removalCall = null
    }

    private fun checkRemoval(context: Context, expected: DeviceConfig) {
        if (removalCall != null) return
        val request = removalRequest(expected) ?: return
        val call = checks.newCall(request)
        removalCall = call
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = complete(false)
            override fun onResponse(call: Call, response: Response) {
                complete(response.use { it.confirmsRemoval(expected.deviceId) })
            }
            private fun complete(confirmed: Boolean) {
                main.post {
                    if (removalCall !== call) return@post
                    removalCall = null
                    val store = DeviceConfigStore(context)
                    // A late answer must never remove a replacement pairing.
                    if (!confirmed || store.load() != expected) return@post
                    try {
                        cancelConfiguration()
                        pendingWake = null
                        service?.stopControl("device_deleted")
                        resetEndpointTrust(context)
                        store.markRemoved(expected.backendUrl)
                    } catch (_: Exception) {
                        // Keep control disabled. Retry cleanup on the next foreground visit.
                        store.invalid = true
                        publish(State.INVALID)
                        return@post
                    }
                    refresh(context)
                }
            }
        })
    }

    fun retryConfiguration(context: Context) { cancelConfiguration(); refresh(context) }

    fun setKeepConnected(context: Context, value: Boolean) {
        DeviceConfigStore(context).setKeepConnected(value, online = state == State.ONLINE || state == State.ACTIVE)
        cancelConfiguration()
        refresh(context)
    }

    fun setWakeEnabled(context: Context, enabled: Boolean) {
        DeviceConfigStore(context).wakeEnabled = enabled
        if (!enabled) pendingWake = null
        publish(state)
    }

    fun hasConnectionRequest(store: DeviceConfigStore): Boolean =
        service?.connection?.hasConnectionRequest == true || store.resumeConnection

    fun canEditDiagnostics() = state != State.ACTIVE && (service?.remoteConsentDelayMs() ?: 0L) == 0L

    fun canEditScreenMode() = canEditDiagnostics() && service?.connection?.client?.sessionPendingOrActive() != true

    fun screenModeChanged() {
        service?.connection?.client?.refreshScreenMode()
        publish(state)
    }

    fun canConnectManually(): Boolean = state == State.WAITING &&
        service?.connection?.canConnectManually() == true

    fun connectManually() {
        if (!canConnectManually()) return
        val current = service ?: return
        if (current.connection.connectManually()) {
            DeviceConfigStore(current).lastWakeChannel = "app"
            publish(state)
        }
    }

    private fun configure(context: Context, config: DeviceConfig, persistent: Boolean) {
        val attempt = "${config.deviceId}:$persistent"
        if (configurationCall != null || attemptedConfiguration == attempt) return
        attemptedConfiguration = attempt
        val body = JSONObject().put("connection_mode", if (persistent) "persistent" else "on_demand")
            .toString().toRequestBody("application/json".toMediaType())
        val call = http.newCall(Request.Builder()
            .url("${config.backendUrl.trimEnd('/')}/api/devices/${config.deviceId}/agent-configuration")
            .header("Authorization", "Bearer ${config.deviceToken}").put(body).build())
        configurationCall = call
        fun complete(key: String?, rejected: Boolean = false) {
            main.post {
                if (configurationCall !== call) return@post
                configurationCall = null
                val store = DeviceConfigStore(context)
                if (store.load() != config || store.keepConnected != persistent) return@post
                if (rejected) {
                    credentialsRejected(context)
                    return@post
                }
                if (key != null) {
                    try { store.saveWakeKey(key, persistent) } catch (_: Exception) { /* Explicit retry remains available. */ }
                }
                refresh(context)
            }
        }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) { complete(null) }
            override fun onResponse(call: Call, response: Response) {
                if (response.code == 401) {
                    response.close()
                    complete(null, rejected = true)
                    return
                }
                val key = try {
                    response.use {
                        if (!it.isSuccessful) null else {
                            val json = JSONObject(it.body?.string().orEmpty())
                            val value = json.getString("wake_key")
                            if (json.optString("wake_protocol") == "RPW1" &&
                                value.matches(Regex("[A-Za-z0-9_-]{43}")) &&
                                java.util.Base64.getUrlDecoder().decode(value).size == 32) value else null
                        }
                    }
                } catch (_: Exception) { null }
                complete(key)
            }
        })
    }

    fun accessibilityEnabled(context: Context): Boolean {
        val component = ComponentName(context, MyDeskAccessibilityService::class.java)
        return Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)
            .orEmpty().split(':').any { ComponentName.unflattenFromString(it) == component }
    }

    fun receiveWake(context: Context, text: String, channel: String) {
        if (channel != "sms" && channel != "telegram") return
        val store = DeviceConfigStore(context)
        if (!store.wakeEnabled || store.invalid) return
        val config = store.load() ?: return
        if (!accessibilityEnabled(context)) return
        val now = System.currentTimeMillis() / 1000
        val command = WakeProtocol.verify(text, config.deviceId, store.wakeKey ?: return, now) ?: return
        if (!store.consumeWakeNonce(command.nonce, command.expiresAt, now)) return
        val pending = PendingWake(command, channel, SystemClock.elapsedRealtime())
        val current = service
        if (current != null) activate(current, pending)
        else if (pendingWake == null) {
            pendingWake = pending
            main.postDelayed({ if (pendingWake === pending) pendingWake = null }, 600_000L)
        }
    }

    private fun activate(current: MyDeskAccessibilityService, pending: PendingWake) {
        val store = DeviceConfigStore(current)
        if (!store.wakeEnabled || store.invalid || store.load() == null) return
        if (current.connection.wake(pending.command, pending.channel, pending.receivedAt)) {
            store.lastWakeChannel = pending.channel
            publish(state)
        }
    }

    fun pair(context: Context, config: DeviceConfig) {
        cancelRemovalCheck()
        cancelConfiguration(); pendingWake = null
        service?.stopControl("new_pairing")
        resetEndpointTrust(context)
        DeviceConfigStore(context).save(config)
        refresh(context)
    }
    fun disconnect(context: Context) {
        pendingWake = null
        DeviceConfigStore(context).resumeConnection = false
        // Keep the existing server protocol's reason for an explicit local stop.
        service?.stopControl("local_paused")
        refresh(context)
    }
    fun clear(context: Context) {
        cancelRemovalCheck()
        cancelConfiguration(); pendingWake = null
        service?.stopControl("local_removed")
        resetEndpointTrust(context)
        DeviceConfigStore(context).clear()
        refresh(context)
    }

    fun revokeBrowser(context: Context, deviceId: String, fingerprint: String) {
        if (DeviceConfigStore(context).load()?.deviceId != deviceId) return
        try {
            E2eeTrustStore(context, deviceId).revoke(fingerprint)
        } finally {
            service?.connection?.client?.browserRevoked(deviceId, fingerprint)
        }
    }

    fun revokeConsoleTrust(context: Context) {
        service?.stopControl("console_trust_revoked")
        E2eeConsentController.cancel()
        DeviceConfigStore(context).load()?.let { E2eeTrustStore(context, it.deviceId).revokeAll() }
        refresh(context)
    }

    private fun resetEndpointTrust(context: Context) {
        E2eeConsentController.cancel()
        DeviceConfigStore(context).load()?.let {
            E2eeTrustStore(context, it.deviceId).revokeAll()
            E2eeIdentityStore(it.deviceId).delete()
        }
    }
}
