package app.cindy.agentactivity

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

object AgentActivityDelivery {
  const val MIN_LIVE_UPDATES_SDK = 36
  const val CHANNEL_ID = "cindy-agent-live-updates"
  const val NOTIFICATION_ID = 7042
  const val ACTION_DISMISSED = "app.cindy.agentactivity.DISMISSED"
  const val ACTION_EXPIRED = "app.cindy.agentactivity.EXPIRED"
  const val STALE_DISMISS_GRACE_MS = 20_000L

  private const val EXPIRY_REQUEST_CODE = NOTIFICATION_ID + 2

  private const val STORE = "cindy-agent-activity"
  private const val KEY_ACCOUNT_SCOPE = "accountScope"
  private const val KEY_USER_ID = "userId"
  private const val KEY_CHANNEL_NAME = "channelName"
  private const val KEY_PREFERENCE_ENABLED = "preferenceEnabled"
  private const val KEY_DISMISSED_ACCOUNT = "dismissedAccount"
  private const val KEY_REMOTE_VERSION = "remoteVersion"
  private const val KEY_REMOTE_TIMESTAMP = "remoteTimestamp"
  private const val KEY_REMOTE_RECEIVED_AT_MS = "remoteReceivedAtMs"
  private const val KEY_ACTIVE = "active"
  private const val KEY_IS_STALE = "isStale"
  private const val KEY_CONFIRMED_AT = "confirmedAt"
  private const val KEY_STALE_AT = "staleAt"
  private const val KEY_CANCEL_AT_MS = "cancelAtMs"
  private const val KEY_LAST_CONTENT = "lastContent"
  private const val ACTION_PROMOTION_SETTINGS = "android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS"
  private const val EXPO_ICON_META_KEY = "expo.modules.notifications.default_notification_icon"

  @Volatile var registrationChanged: (() -> Unit)? = null
  @Volatile var foregroundConflict: (() -> Unit)? = null
  @Volatile private var foregroundActive = false
  @Volatile private var foregroundObservedAtMs = 0L
  @Volatile private var lastRecheckedRemoteKey: String? = null

  fun isSupported(): Boolean = Build.VERSION.SDK_INT >= MIN_LIVE_UPDATES_SDK

  @Synchronized fun setForegroundActive(active: Boolean) {
    foregroundActive = active
    if (!active) {
      foregroundObservedAtMs = 0L
      lastRecheckedRemoteKey = null
    }
  }

  @Synchronized fun canPostPromoted(context: Context): Boolean {
    if (!isSupported()) return false
    val manager = NotificationManagerCompat.from(context)
    return manager.areNotificationsEnabled() && manager.canPostPromotedNotifications()
  }

  @Synchronized fun configureAccount(
    context: Context,
    accountScope: String?,
    userId: String?,
    channelName: String?,
  ) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val previous = prefs.getString(KEY_ACCOUNT_SCOPE, null)
    val resolvedChannelName = channelName?.trim().takeIf { !it.isNullOrEmpty() }
      ?: prefs.getString(KEY_CHANNEL_NAME, null)
      ?: "Live Updates"
    val editor = prefs.edit()
      .putString(KEY_ACCOUNT_SCOPE, accountScope)
      .putString(KEY_USER_ID, userId?.takeIf { it.isNotEmpty() })
      .putString(KEY_CHANNEL_NAME, resolvedChannelName)
    if (previous != accountScope) {
      foregroundObservedAtMs = 0L
      lastRecheckedRemoteKey = null
      clearActiveFields(editor, clearDismissed = true, clearVersion = true)
      cancelNotification(context)
    }
    editor.apply()
    if (isSupported() && !accountScope.isNullOrEmpty()) {
      ensureChannel(context, resolvedChannelName)
    }
    registrationChanged?.invoke()
  }

  @Synchronized fun setPreferenceEnabled(context: Context, enabled: Boolean) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val previous = prefs.getBoolean(KEY_PREFERENCE_ENABLED, true)
    val editor = prefs.edit().putBoolean(KEY_PREFERENCE_ENABLED, enabled)
    if (!enabled) {
      clearActiveFields(editor, clearDismissed = true, clearVersion = false)
      cancelNotification(context)
    }
    editor.apply()
    if (previous != enabled || !enabled) {
      registrationChanged?.invoke()
    }
  }

  @Synchronized fun setState(context: Context, json: String?) {
    if (!isSupported()) return
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (json == null) {
      endAndReset(context, prefs)
      return
    }
    val envelope = AgentActivityStateModel.parseLocalEnvelope(json)
    if (envelope == null) {
      endAndReset(context, prefs)
      return
    }
    val accountScope = prefs.getString(KEY_ACCOUNT_SCOPE, null)
    if (accountScope != envelope.accountId) return
    if (!prefs.getBoolean(KEY_PREFERENCE_ENABLED, true)) return
    if (prefs.getString(KEY_DISMISSED_ACCOUNT, null) == envelope.accountId) return
    val nowMs = System.currentTimeMillis()
    val nowSec = nowMs / 1000.0
    val remainingMs = envelope.state.freshnessSeconds * 1000L
    val staleAtSec = nowSec + envelope.state.freshnessSeconds.toDouble()
    val wasActive = prefs.getBoolean(KEY_ACTIVE, false)
    val posted = postNotification(
      context,
      prefs,
      envelope.state,
      stale = false,
      timeoutAfterMs = remainingMs + STALE_DISMISS_GRACE_MS,
    )
    if (!posted) return
    prefs.edit()
      .putBoolean(KEY_ACTIVE, true)
      .putBoolean(KEY_IS_STALE, false)
      .putString(KEY_CONFIRMED_AT, nowSec.toString())
      .putString(KEY_STALE_AT, staleAtSec.toString())
      .remove(KEY_CANCEL_AT_MS)
      .putString(KEY_LAST_CONTENT, serializeContent(envelope.state))
      .apply()
    scheduleExpiryAlarm(context, nowMs + remainingMs)
    if (!wasActive) registrationChanged?.invoke()
  }

  @Synchronized fun updateForeground(
    context: Context,
    accountScope: String,
    json: String?,
    observedAtMs: Double,
  ) {
    if (!isSupported()) return
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val persistedScope = prefs.getString(KEY_ACCOUNT_SCOPE, null)
    if (persistedScope != accountScope) return
    if (!prefs.getBoolean(KEY_PREFERENCE_ENABLED, true)) return
    if (!observedAtMs.isFinite()) return
    val observedMs = observedAtMs.toLong()
    foregroundActive = true
    val lastRemoteTimestamp = prefs.getLong(KEY_REMOTE_TIMESTAMP, -1L)
    val lastRemoteReceivedAtMs = prefs.getLong(KEY_REMOTE_RECEIVED_AT_MS, -1L)
    if (AgentActivityStateModel.isForegroundObservationOlderThanRemote(
        observedMs,
        lastRemoteTimestamp,
        lastRemoteReceivedAtMs,
      )
    ) {
      val remoteVersion = prefs.getString(KEY_REMOTE_VERSION, "") ?: ""
      notifyForegroundConflict("$remoteVersion:$lastRemoteTimestamp:$lastRemoteReceivedAtMs")
      return
    }
    foregroundObservedAtMs = maxOf(foregroundObservedAtMs, observedMs)
    if (json == null) {
      endAndReset(context, prefs)
      return
    }
    val state = AgentActivityStateModel.parseForegroundState(json)
    if (state == null) {
      endAndReset(context, prefs)
      return
    }
    if (prefs.getString(KEY_DISMISSED_ACCOUNT, null) == accountScope) return
    val nowMs = System.currentTimeMillis()
    val confirmedSec = observedMs / 1000.0
    val staleAtSec = confirmedSec + state.freshnessSeconds.toDouble()
    val remainingMs = AgentActivityStateModel.computeRemainingFreshnessMs(nowMs, staleAtSec)
    if (remainingMs == null) {
      expireAndCancel(context, prefs)
      return
    }
    val wasActive = prefs.getBoolean(KEY_ACTIVE, false)
    val posted = postNotification(
      context,
      prefs,
      state,
      stale = false,
      timeoutAfterMs = remainingMs + STALE_DISMISS_GRACE_MS,
    )
    if (!posted) return
    prefs.edit()
      .putBoolean(KEY_ACTIVE, true)
      .putBoolean(KEY_IS_STALE, false)
      .putString(KEY_CONFIRMED_AT, confirmedSec.toString())
      .putString(KEY_STALE_AT, staleAtSec.toString())
      .remove(KEY_CANCEL_AT_MS)
      .putString(KEY_LAST_CONTENT, serializeContent(state))
      .apply()
    scheduleExpiryAlarm(context, nowMs + remainingMs)
    if (!wasActive) registrationChanged?.invoke()
  }

  @Synchronized fun markStale(context: Context) {
    if (!isSupported()) return
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (!prefs.getBoolean(KEY_ACTIVE, false)) return
    transitionToStale(context, prefs, System.currentTimeMillis())
  }

  @Synchronized fun onExpiryAlarm(context: Context) {
    if (!isSupported()) return
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (!prefs.getBoolean(KEY_ACTIVE, false)) {
      cancelExpiryAlarm(context)
      return
    }
    if (!isNotificationCurrentlyPosted(context, prefs)) {
      expireAndCancel(context, prefs)
      return
    }
    val nowMs = System.currentTimeMillis()
    val staleAtSec = readNullableDouble(prefs, KEY_STALE_AT)
    val alreadyStale = prefs.getBoolean(KEY_IS_STALE, false)
    val cancelAtMs = readNullableLong(prefs, KEY_CANCEL_AT_MS)
    when (AgentActivityStateModel.evaluateExpiry(nowMs, staleAtSec, alreadyStale, cancelAtMs, STALE_DISMISS_GRACE_MS)) {
      ExpiryAction.FRESH -> {
        val nextAtMs = if (alreadyStale) cancelAtMs else staleAtSec?.let { (it * 1000.0).toLong() }
        if (nextAtMs != null && nextAtMs > nowMs) scheduleExpiryAlarm(context, nextAtMs)
      }
      ExpiryAction.MARK_STALE -> transitionToStale(context, prefs, nowMs)
      ExpiryAction.EXPIRE_CANCEL -> expireAndCancel(context, prefs)
    }
  }

  @JvmStatic @Synchronized fun applyRemote(context: Context, payloadJson: String): Boolean {
    if (!isSupported()) return false
    val envelope = AgentActivityStateModel.parseRemoteEnvelope(payloadJson) ?: return false
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val accountScope = prefs.getString(KEY_ACCOUNT_SCOPE, null)
    if (accountScope.isNullOrEmpty() || accountScope != envelope.accountScope) return false
    val userId = prefs.getString(KEY_USER_ID, null)
    if (!userId.isNullOrEmpty() && envelope.recipientId.isNotEmpty() && userId != envelope.recipientId) {
      return false
    }
    if (!prefs.getBoolean(KEY_PREFERENCE_ENABLED, true)) {
      cancelNotification(context)
      return false
    }
    val previousVersion = prefs.getString(KEY_REMOTE_VERSION, "") ?: ""
    val previousTimestamp = prefs.getLong(KEY_REMOTE_TIMESTAMP, -1L)
    if (AgentActivityStateModel.isRemoteUpdateStale(
        envelope.version,
        envelope.timestampSec,
        previousVersion,
        previousTimestamp,
      )
    ) {
      return false
    }
    if (foregroundActive && foregroundObservedAtMs > 0L && envelope.timestampSec < foregroundObservedAtMs / 1000L) {
      return false
    }
    val nowMs = System.currentTimeMillis()
    val remoteKey = "${envelope.version}:${envelope.timestampSec}:$nowMs"
    if (envelope.event == "end" || envelope.state == null) {
      val editor = prefs.edit()
        .putString(KEY_REMOTE_VERSION, envelope.version)
        .putLong(KEY_REMOTE_TIMESTAMP, envelope.timestampSec)
        .putLong(KEY_REMOTE_RECEIVED_AT_MS, nowMs)
      clearActiveFields(editor, clearDismissed = true, clearVersion = false)
      editor.apply()
      cancelNotification(context)
      notifyForegroundConflict(remoteKey)
      registrationChanged?.invoke()
      return true
    }
    val wasActive = isNotificationCurrentlyPosted(context, prefs)
    if (!wasActive && prefs.getString(KEY_DISMISSED_ACCOUNT, null) == accountScope) {
      prefs.edit()
        .putString(KEY_REMOTE_VERSION, envelope.version)
        .putLong(KEY_REMOTE_TIMESTAMP, envelope.timestampSec)
        .apply()
      return false
    }
    val confirmedSec = envelope.timestampSec.toDouble()
    val staleAtSec = (envelope.staleAtSec ?: (envelope.timestampSec + envelope.state.freshnessSeconds)).toDouble()
    val remainingMs = AgentActivityStateModel.computeRemainingFreshnessMs(nowMs, staleAtSec)
    if (remainingMs == null) {
      val existingConfirmedAt = readNullableDouble(prefs, KEY_CONFIRMED_AT)
      val editor = prefs.edit()
        .putString(KEY_REMOTE_VERSION, envelope.version)
        .putLong(KEY_REMOTE_TIMESTAMP, envelope.timestampSec)
      if ((wasActive || prefs.getBoolean(KEY_ACTIVE, false)) && (existingConfirmedAt == null || confirmedSec >= existingConfirmedAt)) {
        editor.putLong(KEY_REMOTE_RECEIVED_AT_MS, nowMs)
        clearActiveFields(editor, clearDismissed = false, clearVersion = false)
        editor.apply()
        cancelNotification(context)
        notifyForegroundConflict(remoteKey)
        registrationChanged?.invoke()
      } else {
        editor.apply()
      }
      return false
    }
    val previousContent = prefs.getString(KEY_LAST_CONTENT, null)
    val serialized = serializeContent(envelope.state)
    val posted = postNotification(
      context,
      prefs,
      envelope.state,
      stale = false,
      timeoutAfterMs = remainingMs + STALE_DISMISS_GRACE_MS,
    )
    if (!posted) return false
    prefs.edit()
      .putString(KEY_REMOTE_VERSION, envelope.version)
      .putLong(KEY_REMOTE_TIMESTAMP, envelope.timestampSec)
      .putLong(KEY_REMOTE_RECEIVED_AT_MS, nowMs)
      .putBoolean(KEY_ACTIVE, true)
      .putBoolean(KEY_IS_STALE, false)
      .putString(KEY_CONFIRMED_AT, confirmedSec.toString())
      .putString(KEY_STALE_AT, staleAtSec.toString())
      .remove(KEY_CANCEL_AT_MS)
      .putString(KEY_LAST_CONTENT, serialized)
      .apply()
    scheduleExpiryAlarm(context, nowMs + remainingMs)
    if (previousContent == null || previousContent != serialized) {
      notifyForegroundConflict(remoteKey)
    }
    if (!wasActive) registrationChanged?.invoke()
    return true
  }

  @Synchronized fun onDismissed(context: Context) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val accountScope = prefs.getString(KEY_ACCOUNT_SCOPE, null)
    val editor = prefs.edit()
      .putString(KEY_DISMISSED_ACCOUNT, accountScope)
    clearActiveFields(editor, clearDismissed = false, clearVersion = false)
    editor.apply()
    cancelExpiryAlarm(context)
    registrationChanged?.invoke()
  }

  @Synchronized fun registration(context: Context): Map<String, Any?> {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val supported = isSupported()
    val accountScope = prefs.getString(KEY_ACCOUNT_SCOPE, null)
    val manager = NotificationManagerCompat.from(context)
    val notificationsEnabled = manager.areNotificationsEnabled()
    val canPost = supported && notificationsEnabled && manager.canPostPromotedNotifications()
    var active = supported && isNotificationCurrentlyPosted(context, prefs)
    if (!canPost && (active || prefs.getBoolean(KEY_ACTIVE, false))) {
      cancelNotification(context)
      val editor = prefs.edit()
      clearActiveFields(editor, clearDismissed = false, clearVersion = false)
      editor.apply()
      active = false
    } else if (!active && prefs.getBoolean(KEY_ACTIVE, false)) {
      val editor = prefs.edit()
      clearActiveFields(editor, clearDismissed = false, clearVersion = false)
      editor.apply()
      active = false
    }
    val nowMs = System.currentTimeMillis()
    if (active && canPost) {
      val currentStaleAt = readNullableDouble(prefs, KEY_STALE_AT)
      val currentIsStale = prefs.getBoolean(KEY_IS_STALE, false)
      val currentCancelAt = readNullableLong(prefs, KEY_CANCEL_AT_MS)
      when (AgentActivityStateModel.evaluateExpiry(nowMs, currentStaleAt, currentIsStale, currentCancelAt, STALE_DISMISS_GRACE_MS)) {
        ExpiryAction.EXPIRE_CANCEL -> {
          val editor = prefs.edit()
          clearActiveFields(editor, clearDismissed = false, clearVersion = false)
          editor.apply()
          cancelNotification(context)
          active = false
        }
        ExpiryAction.MARK_STALE -> {
          if (!applyStaleVisual(context, prefs, nowMs)) {
            val editor = prefs.edit()
            clearActiveFields(editor, clearDismissed = false, clearVersion = false)
            editor.apply()
            cancelNotification(context)
            active = false
          }
        }
        ExpiryAction.FRESH -> {
        }
      }
    }
    val confirmedAt = readNullableDouble(prefs, KEY_CONFIRMED_AT)
    val staleAt = readNullableDouble(prefs, KEY_STALE_AT)
    val nowSec = nowMs / 1000.0
    val isStale = active && (prefs.getBoolean(KEY_IS_STALE, false) || (staleAt != null && staleAt <= nowSec))
    val dismissed = accountScope != null && prefs.getString(KEY_DISMISSED_ACCOUNT, null) == accountScope
    return mapOf(
      "platform" to "android",
      "supported" to supported,
      "accountScope" to accountScope,
      "enabled" to canPost,
      "notificationsEnabled" to notificationsEnabled,
      "canPostPromoted" to canPost,
      "active" to active,
      "startToken" to null,
      "updateToken" to null,
      "activityId" to if (active) "android-$NOTIFICATION_ID" else null,
      "dismissed" to dismissed,
      "supportsInputPushToken" to false,
      "isStale" to isStale,
      "confirmedAt" to confirmedAt,
      "staleAt" to staleAt,
    )
  }

  fun openSystemSettings(context: Context): Boolean {
    val notificationsEnabled = NotificationManagerCompat.from(context).areNotificationsEnabled()
    val promotionIntent = Intent(ACTION_PROMOTION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val notificationIntent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
      .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val detailsIntent = Intent(
      Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
      Uri.fromParts("package", context.packageName, null),
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val candidates = buildList {
      if (isSupported() && notificationsEnabled) add(promotionIntent)
      add(notificationIntent)
      if (isSupported() && !notificationsEnabled) add(promotionIntent)
      add(detailsIntent)
    }
    for (intent in candidates) {
      try {
        if (intent.resolveActivity(context.packageManager) != null) {
          context.startActivity(intent)
          return true
        }
      } catch (_: Exception) {
      }
    }
    return false
  }

  private fun endAndReset(context: Context, prefs: android.content.SharedPreferences) {
    val editor = prefs.edit()
    clearActiveFields(editor, clearDismissed = true, clearVersion = false)
    editor.apply()
    cancelNotification(context)
    registrationChanged?.invoke()
  }

  private fun expireAndCancel(context: Context, prefs: android.content.SharedPreferences) {
    val editor = prefs.edit()
    clearActiveFields(editor, clearDismissed = false, clearVersion = false)
    editor.apply()
    cancelNotification(context)
    registrationChanged?.invoke()
  }

  private fun transitionToStale(context: Context, prefs: android.content.SharedPreferences, nowMs: Long) {
    if (!applyStaleVisual(context, prefs, nowMs)) {
      expireAndCancel(context, prefs)
      return
    }
    registrationChanged?.invoke()
  }

  private fun applyStaleVisual(
    context: Context,
    prefs: android.content.SharedPreferences,
    nowMs: Long,
  ): Boolean {
    val raw = prefs.getString(KEY_LAST_CONTENT, null) ?: return false
    val state = AgentActivityStateModel.parseForegroundState(raw) ?: return false
    val posted = postNotification(context, prefs, state, stale = true, timeoutAfterMs = STALE_DISMISS_GRACE_MS)
    if (!posted) return false
    val cancelAtMs = nowMs + STALE_DISMISS_GRACE_MS
    prefs.edit()
      .putBoolean(KEY_IS_STALE, true)
      .putString(KEY_STALE_AT, "0")
      .putLong(KEY_CANCEL_AT_MS, cancelAtMs)
      .apply()
    scheduleExpiryAlarm(context, cancelAtMs)
    return true
  }

  private fun notifyForegroundConflict(remoteKey: String) {
    if (!foregroundActive) return
    if (remoteKey.isEmpty() || remoteKey == lastRecheckedRemoteKey) return
    lastRecheckedRemoteKey = remoteKey
    foregroundConflict?.invoke()
  }

  private fun clearActiveFields(
    editor: android.content.SharedPreferences.Editor,
    clearDismissed: Boolean,
    clearVersion: Boolean,
  ) {
    editor
      .putBoolean(KEY_ACTIVE, false)
      .putBoolean(KEY_IS_STALE, false)
      .remove(KEY_CONFIRMED_AT)
      .remove(KEY_STALE_AT)
      .remove(KEY_CANCEL_AT_MS)
      .remove(KEY_LAST_CONTENT)
    if (clearDismissed) editor.remove(KEY_DISMISSED_ACCOUNT)
    if (clearVersion) {
      editor.remove(KEY_REMOTE_VERSION)
      editor.remove(KEY_REMOTE_TIMESTAMP)
      editor.remove(KEY_REMOTE_RECEIVED_AT_MS)
    }
  }

  private fun isNotificationCurrentlyPosted(
    context: Context,
    prefs: android.content.SharedPreferences,
  ): Boolean {
    if (!prefs.getBoolean(KEY_ACTIVE, false)) return false
    return try {
      val manager = context.getSystemService(NotificationManager::class.java) ?: return false
      manager.activeNotifications.any { it.id == NOTIFICATION_ID }
    } catch (_: Exception) {
      prefs.getBoolean(KEY_ACTIVE, false)
    }
  }

  private fun ensureChannel(context: Context, name: String) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val channel = NotificationChannel(CHANNEL_ID, name, NotificationManager.IMPORTANCE_DEFAULT).apply {
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
      lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
    }
    manager.createNotificationChannel(channel)
  }

  @SuppressLint("MissingPermission")
  private fun postNotification(
    context: Context,
    prefs: android.content.SharedPreferences,
    state: AgentActivityContent,
    stale: Boolean,
    timeoutAfterMs: Long,
  ): Boolean {
    val manager = NotificationManagerCompat.from(context)
    if (!manager.areNotificationsEnabled() || !manager.canPostPromotedNotifications()) {
      cancelNotification(context)
      return false
    }
    val channelName = prefs.getString(KEY_CHANNEL_NAME, null) ?: "Live Updates"
    ensureChannel(context, channelName)
    val presentation = AgentActivityStateModel.buildPresentation(state, stale)
    val builder = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(resolveSmallIcon(context))
      .setContentTitle(presentation.title)
      .setContentText(presentation.text)
      .setShortCriticalText(presentation.shortCriticalText)
      .setOngoing(true)
      .setRequestPromotedOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setAutoCancel(false)
      .setTimeoutAfter(timeoutAfterMs.coerceAtLeast(1_000L))
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setDeleteIntent(buildDismissIntent(context))
    buildContentIntent(context, presentation.deepLinkUrl)?.let { builder.setContentIntent(it) }
    if (presentation.isIndeterminateProgress) {
      builder.setStyle(NotificationCompat.ProgressStyle().setProgressIndeterminate(true))
    }
    if (state.companion != null && state.status == "attention") {
      buildCompanionBitmap(state.companion)?.let { builder.setLargeIcon(it) }
    }
    return try {
      manager.notify(NOTIFICATION_ID, builder.build())
      true
    } catch (_: SecurityException) {
      false
    } catch (_: Exception) {
      false
    }
  }

  private fun cancelNotification(context: Context) {
    cancelExpiryAlarm(context)
    try {
      NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID)
    } catch (_: Exception) {
    }
  }

  private fun scheduleExpiryAlarm(context: Context, triggerAtMs: Long) {
    try {
      val alarmManager = context.getSystemService(AlarmManager::class.java) ?: return
      alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, buildExpiryIntent(context))
    } catch (_: Exception) {
    }
  }

  private fun cancelExpiryAlarm(context: Context) {
    try {
      val alarmManager = context.getSystemService(AlarmManager::class.java) ?: return
      alarmManager.cancel(buildExpiryIntent(context))
    } catch (_: Exception) {
    }
  }

  private fun buildExpiryIntent(context: Context): PendingIntent {
    val intent = Intent(context, AgentActivityExpiryReceiver::class.java).setAction(ACTION_EXPIRED)
    return PendingIntent.getBroadcast(
      context,
      EXPIRY_REQUEST_CODE,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  private fun launchIntent(context: Context): Intent? {
    val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null
    val entry = launch.component ?: return launch
    val target = try {
      context.packageManager.getActivityInfo(entry, PackageManager.MATCH_DISABLED_COMPONENTS).targetActivity
    } catch (_: PackageManager.NameNotFoundException) {
      null
    }
    if (target == null) return launch
    val className = if (target.startsWith(".")) "${context.packageName}$target" else target
    return launch.setClassName(context, className)
  }

  private fun buildContentIntent(context: Context, deepLinkUrl: String?): PendingIntent? {
    val intent = if (!deepLinkUrl.isNullOrEmpty()) {
      Intent(Intent.ACTION_VIEW, Uri.parse(deepLinkUrl))
        .setPackage(context.packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    } else {
      launchIntent(context)
        ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    } ?: return null
    return PendingIntent.getActivity(
      context,
      NOTIFICATION_ID,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  private fun buildDismissIntent(context: Context): PendingIntent {
    val intent = Intent(context, AgentActivityDismissReceiver::class.java).setAction(ACTION_DISMISSED)
    return PendingIntent.getBroadcast(
      context,
      NOTIFICATION_ID + 1,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  private fun resolveSmallIcon(context: Context): Int {
    try {
      val info = context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
      val metaIcon = info.metaData?.getInt(EXPO_ICON_META_KEY, 0) ?: 0
      if (metaIcon != 0) return metaIcon
    } catch (_: Exception) {
    }
    val drawableIcon = context.resources.getIdentifier("notification_icon", "drawable", context.packageName)
    if (drawableIcon != 0) return drawableIcon
    val monochromeIcon = context.resources.getIdentifier("ic_launcher_monochrome", "mipmap", context.packageName)
    if (monochromeIcon != 0) return monochromeIcon
    return if (context.applicationInfo.icon != 0) context.applicationInfo.icon else android.R.drawable.stat_notify_sync
  }

  private fun buildCompanionBitmap(companion: CompanionPortrait): Bitmap? {
    val size = 128
    val output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(output)
    val clip = Path().apply { addOval(RectF(0f, 0f, size.toFloat(), size.toFloat()), Path.Direction.CW) }
    canvas.clipPath(clip)
    val bg = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = companionHueColor(companion.hue) }
    canvas.drawRect(0f, 0f, size.toFloat(), size.toFloat(), bg)
    val decoded = companion.imageJpeg?.let { encoded ->
      try {
        val bytes = Base64.decode(encoded, Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
      } catch (_: Exception) {
        null
      }
    }
    if (decoded != null) {
      val minSide = minOf(decoded.width, decoded.height)
      val left = (decoded.width - minSide) / 2
      val top = (decoded.height - minSide) / 2
      canvas.drawBitmap(decoded, Rect(left, top, left + minSide, top + minSide), Rect(0, 0, size, size), Paint(Paint.FILTER_BITMAP_FLAG))
      decoded.recycle()
      return output
    }
    val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      textAlign = Paint.Align.CENTER
      textSize = size * if (companion.glyphIsInitial) 0.48f else 0.54f
    }
    val metrics = textPaint.fontMetrics
    val baseline = size / 2f - (metrics.ascent + metrics.descent) / 2f
    canvas.drawText(companion.glyph, size / 2f, baseline, textPaint)
    return output
  }

  private fun companionHueColor(hue: String): Int = when (hue) {
    "red" -> Color.rgb(0x4a, 0x2e, 0x2a)
    "orange" -> Color.rgb(0x4a, 0x35, 0x27)
    "amber" -> Color.rgb(0x47, 0x3a, 0x22)
    "green" -> Color.rgb(0x26, 0x40, 0x2a)
    "teal" -> Color.rgb(0x21, 0x40, 0x3e)
    "blue" -> Color.rgb(0x26, 0x34, 0x49)
    "pink" -> Color.rgb(0x45, 0x2b, 0x39)
    "graphite" -> Color.rgb(0x3c, 0x3c, 0x3a)
    else -> Color.rgb(0x32, 0x2b, 0x48)
  }

  private fun serializeContent(state: AgentActivityContent): String {
    val obj = JSONObject()
      .put("status", state.status)
      .put("title", state.title)
      .put("detail", state.detail)
      .put("count", state.count)
      .put("runningCount", state.runningCount)
      .put("attentionCount", state.attentionCount)
      .put("url", state.url)
      .put("staleDetail", state.staleDetail)
    state.confirmedAtSec?.let { obj.put("confirmedAt", it) }
    state.labels?.let { labels ->
      obj.put(
        "labels",
        JSONObject()
          .put("attention", labels.attention)
          .put("running", labels.running)
          .put("stale", labels.stale),
      )
    }
    state.companion?.let { companion ->
      val companionJson = JSONObject()
        .put("hue", companion.hue)
        .put("glyph", companion.glyph)
        .put("glyphIsInitial", companion.glyphIsInitial)
      companion.imageJpeg?.let { companionJson.put("imageJpeg", it) }
      obj.put("companion", companionJson)
    }
    return obj.toString()
  }

  private fun readNullableDouble(prefs: android.content.SharedPreferences, key: String): Double? {
    val raw = prefs.getString(key, null) ?: return null
    return raw.toDoubleOrNull()?.takeIf { it.isFinite() }
  }

  private fun readNullableLong(prefs: android.content.SharedPreferences, key: String): Long? {
    if (!prefs.contains(key)) return null
    val value = prefs.getLong(key, -1L)
    return value.takeIf { it >= 0L }
  }
}
