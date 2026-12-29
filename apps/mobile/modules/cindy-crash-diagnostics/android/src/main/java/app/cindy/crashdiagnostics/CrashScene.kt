package app.cindy.crashdiagnostics

internal data class ProcessEvidence(val scene: String?, val origin: String?, val work: String?)

internal data class ThreadEvidence(val summary: ThreadSummary, val native: Boolean, val busiest: BusiestThread? = null)

internal object CrashScene {
  private const val KIND_RADIX = 20
  private val versions = listOf("c2", "c3", "c4")
  private val states = listOf("active", "inactive", "background", "unknown")
  private val actions = listOf("home", "auth", "settings", "plugins", "session", "desktop", "resource", "companion", "other")
  private val heapBuckets = listOf("low", "mid", "high", "critical", "unknown")
  private val services = listOf("none", "chat", "work", "upload", "multiple", "unknown")
  private val links = listOf("stopped", "connecting", "online", "unknown")
  private val identity = Regex("""(?:[0-9]{1,5}(?:\.[0-9]{1,5}){1,3}|unknown)\((?:[0-9]{1,12}|unknown)\)@(?:[0-9a-f]{32}|embedded|unknown)""")
  private val metrics = Regex("[0-3][0-9u]{7}")
  private val bounds = listOf(0, 1, 10, 100, 1000, 5000, 15000, 60000, 300000, 1800000)
  private val counts = listOf(0, 1, 2, 4, 8, 16, 32, 64, 128, 256)

  fun bucket(ms: Long?): String =
    if (ms == null || ms < 0) "u" else bounds.indexOfLast { ms >= it }.toString()

  private fun encodeTrail(text: String, allowed: List<String>, max: Int): String? {
    if (text.length > 48) return null
    val values = text.split('>')
    if (values.size > max || values.any { it !in allowed }) return null
    return values.joinToString("") { allowed.indexOf(it).toString() }
  }

  fun encode(
    state: String, action: String, now: Long, used: Long, limit: Long,
    version: String = "unknown(unknown)@unknown", counters: String = "3uuuuuuu",
    startedMs: Long = 0L, cpuMs: Long? = null, intervalMs: Long? = null,
    backgroundMs: Long? = null, service: String = "unknown", threads: ThreadEvidence? = null,
  ): String? {
    val stateTrail = encodeTrail(state, states, 3) ?: return null
    val actionTrail = encodeTrail(action, actions, 4) ?: return null
    val heap = when {
      limit <= 0 || used < 0 -> 4
      used >= limit * 0.90 -> 3
      used >= limit * 0.75 -> 2
      used >= limit * 0.50 -> 1
      else -> 0
    }
    val origin = version.takeIf(identity::matches) ?: "unknown(unknown)@unknown"
    val work = counters.takeIf(metrics::matches) ?: "3uuuuuuu"
    val cpu = bucket(cpuMs) + bucket(intervalMs) + bucket(backgroundMs) + services.indexOf(service)
    val thread = threads?.let {
      (it.summary.dominant?.toString(KIND_RADIX) ?: "u") + bucket(it.summary.jsMs) + (if (it.native) "n" else "j") +
        (it.busiest?.let { top -> "${top.processShare}${top.systemShare}" } ?: "uu")
    }
    val version = if (thread == null) "c2" else "c4"
    return "$version:${now.toString(36)}:${startedMs.toString(36)}:$stateTrail:$actionTrail:$heap:$origin:$cpu$work${thread.orEmpty()}"
      .takeIf { it.length <= 128 }
  }

  fun decode(raw: String?, timestampMs: Long): ProcessEvidence? {
    if (raw == null || raw.length > 128) return null
    val parts = raw.split(':')
    if (parts.size != 8 || parts[0] !in versions) return null
    val sample = wallTime(parts[1])
    val start = wallTime(parts[2])
    val sampledAt = sample?.takeIf { it <= timestampMs }
    val startedAt = start?.takeIf { it <= timestampMs && (sample == null || it <= sample) }
    val age = sampledAt?.takeIf { start == null || start <= it }
      ?.let { (timestampMs - it) / 1000L }?.takeIf { it <= 999_999_999L }
    val origin = parts[6].takeIf(identity::matches)?.let { "$it|start=${startedAt ?: "u"}|sample=${sampledAt ?: "u"}" }
    val scene = if (Regex("[0-3]{1,3}").matches(parts[3]) && Regex("[0-8]{1,4}").matches(parts[4]) &&
      Regex("[0-4]").matches(parts[5])) {
      val state = parts[3].map { states[it.digitToInt()] }.joinToString(">")
      val action = parts[4].map { actions[it.digitToInt()] }.joinToString(">")
      val heap = heapBuckets[parts[5].toInt()]
      "$state|$action|heap=$heap|age=${age?.let { "${it}s" } ?: "u"}"
    } else null
    val work = decodeWork(parts[7], parts[0])
    return if (scene == null && origin == null && work == null) null else ProcessEvidence(scene, origin, work)
  }

  private fun wallTime(raw: String): Long? =
    raw.takeIf { Regex("[0-9a-z]{1,10}").matches(it) }?.toLongOrNull(36)?.takeIf { it in 1..99_999_999_999_999L }

  private fun decodeWork(work: String, version: String): String? {
    val pattern = "[0-9u]{3}[0-5][0-3][0-9u]{7}" + when (version) {
      "c4" -> "[0-9a-iu][0-9u][jn](?:[0-3]{2}|uu)"
      "c3" -> "[0-9au][0-9u][jn]"
      else -> ""
    }
    if (!Regex(pattern).matches(work)) return null
    fun value(i: Int, scale: List<Int> = bounds) = work[i].digitToIntOrNull()?.let { scale[it].toString() } ?: "u"
    val base = "cpu=${value(0)}/${value(1)}|bg=${value(2)}|svc=${services[work[3].digitToInt()]}|link=${links[work[4].digitToInt()]}" +
      "|win=${value(5)}|q=${value(6, counts)}/${value(7, counts)}|rc=${value(8, counts)}|retry=${value(9, counts)}" +
      "|io=${value(10)}|to=${value(11, counts)}"
    if (version == "c2") return base
    val thread = work[12].digitToIntOrNull(KIND_RADIX)?.let(ThreadCpu.kinds::get) ?: "u"
    val threaded = "$base|thr=$thread|js=${value(13)}|by=${if (work[14] == 'n') "native" else "js"}"
    if (version == "c3") return threaded
    return "$threaded|top=${share(work[15])}/${share(work[16])}"
  }

  private fun share(code: Char): String = code.digitToIntOrNull()?.let { (it * 25).toString() } ?: "u"

  fun atExit(raw: String?, timestampMs: Long) = decode(raw, timestampMs)?.scene

  fun reportedBackgroundMs(work: String, now: Long): Long? =
    work.substringAfter(':', "").toLongOrNull()?.takeIf { it in 0..now }

  fun backgroundSince(previous: Long?, work: String, now: Long): Long {
    val reported = reportedBackgroundMs(work, now)?.let { now - it } ?: return previous ?: now
    return previous?.let { minOf(it, reported) } ?: reported
  }

  fun resampleWork(work: String, since: Long, now: Long, limitMs: Long): String? {
    val elapsed = now - since
    if (elapsed !in 0..limitMs) return null
    val link = work.firstOrNull()?.takeIf { it in '0'..'3' } ?: '3'
    return "${link}uuuuuuu:$elapsed"
  }
}
