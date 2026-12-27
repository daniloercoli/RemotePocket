package com.ercoliconsulting.mydesk

/** Offer once per app opening, unless the user explicitly asks again. */
internal class ManualConnectionPrompt {
    private enum class Offer { AUTOMATIC, REQUESTED, HANDLED }
    private var offer = Offer.AUTOMATIC

    fun shouldShow(available: Boolean, alreadyConnecting: Boolean, persistent: Boolean = false): Boolean {
        if (alreadyConnecting || (persistent && offer == Offer.AUTOMATIC)) respond()
        return available && offer != Offer.HANDLED
    }

    fun request() { offer = Offer.REQUESTED }
    fun respond() { offer = Offer.HANDLED }
    fun reset() { offer = Offer.AUTOMATIC }
}
