package com.ercoliconsulting.mydesk.accessibility

import android.accessibilityservice.AccessibilityService
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class GlobalActionsTest {
    @Test
    fun wakeIsOnlyAcceptedForStandardSessions() {
        assertEquals(true, isSupportedAction("WAKE_SCREEN", video = false))
        assertEquals(false, isSupportedAction("WAKE_SCREEN", video = true))
        assertNull(globalActionId("WAKE_SCREEN"))
        for (video in listOf(false, true)) {
            assertEquals(true, isSupportedAction("HOME", video))
            assertEquals(false, isSupportedAction("home", video))
            assertEquals(false, isSupportedAction("LOCK_SCREEN", video))
        }
    }

    @Test
    fun quickSettingsUsesTheAndroidQuickSettingsAction() {
        assertEquals(AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS, globalActionId("QUICK_SETTINGS"))
    }

    @Test
    fun existingProtocolActionsKeepTheirAndroidMeaning() {
        val expected = mapOf(
            "BACK" to AccessibilityService.GLOBAL_ACTION_BACK,
            "HOME" to AccessibilityService.GLOBAL_ACTION_HOME,
            "RECENTS" to AccessibilityService.GLOBAL_ACTION_RECENTS,
            "NOTIFICATIONS" to AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS,
        )
        expected.forEach { (action, androidId) -> assertEquals(action, androidId, globalActionId(action)) }
        assertEquals(AccessibilityService.GLOBAL_ACTION_HOME, globalActionId("home"))
    }

    @Test
    fun unknownActionsCannotTriggerAnAndroidAction() {
        for (action in listOf("", "LOCK_SCREEN", "GLOBAL_ACTION_HOME", "QUICK_SETTINGS_EXTRA")) {
            assertNull(action, globalActionId(action))
        }
    }
}
