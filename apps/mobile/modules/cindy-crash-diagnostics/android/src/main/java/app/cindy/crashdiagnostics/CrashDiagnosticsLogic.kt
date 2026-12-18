package app.cindy.crashdiagnostics

import org.json.JSONArray
import org.json.JSONObject

data class PendingJavaCrash(
  val timestampMs: Long,
  val pid: Int,
  val exceptionClass: String,
  val threadName: String,
  val stackFrames: List<String>,
)

data class HistoricalExitSnapshot(
  val timestampMs: Long,
  val pid: Int,
  val reasonCode: Int,
  val status: Int,
  val importance: Int,
  val pssKb: Long,
  val rssKb: Long,
  val traceSummary: String?,
)

data class NativeCrashRecord(
  val id: String,
  val source: String,
  val timestampMs: Long,
  val pid: Int,
  val reason: String,
  val status: Int,
  val foreground: Boolean,
  val pssBucket: String?,
  val exceptionClass: String?,
  val threadName: String?,
  val detailTrace: String?,
  val autoReported: Boolean,
)

data class CrashHistoryState(
  val clearedBeforeMs: Long = 0L,
  val records: List<NativeCrashRecord> = emptyList(),
)

object CrashDiagnosticsLogic {
  const val MAX_STORED_RECORDS = 5
  const val MAX_PENDING_JAVA_CRASHES = MAX_STORED_RECORDS
  const val RETENTION_MS = 7L * 24L * 60L * 60L * 1000L
  const val MAX_STACK_FRAMES = 24
  const val MAX_CAUSE_DEPTH = 2
  const val MAX_TRACE_BYTES = 8192
  const val MAX_PENDING_FILE_BYTES = 16384
  const val MERGE_WINDOW_MS = 15_000L

  const val EXIT_REASON_SIGNALED = 2
  const val EXIT_REASON_LOW_MEMORY = 3
  const val EXIT_REASON_CRASH = 4
  const val EXIT_REASON_CRASH_NATIVE = 5
  const val EXIT_REASON_ANR = 6
  const val EXIT_REASON_INITIALIZATION_FAILURE = 7
  const val EXIT_REASON_EXCESSIVE_RESOURCE_USAGE = 9

  private const val IMPORTANCE_FOREGROUND_THRESHOLD = 200
  private val SAFE_CLASS_CHAR = Regex("[^A-Za-z0-9_.$]")
  private val SAFE_THREAD_CHAR = Regex("[^A-Za-z0-9_.\\-:#]")
  private val SAFE_FRAME_CHAR = Regex("[^A-Za-z0-9_.\\-:<>$]")
  private val CREDENTIAL_HEADER = Regex(
    "(?i)\\b(?:[\\w-]*authorization|[\\w-]*cookie)[\"']?\\s*[:=]",
  )
  private val BEARER_TOKEN = Regex("(?i)\\b(Bearer|Basic)\\s+[^\\s,;'\"\\}]+")
  private val KEY_VALUE_SECRET = Regex(
    "(?i)(\\b[\\w-]{0,40}(?:token|password|secret|api[-_]?key|authorization|cookie)[\\w-]{0,40}[\"']?\\s*[:=]\\s*)(?:\"[^\"\\n]*\"|'[^'\\n]*'|[^\\s,;\\}]+)",
  )
  private val TOKEN_PREFIX = Regex("\\b(?:sk-|gh[pousr]_|github_pat_)[a-zA-Z0-9_-]{8,}")
  private val JWT_PATTERN = Regex("\\beyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\b")
  private val URL_PATTERN = Regex("(?i)(?:https?|wss?)://[^\\s<>\"')]+")
  private val EMAIL_PATTERN = Regex("\\b[\\w.+-]{1,128}@[\\w.-]{1,128}\\.[a-zA-Z]{2,}")
  private val HOME_PATH_PATTERN = Regex("(?:(?:/Users/|/home/|/data/user/\\d+/|/storage/emulated/\\d+/)[^\\s\"'<>|;,)]+)")
  private val JAVA_DESCRIPTION_CLASS = Regex("^([A-Za-z][A-Za-z0-9_.$]{1,119})(?::.*)?$")
  private val NATIVE_SIGNAL_TOKEN = Regex("\\b(?:SIG[A-Z0-9_]{2,16}|SEGV_[A-Z0-9_]+|BUS_[A-Z0-9_]+|ABRT_[A-Z0-9_]+|FPE_[A-Z0-9_]+|ILL_[A-Z0-9_]+|SI_[A-Z0-9_]+)\\b")
  private val NATIVE_LIBRARY_TOKEN = Regex("([A-Za-z0-9_.\\-]+\\.so)\\b")
  private val NATIVE_PRIORITY_LIBRARY = Regex("(?i)^lib(?:hermes|react|jsi|fabric|turbomodule|reanimated|worklets|cindy|onnx|webrtc|yoga|fbjni)[A-Za-z0-9_.\\-]*\\.so$")
  private val NATIVE_SYMBOL_TOKEN = Regex("(_Z[A-Za-z0-9_$.]{4,120}|Java_[A-Za-z0-9_]{4,120})")

  fun classifyExitReason(reasonCode: Int): String? = when (reasonCode) {
    EXIT_REASON_CRASH -> "java_crash"
    EXIT_REASON_CRASH_NATIVE -> "native_crash"
    EXIT_REASON_ANR -> "anr"
    EXIT_REASON_LOW_MEMORY -> "low_memory"
    EXIT_REASON_EXCESSIVE_RESOURCE_USAGE -> "excessive_resource"
    EXIT_REASON_INITIALIZATION_FAILURE -> "init_failure"
    EXIT_REASON_SIGNALED -> "signaled"
    else -> null
  }

  fun isForegroundImportance(importance: Int): Boolean =
    importance in 1..IMPORTANCE_FOREGROUND_THRESHOLD

  fun bucketMemoryKb(pssKb: Long): String? = when {
    pssKb <= 0L -> null
    pssKb < 131_072L -> "<128m"
    pssKb < 262_144L -> "128m-256m"
    pssKb < 524_288L -> "256m-512m"
    pssKb < 1_048_576L -> "512m-1g"
    else -> "1g+"
  }

  fun sanitizeExceptionClass(raw: String?): String {
    val cleaned = (raw ?: "").replace(SAFE_CLASS_CHAR, "").take(120)
    return cleaned.ifEmpty { "UnknownException" }
  }

  fun sanitizeThreadName(raw: String?): String {
    val trimmed = (raw ?: "").trim()
    if (trimmed.isEmpty()) return "unknown"
    val base = trimmed.replace(Regex("\\d+"), "#").replace(SAFE_THREAD_CHAR, "_").take(48)
    return base.ifEmpty { "unknown" }
  }

  fun formatSafeJavaStack(
    throwable: Throwable,
    maxFrames: Int = MAX_STACK_FRAMES,
    maxCauses: Int = MAX_CAUSE_DEPTH,
  ): List<String> {
    if (maxFrames <= 0) return emptyList()
    val chain = ArrayList<Throwable>()
    val visited = HashSet<Throwable>()
    var current: Throwable? = throwable
    var depth = 0
    while (current != null && depth <= maxCauses && visited.add(current) && chain.size < maxFrames) {
      chain.add(current)
      current = current.cause
      depth += 1
    }
    val lines = ArrayList<String>()
    var remainingFrameBudget = maxOf(0, maxFrames - chain.size)
    for (index in chain.indices) {
      val item = chain[index]
      val header = if (index == 0) {
        sanitizeExceptionClass(item.javaClass.name)
      } else {
        "Caused by: ${sanitizeExceptionClass(item.javaClass.name)}"
      }
      lines.add(header)
      val trace = try {
        item.stackTrace
      } catch (_: Throwable) {
        emptyArray()
      }
      val remainingThrowables = chain.size - index
      val frameLimit = if (index == chain.lastIndex) {
        remainingFrameBudget
      } else {
        remainingFrameBudget / remainingThrowables
      }
      var added = 0
      for (frame in trace) {
        if (added >= frameLimit) break
        val className = sanitizeExceptionClass(frame.className)
        val methodName = frame.methodName.replace(SAFE_FRAME_CHAR, "").take(64).ifEmpty { "unknown" }
        val fileName = frame.fileName?.replace(SAFE_FRAME_CHAR, "")?.take(64)?.ifEmpty { null }
        val location = when {
          frame.isNativeMethod -> "Native Method"
          fileName != null && frame.lineNumber >= 0 -> "$fileName:${frame.lineNumber}"
          fileName != null -> fileName
          else -> "Unknown Source"
        }
        lines.add("  at $className.$methodName($location)")
        added += 1
      }
      remainingFrameBudget -= added
    }
    return lines
  }

  fun extractExitTraceSummary(
    rawBytes: ByteArray?,
    description: String?,
    reasonCode: Int,
    maxBytes: Int = MAX_TRACE_BYTES,
  ): String? {
    val parts = ArrayList<String>()
    val cleanDescription = sanitizeExitDescription(description, reasonCode, minOf(512, maxBytes))
    if (cleanDescription != null) parts.add("description: $cleanDescription")
    if (rawBytes != null && rawBytes.isNotEmpty()) {
      val extracted = if (reasonCode == EXIT_REASON_CRASH_NATIVE) {
        extractNativeBinaryTokens(rawBytes)
      } else if (isMostlyPrintableText(rawBytes)) {
        sanitizeTraceSummary(String(rawBytes, Charsets.UTF_8), maxBytes)
      } else {
        null
      }
      if (extracted != null) parts.add(extracted)
    }
    if (parts.isEmpty()) return null
    return sanitizeTraceSummary(parts.joinToString("\n"), maxBytes)
  }

  private fun sanitizeExitDescription(description: String?, reasonCode: Int, maxBytes: Int): String? {
    if (description.isNullOrBlank()) return null
    if (reasonCode == EXIT_REASON_CRASH) {
      val firstLine = description.lineSequence().firstOrNull()?.trim() ?: return null
      val match = JAVA_DESCRIPTION_CLASS.matchEntire(firstLine) ?: return null
      return sanitizeExceptionClass(match.groupValues[1])
    }
    return sanitizeTraceSummary(description, maxBytes)
  }

  private fun isMostlyPrintableText(bytes: ByteArray): Boolean {
    val sampleSize = minOf(bytes.size, 2048)
    if (sampleSize == 0) return false
    var nonTextBytes = 0
    for (index in 0 until sampleSize) {
      val b = bytes[index].toInt() and 0xFF
      if (b == 0 || b == 0x7F || (b < 0x20 && b != 0x09 && b != 0x0A && b != 0x0D)) {
        nonTextBytes += 1
      }
    }
    if (nonTextBytes * 20 > sampleSize) return false
    val decoded = String(bytes, 0, sampleSize, Charsets.UTF_8)
    var replacementCount = 0
    for (ch in decoded) {
      if (ch == '\uFFFD') replacementCount += 1
    }
    return replacementCount * 20 <= maxOf(1, decoded.length)
  }

  private fun extractNativeBinaryTokens(bytes: ByteArray): String? {
    val signals = LinkedHashSet<String>()
    val priorityLibraries = LinkedHashSet<String>()
    val symbols = LinkedHashSet<String>()
    val systemLibraries = LinkedHashSet<String>()
    val run = StringBuilder()
    fun flush() {
      if (run.length < 4) {
        run.setLength(0)
        return
      }
      val candidate = run.toString()
      run.setLength(0)
      if (signals.size < 8) {
        for (match in NATIVE_SIGNAL_TOKEN.findAll(candidate)) {
          signals.add(match.value)
          if (signals.size >= 8) break
        }
      }
      if (priorityLibraries.size < 16 || systemLibraries.size < 16) {
        for (match in NATIVE_LIBRARY_TOKEN.findAll(candidate)) {
          val lib = match.groupValues[1]
          if (NATIVE_PRIORITY_LIBRARY.matches(lib)) {
            if (priorityLibraries.size < 16) priorityLibraries.add(lib)
          } else if (systemLibraries.size < 16) {
            systemLibraries.add(lib)
          }
          if (priorityLibraries.size >= 16 && systemLibraries.size >= 16) break
        }
      }
      if (symbols.size < 16) {
        for (match in NATIVE_SYMBOL_TOKEN.findAll(candidate)) {
          symbols.add(match.groupValues[1])
          if (symbols.size >= 16) break
        }
      }
    }
    fun allBucketsFull(): Boolean =
      signals.size >= 8 && priorityLibraries.size >= 16 && symbols.size >= 16 && systemLibraries.size >= 16
    for (byte in bytes) {
      val code = byte.toInt() and 0xFF
      if (code in 0x20..0x7E) {
        if (run.length < 512) run.append(code.toChar())
      } else {
        flush()
        if (allBucketsFull()) break
      }
    }
    if (!allBucketsFull()) flush()
    var remaining = 32
    fun takeBudget(source: LinkedHashSet<String>): List<String> {
      if (remaining <= 0 || source.isEmpty()) return emptyList()
      val selected = source.take(remaining)
      remaining -= selected.size
      return selected
    }
    val selectedSignals = takeBudget(signals)
    val selectedPriorityLibs = takeBudget(priorityLibraries)
    val selectedSymbols = takeBudget(symbols)
    val selectedSystemLibs = takeBudget(systemLibraries)
    val lines = ArrayList<String>()
    if (selectedSignals.isNotEmpty()) lines.add("native-tombstone-signals: " + selectedSignals.joinToString(", "))
    if (selectedPriorityLibs.isNotEmpty()) lines.add("native-tombstone-libs: " + selectedPriorityLibs.joinToString(", "))
    if (selectedSymbols.isNotEmpty()) {
      for (chunk in selectedSymbols.chunked(4)) {
        lines.add("native-tombstone-symbols: " + chunk.joinToString(", "))
      }
    }
    if (selectedSystemLibs.isNotEmpty()) lines.add("native-tombstone-system: " + selectedSystemLibs.joinToString(", "))
    if (lines.isEmpty()) return null
    return lines.joinToString("\n")
  }

  fun sanitizeTraceSummary(raw: String?, maxBytes: Int = MAX_TRACE_BYTES): String? {
    if (raw.isNullOrBlank() || maxBytes <= 0) return null
    val builder = StringBuilder()
    var bytes = 0
    for (line in raw.lineSequence()) {
      val trimmed = line.trimEnd()
      if (trimmed.isEmpty()) continue
      val redacted = redactLine(trimmed)
      val chunk = if (builder.isEmpty()) redacted else "\n$redacted"
      val chunkBytes = chunk.toByteArray(Charsets.UTF_8).size
      if (bytes + chunkBytes > maxBytes) {
        if (builder.isEmpty()) {
          builder.append(truncateUtf8(redacted, maxBytes))
        }
        break
      }
      builder.append(chunk)
      bytes += chunkBytes
    }
    return builder.toString().ifEmpty { null }
  }

  private fun redactLine(line: String): String {
    val clipped = line.take(512)
    if (CREDENTIAL_HEADER.containsMatchIn(clipped)) return "[redacted credential header]"
    return clipped
      .replace(BEARER_TOKEN, "$1 [redacted]")
      .replace(KEY_VALUE_SECRET, "$1[redacted]")
      .replace(TOKEN_PREFIX, "[redacted]")
      .replace(JWT_PATTERN, "[redacted]")
      .replace(URL_PATTERN, "[redacted-url]")
      .replace(EMAIL_PATTERN, "[redacted-email]")
      .replace(HOME_PATH_PATTERN, "/[redacted-path]")
  }

  private fun truncateUtf8(text: String, maxBytes: Int): String {
    val encoded = text.toByteArray(Charsets.UTF_8)
    if (encoded.size <= maxBytes) return text
    var len = maxBytes
    while (len > 0 && (encoded[len].toInt() and 0xC0) == 0x80) {
      len -= 1
    }
    return String(encoded, 0, len, Charsets.UTF_8)
  }

  fun mergeCrashHistory(
    previous: CrashHistoryState,
    pendingJavas: List<PendingJavaCrash>,
    exitSnapshots: List<HistoricalExitSnapshot>,
    nowMs: Long,
  ): CrashHistoryState {
    val minTimestamp = maxOf(previous.clearedBeforeMs, nowMs - RETENTION_MS)
    fun inRetention(timestampMs: Long): Boolean =
      timestampMs >= minTimestamp && timestampMs <= nowMs + 60_000L

    val byId = LinkedHashMap<String, NativeCrashRecord>()
    for (existing in previous.records) {
      if (inRetention(existing.timestampMs)) {
        byId[existing.id] = existing
      }
    }
    val previousRecords = byId.values.toList()

    val validPending = pendingJavas.filter { inRetention(it.timestampMs) }
    val classifiedSnapshots = ArrayList<ClassifiedExitSnapshot>()
    for (snapshot in exitSnapshots) {
      if (!inRetention(snapshot.timestampMs)) continue
      val reason = classifyExitReason(snapshot.reasonCode) ?: continue
      classifiedSnapshots.add(ClassifiedExitSnapshot(snapshot, reason))
    }

    // Each java_crash exit snapshot belongs to at most one pending exception (same PID, closest
    // exception time); one pending exception may match several exit summaries of the same crash.
    val snapshotsByPending = LinkedHashMap<Int, MutableList<HistoricalExitSnapshot>>()
    val unclaimedSnapshots = ArrayList<ClassifiedExitSnapshot>()
    for (item in classifiedSnapshots) {
      var matchedPendingIndex = -1
      if (item.reason == "java_crash") {
        var bestDelta = Long.MAX_VALUE
        for (index in validPending.indices) {
          val pending = validPending[index]
          if (!matchesJavaCrash(pending, item.snapshot.pid, item.snapshot.timestampMs)) continue
          val delta = kotlin.math.abs(item.snapshot.timestampMs - pending.timestampMs)
          if (delta < bestDelta) {
            bestDelta = delta
            matchedPendingIndex = index
          }
        }
      }
      if (matchedPendingIndex >= 0) {
        snapshotsByPending.getOrPut(matchedPendingIndex) { ArrayList() }.add(item.snapshot)
      } else {
        unclaimedSnapshots.add(item)
      }
    }

    for ((pendingIndex, snapshots) in snapshotsByPending) {
      val pending = validPending[pendingIndex]
      val primary = snapshots.minWithOrNull(
        compareBy<HistoricalExitSnapshot> { kotlin.math.abs(it.timestampMs - pending.timestampMs) }
          .thenBy { it.timestampMs }
          .thenBy { it.pid },
      ) ?: continue
      val primaryId = "exit:${primary.timestampMs}:${primary.pid}"
      val groupIds = snapshots.mapTo(HashSet()) { "exit:${it.timestampMs}:${it.pid}" }
      val pendingId = "java:${pending.timestampMs}:${pending.pid}"
      val absorbed = previousRecords.filter { candidate ->
        val sameRecord = candidate.id == primaryId || candidate.id == pendingId || candidate.id in groupIds
        val sameCrash = candidate.reason == "java_crash" &&
          (candidate.source == "uncaught_java" || hasJavaExceptionDetails(candidate)) &&
          matchesJavaCrashTimestamp(candidate.pid, candidate.timestampMs, pending.pid, pending.timestampMs)
        sameRecord || sameCrash
      }
      for (record in absorbed) byId.remove(record.id)
      val orderedSnapshots = listOf(primary) +
        snapshots.filter { it !== primary }.sortedBy { it.timestampMs }
      val memorySnapshot = orderedSnapshots.firstOrNull { it.pssKb > 0L || it.rssKb > 0L }
      byId[primaryId] = NativeCrashRecord(
        id = primaryId,
        source = "exit_info",
        timestampMs = primary.timestampMs,
        pid = primary.pid,
        reason = "java_crash",
        status = primary.status,
        foreground = isForegroundImportance(primary.importance),
        pssBucket = memorySnapshot?.let { bucketMemoryKb(if (it.pssKb > 0L) it.pssKb else it.rssKb) },
        exceptionClass = sanitizeExceptionClass(pending.exceptionClass),
        threadName = sanitizeThreadName(pending.threadName),
        detailTrace = sanitizeTraceSummary(pending.stackFrames.joinToString("\n"))
          ?: absorbed.firstNotNullOfOrNull { it.detailTrace }
          ?: orderedSnapshots.firstNotNullOfOrNull { sanitizeTraceSummary(it.traceSummary) },
        autoReported = absorbed.any { it.autoReported },
      )
    }

    for (item in unclaimedSnapshots) {
      val snapshot = item.snapshot
      val reason = item.reason
      val id = "exit:${snapshot.timestampMs}:${snapshot.pid}"
      val existing = byId[id]
      val matchedPreviousJava = if (reason == "java_crash") {
        byId.values.firstOrNull { candidate ->
          candidate.id != id &&
            candidate.reason == "java_crash" &&
            (candidate.source == "uncaught_java" || hasJavaExceptionDetails(candidate)) &&
            matchesJavaCrashTimestamp(candidate.pid, candidate.timestampMs, snapshot.pid, snapshot.timestampMs)
        }
      } else {
        null
      }
      if (matchedPreviousJava != null && matchedPreviousJava.source == "exit_info") {
        // A duplicate system exit summary for a crash that already carries Java exception details.
        val memoryBucket = bucketMemoryKb(if (snapshot.pssKb > 0L) snapshot.pssKb else snapshot.rssKb)
        if (existing != null && existing.id != matchedPreviousJava.id) byId.remove(existing.id)
        byId[matchedPreviousJava.id] = matchedPreviousJava.copy(
          pssBucket = matchedPreviousJava.pssBucket ?: existing?.pssBucket ?: memoryBucket,
          detailTrace = matchedPreviousJava.detailTrace
            ?: existing?.detailTrace
            ?: sanitizeTraceSummary(snapshot.traceSummary),
          autoReported = matchedPreviousJava.autoReported || existing?.autoReported == true,
        )
        continue
      }
      val legacyJava = matchedPreviousJava?.takeIf { it.source == "uncaught_java" }
        ?.let { byId.remove(it.id) }
      byId[id] = NativeCrashRecord(
        id = id,
        source = "exit_info",
        timestampMs = snapshot.timestampMs,
        pid = snapshot.pid,
        reason = reason,
        status = snapshot.status,
        foreground = isForegroundImportance(snapshot.importance),
        pssBucket = bucketMemoryKb(if (snapshot.pssKb > 0L) snapshot.pssKb else snapshot.rssKb),
        exceptionClass = existing?.exceptionClass ?: legacyJava?.exceptionClass,
        threadName = existing?.threadName ?: legacyJava?.threadName,
        detailTrace = existing?.detailTrace
          ?: legacyJava?.detailTrace
          ?: sanitizeTraceSummary(snapshot.traceSummary),
        autoReported = existing?.autoReported == true || legacyJava?.autoReported == true,
      )
    }

    for ((index, pending) in validPending.withIndex()) {
      if (snapshotsByPending.containsKey(index)) continue
      val javaTrace = sanitizeTraceSummary(pending.stackFrames.joinToString("\n"))
      val matchingExit = byId.values.firstOrNull { candidate ->
        candidate.source == "exit_info" &&
          candidate.reason == "java_crash" &&
          matchesJavaCrash(pending, candidate.pid, candidate.timestampMs)
      }
      if (matchingExit != null) {
        byId[matchingExit.id] = matchingExit.copy(
          exceptionClass = sanitizeExceptionClass(pending.exceptionClass),
          threadName = sanitizeThreadName(pending.threadName),
          detailTrace = javaTrace ?: matchingExit.detailTrace,
        )
      } else {
        val id = "java:${pending.timestampMs}:${pending.pid}"
        val existing = byId[id]
        byId[id] = NativeCrashRecord(
          id = id,
          source = "uncaught_java",
          timestampMs = pending.timestampMs,
          pid = pending.pid,
          reason = "java_crash",
          status = 0,
          foreground = true,
          pssBucket = null,
          exceptionClass = sanitizeExceptionClass(pending.exceptionClass),
          threadName = sanitizeThreadName(pending.threadName),
          detailTrace = javaTrace ?: existing?.detailTrace,
          autoReported = existing?.autoReported == true,
        )
      }
    }

    val sorted = byId.values
      .sortedWith(compareByDescending<NativeCrashRecord> { it.timestampMs }.thenByDescending { it.pid })
      .take(MAX_STORED_RECORDS)
    return CrashHistoryState(
      clearedBeforeMs = previous.clearedBeforeMs,
      records = sorted,
    )
  }

  private data class ClassifiedExitSnapshot(
    val snapshot: HistoricalExitSnapshot,
    val reason: String,
  )

  private fun hasJavaExceptionDetails(record: NativeCrashRecord): Boolean =
    record.source == "exit_info" && record.exceptionClass != null && record.threadName != null

  private fun matchesJavaCrash(java: PendingJavaCrash, exitPid: Int, exitTs: Long): Boolean =
    matchesJavaCrashTimestamp(java.pid, java.timestampMs, exitPid, exitTs)

  private fun matchesJavaCrashTimestamp(
    javaPid: Int,
    javaTs: Long,
    exitPid: Int,
    exitTs: Long,
  ): Boolean {
    if (javaPid > 0 && exitPid > 0) {
      return javaPid == exitPid && kotlin.math.abs(exitTs - javaTs) <= 60_000L
    }
    return kotlin.math.abs(exitTs - javaTs) <= MERGE_WINDOW_MS
  }

  fun acknowledgeRecords(state: CrashHistoryState, ids: Set<String>): CrashHistoryState {
    if (ids.isEmpty()) return state
    return state.copy(
      records = state.records.map { record ->
        if (ids.contains(record.id)) record.copy(autoReported = true) else record
      },
    )
  }

  fun encodePendingJavaCrash(crash: PendingJavaCrash): String {
    val frames = JSONArray()
    for (line in crash.stackFrames.take(MAX_STACK_FRAMES)) {
      frames.put(line)
    }
    return JSONObject()
      .put("timestampMs", crash.timestampMs)
      .put("pid", crash.pid)
      .put("exceptionClass", sanitizeExceptionClass(crash.exceptionClass))
      .put("threadName", sanitizeThreadName(crash.threadName))
      .put("stackFrames", frames)
      .toString()
  }

  fun decodePendingJavaCrash(raw: String): PendingJavaCrash? {
    return try {
      if (raw.length > MAX_PENDING_FILE_BYTES) return null
      val obj = JSONObject(raw)
      val timestampMs = obj.optLong("timestampMs", -1L)
      if (timestampMs <= 0L) return null
      val pid = obj.optInt("pid", 0)
      val exceptionClass = sanitizeExceptionClass(obj.optString("exceptionClass", ""))
      val threadName = sanitizeThreadName(obj.optString("threadName", ""))
      val framesArray = obj.optJSONArray("stackFrames")
      val frames = ArrayList<String>()
      if (framesArray != null) {
        val count = minOf(framesArray.length(), MAX_STACK_FRAMES)
        for (index in 0 until count) {
          val frame = framesArray.optString(index, "").trim()
          if (frame.isNotEmpty()) frames.add(frame)
        }
      }
      PendingJavaCrash(
        timestampMs = timestampMs,
        pid = pid,
        exceptionClass = exceptionClass,
        threadName = threadName,
        stackFrames = frames,
      )
    } catch (_: Throwable) {
      null
    }
  }

  fun encodeCrashHistory(state: CrashHistoryState): String {
    val array = JSONArray()
    for (record in state.records.take(MAX_STORED_RECORDS)) {
      array.put(recordToJson(record))
    }
    return JSONObject()
      .put("clearedBeforeMs", state.clearedBeforeMs)
      .put("records", array)
      .toString()
  }

  fun decodeCrashHistory(raw: String): CrashHistoryState = try {
    val obj = JSONObject(raw)
    val clearedBeforeMs = maxOf(0L, obj.optLong("clearedBeforeMs", 0L))
    val arr = obj.optJSONArray("records")
    val records = ArrayList<NativeCrashRecord>()
    if (arr != null) {
      val count = minOf(arr.length(), MAX_STORED_RECORDS)
      for (index in 0 until count) {
        val item = arr.optJSONObject(index) ?: continue
        val id = item.optString("id", "").trim()
        val source = item.optString("source", "").trim()
        val reason = item.optString("reason", "").trim()
        val timestampMs = item.optLong("timestampMs", -1L)
        if (id.isEmpty() || source.isEmpty() || reason.isEmpty() || timestampMs <= 0L) continue
        records.add(
          NativeCrashRecord(
            id = id,
            source = source,
            timestampMs = timestampMs,
            pid = item.optInt("pid", 0),
            reason = reason,
            status = item.optInt("status", 0),
            foreground = item.optBoolean("foreground", false),
            pssBucket = item.optString("pssBucket", "").ifEmpty { null },
            exceptionClass = item.optString("exceptionClass", "").ifEmpty { null },
            threadName = item.optString("threadName", "").ifEmpty { null },
            detailTrace = item.optString("detailTrace", "").ifEmpty { null },
            autoReported = item.optBoolean("autoReported", false),
          ),
        )
      }
    }
    CrashHistoryState(clearedBeforeMs = clearedBeforeMs, records = records)
  } catch (_: Throwable) {
    CrashHistoryState()
  }

  fun encodeRecordsForBridge(records: List<NativeCrashRecord>): String {
    val array = JSONArray()
    for (record in records.take(MAX_STORED_RECORDS)) {
      array.put(recordToJson(record))
    }
    return array.toString()
  }

  private fun recordToJson(record: NativeCrashRecord): JSONObject {
    val obj = JSONObject()
      .put("id", record.id)
      .put("source", record.source)
      .put("timestampMs", record.timestampMs)
      .put("pid", record.pid)
      .put("reason", record.reason)
      .put("status", record.status)
      .put("foreground", record.foreground)
      .put("autoReported", record.autoReported)
    if (record.pssBucket != null) obj.put("pssBucket", record.pssBucket)
    if (record.exceptionClass != null) obj.put("exceptionClass", record.exceptionClass)
    if (record.threadName != null) obj.put("threadName", record.threadName)
    if (record.detailTrace != null) obj.put("detailTrace", record.detailTrace)
    return obj
  }
}
