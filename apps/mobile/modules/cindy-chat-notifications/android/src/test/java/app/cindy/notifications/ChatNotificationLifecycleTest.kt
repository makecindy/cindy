package app.cindy.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

  private fun sampleConfig(
    owner: String = "owner-a",
    actor: String = "actor-a",
    token: String = "tok-a",
  ) = ChatConnection(
    owner = owner,
    actor = actor,
    base = "https://chat.example.com",
    token = token,
    title = "Background active",
    stopLabel = "Stop",
    preview = true,
    language = "en",
    taskBase = "https://tasks.example.com",
    taskUser = owner,
  )

  @Test
  fun stopActionPromotesForegroundClearsStateAndBlocksQueuedStarts() {
    val state = ChatConnectionServiceState()
    val config = sampleConfig()
    val queuedGenerations = mutableListOf<Long>()
    val events = mutableListOf<String>()
    var paused = false

    state.configure(config)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = paused,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    state.onServiceCreated {}
    assertTrue(state.running)

    state.handleStartCommand(
      isStopAction = true,
      intentGeneration = 0L,
      isPaused = paused,
      promoteForeground = { promotedConfig ->
        events.add("promote:${promotedConfig?.owner}")
        true
      },
      markPaused = {
        paused = true
        events.add("pause")
      },
      stopCleanly = { events.add("stop-stop") },
      startRefresh = { events.add("refresh") },
    )
    assertTrue(paused)
    assertNull(state.configuration)
    assertFalse(state.running)
    assertEquals(listOf("promote:owner-a", "pause", "stop-stop"), events)

    events.clear()
    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = queuedGenerations.single(),
      isPaused = paused,
      promoteForeground = { promotedConfig ->
        events.add("promote:${promotedConfig?.owner}")
        true
      },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop-queued") },
      startRefresh = { events.add("refresh") },
    )
    assertNull(state.configuration)
    assertFalse(state.running)
    assertEquals(listOf("promote:null", "stop-queued"), events)
  }

  @Test
  fun missingConfigOrPausedPromotesForegroundThenStopsWithoutRefresh() {
    val unconfigured = ChatConnectionServiceState()
    val events = mutableListOf<String>()
    unconfigured.onServiceCreated {}
    unconfigured.handleStartCommand(
      isStopAction = false,
      intentGeneration = 1L,
      isPaused = false,
      promoteForeground = { events.add("promote"); true },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop") },
      startRefresh = { events.add("refresh") },
    )
    assertFalse(unconfigured.running)
    assertEquals(listOf("promote", "stop"), events)

    events.clear()
    val pausedState = ChatConnectionServiceState()
    pausedState.configure(sampleConfig())
    pausedState.onServiceCreated {}
    pausedState.handleStartCommand(
      isStopAction = false,
      intentGeneration = 1L,
      isPaused = true,
      promoteForeground = { events.add("promote"); true },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop") },
      startRefresh = { events.add("refresh") },
    )
    assertFalse(pausedState.running)
    assertEquals(listOf("promote", "stop"), events)
  }

  @Test
  fun uncontestedPromotionFailureClearsConfigurationEvenAfterMidFlightReconfigure() {
    val state = ChatConnectionServiceState()
    val config1 = sampleConfig(actor = "")
    val config2 = sampleConfig(actor = "actor-a")
    val queuedGenerations = mutableListOf<Long>()
    val events = mutableListOf<String>()

    state.configure(config1)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    state.onServiceCreated {}

    state.configure(config2)
    assertFalse(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    assertEquals(1, queuedGenerations.size)

    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = queuedGenerations.single(),
      isPaused = false,
      promoteForeground = { events.add("promote-fail"); false },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop") },
      startRefresh = { events.add("refresh") },
    )
    assertNull(state.configuration)
    assertFalse(state.running)
    assertEquals(listOf("promote-fail", "stop"), events)
  }

  @Test
  fun queuedNewerStartSurvivesFirstPromotionFailureAndRestoresRunning() {
    val state = ChatConnectionServiceState()
    val config1 = sampleConfig(actor = "")
    val config2 = sampleConfig(actor = "actor-a")
    val queuedGenerations = mutableListOf<Long>()
    val events = mutableListOf<String>()

    state.configure(config1)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    state.configure(config2)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    assertEquals(2, queuedGenerations.size)

    state.onServiceCreated {}
    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = queuedGenerations[0],
      isPaused = false,
      promoteForeground = { promotedConfig ->
        events.add("promote1-fail:${promotedConfig?.actor}")
        false
      },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop1") },
      startRefresh = { events.add("refresh1") },
    )
    assertEquals(config2, state.configuration)
    assertFalse(state.running)

    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = queuedGenerations[1],
      isPaused = false,
      promoteForeground = { promotedConfig ->
        events.add("promote2-ok:${promotedConfig?.actor}")
        true
      },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop2") },
      startRefresh = { events.add("refresh2") },
    )
    assertEquals(config2, state.configuration)
    assertTrue(state.running)
    assertEquals(
      listOf("promote1-fail:actor-a", "stop1", "promote2-ok:actor-a", "refresh2"),
      events,
    )
  }

  @Test
  fun reconfigureAfterFailureOrRapidStopRestoresRunningOnReusedService() {
    val state = ChatConnectionServiceState()
    val config1 = sampleConfig(token = "tok-1")
    val config2 = sampleConfig(token = "tok-2")
    val config3 = sampleConfig(token = "tok-3")
    val queuedGenerations = mutableListOf<Long>()
    val events = mutableListOf<String>()

    state.configure(config1)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    state.onServiceCreated {}

    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = queuedGenerations.last(),
      isPaused = false,
      promoteForeground = { events.add("promote1-fail"); false },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop1") },
      startRefresh = { events.add("refresh1") },
    )
    assertNull(state.configuration)
    assertFalse(state.running)

    state.configure(config2)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = queuedGenerations.last(),
      isPaused = false,
      promoteForeground = { promotedConfig ->
        events.add("promote2-ok:${promotedConfig?.token}")
        true
      },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop2") },
      startRefresh = { events.add("refresh2") },
    )
    assertEquals(config2, state.configuration)
    assertTrue(state.running)

    state.clear()
    assertNull(state.configuration)
    assertFalse(state.running)

    state.configure(config3)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = queuedGenerations.last(),
      isPaused = false,
      promoteForeground = { promotedConfig ->
        events.add("promote3-ok:${promotedConfig?.token}")
        true
      },
      markPaused = { events.add("pause") },
      stopCleanly = { events.add("stop3") },
      startRefresh = { events.add("refresh3") },
    )
    assertEquals(config3, state.configuration)
    assertTrue(state.running)
    assertEquals(
      listOf("promote1-fail", "stop1", "promote2-ok:tok-2", "refresh2", "promote3-ok:tok-3", "refresh3"),
      events,
    )
  }

  @Test
  fun logoutAndAccountSwitchNeverRestoreOldConfiguration() {
    val state = ChatConnectionServiceState()
    val accountA = sampleConfig(owner = "owner-a", actor = "actor-a", token = "tok-a")
    val accountB = sampleConfig(owner = "owner-b", actor = "actor-b", token = "tok-b")
    val queuedGenerations = mutableListOf<Long>()
    val events = mutableListOf<String>()

    state.configure(accountA)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    val genA = queuedGenerations.last()

    state.clear()
    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = genA,
      isPaused = false,
      promoteForeground = { promotedConfig ->
        events.add("after-logout:${promotedConfig?.owner}")
        true
      },
      markPaused = {},
      stopCleanly = { events.add("stop-after-logout") },
      startRefresh = { events.add("refresh-after-logout") },
    )
    assertNull(state.configuration)
    assertFalse(state.running)
    assertEquals(listOf("after-logout:null", "stop-after-logout"), events)

    events.clear()
    state.configure(accountA)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    val oldAccountGen = queuedGenerations.last()
    state.clear()
    state.configure(accountB)
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { queuedGenerations.add(it) },
        onStartFailure = { fail("Unexpected failure: $it") },
      ),
    )
    val newAccountGen = queuedGenerations.last()

    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = oldAccountGen,
      isPaused = false,
      promoteForeground = { promotedConfig ->
        events.add("old-gen-fail:${promotedConfig?.owner}")
        false
      },
      markPaused = {},
      stopCleanly = { events.add("stop-old") },
      startRefresh = { events.add("refresh-old") },
    )
    assertEquals(accountB, state.configuration)
    assertFalse(state.running)

    state.handleStartCommand(
      isStopAction = false,
      intentGeneration = newAccountGen,
      isPaused = false,
      promoteForeground = { promotedConfig ->
        events.add("new-gen-ok:${promotedConfig?.owner}")
        true
      },
      markPaused = {},
      stopCleanly = { events.add("stop-new") },
      startRefresh = { events.add("refresh-new") },
    )
    assertEquals(accountB, state.configuration)
    assertTrue(state.running)
    assertEquals(
      listOf("old-gen-fail:owner-b", "stop-old", "new-gen-ok:owner-b", "refresh-new"),
      events,
    )
  }

  @Test
  fun startForegroundServiceIfNeededSkipsPausedOrRunningAndCatchesOsExceptions() {
    val state = ChatConnectionServiceState()
    var started = 0
    state.configure(sampleConfig())
    assertFalse(
      state.startForegroundServiceIfNeeded(
        isPaused = true,
        hasWindowFocus = false,
        startService = { started++ },
        onStartFailure = {},
      ),
    )
    state.onServiceCreated {}
    assertFalse(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = false,
        startService = { started++ },
        onStartFailure = {},
      ),
    )
    assertEquals(0, started)

    state.onServiceDestroyed()
    try {
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = false,
        startService = { started++ },
        onStartFailure = {},
      )
      fail("Expected CHAT_OPEN_APP_REQUIRED")
    } catch (error: IllegalStateException) {
      assertEquals("CHAT_OPEN_APP_REQUIRED", error.message)
    }

    for (exception in listOf(IllegalStateException("bg fgs denied"), SecurityException("missing permission"))) {
      val config = sampleConfig()
      state.configure(config)
      var reported: Exception? = null
      val ok = state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { throw exception },
        onStartFailure = { reported = it },
      )
      assertFalse(ok)
      assertNull(state.configuration)
      assertFalse(state.running)
      assertEquals(exception, reported)
    }

    state.configure(sampleConfig())
    assertTrue(
      state.startForegroundServiceIfNeeded(
        isPaused = false,
        hasWindowFocus = true,
        startService = { started++ },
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
