package app.cindy.backgroundwork

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class CindyBackgroundServiceLifecycleTest {
  @Test
  fun uploadServiceStopsForStartIdWhenPromotionFailsOrUploadsIdle() {
    val events = mutableListOf<String>()
    val failed = handleUploadServiceStart(
      promoteForeground = { events.add("promote-fail"); false },
      markStartDelivered = { events.add("delivered") },
      hasActiveUploads = { events.add("check-active"); true },
      stopSelfForStart = { events.add("stop-start-id") },
    )
    assertFalse(failed)
    assertEquals(listOf("promote-fail", "stop-start-id"), events)

    events.clear()
    val idle = handleUploadServiceStart(
      promoteForeground = { events.add("promote-ok"); true },
      markStartDelivered = { events.add("delivered") },
      hasActiveUploads = { events.add("check-idle"); false },
      stopSelfForStart = { events.add("stop-start-id") },
    )
    assertFalse(idle)
    assertEquals(listOf("promote-ok", "delivered", "check-idle", "stop-start-id"), events)

    events.clear()
    val active = handleUploadServiceStart(
      promoteForeground = { events.add("promote-ok"); true },
      markStartDelivered = { events.add("delivered") },
      hasActiveUploads = { events.add("check-active"); true },
      stopSelfForStart = { events.add("stop-start-id") },
    )
    assertTrue(active)
    assertEquals(listOf("promote-ok", "delivered", "check-active"), events)
  }

  @Test
  fun idleUploadServiceStopsOnlyTheStartItHasPromoted() {
    val stopped = mutableListOf<Int>()

    stopIdleUploadService(deliveredStartId = null, hasActiveUploads = { false }, stopSelfForStart = { stopped.add(it) })
    assertEquals(emptyList<Int>(), stopped)

    stopIdleUploadService(deliveredStartId = 3, hasActiveUploads = { true }, stopSelfForStart = { stopped.add(it) })
    assertEquals(emptyList<Int>(), stopped)

    stopIdleUploadService(deliveredStartId = 3, hasActiveUploads = { false }, stopSelfForStart = { stopped.add(it) })
    assertEquals(listOf(3), stopped)
  }

  @Test
  fun backgroundWorkReleaseDefersStopToMainAndSkipsWhenRenewedBeforeStopRuns() {
    val mainQueue = ArrayDeque<() -> Unit>()
    val stopped = mutableListOf<Pair<String, Int>>()
    val state = BackgroundWorkServiceState<String>(
      scheduleOnMain = { mainQueue.addLast(it) },
      stopService = { service, startId -> stopped.add(service to startId) },
    )

    val token1 = Any()
    val token2 = Any()
    assertTrue(state.acquire(token1) { true })
    state.onCreate("svc-1")
    assertTrue(state.onStartCommand("svc-1", 1))

    state.release(token1)
    assertTrue(stopped.isEmpty())
    assertEquals(1, mainQueue.size)

    assertTrue(state.acquire(token2) { true })
    while (mainQueue.isNotEmpty()) {
      mainQueue.removeFirst().invoke()
    }
    assertTrue(stopped.isEmpty())
    assertFalse(state.isEmpty())

    assertTrue(state.onStartCommand("svc-1", 2))
    state.release(token2)
    while (mainQueue.isNotEmpty()) {
      mainQueue.removeFirst().invoke()
    }
    assertEquals(listOf("svc-1" to 2), stopped)
    assertTrue(state.isEmpty())
  }

  @Test
  fun backgroundWorkStopUsesCapturedStartIdWhenConcurrentAcquireInterleavesDuringStop() {
    val mainQueue = ArrayDeque<() -> Unit>()
    val stopped = mutableListOf<Pair<String, Int>>()
    val token1 = Any()
    val token2 = Any()
    var injectedRenewal = false
    lateinit var state: BackgroundWorkServiceState<String>
    state = BackgroundWorkServiceState(
      scheduleOnMain = { mainQueue.addLast(it) },
      stopService = { service, startId ->
        if (!injectedRenewal) {
          injectedRenewal = true
          assertTrue(state.acquire(token2) { true })
          assertTrue(state.onStartCommand(service, 2))
        }
        stopped.add(service to startId)
      },
    )

    assertTrue(state.acquire(token1) { true })
    state.onCreate("svc-1")
    assertTrue(state.onStartCommand("svc-1", 1))

    state.release(token1)
    while (mainQueue.isNotEmpty()) {
      mainQueue.removeFirst().invoke()
    }
    assertEquals(listOf("svc-1" to 1), stopped)
    assertFalse(state.isEmpty())

    state.release(token2)
    while (mainQueue.isNotEmpty()) {
      mainQueue.removeFirst().invoke()
    }
    assertEquals(listOf("svc-1" to 1, "svc-1" to 2), stopped)
    assertTrue(state.isEmpty())
  }

  @Test
  fun backgroundWorkHandlesReleaseBeforeStartCommandAndFailedAcquire() {
    val mainQueue = ArrayDeque<() -> Unit>()
    val stopped = mutableListOf<Pair<String, Int>>()
    val state = BackgroundWorkServiceState<String>(
      scheduleOnMain = { mainQueue.addLast(it) },
      stopService = { service, startId -> stopped.add(service to startId) },
    )

    val earlyToken = Any()
    assertTrue(state.acquire(earlyToken) { true })
    state.onCreate("svc-1")
    state.release(earlyToken)
    assertTrue(mainQueue.isEmpty())
    assertFalse(state.onStartCommand("svc-1", 1))
    assertEquals(listOf("svc-1" to 1), stopped)
    state.onDestroy("svc-1")

    stopped.clear()
    val activeToken = Any()
    assertTrue(state.acquire(activeToken) { true })
    state.onCreate("svc-2")
    assertTrue(state.onStartCommand("svc-2", 1))
    assertFalse(state.acquire(Any()) { throw IllegalStateException("background") })
    assertFalse(state.acquire(Any()) { throw SecurityException("denied") })
    assertFalse(state.acquire(Any()) { false })
    assertTrue(mainQueue.isEmpty())
    assertTrue(stopped.isEmpty())

    state.release(activeToken)
    while (mainQueue.isNotEmpty()) {
      mainQueue.removeFirst().invoke()
    }
    assertEquals(listOf("svc-2" to 1), stopped)
  }

  @Test
  fun backgroundWorkStateSurvivesConcurrentAcquireAndRelease() {
    val mainQueue = ConcurrentLinkedQueue<() -> Unit>()
    val stopped = ConcurrentLinkedQueue<Pair<String, Int>>()
    val state = BackgroundWorkServiceState<String>(
      scheduleOnMain = { mainQueue.add(it) },
      stopService = { service, startId -> stopped.add(service to startId) },
    )
    state.onCreate("svc-1")
    val anchor = Any()
    assertTrue(state.acquire(anchor) { true })
    assertTrue(state.onStartCommand("svc-1", 1))
    state.release(anchor)

    val threads = 8
    val iterations = 1_000
    val pool = Executors.newFixedThreadPool(threads)
    val start = CountDownLatch(1)
    val done = CountDownLatch(threads)
    val failure = AtomicReference<Throwable?>(null)

    try {
      repeat(threads) {
        pool.execute {
          try {
            start.await()
            repeat(iterations) {
              val token = Any()
              assertTrue(state.acquire(token) { true })
              state.isEmpty()
              state.release(token)
            }
          } catch (error: Throwable) {
            failure.compareAndSet(null, error)
          } finally {
            done.countDown()
          }
        }
      }
      start.countDown()
      assertTrue(done.await(10, TimeUnit.SECONDS))
      while (true) {
        val action = mainQueue.poll() ?: break
        action.invoke()
      }
      assertEquals(null, failure.get())
      assertTrue(state.isEmpty())
      assertTrue(stopped.isNotEmpty())
      assertTrue(stopped.all { it == ("svc-1" to 1) })
    } finally {
      pool.shutdownNow()
    }
  }
}
