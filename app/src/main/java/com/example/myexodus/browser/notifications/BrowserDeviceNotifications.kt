package com.example.myexodus.browser.notifications

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.example.myexodus.MainActivity
import com.example.myexodus.R
import com.example.myexodus.notifications.NotificationAccess

/** Plan §8.9's new-device notification after a successful pairing. Carries only the browser
 *  label and family the user just approved — no keys, account state or activity. */
object BrowserDeviceNotifications {
    private const val CHANNEL_ID = "browser_devices"
    private const val ID_PAIRED = 4300

    @SuppressLint("MissingPermission")
    fun notifyDevicePaired(context: Context, browserLabel: String, browserFamily: String) {
        if (!NotificationAccess.canPost(context)) return
        ensureChannel(context)
        val family = context.getString(familyLabelRes(browserFamily))
        val title = context.getString(R.string.browser_notification_paired_title)
        val text = context.getString(R.string.browser_notification_paired_body, browserLabel, family)
        val openApp = PendingIntent.getActivity(
            context,
            ID_PAIRED,
            Intent(context, MainActivity::class.java)
                .addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP,
                ),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(text)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(openApp)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(context, CHANNEL_ID)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle(title)
                    .setContentText(text)
                    .build(),
            )
            .build()
        NotificationManagerCompat.from(context).notify(ID_PAIRED, notification)
    }

    fun familyLabelRes(browserFamily: String): Int = when (browserFamily) {
        "firefox" -> R.string.browser_family_firefox
        else -> R.string.browser_family_chromium
    }

    private fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    context.getString(R.string.browser_notification_channel),
                    NotificationManager.IMPORTANCE_DEFAULT,
                ),
            )
        }
    }
}
