package app.cindy.crashdiagnostics

internal class SceneResampler(
  private val intervalMs: Long,
  private val limitMs: Long,
  private val clock: () -> Long,
  private val post: (Long, () -> Unit) -> Unit,
  private val cancel: () -> Unit,
) {
  private val lock = Any()
  private var generation = 0L
  private var since: Long? = null
  private var session: String? = null
  private var reported: Long? = null

  fun update(states: String, work: String, publish: () -> Unit, resample: (String) -> Unit) {
    synchronized(lock) {
      val current = ++generation
      cancel()
      val background = states.isNotEmpty() && states.substringAfterLast('>') == "background"
      if (background) {
        val now = clock()
        val elapsed = CrashScene.reportedBackgroundMs(work, now)
        val restarted = states != session || (elapsed != null && reported?.let { elapsed <= it } == true)
        since = CrashScene.backgroundSince(since.takeUnless { restarted }, work, now)
        reported = elapsed ?: reported.takeUnless { restarted }
        session = states
      } else {
        since = null
        reported = null
        session = null
      }
      publish()
      if (background) schedule(current, work, resample)
    }
  }

  private fun schedule(expected: Long, work: String, resample: (String) -> Unit) {
    post(intervalMs) {
      synchronized(lock) {
        val next = since?.let { CrashScene.resampleWork(work, it, clock(), limitMs) }
        if (expected == generation && next != null) {
          resample(next)
          schedule(expected, work, resample)
        }
      }
    }
  }
}
