package app.cindy.historystorage

import android.content.ComponentCallbacks2
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HistoryTrimObserverTest {
  private var background = false
  private var now = 0L
  private val events = mutableListOf<Int>()
  private fun observe() = HistoryTrimObserver({ background }, { now }) { events.add(it) }

  @Test
  fun onlyBackgroundPressureEmitsAndEachBurstCanBeClaimedOnce() {
    val observer = observe()
    observer.onTrimMemory(80)
    background = true
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
    observer.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND - 1)
    assertTrue(events.isEmpty())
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
    val observer = observe()
    observer.onTrimMemory(40)
    background = false
    assertFalse(observer.consume(events.single()))
    background = true
    observer.onTrimMemory(40)
    observer.invalidate()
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
}
