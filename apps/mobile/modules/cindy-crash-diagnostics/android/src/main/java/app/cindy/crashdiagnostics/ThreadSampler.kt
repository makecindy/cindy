package app.cindy.crashdiagnostics

internal class ThreadSampler(
  private val tickMs: () -> Long,
  private val read: () -> ThreadSnapshot?,
  private val failed: (Exception) -> Unit,
) {
  private var previous: ThreadSnapshot? = null

  fun reset() {
    previous = null
  }

  fun sample(native: Boolean): ThreadEvidence? {
    val before = previous
    previous = null
    return try {
      val current = read()
      previous = current
      val summary = ThreadCpu.summarize(before, current, tickMs())
      ThreadEvidence(summary, native, ThreadCpu.busiest(before, current, summary.dominant))
    } catch (error: Exception) {
      failed(error)
      null
    }
  }
}
