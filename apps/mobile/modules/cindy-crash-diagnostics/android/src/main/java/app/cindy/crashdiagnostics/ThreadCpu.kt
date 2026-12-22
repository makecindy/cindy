package app.cindy.crashdiagnostics

import java.io.File

internal data class ThreadTicks(val kind: Int, val ticks: Long)

internal data class ThreadSummary(val dominant: Int?, val jsMs: Long?)

internal object ThreadCpu {
  const val MAX_THREADS = 512
  val kinds = listOf("idle", "js", "modules", "ui", "render", "gc", "net", "webview", "media", "binder", "other")
  private const val JS = 1
  private const val OTHER = 10
  private val numeric = Regex("[0-9]{1,9}")
  private val rules = listOf(
    1 to listOf("mqt_v_js", "mqt_js"),
    2 to listOf("mqt_v_native", "mqt_native"),
    4 to listOf("RenderThread", "hwui"),
    5 to listOf("HeapTaskDaemon", "FinalizerDaemon", "FinalizerWatchd", "ReferenceQueueD", "hades", "HermesGC"),
    6 to listOf("OkHttp", "Okio", "okhttp"),
    7 to listOf("Chrome_", "CrBrowserMain", "CrGpuMain", "CrRendererMain", "ThreadPoolForeg", "ThreadPoolServi", "ThreadPoolSingl", "VizCompositor", "GpuMemory"),
    8 to listOf("AudioTrack", "AudioRecord", "AudioDevice", "AAudio", "MediaCodec", "CodecLooper", "ExoPlayer", "Oboe", "WebRtc"),
    9 to listOf("binder:", "HwBinder:"),
  )

  fun parseStat(raw: String): Pair<String, Long>? {
    val open = raw.indexOf('(')
    val close = raw.lastIndexOf(')')
    if (open < 0 || close <= open || close + 2 > raw.length) return null
    val fields = raw.substring(close + 2).trim().split(' ')
    val user = fields.getOrNull(11)?.toLongOrNull() ?: return null
    val system = fields.getOrNull(12)?.toLongOrNull() ?: return null
    if (user < 0 || system < 0) return null
    return raw.substring(open + 1, close) to user + system
  }

  fun classify(tid: Int, pid: Int, comm: String): Int {
    if (tid == pid) return 3
    return rules.firstOrNull { (_, prefixes) -> prefixes.any(comm::startsWith) }?.first ?: OTHER
  }

  fun read(dir: File, pid: Int): Map<Int, ThreadTicks>? = try {
    dir.listFiles()?.filter { numeric.matches(it.name) }?.take(MAX_THREADS)?.mapNotNull { task ->
      val tid = task.name.toInt()
      val stat = try { File(task, "stat").readText(Charsets.US_ASCII) } catch (_: Exception) { null }
      stat?.let(::parseStat)?.let { (comm, ticks) -> tid to ThreadTicks(classify(tid, pid, comm), ticks) }
    }?.toMap()
  } catch (_: Exception) {
    null
  }

  fun summarize(previous: Map<Int, Long>?, current: Map<Int, ThreadTicks>?, tickMs: Long): ThreadSummary {
    if (previous == null || current == null || tickMs <= 0) return ThreadSummary(null, null)
    val totals = LongArray(kinds.size)
    for ((tid, thread) in current) {
      totals[thread.kind] += maxOf(0L, thread.ticks - (previous[tid] ?: 0L))
    }
    val busiest = totals.indices.maxByOrNull { totals[it] } ?: return ThreadSummary(null, null)
    return ThreadSummary(if (totals[busiest] == 0L) 0 else busiest, totals[JS] * tickMs)
  }
}
