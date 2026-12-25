package app.cindy.historystorage

import android.content.ComponentCallbacks2
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HistoryTrimObserverTest {
  private var background = false
  private var foreground = true
  private var observingBackground = true
  private var observingForeground = true
  private var deliverForeground = true
  private var now = 0L
  private val events = mutableListOf<Int>()
  private val foregroundEvents = mutableListOf<Int>()
  private fun observe() = HistoryTrimObserver(
    background = { background },
    now = { now },
    emit = { events.add(it); true },
    foreground = { foreground },
    emitForeground = {
      if (!deliverForeground) return@HistoryTrimObserver false
      foregroundEvents.add(it)
      true
    },
    canEmitBackground = { observingBackground },
    canEmitForeground = { observingForeground },
  )

  @Test
  fun onlyBackgroundPressureEmitsAndEachBurstCanBeClaimedOnce() {
    background = false
    foreground = true
    val observer = observe()
    observer.onTrimMemory(80)
    background = true
    foreground = false
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND - 1)
    assertTrue(events.isEmpty())
    assertTrue(foregroundEvents.isEmpty())
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
    observer.onTrimMemory(80)
    assertTrue(observer.consume(events.single()))
    assertFalse(observer.consume(events.single()))
    observer.onTrimMemory(60)
    assertEquals(2, events.size)
    assertTrue(observer.consume(events.last()))
  }

  @Test
  fun delayedEventsCannotCrossResumeExpiryOrListenerReplacement() {
    background = true
    foreground = false
    val observer = observe()
    observer.onTrimMemory(40)
    background = false
    foreground = true
    assertFalse(observer.consume(events.single()))
    background = true
    foreground = false
    observer.onTrimMemory(40)
    observer.invalidateBackground()
    assertFalse(observer.consume(events.last()))
    observer.onTrimMemory(40)
    now += 30_000
    assertFalse(observer.consume(events.last()))
    observer.onTrimMemory(40)
    val previous = events.last()
    observer.close()
    observer.onTrimMemory(80)
    assertEquals(4, events.size)
    assertFalse(observer.consume(previous))
    val replacement = observe()
    replacement.onTrimMemory(40)
    assertFalse(replacement.consume(previous))
    assertTrue(replacement.consume(events.last()))
  }

  @Test
  fun foregroundCriticalAndLowMemoryEmitThrottledForegroundSignals() {
    background = false
    foreground = true
    val observer = observe()
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE)
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
    assertTrue(foregroundEvents.isEmpty())
    assertTrue(events.isEmpty())

    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    assertEquals(1, foregroundEvents.size)
    assertTrue(events.isEmpty())
    val firstId = foregroundEvents.single()
    assertFalse(observer.consume(firstId))
    assertTrue(observer.consumeForeground(firstId))
    assertFalse(observer.consumeForeground(firstId))

    now += 5_000
    observer.onLowMemory()
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    assertEquals(1, foregroundEvents.size)

    now += 25_000
    observer.onLowMemory()
    assertEquals(2, foregroundEvents.size)
    assertTrue(observer.consumeForeground(foregroundEvents.last()))
  }

  @Test
  fun lowMemoryRoutesByLifecycleAndIgnoresUncreatedState() {
    background = true
    foreground = false
    val observer = observe()
    observer.onLowMemory()
    assertEquals(1, events.size)
    assertTrue(foregroundEvents.isEmpty())
    assertFalse(observer.consumeForeground(events.single()))
    assertTrue(observer.consume(events.single()))

    background = false
    foreground = false
    observer.onLowMemory()
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
    assertEquals(1, events.size)
    assertTrue(foregroundEvents.isEmpty())
  }

  @Test
  fun foregroundEventsCannotCrossBackgroundInvalidationExpiryOrClose() {
    background = false
    foreground = true
    val observer = observe()
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    background = true
    foreground = false
    assertFalse(observer.consumeForeground(foregroundEvents.single()))

    now += 30_000
    background = false
    foreground = true
    observer.onLowMemory()
    observer.invalidateForeground()
    assertFalse(observer.consumeForeground(foregroundEvents.last()))

    now += 30_000
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    now += 30_000
    assertFalse(observer.consumeForeground(foregroundEvents.last()))

    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    val previous = foregroundEvents.last()
    observer.close()
    now += 30_000
    observer.onLowMemory()
    assertEquals(4, foregroundEvents.size)
    assertFalse(observer.consumeForeground(previous))
  }

  @Test
  fun unobservedAndReboundForegroundListenersDoNotSwallowFirstSignal() {
    background = false
    foreground = true
    observingForeground = false
    val observer = observe()

    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    observer.onLowMemory()
    assertTrue(foregroundEvents.isEmpty())

    now += 5_000
    observingForeground = true
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    assertEquals(1, foregroundEvents.size)
    val firstId = foregroundEvents.single()
    assertFalse(observer.consumeForeground(firstId + 999))
    assertTrue(observer.consumeForeground(firstId))
    assertFalse(observer.consumeForeground(firstId))

    now += 2_000
    observingForeground = false
    observer.resetForeground()
    observer.onLowMemory()
    assertEquals(1, foregroundEvents.size)

    now += 2_000
    observingForeground = true
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    assertEquals(2, foregroundEvents.size)
    assertTrue(observer.consumeForeground(foregroundEvents.last()))
  }

  @Test
  fun undeliveredForegroundEmissionRollsBackThrottleWindow() {
    background = false
    foreground = true
    observingForeground = true
    deliverForeground = false
    val observer = observe()

    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    assertTrue(foregroundEvents.isEmpty())

    now += 1_000
    deliverForeground = true
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
    assertEquals(1, foregroundEvents.size)
    assertTrue(observer.consumeForeground(foregroundEvents.single()))
  }
}
