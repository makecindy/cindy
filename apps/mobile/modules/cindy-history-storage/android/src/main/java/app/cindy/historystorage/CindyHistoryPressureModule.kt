package app.cindy.historystorage

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.os.SystemClock
import com.facebook.react.bridge.ReactContext
import com.facebook.react.common.LifecycleState
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicInteger

private const val EVENT = "onHistoryTrim"
private const val FOREGROUND_EVENT = "onForegroundMemoryCritical"
private const val MAX_SIGNAL_AGE_MS = 30_000L
private const val FOREGROUND_THROTTLE_MS = 30_000L

internal class HistoryTrimObserver(
  private val background: () -> Boolean,
  private val now: () -> Long,
  private val emit: (Int) -> Boolean,
  private val foreground: () -> Boolean = { !background() },
  private val emitForeground: (Int) -> Boolean = { true },
  private val canEmitBackground: () -> Boolean = { true },
  private val canEmitForeground: () -> Boolean = { true },
) : ComponentCallbacks2 {
  private companion object {
    val sequence = AtomicInteger()
  }

  private var closed = false
  private var pending: Int? = null
  private var sentAt = 0L
  private var pendingForeground: Int? = null
  private var foregroundSentAt = 0L
  private var hasForegroundSent = false

  override fun onTrimMemory(level: Int) {
    if (level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) {
      emitBackground()
    } else if (level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL) {
      emitForegroundCritical()
    }
  }

  override fun onLowMemory() {
    if (background()) {
      emitBackground()
    } else if (foreground()) {
      emitForegroundCritical()
    }
  }

  private fun emitBackground() {
    val previousSentAt: Long
    val id = synchronized(this) {
      if (closed || !canEmitBackground() || !background()) return
      val at = now()
      if (pending != null && at - sentAt < MAX_SIGNAL_AGE_MS) return
      previousSentAt = sentAt
      sentAt = at
      sequence.incrementAndGet().also { pending = it }
    }
    val delivered = try {
      emit(id)
    } catch (_: Throwable) {
      false
    }
    if (!delivered) {
      synchronized(this) {
        if (pending == id) {
          pending = null
          sentAt = previousSentAt
        }
      }
    }
  }

  private fun emitForegroundCritical() {
    val previousHasSent: Boolean
    val previousSentAt: Long
    val id = synchronized(this) {
      if (closed || !canEmitForeground() || !foreground()) return
      val at = now()
      if (hasForegroundSent && at - foregroundSentAt < FOREGROUND_THROTTLE_MS) return
      previousHasSent = hasForegroundSent
      previousSentAt = foregroundSentAt
      hasForegroundSent = true
      foregroundSentAt = at
      sequence.incrementAndGet().also { pendingForeground = it }
    }
    val delivered = try {
      emitForeground(id)
    } catch (_: Throwable) {
      false
    }
    if (!delivered) {
      synchronized(this) {
        if (pendingForeground == id) {
          pendingForeground = null
          hasForegroundSent = previousHasSent
          foregroundSentAt = previousSentAt
        }
      }
    }
  }

  @Synchronized
  fun consume(id: Int): Boolean {
    if (pending != id) return false
    pending = null
    return background() && now() - sentAt < MAX_SIGNAL_AGE_MS
  }

  @Synchronized
  fun consumeForeground(id: Int): Boolean {
    if (pendingForeground != id) return false
    pendingForeground = null
    return foreground() && now() - foregroundSentAt < MAX_SIGNAL_AGE_MS
  }

  @Synchronized
  fun invalidate() {
    pending = null
    pendingForeground = null
  }

  @Synchronized
  fun invalidateBackground() {
    pending = null
  }

  @Synchronized
  fun invalidateForeground() {
    pendingForeground = null
  }

  @Synchronized
  fun resetForeground() {
    pendingForeground = null
    hasForegroundSent = false
    foregroundSentAt = 0L
  }

  @Synchronized
  fun close() {
    closed = true
    pending = null
    pendingForeground = null
  }

  override fun onConfigurationChanged(newConfig: Configuration) = Unit
}

class CindyHistoryPressureModule : Module() {
  private var application: Context? = null
  private val observedEvents = mutableSetOf<String>()
  @Volatile private var observer: HistoryTrimObserver? = null
  @Volatile private var observingBackground = false
  @Volatile private var observingForeground = false

  override fun definition() = ModuleDefinition {
    Name("CindyHistoryPressure")
    Events(EVENT, FOREGROUND_EVENT)
    OnStartObserving(EVENT) { startObserving(EVENT) }
    OnStopObserving(EVENT) { stopObserving(EVENT) }
    OnStartObserving(FOREGROUND_EVENT) { startObserving(FOREGROUND_EVENT) }
    OnStopObserving(FOREGROUND_EVENT) { stopObserving(FOREGROUND_EVENT) }
    OnDestroy { stopAll() }
    OnActivityEntersForeground { observer?.invalidateBackground() }
    OnActivityEntersBackground { observer?.invalidateForeground() }
    OnActivityDestroys { observer?.invalidate() }
    Function("consumeTrim") { id: Int -> observer?.consume(id) == true }
    Function("consumeForegroundTrim") { id: Int -> observer?.consumeForeground(id) == true }
  }

  @Synchronized
  private fun startObserving(eventName: String) {
    observedEvents.add(eventName)
    syncObservedFlags()
    start()
  }

  @Synchronized
  private fun stopObserving(eventName: String) {
    observedEvents.remove(eventName)
    syncObservedFlags()
    if (eventName == EVENT) observer?.invalidateBackground()
    if (eventName == FOREGROUND_EVENT) observer?.resetForeground()
    if (observedEvents.isEmpty()) stop()
  }

  @Synchronized
  private fun stopAll() {
    observedEvents.clear()
    syncObservedFlags()
    stop()
  }

  private fun syncObservedFlags() {
    observingBackground = EVENT in observedEvents
    observingForeground = FOREGROUND_EVENT in observedEvents
  }

  @Synchronized
  private fun start() {
    if (observer != null) return
    val react = appContext.reactContext as? ReactContext ?: return
    val context = react.applicationContext ?: return
    val next = HistoryTrimObserver(
      background = { react.lifecycleState == LifecycleState.BEFORE_RESUME },
      now = SystemClock::elapsedRealtime,
      emit = { id ->
        if (!observingBackground) false else runCatching { sendEvent(EVENT, mapOf("id" to id)) }.isSuccess
      },
      foreground = { react.lifecycleState == LifecycleState.RESUMED },
      emitForeground = { id ->
        if (!observingForeground) false else runCatching { sendEvent(FOREGROUND_EVENT, mapOf("id" to id)) }.isSuccess
      },
      canEmitBackground = { observingBackground },
      canEmitForeground = { observingForeground },
    )
    application = context
    observer = next
    context.registerComponentCallbacks(next)
  }

  @Synchronized
  private fun stop() {
    val current = observer ?: return
    current.close()
    observer = null
    application?.unregisterComponentCallbacks(current)
    application = null
  }
}
