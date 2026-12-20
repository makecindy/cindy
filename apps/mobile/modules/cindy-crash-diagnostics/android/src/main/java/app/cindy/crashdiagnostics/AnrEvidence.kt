package app.cindy.crashdiagnostics

import java.io.ByteArrayOutputStream
import java.io.InputStream

internal data class TraceRead(val bytes: ByteArray?, val state: String)
internal data class AnrEvidence(val trace: String?, val summary: String)

internal object AnrReader {
  private val header = Regex("""^"([^"]*)" .*?\btid=(\d{1,8})\b.*""")
  private val lockOwner = Regex("""^- waiting to lock <[^>]{1,40}> .*held by thread (\d{1,8})\b.*""")
  private val frame = Regex("""at [A-Za-z_$][A-Za-z0-9_$.<>-]{1,240}\((?:Native Method|Unknown Source|(?:[A-Za-z0-9_$-]+\.(?:java|kt)|SourceFile)(?::[0-9]{1,8})?)\)""")

  fun read(limit: Int, open: () -> InputStream?): TraceRead = try {
    open()?.use { stream ->
      val out = ByteArrayOutputStream()
      val buffer = ByteArray(4096)
      while (out.size() < limit) {
        val read = stream.read(buffer, 0, minOf(buffer.size, limit - out.size()))
        if (read <= 0) break
        out.write(buffer, 0, read)
      }
      when {
        out.size() == 0 -> TraceRead(null, "missing")
        out.size() == limit && stream.read() != -1 -> TraceRead(out.toByteArray(), "truncated")
        else -> TraceRead(out.toByteArray(), "available")
      }
    } ?: TraceRead(null, "missing")
  } catch (_: Exception) {
    TraceRead(null, "failed")
  }

  private fun category(description: String?): String {
    val reason = description?.take(256)?.trim()?.removePrefix("ANR ")?.lowercase() ?: return "unknown"
    return when {
      reason.startsWith("input dispatching timed out") -> "input"
      reason.startsWith("executing service ") || reason.startsWith("timeout executing service ") -> "service"
      reason.startsWith("broadcast of intent") || reason.startsWith("broadcast timeout") -> "broadcast"
      reason.startsWith("contentprovider not responding") -> "provider"
      else -> "unknown"
    }
  }

  fun extract(read: TraceRead, description: String?, pid: Int? = null): AnrEvidence {
    val main = ArrayList<String>()
    val owner = ArrayList<String>()
    var wait = "unknown"
    var ownerId: String? = null
    var mainId: String? = null
    var current: String? = null
    var processSeen = false
    val threads = HashMap<String, MutableList<String>>()
    val text = read.bytes?.toString(Charsets.UTF_8).orEmpty()
    for (input in text.lineSequence()) {
      val line = input.trim()
      if (line.startsWith("----- pid ")) {
        if (processSeen || mainId != null) break
        if (pid != null && line.substringAfter("----- pid ").substringBefore(' ').toIntOrNull() != pid) break
        processSeen = true
      }
      if (line.startsWith("----- end ")) break
      if (line.startsWith('"')) {
        val match = header.matchEntire(line.take(512))
        current = match?.groupValues?.get(2)
        if (match?.groupValues?.get(1) == "main" && mainId == null) mainId = current
        continue
      }
      if (current == null || line.length > 320) continue
      if (current == mainId) {
        when {
          frame.matches(line) && main.size < 10 -> main.add(line)
          line.startsWith("- waiting to lock ") -> {
            wait = "monitor"
            ownerId = lockOwner.matchEntire(line)?.groupValues?.get(1)?.takeIf { it != mainId }
          }
          line.startsWith("- waiting on ") -> wait = "object"
          line.startsWith("- parking to wait for ") -> wait = "park"
        }
      } else if (frame.matches(line)) {
        val frames = threads.getOrPut(current) { ArrayList() }
        if (frames.size < 5) frames.add(line)
      }
    }
    ownerId?.let { threads[it]?.let(owner::addAll) }
    if (wait == "unknown" && main.firstOrNull()?.startsWith("at android.os.BinderProxy.transactNative(") == true) wait = "binder"
    val ownerState = if (owner.isNotEmpty()) "matched" else "unknown"
    val trace = (main + owner.map { "owner: $it" }).joinToString("\n").ifEmpty { null }
    return AnrEvidence(trace, "trace=${read.state}|timeout=${category(description)}|wait=$wait|owner=$ownerState")
  }
}
