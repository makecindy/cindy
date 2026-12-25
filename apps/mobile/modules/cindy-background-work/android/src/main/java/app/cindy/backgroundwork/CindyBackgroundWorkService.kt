package app.cindy.backgroundwork

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.IBinder
import android.os.Looper

internal class BackgroundWorkServiceState<S : Any>(
  private val scheduleOnMain: (() -> Unit) -> Unit,
  private val stopService: (S, Int) -> Unit,
) {
  private val lock = Any()
  private val owners = mutableSetOf<Any>()
  private var running: S? = null
  private var lastStartId: Int? = null
  private var stopScheduled = false

  fun onCreate(service: S) {
    synchronized(lock) {
      running = service
      lastStartId = null
    }
  }

  fun onStartCommand(service: S, startId: Int): Boolean {
    val shouldStop = synchronized(lock) {
      if (running === service || running == null) {
        running = service
        lastStartId = startId
      }
      owners.isEmpty()
    }
    if (shouldStop) {
      stopService(service, startId)
    }
    return !shouldStop
  }

  fun onDestroy(service: S) {
    synchronized(lock) {
      if (running === service) {
        running = null
        lastStartId = null
      }
    }
  }

  fun acquire(token: Any, startService: () -> Boolean): Boolean {
    synchronized(lock) {
      owners.add(token)
    }
    var started = false
    try {
      started = startService()
      return started
    } catch (_: IllegalStateException) {
      return false
    } catch (_: SecurityException) {
      return false
    } finally {
      if (!started) {
        release(token)
      }
    }
  }

  fun release(token: Any) {
    val shouldSchedule = synchronized(lock) {
      owners.remove(token)
      if (owners.isEmpty() && running != null && lastStartId != null && !stopScheduled) {
        stopScheduled = true
        true
      } else {
        false
      }
    }
    if (shouldSchedule) {
      try {
        scheduleOnMain { stopIfIdleOnMain() }
      } catch (error: Throwable) {
        synchronized(lock) { stopScheduled = false }
        throw error
      }
    }
  }

  fun isEmpty(): Boolean = synchronized(lock) { owners.isEmpty() }

  private fun stopIfIdleOnMain() {
    val stopTarget = synchronized(lock) {
      stopScheduled = false
      if (owners.isEmpty()) {
        val service = running
        val startId = lastStartId
        if (service != null && startId != null) service to startId else null
      } else {
        null
      }
    }
    if (stopTarget != null) {
      stopService(stopTarget.first, stopTarget.second)
    }
  }
}

class CindyBackgroundWorkService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null
  override fun onCreate() {
    super.onCreate()
    state.onCreate(this)
  }
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    state.onStartCommand(this, startId)
    return START_NOT_STICKY
  }
  override fun onDestroy() {
    state.onDestroy(this)
    super.onDestroy()
  }

  companion object {
    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }
    private val state = BackgroundWorkServiceState<CindyBackgroundWorkService>(
      scheduleOnMain = { action -> mainHandler.post(action) },
      stopService = { service, startId -> service.stopSelf(startId) },
    )

    fun acquire(context: Context, token: Any): Boolean = state.acquire(token) {
      context.startService(Intent(context, CindyBackgroundWorkService::class.java)) != null
    }

    fun release(token: Any) {
      state.release(token)
    }
  }
}
