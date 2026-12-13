package com.ercoliconsulting.mydesk

import android.os.Build
import android.text.method.PasswordTransformationMethod
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.ImageButton
import android.widget.TextView
import com.ercoliconsulting.mydesk.network.validatedBackendUrl
import com.ercoliconsulting.mydesk.storage.DeviceConfig

internal class PairingForm(
    private val root: View,
    config: DeviceConfig?,
    private val submit: (String, String, String, String) -> Unit,
) {
    private val url = root.findViewById<EditText>(R.id.backend_url)
    private val name = root.findViewById<EditText>(R.id.device_name)
    private val code = root.findViewById<EditText>(R.id.pairing_code)
    private val password = root.findViewById<EditText>(R.id.password)
    private val reveal = root.findViewById<ImageButton>(R.id.reveal)
    private val error = root.findViewById<TextView>(R.id.pair_error)
    private val pair = root.findViewById<Button>(R.id.pair)
    private val cancel = root.findViewById<Button>(R.id.cancel_pair)

    init {
        reset(config)
        reveal.setOnClickListener { showPassword(password.transformationMethod != null) }
        pair.setOnClickListener { validate() }
        password.setOnEditorActionListener { _, action, _ ->
            if (action == EditorInfo.IME_ACTION_DONE) { validate(); true } else false
        }
    }

    fun reset(config: DeviceConfig?, previousServer: String? = null) {
        url.setText(config?.backendUrl ?: previousServer ?: BuildConfig.DEFAULT_SERVER_URL)
        name.setText(config?.deviceName ?: Build.MODEL)
        url.setSelection(0)
        code.text.clear()
        password.text.clear()
        showPassword(false)
        error.visibility = View.GONE
        listOf(url, name, code, password).forEach { it.error = null }
    }

    fun display(paired: Boolean, editing: Boolean) {
        root.visibility = if (!paired || editing) View.VISIBLE else View.GONE
        cancel.visibility = if (paired) View.VISIBLE else View.GONE
        root.findViewById<View>(R.id.replace_warning).visibility = cancel.visibility
    }

    fun showPassword(visible: Boolean) {
        val cursor = password.selectionEnd
        password.transformationMethod = if (visible) null else PasswordTransformationMethod.getInstance()
        if (cursor >= 0) password.setSelection(cursor)
        reveal.setImageResource(if (visible) R.drawable.ic_eye_off else R.drawable.ic_eye)
        reveal.contentDescription = root.context.getString(if (visible) R.string.hide_password else R.string.show_password)
    }

    private fun validate() {
        if (!pair.isEnabled) return
        error.visibility = View.GONE
        val base = validatedBackendUrl(url.text.toString(), BuildConfig.DEBUG)
        val deviceName = name.text.toString().trim()
        val pairingCode = code.text.toString().trim()
        when {
            base == null -> invalid(url, R.string.invalid_url)
            deviceName.isEmpty() || deviceName.length > 200 -> invalid(name, R.string.invalid_name)
            pairingCode.length != 8 -> invalid(code, R.string.invalid_code)
            password.length() < 8 -> invalid(password, R.string.invalid_password)
            else -> {
                root.context.getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(root.windowToken, 0)
                showPassword(false)
                setBusy(true)
                submit(base, deviceName, pairingCode, password.text.toString())
            }
        }
    }

    private fun invalid(field: EditText, message: Int) {
        field.requestFocus()
        field.error = root.context.getString(message)
    }

    private fun setBusy(busy: Boolean) {
        listOf(url, name, code, password, reveal, pair, cancel).forEach { it.isEnabled = !busy }
        pair.setText(if (busy) R.string.pairing_progress else R.string.pair_device)
        pair.alpha = if (busy) 0.7f else 1f
    }

    fun complete(failure: Int? = null) {
        setBusy(false)
        password.text.clear()
        code.text.clear()
        if (failure != null) {
            error.setText(failure)
            error.visibility = View.VISIBLE
        }
    }
}
