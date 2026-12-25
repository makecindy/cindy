package app.cindy.agentnet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentNetPumpLoopTest {
  @Test
  fun normalReadableWorkRunsWithoutBackoffSleep() {
    var now = 0L
    var iterations = 0
    var pending = false
    val sleeps = mutableListOf<Long>()

    runAgentNetPumpLoop(
      isClosed = { iterations >= 80 },
      isWorkPending = { pending },
      waitForSocket = {
        now += 500_000L
        1
      },
      pumpEngine = {
        iterations += 1
        pending = false
        (250L shl 1) or 1L
      },
      notifyWork = { pending = false },
      sleepBackoff = { sleeps.add(it) },
      nowNanos = { now },
    )

    assertEquals(80, iterations)
    assertTrue(sleeps.isEmpty())
  }

  @Test
  fun repeatedImmediateZeroWorkWakesBackoffEvenWhenNoWorkWasPending() {
    var now = 0L
    var iterations = 0
    val sleeps = mutableListOf<Long>()

    runAgentNetPumpLoop(
      isClosed = { iterations >= 68 },
      isWorkPending = { false },
      waitForSocket = {
        now += 100_000L
        1
      },
      pumpEngine = {
        iterations += 1
        250L shl 1
      },
      notifyWork = {},
      sleepBackoff = { sleeps.add(it) },
      nowNanos = { now },
    )

    assertEquals(listOf(25L, 50L, 100L, 200L), sleeps)
  }

  @Test
  fun earlyNonReadableReturnSleepsRemainingWaitInsteadOfSpinning() {
    var now = 0L
    var iterations = 0
    val sleeps = mutableListOf<Long>()

    runAgentNetPumpLoop(
      isClosed = { iterations >= 3 },
      isWorkPending = { false },
      waitForSocket = {
        now += 10_000_000L
        0
      },
      pumpEngine = {
        iterations += 1
        250L shl 1
      },
      notifyWork = {},
      sleepBackoff = { sleeps.add(it) },
      nowNanos = { now },
    )

    assertEquals(listOf(240L, 240L), sleeps)
  }

  @Test
  fun fullTimeoutNonReadableReturnDoesNotAddExtraSleep() {
    var now = 0L
    var iterations = 0
    val sleeps = mutableListOf<Long>()

    runAgentNetPumpLoop(
      isClosed = { iterations >= 3 },
      isWorkPending = { false },
      waitForSocket = { timeoutMs ->
        now += timeoutMs * 1_000_000L
        0
      },
      pumpEngine = {
        iterations += 1
        250L shl 1
      },
      notifyWork = {},
      sleepBackoff = { sleeps.add(it) },
      nowNanos = { now },
    )

    assertTrue(sleeps.isEmpty())
  }

  @Test
  fun repeatedImmediateZeroProgressWakesBackoffExponentiallyAndResetWhenCleared() {
    var now = 0L
    var iterations = 0
    val guard = PumpSpinGuard()
    val sleeps = mutableListOf<Long>()

    runAgentNetPumpLoop(
      isClosed = { iterations >= 70 },
      isWorkPending = { true },
      waitForSocket = {
        now += 100_000L
        1
      },
      pumpEngine = {
        iterations += 1
        (250L shl 1) or 1L
      },
      notifyWork = {},
      sleepBackoff = { sleeps.add(it) },
      nowNanos = { now },
      guard = guard,
    )

    assertEquals(listOf(25L, 50L, 100L, 200L, 250L, 250L), sleeps)

    guard.reset()
    assertEquals(0L, guard.afterPump(250L, 100_000L, readable = true, workPendingBefore = true, producedWork = true))
  }

  @Test
  fun closingDuringWaitOrBackoffStopsLoopImmediately() {
    var closed = false
    var pumps = 0

    runAgentNetPumpLoop(
      isClosed = { closed },
      isWorkPending = { false },
      waitForSocket = {
        closed = true
        0
      },
      pumpEngine = {
        pumps += 1
        250L shl 1
      },
      notifyWork = {},
      sleepBackoff = {},
      nowNanos = { 0L },
    )

    assertEquals(1, pumps)
  }
}
