package com.ercoliconsulting.mydesk

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Rect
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
import com.ercoliconsulting.mydesk.projection.ProjectionConsent
import com.ercoliconsulting.mydesk.projection.VideoQuality
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

private const val ACCESSIBILITY_REQUEST = 7402

class MainActivity : Activity() {
    private val httpClient = OkHttpClient.Builder().callTimeout(15, TimeUnit.SECONDS).build()
    private var pairingCall: Call? = null
    private lateinit var form: PairingForm
    private var editing = false
    private var consentDialog: SupportDialog? = null
    private var consentDialogId: String? = null
    private var resumed = false
    private var projectionResultId: String? = null
    private var displayedRequest: String? = null
    private var connectionPrompt = ManualConnectionPrompt()
    private var connectionDialog: SupportDialog? = null
    private var accessibilityDialog: SupportDialog? = null
    private val listener: (AgentController.State) -> Unit = { renderState(it) }
    private val consentListener: (E2eeConsentController.Request?) -> Unit = { renderConsent(it) }
    private val diagnosticsRefresh = Runnable {
        renderDiagnostics()
        renderScreenMode(DeviceConfigStore(this))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        connectionPrompt = lastNonConfigurationInstance as? ManualConnectionPrompt ?: ManualConnectionPrompt()
        setContentView(R.layout.activity_main)
        val store = DeviceConfigStore(this)
        form = PairingForm(findViewById(R.id.pairing), store.load(), ::pairDevice)
        store.removedServer?.let { form.reset(null, it) }
        editing = savedInstanceState?.getBoolean("editing") == true
        showOptions(savedInstanceState?.getBoolean("options") == true)
        projectionResultId = savedInstanceState?.getString("projection_result")
        for (id in listOf(R.id.mode_standard, R.id.mode_live)) click(id) {
            if (AgentController.canEditScreenMode()) {
                store.liveVideo = id == R.id.mode_live
                AgentController.screenModeChanged()
            }
            renderScreenMode(store)
        }
        click(R.id.video_quality) {
            if (AgentController.canEditScreenMode()) {
                AlertDialog.Builder(this).setTitle(R.string.live_title)
                    .setSingleChoiceItems(R.array.live_profiles, store.videoQuality.ordinal) { dialog, index ->
                        if (AgentController.canEditScreenMode()) store.videoQuality = VideoQuality.entries[index]
                        dialog.dismiss()
                        renderScreenMode(store)
                    }.show()
            }
        }
        click(R.id.projection_allow) {
            val id = displayedRequest ?: return@click
            if (resumed && projectionResultId == null && ProjectionConsent.pending?.id == id) {
                projectionResultId = id
                ProjectionConsent.launch(this, id, 7401)
                if (ProjectionConsent.current?.id != id) projectionResultId = null
                renderScreenMode(store)
            }
        }
        click(R.id.projection_deny) {
            ProjectionConsent.pending?.takeIf { it.id == displayedRequest }?.stop?.invoke("projection_denied")
        }
        click(R.id.projection_stop) {
            ProjectionConsent.current?.takeIf { it.service != null }?.stop?.invoke("projection_stopped")
        }
        click(R.id.video_notifications) {
            if (Build.VERSION.SDK_INT >= 33 && AgentController.canEditScreenMode()) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 101)
            }
        }
        click(R.id.accessibility) {
            accessibilityDialog = SupportDialog.accessibility(this) { openSettings(it, ACCESSIBILITY_REQUEST) }
            accessibilityDialog?.show()
        }
        click(R.id.pair_again) {
            AlertDialog.Builder(this)
                .setTitle(R.string.pair_again_title)
                .setMessage(R.string.pair_again_warning)
                .setNegativeButton(R.string.pair_keep) { _, _ ->
                    val guide = findViewById<View>(R.id.browser_guide)
                    val identity = findViewById<View>(R.id.identity)
                    identity.requestRectangleOnScreen(Rect(0, 0, identity.width, guide.bottom - identity.top), true)
                }
                .setPositiveButton(R.string.pair_replace) { _, _ -> editPairing(true) }
                .show()
        }
        click(R.id.pair_removed) { editPairing(true) }
        click(R.id.cancel_pair) { editPairing(false) }
        click(R.id.connect) {
            if (AgentController.hasConnectionRequest(store)) {
                connectionPrompt.respond()
                AgentController.disconnect(this)
            } else {
                connectionPrompt.request()
                updateConnectionDialog(store)
            }
        }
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
        click(R.id.telegram) { openSettings(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
        click(R.id.battery) { openSettings(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
        findViewById<Switch>(R.id.keep_connected).setOnCheckedChangeListener { _, checked ->
            if (store.keepConnected != checked) AgentController.setKeepConnected(this, checked)
        }
        findViewById<Switch>(R.id.wake_enabled).setOnCheckedChangeListener { _, checked ->
            if (store.wakeEnabled != checked) AgentController.setWakeEnabled(this, checked)
        }
        click(R.id.revoke) {
            AlertDialog.Builder(this).setMessage(R.string.e2ee_revoke_confirmation)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(android.R.string.ok) { _, _ -> AgentController.revokeConsoleTrust(this) }.show()
        }
        click(R.id.remove) {
            AlertDialog.Builder(this).setMessage(R.string.remove_confirmation)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.remove_configuration) { _, _ ->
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

    private fun openSettings(intent: Intent, requestCode: Int = -1) {
        try {
            startActivityForResult(intent, requestCode)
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
        if (ProjectionConsent.current?.service != null) showProjectionStop()
        renderConsent(E2eeConsentController.pending)
    }
    override fun onPause() {
        resumed = false
        findViewById<View>(R.id.ice_debug).removeCallbacks(diagnosticsRefresh)
        form.showPassword(false)
        accessibilityDialog?.dismiss()
        accessibilityDialog = null
        dismissConnectionDialog()
        dismissConsentDialog()
        super.onPause()
    }
    override fun onStop() {
        AgentController.remove(listener)
        E2eeConsentController.remove(consentListener)
        if (!isChangingConfigurations) connectionPrompt.reset()
        super.onStop()
    }
    override fun onRetainNonConfigurationInstance(): Any = connectionPrompt
    override fun onDestroy() { pairingCall?.cancel(); pairingCall = null; super.onDestroy() }
    override fun onSaveInstanceState(outState: Bundle) {
        outState.putString("projection_result", projectionResultId)
        outState.putBoolean("editing", editing)
        outState.putBoolean("options", findViewById<View>(R.id.wake_options).visibility == View.VISIBLE)
        super.onSaveInstanceState(outState)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        // Let the user see the updated button before asking to connect.
        if (requestCode == ACCESSIBILITY_REQUEST) connectionPrompt.respond()
        if (requestCode != 7401) return
        val id = projectionResultId ?: return
        projectionResultId = null
        ProjectionConsent.result(this, id, data.takeIf { resultCode == RESULT_OK })
    }

    private fun showProjectionStop() {
        val scroll = findViewById<ScrollView>(R.id.scroll)
        scroll.post { if (ProjectionConsent.current?.service != null) scroll.scrollTo(0, 0) }
    }

    private fun renderScreenMode(store: DeviceConfigStore) {
        val live = store.liveVideo
        val editable = AgentController.canEditScreenMode()
        findViewById<View>(R.id.screen_warning).visible(!live && Build.VERSION.SDK_INT < 30)
        findViewById<RadioGroup>(R.id.screen_mode).check(if (live) R.id.mode_live else R.id.mode_standard)
        findViewById<View>(R.id.mode_standard).isEnabled = editable
        findViewById<View>(R.id.mode_live).isEnabled = editable
        findViewById<TextView>(R.id.mode_explanation).setText(
            if (live) R.string.live_explanation else R.string.standard_explanation)
        findViewById<Button>(R.id.video_quality).apply {
            visible(live)
            isEnabled = editable
            text = getString(R.string.live_quality, resources.getStringArray(R.array.live_profiles)[store.videoQuality.ordinal])
        }
        findViewById<View>(R.id.video_notifications).visible(live && editable && Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
        val stop = findViewById<View>(R.id.projection_stop)
        val sharing = ProjectionConsent.current?.service != null
        if (sharing && stop.visibility != View.VISIBLE) showProjectionStop()
        stop.visible(sharing)
        val request = ProjectionConsent.pending
        val card = findViewById<View>(R.id.projection_request)
        card.visible(request != null)
        if (request != null) {
            findViewById<TextView>(R.id.projection_details).text =
                getString(R.string.live_details, request.browser.chunked(8).joinToString(" "))
            if (displayedRequest != request.id) {
                card.post { card.requestRectangleOnScreen(Rect(0, 0, card.width, card.height), true) }
            }
        }
        displayedRequest = request?.id
    }

    private fun renderState(state: State) {
        renderDiagnostics()
        val store = DeviceConfigStore(this)
        renderScreenMode(store)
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
        val showDashboard = paired && !editing
        findViewById<View>(R.id.connection_controls).visible(showDashboard)
        findViewById<View>(R.id.dashboard).visible(showDashboard)
        findViewById<View>(R.id.remove).visible((paired || store.corrupt) && !editing)
        val needsAccessibility = !editing && !notice && (state == State.ACCESSIBILITY_DISABLED ||
            (state == State.UNPAIRED && !AgentController.accessibilityEnabled(this)))
        findViewById<View>(R.id.accessibility).visible(needsAccessibility)
        val requested = AgentController.hasConnectionRequest(store)
        findViewById<Button>(R.id.connect).apply {
            visible(paired && !needsAccessibility && (requested || (!editing && AgentController.canConnectManually())))
            setText(when {
                state == State.CONNECTING -> R.string.cancel_connection
                requested -> R.string.disconnect
                else -> R.string.connect_to_server
            })
        }
        if (paired) {
            val persistent = store.keepConnected
            findViewById<Switch>(R.id.keep_connected).isChecked = persistent
            findViewById<TextView>(R.id.connection_duration).setText(
                if (persistent) R.string.keep_connected_guide else R.string.temporary_guide
            )
            findViewById<Switch>(R.id.wake_enabled).isChecked = store.wakeEnabled
            val pending = store.wakeEnabled && store.configurationPending
            val sms = store.smsAllowed
            val telegram = store.telegramAllowed
            findViewById<View>(R.id.retry).visible(pending)
            findViewById<TextView>(R.id.configuration_status).setText(when {
                !store.wakeEnabled -> R.string.wake_guide
                pending -> R.string.state_wake_setup_required
                !sms && !telegram -> R.string.wake_permissions_needed
                else -> R.string.wake_enabled_guide
            })
            val channel = when (store.lastWakeChannel) {
                "sms" -> "SMS"
                "telegram" -> "Telegram"
                "app" -> getString(R.string.activation_from_app)
                else -> "—"
            }
            findViewById<TextView>(R.id.wake_status).text = getString(R.string.wake_status, channel,
                getString(if (sms) R.string.permission_granted else R.string.permission_missing),
                getString(if (telegram) R.string.permission_granted else R.string.permission_missing))
            renderIdentity(config)
        }
        updateConnectionDialog(store)
    }

    private fun renderHeader(state: State, config: DeviceConfig?) {
        val (badge, description) = when (state) {
            State.UNPAIRED -> R.string.badge_unpaired to R.string.setup_guide
            State.ACCESSIBILITY_DISABLED -> R.string.badge_disabled to R.string.state_accessibility
            State.WAITING -> R.string.badge_waiting to R.string.state_waiting
            State.CONNECTING -> R.string.badge_connecting to R.string.state_connecting
            State.ONLINE -> R.string.badge_online to R.string.state_online
            State.ACTIVE -> R.string.badge_active to R.string.state_active
            State.RECONNECTING -> R.string.badge_reconnecting to R.string.state_reconnecting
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
    }

    private fun renderIdentity(config: DeviceConfig?) {
        if (config == null) return
        val dashboard = findViewById<View>(R.id.dashboard)
        val consoles = findViewById<LinearLayout>(R.id.consoles)
        val info = findViewById<TextView>(R.id.console_info)
        val revoke = findViewById<View>(R.id.revoke)
        try {
            dashboard.showDeviceFingerprint(E2eeIdentityStore(config.deviceId).fingerprint)
            val trusted = E2eeTrustStore(this, config.deviceId).browsers()
            info.visible(trusted.isEmpty())
            info.setText(R.string.e2ee_no_console)
            consoles.visible(trusted.isNotEmpty())
            if (consoles.tag != (config.deviceId to trusted)) {
                consoles.removeAllViews()
                for (browser in trusted) addBrowserRow(consoles, config.deviceId, browser)
                consoles.tag = config.deviceId to trusted
            }
            revoke.visible(trusted.isNotEmpty())
        } catch (_: Exception) {
            dashboard.showDeviceFingerprint(null)
            consoles.visible(false)
            info.visible(false)
            revoke.visible(true)
        }
    }

    private fun addBrowserRow(parent: LinearLayout, deviceId: String, browser: E2eeTrustStore.Browser) {
        val row = layoutInflater.inflate(R.layout.browser_row, parent, false)
        val fingerprint = browser.fingerprint.chunked(4).joinToString(" ")
        val title = browser.name.ifEmpty { getString(R.string.browser_default, browser.fingerprint.take(8)) }
        row.findViewById<TextView>(R.id.browser_title).text = title
        row.findViewById<TextView>(R.id.browser_fingerprint).text = fingerprint
        row.findViewById<Button>(R.id.browser_rename).apply {
            contentDescription = "$text $title"
            setOnClickListener {
                val form = layoutInflater.inflate(R.layout.browser_name, parent, false)
                val input = form.findViewById<EditText>(R.id.browser_name)
                input.setText(browser.name)
                val inset = (24 * resources.displayMetrics.density).toInt()
                form.setPadding(inset, 0, inset, 0)
                AlertDialog.Builder(this@MainActivity).setTitle(title).setView(form)
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.browser_save) { _, _ ->
                        updateBrowser(deviceId) {
                            E2eeTrustStore(this@MainActivity, deviceId).rename(browser.fingerprint, input.text.toString())
                        }
                    }.show()
            }
        }
        row.findViewById<Button>(R.id.browser_revoke).apply {
            contentDescription = "$text $title"
            setOnClickListener {
                AlertDialog.Builder(this@MainActivity)
                    .setTitle(getString(R.string.browser_revoke_title, title))
                    .setMessage(getString(R.string.browser_revoke_message, fingerprint))
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.browser_revoke) { _, _ ->
                        updateBrowser(deviceId) {
                            AgentController.revokeBrowser(this@MainActivity, deviceId, browser.fingerprint)
                        }
                    }.show()
            }
        }
        parent.addView(row)
    }

    private fun updateBrowser(deviceId: String, change: () -> Unit) {
        val config = DeviceConfigStore(this).load() ?: return
        if (config.deviceId != deviceId) return
        try {
            change()
        } catch (_: Exception) {
            Toast.makeText(this, R.string.browser_change_error, Toast.LENGTH_LONG).show()
        }
        renderIdentity(config)
    }

    private fun renderConsent(request: E2eeConsentController.Request?) {
        if (request == null) { dismissConsentDialog(); renderIdentity(DeviceConfigStore(this).load()); return }
        if (!resumed || isFinishing || isDestroyed) return
        if (consentDialogId == request.id) return
        dismissConsentDialog()
        dismissConnectionDialog()
        consentDialogId = request.id
        val dialog = SupportDialog.consent(this, request) { approved, name ->
            E2eeConsentController.respond(request.id, approved, name)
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
            alreadyConnecting = AgentController.hasConnectionRequest(store),
            persistent = store.keepConnected,
        )
        if (E2eeConsentController.pending != null || editing || !shouldShow) { dismissConnectionDialog(); return }
        if (connectionDialog != null) return
        val config = store.load() ?: return
        val dialog = SupportDialog.connection(this, config.backendUrl, store.keepConnected) { connect ->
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
