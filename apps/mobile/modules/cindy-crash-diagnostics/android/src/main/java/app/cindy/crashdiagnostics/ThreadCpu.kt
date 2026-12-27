package app.cindy.crashdiagnostics

import java.io.File
import kotlin.math.sqrt

internal data class ThreadTicks(val kind: Int, val ticks: Long, val start: Long = 0L, val system: Long = 0L)

internal data class ThreadStat(val comm: String, val ticks: Long, val start: Long?, val system: Long = 0L)

internal data class ThreadSnapshot(val threads: Map<Int, ThreadTicks>, val processTicks: Long?, val complete: Boolean)

internal data class ThreadSummary(val dominant: Int?, val jsMs: Long?)

internal data class BusiestThread(val processShare: Int, val systemShare: Int)

private class ThreadUsage(val process: Long, val threads: List<ThreadTicks>, val unexplained: Long, val missing: Long)

internal object ThreadCpu {
  const val MAX_THREADS = 512
  val kinds = listOf("idle", "js", "modules", "ui", "render", "gc", "net", "webview", "media", "binder", "other",
    "inherit", "tap", "pool", "kotlin", "expo", "image", "art", "cindy")
  private const val JS = 1
  private const val NET = 6
  private const val OTHER = 10
  private const val INHERIT = 11
  private const val EXPO = 15
  private const val COMM_LENGTH = 15
  private const val REDACTED_URL = "/..."
  private val unknown = ThreadSummary(null, null)
  private val numeric = Regex("[0-9]{1,9}")
  private val rules = listOf(
    1 to listOf("mqt_v_js", "mqt_js"),
    2 to listOf("mqt_v_native", "mqt_native"),
    4 to listOf("RenderThread", "hwui"),
    5 to listOf("HeapTaskDaemon", "FinalizerDaemon", "FinalizerWatchd", "ReferenceQueueD", "hades", "HermesGC"),
    NET to listOf("OkHttp", "Okio", "okhttp", "cindy-agent-net", "agent-net-"),
    7 to listOf("Chrome_", "CrBrowserMain", "CrGpuMain", "CrRendererMain", "ThreadPoolForeg", "ThreadPoolServi", "ThreadPoolSingl", "VizCompositor", "GpuMemory"),
    8 to listOf("AudioTrack", "AudioRecord", "AudioDevice", "AAudio", "MediaCodec", "CodecLooper", "ExoPlayer", "Oboe", "WebRtc"),
    9 to listOf("binder:", "HwBinder:"),
    12 to listOf("TapHttpAsync"),
    13 to listOf("pool-"),
    14 to listOf("DefaultDispatch", "DefaultExecutor"),
    EXPO to listOf("ncFunctionQueue", "Expo JNI", "expo-updates"),
    16 to listOf("glide-", "Fresco"),
    17 to listOf("Jit thread pool", "Profile Saver", "Signal Catcher"),
    18 to listOf("cindy-", "Cindy", "xdt-"),
  )

  fun parseStat(raw: String): ThreadStat? {
    val open = raw.indexOf('(')
    val close = raw.lastIndexOf(')')
    if (open < 0 || close <= open || close + 2 > raw.length) return null
    val fields = raw.substring(close + 2).trim().split(' ')
    val user = fields.getOrNull(11)?.toLongOrNull() ?: return null
    val system = fields.getOrNull(12)?.toLongOrNull() ?: return null
    if (user < 0 || system < 0) return null
    return ThreadStat(raw.substring(open + 1, close), user + system, fields.getOrNull(19)?.toLongOrNull()?.takeIf { it >= 0 }, system)
  }

  fun classify(tid: Int, pid: Int, comm: String): Int {
    if (tid == pid) return 3
    if (comm.length == COMM_LENGTH && REDACTED_URL in comm) return NET
    return rules.firstOrNull { (_, prefixes) -> prefixes.any(comm::startsWith) }?.first ?: OTHER
  }

  private fun classifyAll(stats: Map<Int, ThreadStat>, pid: Int): Map<Int, ThreadTicks> {
    val main = stats[pid]?.comm
    val expoQueue = stats.values.filter { classify(0, pid, it.comm) == EXPO }.groupBy { it.comm }
      .mapValues { (_, named) -> named.minOf { it.start ?: Long.MAX_VALUE } }
    return stats.mapValues { (tid, stat) ->
      val kind = classify(tid, pid, stat.comm)
      val inherited = tid != pid && (stat.comm == main || (kind == EXPO && stat.start != expoQueue[stat.comm]))
      ThreadTicks(if (inherited) INHERIT else kind, stat.ticks, stat.start ?: 0L, stat.system)
    }
  }

  private fun readStat(file: File): String? = try { file.readText(Charsets.US_ASCII) } catch (_: Exception) { null }

  fun read(tasks: File, process: File, pid: Int, limit: Int = MAX_THREADS): ThreadSnapshot? = try {
    tasks.listFiles()?.filter { numeric.matches(it.name) }?.let { listed ->
      var complete = listed.size <= limit
      val stats = HashMap<Int, ThreadStat>()
      for (task in listed.take(limit)) {
        val parsed = readStat(File(task, "stat"))?.let(::parseStat)
        val tid = task.name.toInt()
        if (parsed?.start != null) stats[tid] = parsed
        else if (task.exists()) complete = false
      }
      ThreadSnapshot(classifyAll(stats, pid), readStat(process)?.let(::parseStat)?.ticks, complete)
    }
  } catch (_: Exception) {
    null
  }

  private fun usage(previous: ThreadSnapshot?, current: ThreadSnapshot?): ThreadUsage? {
    if (previous == null || current == null) return null
    val process = (current.processTicks ?: return null) - (previous.processTicks ?: return null)
    if (process < 0) return null
    val spent = current.threads.mapNotNull { (tid, thread) ->
      val prior = previous.threads[tid]?.takeIf { it.start == thread.start }
      if (prior == null && !previous.complete) null
      else ThreadTicks(thread.kind, thread.ticks - (prior?.ticks ?: 0L), thread.start, thread.system - (prior?.system ?: 0L))
    }.filter { it.ticks >= 0 }
    val rounding = 2 + (2 * sqrt(spent.size.toDouble())).toLong()
    val gap = process - spent.sumOf { it.ticks }
    if (gap < -rounding) return null
    val unexplained = maxOf(0L, gap - rounding)
    return if (unexplained * 4 > process) null else ThreadUsage(process, spent, unexplained, gap + rounding)
  }

  fun summarize(previous: ThreadSnapshot?, current: ThreadSnapshot?, tickMs: Long): ThreadSummary {
    if (tickMs <= 0) return unknown
    val usage = usage(previous, current) ?: return unknown
    val totals = LongArray(kinds.size)
    for (thread in usage.threads) totals[thread.kind] += thread.ticks
    val ranked = totals.indices.sortedByDescending { totals[it] }
    val lead = totals[ranked[0]] - totals[ranked[1]]
    val dominant = when {
      totals[ranked[0]] == 0L -> 0
      lead > usage.unexplained -> ranked[0]
      else -> null
    }
    return ThreadSummary(dominant, if (usage.unexplained == 0L) totals[JS] * tickMs else null)
  }

  fun busiest(previous: ThreadSnapshot?, current: ThreadSnapshot?, kind: Int?): BusiestThread? {
    val usage = usage(previous, current)?.takeIf { it.process > 0 && current?.complete == true } ?: return null
    val most = usage.threads.maxOfOrNull { it.ticks }?.takeIf { it > usage.missing } ?: return null
    return usage.threads.filter { it.ticks == most }.map {
      if (it.kind != kind || it.system < 0) null
      else BusiestThread(quarter(most, usage.process), quarter(it.system, most))
    }.distinct().singleOrNull()
  }

  private fun quarter(part: Long, whole: Long): Int = (part * 4 / whole).coerceIn(0, 3).toInt()
}
