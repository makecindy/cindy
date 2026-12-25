package app.cindy.crashdiagnostics

import java.io.File
import kotlin.math.sqrt

internal data class ThreadTicks(val kind: Int, val ticks: Long, val start: Long = 0L)

internal data class ThreadStat(val comm: String, val ticks: Long, val start: Long?)

internal data class ThreadSnapshot(val threads: Map<Int, ThreadTicks>, val processTicks: Long?, val complete: Boolean)

internal data class ThreadSummary(val dominant: Int?, val jsMs: Long?)

internal object ThreadCpu {
  const val MAX_THREADS = 512
  val kinds = listOf("idle", "js", "modules", "ui", "render", "gc", "net", "webview", "media", "binder", "other")
  private const val JS = 1
  private const val OTHER = 10
  private val unknown = ThreadSummary(null, null)
  private val numeric = Regex("[0-9]{1,9}")
  private val rules = listOf(
    1 to listOf("mqt_v_js", "mqt_js"),
    2 to listOf("mqt_v_native", "mqt_native"),
    4 to listOf("RenderThread", "hwui"),
    5 to listOf("HeapTaskDaemon", "FinalizerDaemon", "FinalizerWatchd", "ReferenceQueueD", "hades", "HermesGC"),
    6 to listOf("OkHttp", "Okio", "okhttp", "cindy-agent-net", "agent-net-"),
    7 to listOf("Chrome_", "CrBrowserMain", "CrGpuMain", "CrRendererMain", "ThreadPoolForeg", "ThreadPoolServi", "ThreadPoolSingl", "VizCompositor", "GpuMemory"),
    8 to listOf("AudioTrack", "AudioRecord", "AudioDevice", "AAudio", "MediaCodec", "CodecLooper", "ExoPlayer", "Oboe", "WebRtc"),
    9 to listOf("binder:", "HwBinder:"),
  )

  fun parseStat(raw: String): ThreadStat? {
    val open = raw.indexOf('(')
    val close = raw.lastIndexOf(')')
    if (open < 0 || close <= open || close + 2 > raw.length) return null
    val fields = raw.substring(close + 2).trim().split(' ')
    val user = fields.getOrNull(11)?.toLongOrNull() ?: return null
    val system = fields.getOrNull(12)?.toLongOrNull() ?: return null
    if (user < 0 || system < 0) return null
    return ThreadStat(raw.substring(open + 1, close), user + system, fields.getOrNull(19)?.toLongOrNull()?.takeIf { it >= 0 })
  }

  fun classify(tid: Int, pid: Int, comm: String): Int {
    if (tid == pid) return 3
    return rules.firstOrNull { (_, prefixes) -> prefixes.any(comm::startsWith) }?.first ?: OTHER
  }

  private fun readStat(file: File): String? = try { file.readText(Charsets.US_ASCII) } catch (_: Exception) { null }

  fun read(tasks: File, process: File, pid: Int, limit: Int = MAX_THREADS): ThreadSnapshot? = try {
    tasks.listFiles()?.filter { numeric.matches(it.name) }?.let { listed ->
      var complete = listed.size <= limit
      val threads = HashMap<Int, ThreadTicks>()
      for (task in listed.take(limit)) {
        val parsed = readStat(File(task, "stat"))?.let(::parseStat)
        val tid = task.name.toInt()
        if (parsed?.start != null) threads[tid] = ThreadTicks(classify(tid, pid, parsed.comm), parsed.ticks, parsed.start)
        else if (task.exists()) complete = false
      }
      ThreadSnapshot(threads, readStat(process)?.let(::parseStat)?.ticks, complete)
    }
  } catch (_: Exception) {
    null
  }

  fun summarize(previous: ThreadSnapshot?, current: ThreadSnapshot?, tickMs: Long): ThreadSummary {
    if (previous == null || current == null || tickMs <= 0) return unknown
    val before = previous.processTicks ?: return unknown
    val after = current.processTicks ?: return unknown
    val process = after - before
    if (process < 0) return unknown
    val totals = LongArray(kinds.size)
    var attributed = 0L
    var covered = 0L
    for ((tid, thread) in current.threads) {
      val prior = previous.threads[tid]
      val base = when {
        prior != null && prior.start == thread.start -> prior.ticks
        previous.complete -> 0L
        else -> continue
      }
      val delta = thread.ticks - base
      if (delta < 0) continue
      totals[thread.kind] += delta
      attributed += delta
      covered++
    }
    val rounding = 2 + (2 * sqrt(covered.toDouble())).toLong()
    val gap = process - attributed
    if (gap < -rounding) return unknown
    val unexplained = maxOf(0L, gap - rounding)
    if (unexplained * 4 > process) return unknown
    val ranked = totals.indices.sortedByDescending { totals[it] }
    val lead = totals[ranked[0]] - totals[ranked[1]]
    val dominant = when {
      totals[ranked[0]] == 0L -> 0
      lead > unexplained -> ranked[0]
      else -> null
    }
    return ThreadSummary(dominant, if (unexplained == 0L) totals[JS] * tickMs else null)
  }
}
