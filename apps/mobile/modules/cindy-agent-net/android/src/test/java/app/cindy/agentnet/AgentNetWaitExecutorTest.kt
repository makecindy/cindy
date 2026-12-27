package app.cindy.agentnet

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
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AgentNetWaitExecutorTest {
  private class RacingShutdownExecutor : AbstractExecutorService() {
    override fun shutdown() {}
    override fun shutdownNow(): MutableList<Runnable> = mutableListOf()
    override fun isShutdown(): Boolean = false
    override fun isTerminated(): Boolean = false
    override fun awaitTermination(timeout: Long, unit: TimeUnit): Boolean = true
    override fun execute(command: Runnable) {
      throw RejectedExecutionException("pool shut down concurrently")
    }
  }

  @Test
  fun rejectsCleanlyWhenDestroyedShutdownOrRejectedConcurrently() {
    val pool = Executors.newCachedThreadPool()
    try {
      val executed = CountDownLatch(1)
      var rejected = 0
      assertTrue(
        submitWaitTask(
          executor = pool,
          isDestroyed = { false },
          task = Runnable { executed.countDown() },
          onRejected = { rejected++ },
        ),
      )
      assertTrue(executed.await(2, TimeUnit.SECONDS))
      assertEquals(0, rejected)

      assertFalse(
        submitWaitTask(
          executor = pool,
          isDestroyed = { true },
          task = Runnable { fail("Should not run when destroyed") },
          onRejected = { rejected++ },
        ),
      )
      assertEquals(1, rejected)

      pool.shutdown()
      assertFalse(
        submitWaitTask(
          executor = pool,
          isDestroyed = { false },
          task = Runnable { fail("Should not run when shutdown") },
          onRejected = { rejected++ },
        ),
      )
      assertEquals(2, rejected)
    } finally {
      pool.shutdownNow()
    }

    var raceRejected = 0
    assertFalse(
      submitWaitTask(
        executor = RacingShutdownExecutor(),
        isDestroyed = { false },
        task = Runnable { fail("Should not run when rejected") },
        onRejected = { raceRejected++ },
      ),
    )
    assertEquals(1, raceRejected)
  }

  @Test
  fun everySubmissionDuringConcurrentShutdownResolvesOrRejectsExactlyOnce() {
    val waitPool = Executors.newCachedThreadPool()
    val callers = Executors.newFixedThreadPool(4)
    val destroyed = AtomicBoolean(false)
    val total = 400
    val completed = AtomicInteger(0)
    val done = CountDownLatch(total)

    try {
      repeat(total) { index ->
        callers.execute {
          if (index == total / 2) {
            destroyed.set(true)
            waitPool.shutdown()
          }
          submitWaitTask(
            executor = waitPool,
            isDestroyed = { destroyed.get() },
            task = Runnable {
              completed.incrementAndGet()
              done.countDown()
            },
            onRejected = {
              completed.incrementAndGet()
              done.countDown()
            },
          )
        }
      }
      assertTrue(done.await(10, TimeUnit.SECONDS))
      assertEquals(total, completed.get())
    } finally {
      callers.shutdownNow()
      waitPool.shutdownNow()
    }
  }
}
