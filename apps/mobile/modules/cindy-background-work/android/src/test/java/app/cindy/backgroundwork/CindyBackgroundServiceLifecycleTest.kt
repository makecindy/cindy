package app.cindy.backgroundwork

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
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
      hasActiveUploads = { events.add("check-active"); true },
      stopSelfForStart = { events.add("stop-start-id") },
    )
    assertFalse(failed)
    assertEquals(listOf("promote-fail", "stop-start-id"), events)

    events.clear()
    val idle = handleUploadServiceStart(
      promoteForeground = { events.add("promote-ok"); true },
      hasActiveUploads = { events.add("check-idle"); false },
      stopSelfForStart = { events.add("stop-start-id") },
    )
    assertFalse(idle)
    assertEquals(listOf("promote-ok", "check-idle", "stop-start-id"), events)

    events.clear()
    val active = handleUploadServiceStart(
      promoteForeground = { events.add("promote-ok"); true },
      hasActiveUploads = { events.add("check-active"); true },
      stopSelfForStart = { events.add("stop-start-id") },
    )
    assertTrue(active)
    assertEquals(listOf("promote-ok", "check-active"), events)
  }

  @Test
  fun backgroundWorkOwnersSurvivesConcurrentAcquireAndRelease() {
    val owners = BackgroundWorkOwners()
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
              owners.add(token)
              owners.isEmpty()
              owners.removeAndIsEmpty(token)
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
      assertEquals(null, failure.get())
      assertTrue(owners.isEmpty())
    } finally {
      pool.shutdownNow()
    }
  }
}
