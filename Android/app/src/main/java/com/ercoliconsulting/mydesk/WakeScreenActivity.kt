package com.ercoliconsulting.mydesk

import android.app.Activity
import android.os.Bundle
import android.view.Gravity
import android.widget.FrameLayout
import android.widget.TextView

/** Briefly wake the display, leaving the system lock screen in charge of unlocking. */
class WakeScreenActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (AgentController.state != AgentController.State.ACTIVE) {
            finish()
            return
        }
        window.setBackgroundDrawableResource(R.color.primary)
        val notice = TextView(this).apply {
            gravity = Gravity.CENTER
            textSize = 18f
            setText(R.string.screen_wake_notice)
            setTextColor(getColor(android.R.color.white))
            setCompoundDrawablesWithIntrinsicBounds(0, R.drawable.brand_mark, 0, 0)
            compoundDrawablePadding = (16 * resources.displayMetrics.density).toInt()
        }
        val wrap = FrameLayout.LayoutParams.WRAP_CONTENT
        setContentView(notice, FrameLayout.LayoutParams(wrap, wrap, Gravity.CENTER))
        notice.postDelayed({ finish() }, 1500)
    }
}
