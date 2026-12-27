package com.ercoliconsulting.mydesk.accessibility

import android.accessibilityservice.AccessibilityService

internal fun isSupportedAction(action: String, video: Boolean): Boolean =
    if (action == "WAKE_SCREEN") !video else action == action.uppercase() && globalActionId(action) != null

/** Translate the remote-control protocol into Android's accessibility action IDs. */
internal fun globalActionId(action: String): Int? = when (action.uppercase()) {
    "BACK" -> AccessibilityService.GLOBAL_ACTION_BACK
    "HOME" -> AccessibilityService.GLOBAL_ACTION_HOME
    "RECENTS" -> AccessibilityService.GLOBAL_ACTION_RECENTS
    "NOTIFICATIONS" -> AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS
    "QUICK_SETTINGS" -> AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS
    else -> null
}
