package app.cindy.agentnet

internal const val PUMP_MIN_WAIT_MS = 1L
internal const val PUMP_MAX_WAIT_MS = 250L
private const val FAST_WAKE_THRESHOLD_NS = 2_000_000L
private const val SPIN_STREAK_THRESHOLD = 64
private const val SPIN_BACKOFF_INITIAL_MS = 25L

internal class PumpSpinGuard {
  private var fastStreak = 0
  private var backoffMs = 0L

  @Synchronized
  fun reset() {
    fastStreak = 0
    backoffMs = 0L
  }

  @Synchronized
  fun afterEarlyNonReadable(requestedWaitMs: Long, elapsedNs: Long, readable: Boolean): Long {
    if (requestedWaitMs <= 0L || readable) return 0L
    val elapsedMs = if (elapsedNs <= 0L) 0L else elapsedNs / 1_000_000L
    val remainingMs = requestedWaitMs - elapsedMs
    if (remainingMs > 1L) {
      fastStreak = 0
      return remainingMs
    }
    fastStreak = 0
    backoffMs = 0L
    return 0L
  }

  @Synchronized
  fun afterPump(
    requestedWaitMs: Long,
    waitElapsedNs: Long,
    readable: Boolean,
    workPendingBefore: Boolean,
    producedWork: Boolean,
  ): Long {
    if (requestedWaitMs <= 0L || !readable) return 0L
    if (waitElapsedNs < FAST_WAKE_THRESHOLD_NS && (!producedWork || workPendingBefore)) {
      fastStreak += 1
      if (fastStreak >= SPIN_STREAK_THRESHOLD) {
        backoffMs = if (backoffMs == 0L) SPIN_BACKOFF_INITIAL_MS else (backoffMs * 2L).coerceAtMost(PUMP_MAX_WAIT_MS)
        return backoffMs
      }
      return 0L
    }
    fastStreak = 0
    backoffMs = 0L
    return 0L
  }
}

internal fun runAgentNetPumpLoop(
  isClosed: () -> Boolean,
  isWorkPending: () -> Boolean,
  waitForSocket: (Int) -> Int,
  pumpEngine: () -> Long,
  notifyWork: () -> Unit,
  sleepBackoff: (Long) -> Unit,
  nowNanos: () -> Long = System::nanoTime,
  guard: PumpSpinGuard = PumpSpinGuard(),
) {
  var waitMs = 0L
  while (!isClosed()) {
    var waitedNs = 0L
    var readable = true
    val requestedWaitMs = waitMs
    if (requestedWaitMs > 0L) {
      val startedNs = nowNanos()
      readable = waitForSocket(requestedWaitMs.toInt()) != 0
      waitedNs = (nowNanos() - startedNs).coerceAtLeast(0L)
      if (isClosed()) break
      val earlyBackoffMs = guard.afterEarlyNonReadable(requestedWaitMs, waitedNs, readable)
      if (earlyBackoffMs > 0L) {
        sleepBackoff(earlyBackoffMs)
        if (isClosed()) break
      }
    }
    val workPendingBefore = isWorkPending()
    val state = pumpEngine()
    if (state < 0L) break
    val producedWork = (state and 1L) == 1L
    if (producedWork) notifyWork()
    waitMs = (state shr 1).coerceIn(PUMP_MIN_WAIT_MS, PUMP_MAX_WAIT_MS)
    val spinBackoffMs = guard.afterPump(requestedWaitMs, waitedNs, readable, workPendingBefore, producedWork)
    if (spinBackoffMs > 0L) {
      sleepBackoff(spinBackoffMs)
    }
  }
}
