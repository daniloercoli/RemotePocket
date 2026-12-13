package com.ercoliconsulting.mydesk

import android.app.Dialog
import android.content.Context
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import kotlin.math.roundToInt

internal class SupportDialog private constructor(
    context: Context,
    layout: Int,
    private val expiresAt: Long?,
    onDecision: (Boolean) -> Unit,
) : Dialog(context, R.style.SupportDialogTheme) {
    init {
        setContentView(layout)
        setCanceledOnTouchOutside(true)
        setOnCancelListener { onDecision(false) }
        findViewById<View>(R.id.decline).setOnClickListener { cancel() }
        findViewById<View>(R.id.confirm).setOnClickListener {
            if (isShowing) {
                dismiss()
                onDecision(true)
            }
        }
    }

    private val clock = object : Runnable {
        override fun run() {
            val remaining = (expiresAt ?: return) - SystemClock.elapsedRealtime()
            if (remaining <= 0) {
                cancel()
                return
            }
            val seconds = (remaining + 999) / 1000
            val label = findViewById<TextView>(R.id.time_remaining)
            label.text = context.getString(R.string.e2ee_remaining, seconds / 60, seconds % 60)
            label.postDelayed(this, (remaining - 1) % 1000 + 1)
        }
    }

    override fun onStart() {
        super.onStart()
        val resources = context.resources
        val widthDp = (resources.configuration.screenWidthDp - 36).coerceIn(1, 420)
        window?.setLayout((widthDp * resources.displayMetrics.density).roundToInt(), ViewGroup.LayoutParams.WRAP_CONTENT)
        if (expiresAt != null) findViewById<View>(R.id.time_remaining).post(clock)
    }

    override fun onStop() {
        if (expiresAt != null) findViewById<View>(R.id.time_remaining).removeCallbacks(clock)
        super.onStop()
    }

    companion object {
        fun connection(context: Context, server: String, onDecision: (Boolean) -> Unit) =
            SupportDialog(context, R.layout.dialog_connection, null, onDecision).apply {
                setTitle(R.string.connect_on_open_title)
                findViewById<TextView>(R.id.connection_address).text = server
            }

        fun consent(context: Context, request: E2eeConsentController.Request, onDecision: (Boolean) -> Unit) =
            SupportDialog(context, R.layout.dialog_consent, request.expiresAt, onDecision).apply {
                setTitle(R.string.e2ee_approve_title)
                findViewById<TextView>(R.id.browser_fingerprint).text = formatFingerprint(request.browserFingerprint)
                findViewById<TextView>(R.id.device_fingerprint).text = formatFingerprint(request.deviceFingerprint)
            }

        private fun formatFingerprint(value: String) =
            value.chunked(4).chunked(4).joinToString("\n") { it.joinToString(" ") }
    }
}
