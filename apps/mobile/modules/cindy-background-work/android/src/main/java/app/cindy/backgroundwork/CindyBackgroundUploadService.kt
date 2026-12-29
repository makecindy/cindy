package app.cindy.backgroundwork

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

internal fun handleUploadServiceStart(
  promoteForeground: () -> Boolean,
  markStartDelivered: () -> Unit,
  hasActiveUploads: () -> Boolean,
  stopSelfForStart: () -> Unit,
): Boolean {
  val promoted = promoteForeground()
  if (promoted) markStartDelivered()
  if (!promoted || !hasActiveUploads()) {
    stopSelfForStart()
    return false
  }
  return true
}

internal fun stopIdleUploadService(
  deliveredStartId: Int?,
  hasActiveUploads: () -> Boolean,
  stopSelfForStart: (Int) -> Unit,
) {
  if (deliveredStartId == null || hasActiveUploads()) return
  stopSelfForStart(deliveredStartId)
}

class CindyBackgroundUploadService : Service() {
  @Volatile
  private var deliveredStartId: Int? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    running = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() }
      ?: packageManager.getApplicationLabel(applicationInfo).toString()
    val text = intent?.getStringExtra(EXTRA_TEXT)?.takeIf { it.isNotBlank() }
      ?: "Uploading attachments…"
    handleUploadServiceStart(
      promoteForeground = { promoteToForeground(title, text) },
      markStartDelivered = { deliveredStartId = startId },
      hasActiveUploads = { CindyBackgroundUploadManager.hasActiveUploads() },
      stopSelfForStart = { stopSelfCleanly(startId) },
    )
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelfCleanly()
  }

  override fun onDestroy() {
    if (running === this) running = null
    super.onDestroy()
  }

  private fun promoteToForeground(title: String, text: String): Boolean {
    return try {
      val manager = getSystemService(NotificationManager::class.java)
      if (Build.VERSION.SDK_INT >= 26) {
        val channel = NotificationChannel(
          CHANNEL_ID,
          title,
          NotificationManager.IMPORTANCE_LOW,
        ).apply {
          setShowBadge(false)
          setSound(null, null)
          enableVibration(false)
        }
        manager?.createNotificationChannel(channel)
      }
      val smallIcon = if (applicationInfo.icon != 0) applicationInfo.icon else android.R.drawable.stat_sys_upload
      val notification = NotificationCompat.Builder(this, CHANNEL_ID)
        .setSmallIcon(smallIcon)
        .setContentTitle(title)
        .setContentText(text)
        .setOngoing(true)
        .setSilent(true)
        .setOnlyAlertOnce(true)
        .setCategory(NotificationCompat.CATEGORY_PROGRESS)
        .setPriority(NotificationCompat.PRIORITY_LOW)
        .build()
      ServiceCompat.startForeground(
        this,
        NOTIFICATION_ID,
        notification,
        if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0,
      )
      true
    } catch (error: Exception) {
      Log.w(TAG, "stage=start-foreground error=${error.javaClass.simpleName}")
      false
    }
  }

  private fun stopSelfCleanly(startId: Int? = null) {
    runCatching {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }
    if (startId != null) stopSelf(startId) else stopSelf()
  }

  companion object {
    private const val TAG = "CindyBackgroundUpload"
    private const val CHANNEL_ID = "cindy_background_uploads"
    private const val NOTIFICATION_ID = 42_081
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_TEXT = "text"

    @Volatile
    private var running: CindyBackgroundUploadService? = null

    fun start(context: Context, title: String?, text: String?): Boolean {
      val appContext = context.applicationContext
      val intent = Intent(appContext, CindyBackgroundUploadService::class.java).apply {
        if (!title.isNullOrBlank()) putExtra(EXTRA_TITLE, title)
        if (!text.isNullOrBlank()) putExtra(EXTRA_TEXT, text)
      }
      return try {
        ContextCompat.startForegroundService(appContext, intent)
        true
      } catch (error: IllegalStateException) {
        Log.w(TAG, "stage=start-foreground-service error=${error.javaClass.simpleName}")
        false
      } catch (error: SecurityException) {
        Log.w(TAG, "stage=start-foreground-service error=${error.javaClass.simpleName}")
        false
      }
    }

    fun stopIfIdle() {
      val service = running ?: return
      stopIdleUploadService(
        deliveredStartId = service.deliveredStartId,
        hasActiveUploads = { CindyBackgroundUploadManager.hasActiveUploads() },
        stopSelfForStart = { startId -> service.stopSelf(startId) },
      )
    }
  }
}
