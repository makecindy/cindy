package app.cindy.backgroundwork

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder

internal class BackgroundWorkOwners {
  private val lock = Any()
  private val owners = mutableSetOf<Any>()

  fun add(token: Any) {
    synchronized(lock) { owners.add(token) }
  }

  fun removeAndIsEmpty(token: Any): Boolean = synchronized(lock) {
    owners.remove(token)
    owners.isEmpty()
  }

  fun isEmpty(): Boolean = synchronized(lock) { owners.isEmpty() }
}

class CindyBackgroundWorkService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null
  override fun onCreate() { super.onCreate(); running = this }
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (owners.isEmpty()) stopSelf(startId)
    return START_NOT_STICKY
  }
  override fun onDestroy() {
    if (running === this) running = null
    super.onDestroy()
  }

  companion object {
    private val owners = BackgroundWorkOwners()
    @Volatile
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
      if (owners.removeAndIsEmpty(token)) running?.stopSelf()
    }
  }
}
