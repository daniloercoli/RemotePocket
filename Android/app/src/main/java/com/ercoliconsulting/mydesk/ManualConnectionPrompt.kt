package com.ercoliconsulting.mydesk

/** Offer once per app opening, unless the user explicitly asks again. */
internal class ManualConnectionPrompt {
    private var handled = false

    fun shouldShow(available: Boolean, alreadyConnecting: Boolean): Boolean {
        if (alreadyConnecting) handled = true
        return available && !handled
    }

    fun respond() { handled = true }
    fun reset() { handled = false }
}
