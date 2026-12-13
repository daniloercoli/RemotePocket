package com.ercoliconsulting.mydesk

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.widget.*
import com.ercoliconsulting.mydesk.AgentController.State
import com.ercoliconsulting.mydesk.network.IceDebugLog.Status
import com.ercoliconsulting.mydesk.network.iceDebugLog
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

class MainActivity : Activity() {
    private val httpClient = OkHttpClient.Builder().callTimeout(15, TimeUnit.SECONDS).build()
    private var pairingCall: Call? = null
    private lateinit var form: PairingForm
    private var editing = false
    private var consentDialog: SupportDialog? = null
    private var consentDialogId: String? = null
    private var resumed = false
    private var connectionPrompt = ManualConnectionPrompt()
    private var connectionDialog: SupportDialog? = null
    private val listener: (AgentController.State) -> Unit = { renderState(it) }
    private val consentListener: (E2eeConsentController.Request?) -> Unit = { renderConsent(it) }
    private val diagnosticsRefresh = Runnable { renderDiagnostics() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        connectionPrompt = lastNonConfigurationInstance as? ManualConnectionPrompt ?: ManualConnectionPrompt()
        setContentView(R.layout.activity_main)
        val store = DeviceConfigStore(this)
        form = PairingForm(findViewById(R.id.pairing), store.load(), ::pairDevice)
        store.removedServer?.let { form.reset(null, it) }
        editing = savedInstanceState?.getBoolean("editing") == true
        showOptions(savedInstanceState?.getBoolean("options") == true)
        findViewById<View>(R.id.screen_warning).visible(Build.VERSION.SDK_INT < 30)
        click(R.id.accessibility) { openSettings(Settings.ACTION_ACCESSIBILITY_SETTINGS) }
        click(R.id.pair_again) { editPairing(true) }
        click(R.id.pair_removed) { editPairing(true) }
        click(R.id.cancel_pair) { editPairing(false) }
        click(R.id.pause) { AgentController.pause(this) }
        click(R.id.connect) { AgentController.connectManually() }
        click(R.id.ice_debug) {
            if (AgentController.canEditDiagnostics()) {
                if (findViewById<Switch>(R.id.ice_debug).isChecked) iceDebugLog.start(getExternalFilesDir(null))
                else iceDebugLog.stop()
            }
            renderDiagnostics()
        }
        click(R.id.ice_debug_clear) {
            if (AgentController.canEditDiagnostics()) iceDebugLog.delete(getExternalFilesDir(null))
            renderDiagnostics()
        }
        click(R.id.retry) { AgentController.retryConfiguration(this) }
        click(R.id.options) { showOptions(findViewById<View>(R.id.wake_options).visibility != View.VISIBLE) }
        click(R.id.sms) { requestPermissions(arrayOf(Manifest.permission.RECEIVE_SMS), 100) }
        click(R.id.telegram) { openSettings(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS) }
        click(R.id.battery) { openSettings(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS) }
        findViewById<Switch>(R.id.keep_connected).setOnCheckedChangeListener { _, checked ->
            if (store.keepConnected != checked) AgentController.setKeepConnected(this, checked)
        }
        click(R.id.revoke) {
            AlertDialog.Builder(this).setMessage(R.string.e2ee_revoke_confirmation)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(android.R.string.ok) { _, _ -> AgentController.revokeConsoleTrust(this) }.show()
        }
        click(R.id.remove) {
            AlertDialog.Builder(this).setMessage(R.string.remove_confirmation)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(android.R.string.ok) { _, _ ->
                    AgentController.clear(this)
                    editPairing(false)
                    showOptions(false)
                }.show()
        }
    }

    private fun click(id: Int, action: () -> Unit) {
        findViewById<View>(id).setOnClickListener { action() }
    }

    private fun View.visible(show: Boolean) { visibility = if (show) View.VISIBLE else View.GONE }

    private fun adaptHeader(removed: Boolean) {
        val configuration = resources.configuration
        val width = configuration.screenWidthDp / configuration.fontScale
        findViewById<View>(R.id.illustration).visible(!removed && width >= 310 && configuration.fontScale <= 1.25f)
        if (width < 350) {
            findViewById<LinearLayout>(R.id.heading).orientation = LinearLayout.VERTICAL
            findViewById<View>(R.id.brand).layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }
    }

    private fun openSettings(action: String) {
        try {
            startActivity(Intent(action))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.settings_unavailable, Toast.LENGTH_LONG).show()
        } catch (_: SecurityException) {
            Toast.makeText(this, R.string.settings_unavailable, Toast.LENGTH_LONG).show()
        }
    }

    private fun showOptions(open: Boolean) {
        findViewById<View>(R.id.wake_options).visible(open)
        findViewById<Button>(R.id.options).apply {
            setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, if (open) R.drawable.ic_up else R.drawable.ic_down, 0)
            contentDescription = getString(R.string.wake_options) + ". " +
                getString(if (open) R.string.hide_options else R.string.show_options)
        }
    }

    private fun renderDiagnostics() {
        val toggle = findViewById<Switch>(R.id.ice_debug)
        toggle.removeCallbacks(diagnosticsRefresh)
        val status = iceDebugLog.status()
        val editable = AgentController.canEditDiagnostics() && status != Status.DELETING
        toggle.isChecked = status == Status.RECORDING
        toggle.isEnabled = editable
        findViewById<Button>(R.id.ice_debug_clear).isEnabled =
            editable && !toggle.isChecked && status != Status.DELETED
        val message = when (status) {
            Status.OFF -> R.string.ice_debug_off
            Status.RECORDING -> R.string.ice_debug_on
            Status.EXPIRED -> R.string.ice_debug_expired
            Status.FULL -> R.string.ice_debug_full
            Status.ERROR -> R.string.ice_debug_error
            Status.DELETING -> R.string.ice_debug_deleting
            Status.DELETED -> R.string.ice_debug_deleted
        }
        val label = findViewById<TextView>(R.id.ice_debug_status)
        if (label.text != getString(message)) label.setText(message)
        if (resumed && (toggle.isChecked || !editable)) toggle.postDelayed(diagnosticsRefresh, 1000)
    }

    private fun editPairing(edit: Boolean) {
        editing = edit
        val store = DeviceConfigStore(this)
        form.reset(store.load(), store.removedServer)
        renderState(AgentController.state)
        findViewById<ScrollView>(R.id.scroll).scrollTo(0, 0)
    }

    override fun onStart() { super.onStart(); AgentController.observe(listener); E2eeConsentController.observe(consentListener) }
    override fun onResume() {
        super.onResume(); resumed = true; AgentController.refresh(this)
        AgentController.recheckRejectedPairing(this)
        renderDiagnostics()
        renderConsent(E2eeConsentController.pending)
    }
    override fun onPause() {
        resumed = false
        findViewById<View>(R.id.ice_debug).removeCallbacks(diagnosticsRefresh)
        form.showPassword(false)
        dismissConnectionDialog()
        dismissConsentDialog()
        super.onPause()
    }
    override fun onStop() {
        AgentController.remove(listener)
        E2eeConsentController.remove(consentListener)
        if (!isChangingConfigurations) connectionPrompt.leaveApp()
        super.onStop()
    }
    override fun onRetainNonConfigurationInstance(): Any = connectionPrompt
    override fun onDestroy() { pairingCall?.cancel(); pairingCall = null; super.onDestroy() }
    override fun onSaveInstanceState(outState: Bundle) {
        outState.putBoolean("editing", editing)
        outState.putBoolean("options", findViewById<View>(R.id.wake_options).visibility == View.VISIBLE)
        super.onSaveInstanceState(outState)
    }

    private fun renderState(state: State) {
        renderDiagnostics()
        val store = DeviceConfigStore(this)
        val config = store.load()
        val paired = config != null
        val removed = !paired && store.removedServer != null
        val notice = removed && !editing
        val action = findViewById<View>(R.id.pair_removed)
        if (notice && action.visibility != View.VISIBLE) {
            form.reset(null, store.removedServer)
            findViewById<ScrollView>(R.id.scroll).scrollTo(0, 0)
        }
        action.visible(notice)
        findViewById<View>(R.id.removal_guide).visible(notice)
        renderHeader(when {
            notice -> State.REMOVED
            removed -> State.UNPAIRED
            else -> state
        }, config)
        form.display(paired, editing)
        if (notice) findViewById<View>(R.id.pairing).visible(false)
        findViewById<View>(R.id.dashboard).visible(paired && !editing)
        findViewById<View>(R.id.remove).visible((paired || store.corrupt) && !editing)
        findViewById<Button>(R.id.pause).apply {
            visible(paired)
            setText(if (store.paused) R.string.resume_control else R.string.pause_control)
        }
        if (paired) {
            findViewById<View>(R.id.connect).visible(AgentController.canConnectManually())
            findViewById<Switch>(R.id.keep_connected).isChecked = store.keepConnected
            val pending = store.configurationPending
            findViewById<View>(R.id.retry).visible(pending && !store.paused)
            findViewById<TextView>(R.id.configuration_status).setText(
                if (pending) R.string.state_wake_setup_required else R.string.wake_configured
            )
            val channel = when (store.lastWakeChannel) {
                "sms" -> "SMS"
                "telegram" -> "Telegram"
                "app" -> getString(R.string.activation_from_app)
                else -> "—"
            }
            val sms = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED
            findViewById<TextView>(R.id.wake_status).text = getString(R.string.wake_status, channel,
                getString(if (sms) R.string.permission_granted else R.string.permission_missing))
            renderIdentity(config)
        }
        updateConnectionDialog(store)
    }

    private fun renderHeader(state: State, config: DeviceConfig?) {
        val (badge, description) = when (state) {
            State.UNPAIRED -> R.string.badge_unpaired to R.string.setup_guide
            State.ACCESSIBILITY_DISABLED -> R.string.badge_disabled to R.string.state_accessibility
            State.SETUP_REQUIRED -> R.string.badge_setup to R.string.state_wake_setup_required
            State.WAITING -> R.string.badge_waiting to R.string.state_waiting
            State.CONNECTING -> R.string.badge_connecting to R.string.state_connecting
            State.ONLINE -> R.string.badge_online to R.string.state_online
            State.ACTIVE -> R.string.badge_active to R.string.state_active
            State.RECONNECTING -> R.string.badge_reconnecting to R.string.state_reconnecting
            State.PAUSED -> R.string.badge_paused to R.string.state_paused
            State.INVALID -> R.string.badge_invalid to R.string.state_invalid
            State.REMOVED -> R.string.badge_removed to R.string.state_removed
        }
        val (foreground, background) = when (state) {
            State.ONLINE, State.ACTIVE -> R.color.success to R.color.success_tint
            State.INVALID, State.ACCESSIBILITY_DISABLED -> R.color.danger to R.color.danger_tint
            else -> R.color.primary to R.color.tint
        }
        findViewById<TextView>(R.id.badge).apply {
            setText(badge)
            setTextColor(getColor(foreground))
            compoundDrawableTintList = getColorStateList(foreground)
            backgroundTintList = getColorStateList(background)
        }
        val removed = state == State.REMOVED
        adaptHeader(removed)
        findViewById<TextView>(R.id.title).text = config?.deviceName ?:
            getString(if (removed) R.string.removed_title else R.string.setup_title)
        findViewById<TextView>(R.id.description).setText(description)
        findViewById<TextView>(R.id.server).apply {
            visible(config != null)
            text = config?.backendUrl
        }
        val enabled = AgentController.accessibilityEnabled(this)
        val status = getString(if (enabled) R.string.accessibility_active else R.string.accessibility_guide)
        findViewById<TextView>(R.id.accessibility_status).text = status
        findViewById<View>(R.id.accessibility).contentDescription = getString(R.string.accessibility_open, status)
        findViewById<ImageView>(R.id.accessibility_icon).apply {
            imageTintList = getColorStateList(if (enabled) R.color.success else R.color.primary)
            backgroundTintList = getColorStateList(if (enabled) R.color.success_tint else R.color.tint)
        }
    }

    private fun renderIdentity(config: DeviceConfig?) {
        if (config == null) return
        val identity = findViewById<TextView>(R.id.identity)
        val consoles = findViewById<TextView>(R.id.consoles)
        val info = findViewById<TextView>(R.id.console_info)
        val revoke = findViewById<View>(R.id.revoke)
        try {
            identity.text = E2eeIdentityStore(config.deviceId).fingerprint.chunked(4).joinToString(" ")
            val trusted = E2eeTrustStore(this, config.deviceId).fingerprints()
            info.visible(trusted.isEmpty())
            info.setText(R.string.e2ee_no_console)
            consoles.visible(trusted.isNotEmpty())
            consoles.text = trusted.joinToString("\n\n") { it.chunked(4).joinToString(" ") }
            revoke.visible(trusted.isNotEmpty())
        } catch (_: Exception) {
            identity.setText(R.string.e2ee_identity_unavailable)
            consoles.visible(false)
            info.visible(false)
            revoke.visible(true)
        }
    }

    private fun renderConsent(request: E2eeConsentController.Request?) {
        if (request == null) { dismissConsentDialog(); renderIdentity(DeviceConfigStore(this).load()); return }
        if (!resumed || isFinishing || isDestroyed) return
        if (consentDialogId == request.id) return
        dismissConsentDialog()
        dismissConnectionDialog()
        consentDialogId = request.id
        val dialog = SupportDialog.consent(this, request) { approved ->
            E2eeConsentController.respond(request.id, approved)
        }
        consentDialog = dialog
        dialog.setOnDismissListener {
            if (consentDialog === dialog) {
                consentDialog = null
                consentDialogId = null
            }
        }
        dialog.show()
    }

    private fun dismissConsentDialog() {
        val dialog = consentDialog
        consentDialog = null
        consentDialogId = null
        dialog?.dismiss()
    }

    private fun updateConnectionDialog(store: DeviceConfigStore) {
        if (!resumed || isFinishing || isDestroyed) return
        val shouldShow = connectionPrompt.shouldShow(
            available = AgentController.canConnectManually(),
            alreadyConnecting = store.keepConnected || AgentController.hasConnectionRequest(),
        )
        if (E2eeConsentController.pending != null || editing || !shouldShow) { dismissConnectionDialog(); return }
        if (connectionDialog != null) return
        val config = store.load() ?: return
        val dialog = SupportDialog.connection(this, config.backendUrl) { connect ->
            connectionPrompt.respond()
            if (connect) AgentController.connectManually()
        }
        connectionDialog = dialog
        dialog.setOnDismissListener { if (connectionDialog === dialog) connectionDialog = null }
        dialog.show()
    }

    private fun dismissConnectionDialog() {
        val dialog = connectionDialog
        connectionDialog = null
        dialog?.dismiss()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        renderState(AgentController.state)
    }
    private fun pairDevice(base: String, name: String, code: String, password: String) {
        if (pairingCall != null) return
        val body = JSONObject().put("pairing_code", code).put("name", name).put("device_password", password)
            .toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url("$base/api/devices/pair").post(body).build()
        val call = httpClient.newCall(request)
        pairingCall = call
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) { complete(call, null) }
            override fun onResponse(call: Call, response: Response) {
                val config = try {
                    response.use {
                        if (!it.isSuccessful) null else {
                            val json = JSONObject(it.body?.string().orEmpty())
                            DeviceConfig(base, json.getString("device_id"), json.getString("device_token"), json.getString("device_name"))
                        }
                    }
                } catch (_: Exception) { null }
                complete(call, config)
            }
        })
    }
    private fun complete(call: Call, config: DeviceConfig?) {
        runOnUiThread {
            if (isDestroyed || pairingCall !== call) return@runOnUiThread
            pairingCall = null
            if (config == null) {
                form.complete(R.string.pairing_failed)
                return@runOnUiThread
            }
            try {
                AgentController.pair(this, config)
                form.complete()
                editPairing(false)
            } catch (_: Exception) {
                form.complete(R.string.state_invalid)
            }
        }
    }
}
