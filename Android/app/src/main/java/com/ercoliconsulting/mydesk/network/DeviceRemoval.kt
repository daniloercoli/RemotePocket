package com.ercoliconsulting.mydesk.network

import android.util.JsonReader
import android.util.JsonToken
import com.ercoliconsulting.mydesk.BuildConfig
import com.ercoliconsulting.mydesk.storage.DeviceConfig
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** A transport or authorization error alone is never permission to erase a pairing. */
internal fun removalRequest(config: DeviceConfig): Request? {
    val origin = validatedBackendUrl(config.backendUrl, BuildConfig.DEBUG)?.toHttpUrlOrNull() ?: return null
    if (!origin.isHttps && !(BuildConfig.DEBUG && origin.host == "127.0.0.1")) return null
    if (!config.deviceId.matches(Regex("dev_[A-Za-z0-9_-]+")) || config.deviceToken.isBlank()) return null
    val url = origin.newBuilder().addPathSegments("api/devices")
        .addPathSegment(config.deviceId).addPathSegment("removal-status").build()
    return Request.Builder().url(url)
        .header("Authorization", "Bearer ${config.deviceToken}")
        .header("Cache-Control", "no-store")
        .post(ByteArray(0).toRequestBody()).build()
}

internal fun Response.confirmsRemoval(deviceId: String): Boolean {
    if (code != 200 || priorResponse != null) return false
    val type = body?.contentType() ?: return false
    if (type.type != "application" || type.subtype != "json") return false
    return try {
        val text = peekBody(1025).use {
            if (it.contentLength() > 1024) return false
            it.string()
        }
        JsonReader(text.reader()).use { reader ->
            val expected = mutableMapOf("device_id" to deviceId, "status" to "deleted")
            reader.beginObject()
            while (reader.hasNext()) {
                val value = expected.remove(reader.nextName()) ?: return false
                if (reader.peek() != JsonToken.STRING || reader.nextString() != value) return false
            }
            reader.endObject()
            expected.isEmpty() && reader.peek() == JsonToken.END_DOCUMENT
        }
    } catch (_: Exception) { false }
}
