package app.cindy.crashdiagnostics

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream

internal data class TraceRead(val bytes: ByteArray?, val state: String)
internal data class AnrEvidence(val trace: String?, val summary: String)

internal object AnrReader {
  private const val MAX_MAIN_FRAMES = 10
  private const val MAX_OWNER_FRAMES = 5
  private const val MAX_TRACKED_THREADS = 256
  private const val MAX_LINE_BYTES = 4096
  private const val READ_BUFFER_BYTES = 4096

  private val pidHeader = Regex("""^-----\s+pid\s+(\d{1,9})\b.*""")
  private val header = Regex("""^"([^"]*)" .*?\btid=(\d{1,8})\b(?:\s+([A-Za-z][A-Za-z0-9_]{1,31}))?.*""")
  private val nativeHeader = Regex("""^"[^"]*"\s+(?:.*\s)?sysTid=(\d{1,8})\b.*""")
  private val sysTidMeta = Regex("""^\|\s+sysTid=(\d{1,8})\b.*""")
  private val lockOwner = Regex("""^- waiting to lock <[^>]{1,40}> .*held by thread(?:id)?[= ](\d{1,8})\b.*""")
  private val javaFrame = Regex(
    """^at ([A-Za-z_$][A-Za-z0-9_$.<>-]{1,240})\((Native [Mm]ethod|Unknown [Ss]ource(?::-?\d{1,8})?|unavailable(?::-?\d{1,8})?|[RD]8\${'$'}\${'$'}SyntheticClass(?::-?\d{1,8})?|(?:[A-Za-z0-9_$-]+\.(?:java|kt)|SourceFile)(?::-?\d{1,8})?)\)$""",
  )
  private val nativeFramePrefix = Regex("""^(?:native:\s+)?#\d{1,3}\s+pc\s+([0-9a-fA-F]{1,16})\s+(\S+)(.*)$""")
  private val buildIdSuffix = Regex("""\(BuildId:\s*((?:[0-9a-fA-F]{2}){4,64})\)\s*$""")
  private val timeoutWrapper = Regex(
    """^(?:bg\s+anr|\[anr]|anr|user\s+request(?:ed)?\s+after\s+error|reason|subject)(?:\s*:\s*|\s+-\s+|\s+|$)""",
  )
  private val hexPc = Regex("""^[1-9a-f][0-9a-f]{0,15}$""")

  fun read(limit: Int, open: () -> InputStream?): TraceRead = try {
    open()?.use { stream ->
      val out = ByteArrayOutputStream()
      val buffer = ByteArray(READ_BUFFER_BYTES)
      while (out.size() < limit) {
        val count = stream.read(buffer, 0, minOf(buffer.size, limit - out.size()))
        if (count <= 0) break
        out.write(buffer, 0, count)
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

  private fun category(raw: String?): String {
    var text = raw?.take(256)?.trim()?.lowercase() ?: return "unknown"
    repeat(3) {
      val match = timeoutWrapper.find(text) ?: return@repeat
      if (match.range.first != 0) return@repeat
      val stripped = text.substring(match.range.last + 1).trimStart()
      if (stripped == text) return@repeat
      text = stripped
    }
    if (text.isEmpty()) return "unknown"
    return when {
      text.startsWith("input dispatching timed out") || text.startsWith("keydispatchingtimedout") -> "input"
      text.startsWith("executing service ") ||
        text.startsWith("timeout executing service ") ||
        text.startsWith("context.startforegroundservice() did not then call service.startforeground()") ||
        text.startsWith("foreground service did not start in time") ||
        text.startsWith("a foreground service of ") ||
        text.startsWith("short service ") -> "service"
      text.startsWith("broadcast of intent") ||
        text.startsWith("broadcast timeout") ||
        text.startsWith("timeout of broadcast") ||
        text.startsWith("no response to broadcast") -> "broadcast"
      text.startsWith("contentprovider not responding") ||
        text.startsWith("timeout publishing content providers") -> "provider"
      text.startsWith("no response to onstartjob") ||
        text.startsWith("no response to onstopjob") ||
        text.startsWith("no response to setnotification") ||
        text.startsWith("timed out while trying to bind") ||
        text.startsWith("jobservice ") -> "job"
      else -> "unknown"
    }
  }

  private fun normalizeJavaFrame(line: String): String? {
    if (line.length > 320 || !line.startsWith("at ")) return null
    val match = javaFrame.matchEntire(line) ?: return null
    val target = match.groupValues[1]
    val rawLoc = match.groupValues[2]
    val loc = when {
      rawLoc.equals("Native Method", ignoreCase = true) -> "Native Method"
      rawLoc.startsWith("Unknown ", ignoreCase = true) ||
        rawLoc.startsWith("unavailable") ||
        rawLoc.startsWith("R8\$\$SyntheticClass") ||
        rawLoc.startsWith("D8\$\$SyntheticClass") -> "Unknown Source"
      rawLoc.contains(":-") -> rawLoc.substringBefore(":-")
      else -> rawLoc
    }
    return "at $target($loc)"
  }

  private fun parseNativeFrame(line: String, index: Int): String? {
    val match = nativeFramePrefix.matchEntire(line) ?: return null
    val pc = match.groupValues[1].lowercase().trimStart('0')
    if (!hexPc.matches(pc)) return null
    val pathToken = match.groupValues[2]
    val base = pathToken.substringBefore('(').substringAfterLast('/').substringAfterLast('!')
    val module = if (
      CrashDiagnosticsLogic.NATIVE_PRIORITY_LIBRARY.matches(base) ||
      CrashDiagnosticsLogic.SYSTEM_LIBRARY.matches(base)
    ) base else "unknown"
    val buildId = buildIdSuffix.find(match.groupValues[3])?.groupValues?.get(1)?.lowercase() ?: "-"
    if (module == "unknown" && buildId == "-") return null
    return "#$index pc $pc $module (BuildId: $buildId)"
  }

  private fun normalizeThreadState(raw: String?): String {
    if (raw.isNullOrEmpty()) return "unknown"
    return when {
      raw == "Runnable" -> "runnable"
      raw == "Blocked" -> "blocked"
      raw == "Native" || raw == "NativeForAbort" -> "native"
      raw == "Sleeping" -> "sleeping"
      raw == "Suspended" -> "suspended"
      raw.contains("Gc") -> "gc"
      raw == "Waiting" || raw == "TimedWaiting" || raw.startsWith("Waiting") -> "waiting"
      else -> "unknown"
    }
  }

  private fun parseHeaderTimeout(line: String): String? {
    val trimmed = line.trimStart()
    val payload = when {
      trimmed.startsWith("Subject:", ignoreCase = true) -> trimmed.substring(8)
      trimmed.startsWith("Reason:", ignoreCase = true) -> trimmed.substring(7)
      else -> return null
    }
    return category(payload).takeIf { it != "unknown" }
  }

  private class Parser(private val description: String?, private val pid: Int?) {
    val main = ArrayList<String>()
    val mainNative = ArrayList<String>()
    val owner = ArrayList<String>()
    val threads = HashMap<String, MutableList<String>>()
    var wait = "unknown"
    var ownerId: String? = null
    var mainId: String? = null
    var mainState = "unknown"
    var current: String? = null
    var currentRawState: String? = null
    var currentIsNativeOnly = false
    var seenAnyPidHeader = false
    var inTargetProcess = false
    var targetProcessFound = false
    var targetIsFirstProcess = false
    var targetFinished = false
    var seenAnyThreadInTarget = false
    var fileHeaderTimeout: String? = null
    var targetHeaderTimeout: String? = null

    fun processLine(rawLine: String, truncatedOverflow: Boolean): Boolean {
      val trimmed = rawLine.trim()
      if (trimmed.isEmpty()) return false
      if (truncatedOverflow) {
        if (!seenAnyPidHeader && !seenAnyThreadInTarget && fileHeaderTimeout == null) {
          fileHeaderTimeout = parseHeaderTimeout(trimmed)
        } else if (isActiveProcess() && !seenAnyThreadInTarget && targetHeaderTimeout == null) {
          targetHeaderTimeout = parseHeaderTimeout(trimmed)
        }
        if (trimmed.startsWith('"')) {
          if (isActiveProcess()) seenAnyThreadInTarget = true
          current = null
          currentRawState = null
          currentIsNativeOnly = false
        } else if (trimmed.startsWith("-----")) {
          current = null
          currentRawState = null
          currentIsNativeOnly = false
        }
        return false
      }
      if (trimmed.startsWith("-----")) {
        val pidMatch = pidHeader.matchEntire(trimmed)
        if (pidMatch != null) {
          val sectionPid = pidMatch.groupValues[1].toIntOrNull()
          if (targetProcessFound || (pid == null && mainId != null)) {
            inTargetProcess = false
            targetFinished = true
            return true
          }
          val isFirst = !seenAnyPidHeader
          seenAnyPidHeader = true
          if (pid == null || sectionPid == pid) {
            inTargetProcess = true
            targetProcessFound = true
            targetIsFirstProcess = isFirst
            current = null
            currentRawState = null
            currentIsNativeOnly = false
          } else {
            inTargetProcess = false
            current = null
            currentRawState = null
            currentIsNativeOnly = false
          }
          return false
        }
        if (trimmed.startsWith("----- end ")) {
          if (inTargetProcess || (pid == null && !seenAnyPidHeader)) {
            inTargetProcess = false
            targetFinished = true
            return true
          }
          return false
        }
        return false
      }

      if (!seenAnyPidHeader && !seenAnyThreadInTarget && fileHeaderTimeout == null) {
        val found = parseHeaderTimeout(trimmed)
        if (found != null) {
          fileHeaderTimeout = found
          return false
        }
      }

      if (!isActiveProcess()) return false

      if (!seenAnyThreadInTarget && targetHeaderTimeout == null) {
        val found = parseHeaderTimeout(trimmed)
        if (found != null) {
          targetHeaderTimeout = found
          return false
        }
      }

      if (trimmed.startsWith('"')) {
        seenAnyThreadInTarget = true
        if (mainId != null && ownerId == null && threads.isNotEmpty()) {
          threads.clear()
        }
        val match = header.matchEntire(trimmed.take(512))
        if (match != null) {
          val name = match.groupValues[1]
          val tid = match.groupValues[2]
          val state = match.groupValues[3]
          current = tid
          currentRawState = state
          currentIsNativeOnly = false
          if (name == "main" && mainId == null) {
            mainId = tid
            mainState = normalizeThreadState(state)
          }
          return false
        }
        val nativeMatch = nativeHeader.matchEntire(trimmed.take(512))
        if (nativeMatch != null) {
          val sysTid = nativeMatch.groupValues[1].toIntOrNull()
          if (pid != null && sysTid == pid && mainId == null) {
            current = "sys:$sysTid"
            mainId = current
            mainState = "native_dump"
            currentRawState = null
            currentIsNativeOnly = true
          } else {
            current = null
            currentRawState = null
            currentIsNativeOnly = false
          }
          return false
        }
        current = null
        currentRawState = null
        currentIsNativeOnly = false
        return false
      }

      val tid = current ?: return false

      if (!currentIsNativeOnly && mainId == null && pid != null && trimmed.startsWith('|')) {
        val sysTid = sysTidMeta.matchEntire(trimmed)?.groupValues?.get(1)?.toIntOrNull()
        if (sysTid == pid) {
          mainId = tid
          mainState = normalizeThreadState(currentRawState)
          threads.remove(tid)?.let { moved ->
            for (item in moved) {
              if (main.size < MAX_MAIN_FRAMES) main.add(item)
            }
          }
        }
        return false
      }

      if (tid == mainId) {
        if (trimmed.startsWith("native:") || trimmed.startsWith("#")) {
          if (mainNative.size < MAX_MAIN_FRAMES) {
            parseNativeFrame(trimmed, mainNative.size)?.let(mainNative::add)
          }
          return false
        }
        if (trimmed.length > 320) return false
        when {
          trimmed.startsWith("at ") -> {
            if (main.size < MAX_MAIN_FRAMES) {
              normalizeJavaFrame(trimmed)?.let(main::add)
            }
          }
          trimmed.startsWith("- waiting to lock ") -> {
            if (wait == "unknown" || wait != "monitor") wait = "monitor"
            if (ownerId == null) {
              ownerId = lockOwner.matchEntire(trimmed)?.groupValues?.get(1)?.takeIf { it != mainId }
            }
          }
          trimmed.startsWith("- waiting on ") -> {
            if (wait == "unknown") wait = "object"
          }
          trimmed.startsWith("- parking to wait for ") -> {
            if (wait == "unknown") wait = "park"
          }
        }
      } else if (!currentIsNativeOnly && trimmed.startsWith("at ") && trimmed.length <= 320) {
        val targetOwner = ownerId
        if (targetOwner != null) {
          if (tid == targetOwner && owner.size < MAX_OWNER_FRAMES) {
            normalizeJavaFrame(trimmed)?.let(owner::add)
          }
        } else if (mainId == null) {
          val normalized = normalizeJavaFrame(trimmed) ?: return false
          val frames = threads[tid] ?: if (threads.size < MAX_TRACKED_THREADS) {
            ArrayList<String>().also { threads[tid] = it }
          } else null
          if (frames != null && frames.size < MAX_OWNER_FRAMES) {
            frames.add(normalized)
          }
        }
      }
      return false
    }

    private fun isActiveProcess(): Boolean = when {
      pid == null -> !targetFinished
      seenAnyPidHeader -> inTargetProcess
      else -> true
    }

    fun finish(traceState: String): AnrEvidence {
      val descTimeout = category(description)
      val traceTimeout = targetHeaderTimeout
        ?: fileHeaderTimeout.takeIf { !seenAnyPidHeader || targetIsFirstProcess }
      val timeout = if (descTimeout != "unknown") descTimeout else (traceTimeout ?: "unknown")
      if (traceState == "missing" || traceState == "failed") {
        return AnrEvidence(null, "trace=$traceState|timeout=$descTimeout|wait=unknown|owner=unknown|state=unknown")
      }
      if (owner.isEmpty() && ownerId != null) {
        threads[ownerId]?.let(owner::addAll)
      }
      if (wait == "unknown" && main.isNotEmpty()) {
        val top = main.first()
        wait = when {
          top.startsWith("at android.os.BinderProxy.transactNative(") -> "binder"
          top.startsWith("at android.os.MessageQueue.nativePollOnce(") -> "idle"
          top.startsWith("at java.lang.Thread.sleep(") || top.startsWith("at android.os.SystemClock.sleep(") -> "sleep"
          top.startsWith("at java.lang.Object.wait(") -> "object"
          top.startsWith("at sun.misc.Unsafe.park(") || top.startsWith("at jdk.internal.misc.Unsafe.park(") -> "park"
          else -> "unknown"
        }
      }
      val ownerState = if (owner.isNotEmpty()) "matched" else "unknown"
      val finalState = when {
        pid != null && seenAnyPidHeader && !targetProcessFound -> "pid_mismatch"
        mainId == null -> "no_main"
        else -> mainState
      }
      val trace = when {
        finalState == "pid_mismatch" || finalState == "no_main" -> null
        main.isNotEmpty() || owner.isNotEmpty() -> (main + owner.map { "owner: $it" }).joinToString("\n")
        mainNative.isNotEmpty() -> mainNative.joinToString("\n")
        else -> null
      }
      return AnrEvidence(
        trace,
        "trace=$traceState|timeout=$timeout|wait=$wait|owner=$ownerState|state=$finalState",
      )
    }
  }

  private fun scanStream(
    stream: InputStream,
    maxScanBytes: Int,
    parser: Parser,
    forcedTruncated: Boolean,
  ): String {
    val buffer = ByteArray(READ_BUFFER_BYTES)
    val lineBuf = ByteArrayOutputStream(256)
    var totalRead = 0
    var overflow = false
    var stopped = false
    var eof = false
    while (!stopped && totalRead < maxScanBytes) {
      val toRead = minOf(buffer.size, maxScanBytes - totalRead)
      val count = stream.read(buffer, 0, toRead)
      if (count < 0) {
        eof = true
        break
      }
      if (count == 0) continue
      totalRead += count
      for (i in 0 until count) {
        val b = buffer[i].toInt() and 0xFF
        if (b == 0x0A) {
          val line = lineBuf.toString(Charsets.UTF_8.name())
          lineBuf.reset()
          val wasOverflow = overflow
          overflow = false
          if (parser.processLine(line, wasOverflow)) {
            stopped = true
            break
          }
        } else if (b != 0x0D) {
          if (lineBuf.size() < MAX_LINE_BYTES) {
            lineBuf.write(b)
          } else {
            overflow = true
          }
        }
      }
    }
    if (totalRead == 0 && eof) return "missing"
    val truncated = !stopped && !parser.targetFinished && (forcedTruncated || (!eof && stream.read() != -1))
    if (!stopped && !truncated && lineBuf.size() > 0) {
      parser.processLine(lineBuf.toString(Charsets.UTF_8.name()), overflow)
    }
    return if (truncated) "truncated" else "available"
  }

  fun readAndExtract(
    maxScanBytes: Int,
    description: String?,
    pid: Int? = null,
    open: () -> InputStream?,
  ): AnrEvidence {
    val fallbackTimeout = category(description)
    return try {
      open()?.use { stream ->
        val parser = Parser(description, pid)
        val state = scanStream(stream, maxScanBytes, parser, forcedTruncated = false)
        parser.finish(state)
      } ?: AnrEvidence(null, "trace=missing|timeout=$fallbackTimeout|wait=unknown|owner=unknown|state=unknown")
    } catch (_: Exception) {
      AnrEvidence(null, "trace=failed|timeout=$fallbackTimeout|wait=unknown|owner=unknown|state=unknown")
    }
  }

  fun extract(read: TraceRead, description: String?, pid: Int? = null): AnrEvidence {
    val fallbackTimeout = category(description)
    if (read.state != "available" && read.state != "truncated") {
      return AnrEvidence(null, "trace=${read.state}|timeout=$fallbackTimeout|wait=unknown|owner=unknown|state=unknown")
    }
    val bytes = read.bytes
    if (bytes == null || bytes.isEmpty()) {
      return AnrEvidence(null, "trace=${read.state}|timeout=$fallbackTimeout|wait=unknown|owner=unknown|state=unknown")
    }
    val parser = Parser(description, pid)
    scanStream(ByteArrayInputStream(bytes), bytes.size, parser, forcedTruncated = read.state == "truncated")
    return parser.finish(read.state)
  }
}
