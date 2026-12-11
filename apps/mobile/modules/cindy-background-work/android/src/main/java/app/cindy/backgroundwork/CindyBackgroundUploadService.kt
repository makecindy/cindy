package app.cindy.backgroundwork

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

class CindyBackgroundUploadService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    running = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() } ?: currentTitle
    val text = intent?.getStringExtra(EXTRA_TEXT)?.takeIf { it.isNotBlank() } ?: currentText
    currentTitle = title
    currentText = text
    promoteToForeground(title, text)
    if (!CindyBackgroundUploadManager.hasActiveUploads()) {
      stopSelfCleanly()
    }
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelfCleanly()
  }

  override fun onDestroy() {
    if (running === this) running = null
    super.onDestroy()
  }

  private fun promoteToForeground(title: String, text: String) {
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
      manager.createNotificationChannel(channel)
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
  }

  private fun stopSelfCleanly() {
    runCatching {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    }
    stopSelf()
  }

  companion object {
    private const val CHANNEL_ID = "cindy_background_uploads"
    private const val NOTIFICATION_ID = 42_081
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_TEXT = "text"

    @Volatile
    private var running: CindyBackgroundUploadService? = null

    @Volatile
    private var currentTitle: String = "Cindy"

    @Volatile
    private var currentText: String = "正在上传附件…"

    fun start(context: Context, title: String?, text: String?): Boolean {
      val appContext = context.applicationContext
      val intent = Intent(appContext, CindyBackgroundUploadService::class.java).apply {
        if (!title.isNullOrBlank()) putExtra(EXTRA_TITLE, title)
        if (!text.isNullOrBlank()) putExtra(EXTRA_TEXT, text)
      }
      return try {
        ContextCompat.startForegroundService(appContext, intent)
        true
      } catch (_: IllegalStateException) {
        false
      } catch (_: SecurityException) {
        false
      }
    }

    fun stopIfIdle() {
      if (!CindyBackgroundUploadManager.hasActiveUploads()) {
        running?.stopSelfCleanly()
      }
    }
  }
}
