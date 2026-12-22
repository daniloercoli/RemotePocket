package com.ercoliconsulting.mydesk.projection

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.IBinder
import com.ercoliconsulting.mydesk.AgentController
import com.ercoliconsulting.mydesk.MainActivity
import com.ercoliconsulting.mydesk.R
import java.util.UUID

/** Main-thread handoff. No permission Intent is persisted or sent through signaling. */
internal object ProjectionConsent {
    class Request(
        val sessionId: String,
        val browser: String,
        val start: (ProjectionService, Intent) -> Unit,
        val stop: (String) -> Unit,
    ) {
        val id = UUID.randomUUID().toString()
        var launched = false
        var grant: Intent? = null
        var service: ProjectionService? = null
    }

    var current: Request? = null
        private set
    val pending get() = current?.takeUnless { it.launched }

    fun request(request: Request) {
        check(current == null)
        current = request
        AgentController.publish(AgentController.state)
    }

    fun launch(activity: Activity, id: String, requestCode: Int) {
        val request = pending?.takeIf { it.id == id } ?: return
        try {
            val manager = activity.getSystemService(MediaProjectionManager::class.java)
            val intent = if (Build.VERSION.SDK_INT >= 34)
                manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
            else manager.createScreenCaptureIntent()
            request.launched = true
            activity.startActivityForResult(intent, requestCode)
        } catch (_: Exception) { request.stop("projection_failed") }
    }

    fun result(activity: Activity, id: String, data: Intent?) {
        val request = current?.takeIf { it.id == id && it.launched && it.grant == null && it.service == null } ?: return
        if (data == null) { request.stop("projection_denied"); return }
        request.grant = data
        try {
            activity.startForegroundService(Intent(activity, ProjectionService::class.java).putExtra("request", id))
        } catch (_: Exception) { request.stop("projection_failed") }
    }

    fun close(sessionId: String) {
        val request = current?.takeIf { it.sessionId == sessionId } ?: return
        current = null
        request.grant = null
        request.service?.finishProjection()
        request.service = null
        AgentController.publish(AgentController.state)
    }
}

class ProjectionService : Service() {
    private var running: String? = null
    private var listening = false
    private val lockReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == Intent.ACTION_SCREEN_OFF) stopSharing()
        }
    }

    private fun stopSharing() {
        ProjectionConsent.current?.takeIf { it.id == running }?.stop?.invoke("projection_stopped")
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val id = intent?.getStringExtra("request")
        if (intent?.action == "stop") {
            if (id == running) stopSharing()
            if (running == null) stopSelfResult(startId)
            return START_NOT_STICKY
        }
        val request = ProjectionConsent.current
        val data = request?.grant
        if (request == null || request.id != id || data == null || running != null) {
            if (running == null) stopSelfResult(startId)
            return START_NOT_STICKY
        }
        request.grant = null
        request.service = this
        running = request.id
        try {
            val channel = "screen_sharing"
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(channel, getString(R.string.live_title), NotificationManager.IMPORTANCE_LOW)
            )
            val pendingFlags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            val stop = PendingIntent.getService(this, request.id.hashCode(),
                Intent(this, ProjectionService::class.java).setAction("stop").putExtra("request", request.id), pendingFlags)
            val open = PendingIntent.getActivity(this, 0,
                Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), pendingFlags)
            val notification = Notification.Builder(this, channel)
                .setSmallIcon(R.drawable.ic_settings)
                .setContentTitle(getString(R.string.live_sharing))
                .setContentText(getString(R.string.live_notice))
                .setContentIntent(open).setOngoing(true)
                .addAction(Notification.Action.Builder(null, getString(R.string.live_stop), stop).build())
                .build()
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(40, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            } else startForeground(40, notification)
            registerReceiver(lockReceiver, IntentFilter(Intent.ACTION_SCREEN_OFF))
            listening = true
            request.start(this, data)
        } catch (_: Exception) { request.stop("projection_failed") }
        return START_NOT_STICKY
    }

    fun finishProjection() {
        running = null
        if (listening) { unregisterReceiver(lockReceiver); listening = false }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        stopSharing()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
