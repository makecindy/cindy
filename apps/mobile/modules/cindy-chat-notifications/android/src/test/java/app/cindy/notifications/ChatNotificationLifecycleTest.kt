package app.cindy.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.concurrent.AbstractExecutorService
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ChatNotificationLifecycleTest {
  private class RejectingExecutor : AbstractExecutorService() {
    override fun shutdown() {}
    override fun shutdownNow(): MutableList<Runnable> = mutableListOf()
    override fun isShutdown(): Boolean = false
    override fun isTerminated(): Boolean = false
    override fun awaitTermination(timeout: Long, unit: TimeUnit): Boolean = true
    override fun execute(command: Runnable) {
      throw RejectedExecutionException("executor shut down concurrently")
    }
  }

  @Test
  fun stopActionPromotesForegroundBeforeClearingAndStoppingCleanly() {
    val events = mutableListOf<String>()
    handleChatServiceStart(
      isStopAction = true,
      hasConfig = false,
      isPaused = false,
      promoteForeground = { events.add("promote"); true },
      markPaused = { events.add("pause") },
      clearState = { events.add("clear") },
      stopCleanly = { events.add("stop") },
      startRefresh = { events.add("refresh") },
    )
    assertEquals(listOf("promote", "pause", "clear", "stop"), events)
  }

  @Test
  fun missingConfigOrPausedPromotesForegroundThenStopsWithoutRefresh() {
    for (scenario in listOf(false to false, true to true)) {
      val events = mutableListOf<String>()
      handleChatServiceStart(
        isStopAction = false,
        hasConfig = scenario.first,
        isPaused = scenario.second,
        promoteForeground = { events.add("promote"); true },
        markPaused = { events.add("pause") },
        clearState = { events.add("clear") },
        stopCleanly = { events.add("stop") },
        startRefresh = { events.add("refresh") },
      )
      assertEquals(listOf("promote", "stop"), events)
    }
  }

  @Test
  fun foregroundPromotionFailureClearsStateAndStopsWithoutRefresh() {
    val events = mutableListOf<String>()
    handleChatServiceStart(
      isStopAction = false,
      hasConfig = true,
      isPaused = false,
      promoteForeground = { events.add("promote-fail"); false },
      markPaused = { events.add("pause") },
      clearState = { events.add("clear") },
      stopCleanly = { events.add("stop") },
      startRefresh = { events.add("refresh") },
    )
    assertEquals(listOf("promote-fail", "clear", "stop"), events)
  }

  @Test
  fun activeStartPromotesForegroundAndStartsRefresh() {
    val events = mutableListOf<String>()
    var running = false
    handleChatServiceStart(
      isStopAction = false,
      hasConfig = true,
      isPaused = false,
      promoteForeground = { events.add("promote-fail"); false },
      markPaused = { events.add("pause") },
      clearState = { running = false; events.add("clear") },
      stopCleanly = { events.add("stop") },
      startRefresh = { running = true; events.add("refresh") },
    )
    assertFalse(running)
    handleChatServiceStart(
      isStopAction = false,
      hasConfig = true,
      isPaused = false,
      promoteForeground = { events.add("promote"); true },
      markPaused = { events.add("pause") },
      clearState = { running = false; events.add("clear") },
      stopCleanly = { events.add("stop") },
      startRefresh = { running = true; events.add("refresh") },
    )
    assertTrue(running)
    assertEquals(listOf("promote-fail", "clear", "stop", "promote", "refresh"), events)
  }

  @Test
  fun startForegroundServiceSafelySkipsPausedOrRunningAndCatchesOsExceptions() {
    var started = 0
    assertFalse(
      startForegroundServiceSafely(
        isPaused = true,
        isRunning = false,
        hasWindowFocus = false,
        startService = { started++ },
        clearState = {},
        onStartFailure = {},
      ),
    )
    assertFalse(
      startForegroundServiceSafely(
        isPaused = false,
        isRunning = true,
        hasWindowFocus = false,
        startService = { started++ },
        clearState = {},
        onStartFailure = {},
      ),
    )
    assertEquals(0, started)

    try {
      startForegroundServiceSafely(
        isPaused = false,
        isRunning = false,
        hasWindowFocus = false,
        startService = { started++ },
        clearState = {},
        onStartFailure = {},
      )
      fail("Expected CHAT_OPEN_APP_REQUIRED")
    } catch (error: IllegalStateException) {
      assertEquals("CHAT_OPEN_APP_REQUIRED", error.message)
    }

    for (exception in listOf(IllegalStateException("bg fgs denied"), SecurityException("missing permission"))) {
      var cleared = false
      var reported: Exception? = null
      val ok = startForegroundServiceSafely(
        isPaused = false,
        isRunning = false,
        hasWindowFocus = true,
        startService = { throw exception },
        clearState = { cleared = true },
        onStartFailure = { reported = it },
      )
      assertFalse(ok)
      assertTrue(cleared)
      assertEquals(exception, reported)
    }

    assertTrue(
      startForegroundServiceSafely(
        isPaused = false,
        isRunning = false,
        hasWindowFocus = true,
        startService = { started++ },
        clearState = {},
        onStartFailure = {},
      ),
    )
    assertEquals(1, started)
  }

  @Test
  fun submitIfActiveHandlesShutdownAndConcurrentRejectionSafely() {
    val executor = Executors.newSingleThreadExecutor()
    try {
      val ran = CountDownLatch(1)
      assertTrue(submitIfActive(executor, { false }) { ran.countDown() })
      assertTrue(ran.await(2, TimeUnit.SECONDS))

      val skipped = AtomicInteger(0)
      assertFalse(submitIfActive(executor, { true }) { skipped.incrementAndGet() })
      executor.shutdownNow()
      assertFalse(submitIfActive(executor, { false }) { skipped.incrementAndGet() })
      assertEquals(0, skipped.get())
    } finally {
      executor.shutdownNow()
    }

    assertFalse(submitIfActive(RejectingExecutor(), { false }) { fail("Should not run") })
  }
}
