package app.cindy.backgroundwork

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder

class CindyBackgroundWorkService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null
  override fun onCreate() { super.onCreate(); running = this }
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (owners.isEmpty()) stopSelf()
    return START_NOT_STICKY
  }
  override fun onDestroy() {
    if (running === this) running = null
    super.onDestroy()
  }

  companion object {
    private val owners = mutableSetOf<Any>()
    private var running: CindyBackgroundWorkService? = null

    fun acquire(context: Context, token: Any): Boolean {
      owners.add(token)
      return try {
        if (context.startService(Intent(context, CindyBackgroundWorkService::class.java)) == null) {
          release(token); false
        } else true
      } catch (_: IllegalStateException) {
        release(token); false
      } catch (_: SecurityException) {
        release(token); false
      }
    }

    fun release(token: Any) {
      owners.remove(token)
      if (owners.isEmpty()) running?.stopSelf()
    }
  }
}
