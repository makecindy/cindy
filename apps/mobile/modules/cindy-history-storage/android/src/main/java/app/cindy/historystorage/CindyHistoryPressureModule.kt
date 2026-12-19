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
private const val MAX_SIGNAL_AGE_MS = 30_000L

internal class HistoryTrimObserver(
  private val background: () -> Boolean,
  private val now: () -> Long,
  private val emit: (Int) -> Unit,
) : ComponentCallbacks2 {
  private companion object {
    val sequence = AtomicInteger()
  }

  private var closed = false
  private var pending: Int? = null
  private var sentAt = 0L

  override fun onTrimMemory(level: Int) {
    if (level < ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) return
    val id = synchronized(this) {
      if (closed || !background()) return
      val at = now()
      if (pending != null && at - sentAt < MAX_SIGNAL_AGE_MS) return
      sentAt = at
      sequence.incrementAndGet().also { pending = it }
    }
    emit(id)
  }

  @Synchronized
  fun consume(id: Int): Boolean {
    if (pending != id) return false
    pending = null
    return background() && now() - sentAt < MAX_SIGNAL_AGE_MS
  }

  @Synchronized
  fun invalidate() { pending = null }

  @Synchronized
  fun close() {
    closed = true
    pending = null
  }

  override fun onConfigurationChanged(newConfig: Configuration) = Unit
  override fun onLowMemory() = Unit
}

class CindyHistoryPressureModule : Module() {
  private var application: Context? = null
  @Volatile private var observer: HistoryTrimObserver? = null

  override fun definition() = ModuleDefinition {
    Name("CindyHistoryPressure")
    Events(EVENT)
    OnStartObserving { start() }
    OnStopObserving { stop() }
    OnDestroy { stop() }
    OnActivityEntersForeground { observer?.invalidate() }
    OnActivityDestroys { observer?.invalidate() }
    Function("consumeTrim") { id: Int -> observer?.consume(id) == true }
  }

  @Synchronized
  private fun start() {
    if (observer != null) return
    val react = appContext.reactContext as? ReactContext ?: return
    val context = react.applicationContext ?: return
    val next = HistoryTrimObserver(
      background = { react.lifecycleState == LifecycleState.BEFORE_RESUME },
      now = SystemClock::elapsedRealtime,
    ) { id ->
      runCatching { sendEvent(EVENT, mapOf("id" to id)) }
    }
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
