package app.cindy.crashdiagnostics

import org.json.JSONArray
import org.json.JSONObject

data class PendingJavaCrash(
  val timestampMs: Long,
  val pid: Int,
  val exceptionClass: String,
  val threadName: String,
  val stackFrames: List<String>,
  val scene: String? = null,
  val origin: String? = null,
  val work: String? = null,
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
  val anr: String? = null,
  val scene: String? = null,
  val origin: String? = null,
  val work: String? = null,
  val resource: String? = null,
  val processClass: String? = null,
  val traceRetry: Boolean = false,
)

data class NativeCrashRecord(
  val id: String,
  val source: String,
  val timestampMs: Long,
  val pid: Int,
  val reason: String,
  val status: Int,
  val foreground: Boolean?,
  val pssBucket: String?,
  val exceptionClass: String?,
  val threadName: String?,
  val detailTrace: String?,
  val autoReported: Boolean,
  val summaryMs: Long? = null,
  val anr: String? = null,
  val scene: String? = null,
  val origin: String? = null,
  val work: String? = null,
  val resource: String? = null,
  val processClass: String? = null,
  val traceRetries: Int = 0,
  val lastTraceReadMs: Long? = null,
  val reportedMissingTrace: Boolean = false,
  val traceAutoReported: Boolean = false,
) {
  fun tracePendingReport(nowMs: Long): Boolean =
    autoReported && reportedMissingTrace && !traceAutoReported &&
      detailTrace != null && detailTrace != CrashDiagnosticsLogic.NATIVE_TRACE_MISSING &&
      CrashDiagnosticsLogic.traceRetryAtMs(this, nowMs) == null
}

data class CrashHistoryState(
  val clearedBeforeMs: Long = 0L,
  val records: List<NativeCrashRecord> = emptyList(),
)

object CrashDiagnosticsLogic {
  const val MAX_STORED_RECORDS = 24
  const val RETENTION_MS = 7L * 24L * 60L * 60L * 1000L
  const val MAX_STACK_FRAMES = 24
  const val MAX_CAUSE_DEPTH = 2
  const val MAX_TRACE_BYTES = 8192
  const val MAX_PENDING_FILE_BYTES = 16384
  const val MERGE_WINDOW_MS = 15_000L
  const val NATIVE_TRACE_MISSING = "native-trace: missing"
  const val NATIVE_TRACE_FAILED = "native-trace: failed"
  const val MAX_TRACE_RETRIES = 3
  const val TRACE_RETRY_MIN_INTERVAL_MS = 60_000L
  const val TRACE_RETRY_WINDOW_MS = 72L * 60L * 60L * 1000L
  const val MAX_RETRIES_PER_REFRESH = 4

  const val EXIT_REASON_SIGNALED = 2
  const val EXIT_REASON_LOW_MEMORY = 3
  const val EXIT_REASON_CRASH = 4
  const val EXIT_REASON_CRASH_NATIVE = 5
  const val EXIT_REASON_ANR = 6
  const val EXIT_REASON_INITIALIZATION_FAILURE = 7
  const val EXIT_REASON_EXCESSIVE_RESOURCE_USAGE = 9

  private const val IMPORTANCE_FOREGROUND_THRESHOLD = 200
  private val SAFE_CLASS_CHAR = Regex("[^A-Za-z0-9_.$]")
  private val SAFE_THREAD = Regex("main|mqt_(?:js|native_modules)(?:_#)?|RenderThread|js")
  private val SAFE_FILE = Regex("[A-Za-z0-9_$-]{1,60}\\.(?:java|kt)|SourceFile")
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
  private val PRINTABLE_RUN = Regex("[ -~]{4,}")
  private val NATIVE_SIGNAL_TOKEN = Regex("""\b(?:SIG(?:SEGV|BUS|ABRT|FPE|ILL|TRAP|KILL|SYS|PIPE)|(?:SEGV|BUS|FPE|ILL|SI)_[A-Z0-9_]{1,20})\b""")
  private val NATIVE_CREDENTIAL = Regex("""gh[pousr]_|github_pat_|sk-|eyJ[\w-]+\.|AKIA|AIza|Bearer_|xox[baprs]-""", RegexOption.IGNORE_CASE)
  private val NATIVE_LIBRARY_TOKEN = Regex("([A-Za-z0-9_+.\\-]+\\.so)\\b")
  internal val NATIVE_PRIORITY_LIBRARY = Regex("""lib(?:hermes|react|jsi|fabric|turbomodule|reanimated|worklets|cindy|onnx|webrtc|yoga|fbjni)[\w.-]{0,48}\.so|lib(?:appmodules|expo-modules-(?:core|jsi|v2|worklets)|expo-updates|gesturehandler|rnscreens)\.so""")
  internal val SYSTEM_LIBRARY = Regex("""lib(?:c|art|android_runtime|log|utils|c\+\+_shared|hwui|GLESv[23]|EGL|binder|m|dl|vulkan|gui|ui|webviewchromium|monochrome(?:_64|_32|_64_32|_32_64|_trichrome)?|skia|android|nativewindow|surfaceflinger|renderengine)\.so""")
  private val NATIVE_SYMBOL_TOKEN = Regex("""(?<![\w$.+-])(?:_Z[NKTSV]?\d[\w$.]{3,116}|Java_(?:com_facebook|app_cindy|android|expo)_\w{2,100})(?![\w$.+-])""")
  private val FAULT_HEADER = Regex("""native-fault: tid=[1-9]\d{0,9} signal=([1-9]|[1-5]\d|6[0-4]) code=-?\d{1,10}""")
  private val FAULT_FRAME = Regex("""#(?:\d|1\d|2[0-3]) pc [1-9a-f][0-9a-f]{0,15} (unknown|lib[\w.+-]{1,70}\.so) \(BuildId: (-|(?:[0-9a-f]{2}){4,64})\)""")
  private val TOKEN_LINE = Regex("""native-tombstone-(?:signals|libs|symbols|system): (.+)""")
  private val EXCESSIVE_CPU = Regex("""^(?:\[EXCESSIVE CPU USAGE] )?excessive cpu (\d{1,12}) during (\d{1,12}) dur=(\d{1,13}) limit=(\d{1,3})$""")
  internal val RESOURCE_SUMMARY = Regex("""(?:main|webview|other|unknown)\|(?:cpu=\d{1,3}%\|win=\d{1,9}s\|bg=\d{1,9}s\|limit=\d{1,3}%|cpu|binder|other|none)""")
  internal val PROCESS_CLASS = Regex("""^(?:main|webview|other|unknown)$""")
  private val PROCESS_CLASS_REASONS = setOf("low_memory", "signaled", "native_crash")

  fun processClass(processName: String?, packageName: String): String = when {
    processName.isNullOrBlank() -> "unknown"
    processName == packageName -> "main"
    processName.contains(":sandboxed_process") ||
      processName.contains(":privileged_process") ||
      processName.contains("webview", ignoreCase = true) -> "webview"
    else -> "other"
  }

  fun sanitizeProcessClass(raw: String?, reason: String): String? =
    if (reason in PROCESS_CLASS_REASONS) raw?.takeIf(PROCESS_CLASS::matches) else null

  private fun hasProjectedEvidence(trace: String, signaled: Boolean): Boolean {
    val header = trace.substringBefore('\n')
    val fault = FAULT_HEADER.matchEntire(header)
    if (fault == null && !NativeTombstone.acceptsTokens(header, signaled)) return false
    if (fault != null && signaled && fault.groupValues[1] != "11") return false
    return trace.lineSequence().drop(1).any { line ->
      if (line.length > 512 || containsNativeCredential(line)) return@any false
      if (fault != null) {
        val frame = FAULT_FRAME.matchEntire(line) ?: return@any false
        val module = frame.groupValues[1]
        if (module == "unknown") frame.groupValues[2] != "-" else isNativeLibrary(module)
      } else {
        val tokens = TOKEN_LINE.matchEntire(line)?.groupValues?.get(1) ?: return@any false
        tokens.split(", ").any { isNativeLibrary(it) || NATIVE_SIGNAL_TOKEN.matches(it) || NATIVE_SYMBOL_TOKEN.matches(it) }
      }
    }
  }

  fun traceRetryAtMs(record: NativeCrashRecord, nowMs: Long): Long? {
    if (record.source != "exit_info" || record.traceRetries >= MAX_TRACE_RETRIES) return null
    if (!NativeTombstone.shouldReadReasonName(record.reason, record.status)) return null
    val trace = record.detailTrace ?: return null
    if (trace != NATIVE_TRACE_MISSING &&
      (record.traceRetries == 0 || hasProjectedEvidence(trace, record.reason == "signaled"))) return null
    val deadline = record.timestampMs + TRACE_RETRY_WINDOW_MS
    if (nowMs > deadline) return null
    val lastAttempt = record.lastTraceReadMs ?: record.summaryMs ?: record.timestampMs
    return (lastAttempt + TRACE_RETRY_MIN_INTERVAL_MS).takeIf { it <= deadline }
  }

  fun shouldRetryMissingTrace(record: NativeCrashRecord, nowMs: Long): Boolean {
    val due = traceRetryAtMs(record, nowMs) ?: return false
    return nowMs >= record.timestampMs && nowMs >= due
  }

  fun summarizeExcessiveResource(description: String?, processName: String?, packageName: String): String {
    val process = processClass(processName, packageName)
    val text = description?.trim().orEmpty()
    val match = EXCESSIVE_CPU.matchEntire(text)
    if (match != null) {
      val (used, window, since, limit) = match.destructured
      val windowMs = window.toLong()
      if (windowMs > 0L) {
        val percent = minOf(999L, used.toLong() * 100L / windowMs)
        val windowSeconds = minOf(999_999_999L, windowMs / 1000L)
        val backgroundSeconds = minOf(999_999_999L, since.toLong() / 1000L)
        return "$process|cpu=$percent%|win=${windowSeconds}s|bg=${backgroundSeconds}s|limit=${limit.toInt()}%"
      }
    }
    val detail = when {
      text.isEmpty() -> "none"
      text.contains("binder", ignoreCase = true) -> "binder"
      text.contains("cpu", ignoreCase = true) -> "cpu"
      else -> "other"
    }
    return "$process|$detail"
  }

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
    return trimmed.take(48).replace(Regex("\\d+"), "#").takeIf(SAFE_THREAD::matches) ?: "unknown"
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
        val fileName = frame.fileName?.takeIf(SAFE_FILE::matches)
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
    val cleanDescription = sanitizeExitDescription(description, reasonCode)
    if (cleanDescription != null) parts.add("description: $cleanDescription")
    if (rawBytes != null && rawBytes.isNotEmpty()) {
      val extracted = if (reasonCode == EXIT_REASON_CRASH_NATIVE) {
        extractNativeBinaryTokens(rawBytes)
      } else if (reasonCode == EXIT_REASON_ANR && isMostlyPrintableText(rawBytes)) {
        AnrReader.extract(TraceRead(rawBytes, "available"), description).trace
      } else {
        null
      }
      if (extracted != null) parts.add(extracted)
    }
    if (parts.isEmpty()) return null
    return sanitizeTraceSummary(parts.joinToString("\n"), maxBytes)
  }

  private fun sanitizeExitDescription(description: String?, reasonCode: Int): String? {
    if (description.isNullOrBlank()) return null
    if (reasonCode == EXIT_REASON_CRASH) {
      val firstLine = description.lineSequence().firstOrNull()?.trim() ?: return null
      val match = JAVA_DESCRIPTION_CLASS.matchEntire(firstLine) ?: return null
      return match.groupValues[1].takeIf { it.endsWith("Exception") || it.endsWith("Error") }
    }
    return null
  }

  internal fun isMostlyPrintableText(bytes: ByteArray): Boolean {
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

  internal fun containsNativeCredential(run: String): Boolean =
    '\\' in run || NATIVE_CREDENTIAL.containsMatchIn(run) || CREDENTIAL_HEADER.containsMatchIn(run) ||
      BEARER_TOKEN.containsMatchIn(run) || KEY_VALUE_SECRET.containsMatchIn(run) || JWT_PATTERN.containsMatchIn(run)

  internal fun isNativeLibrary(name: String): Boolean =
    NATIVE_PRIORITY_LIBRARY.matches(name) || SYSTEM_LIBRARY.matches(name)

  internal fun extractNativeBinaryTokens(bytes: ByteArray): String? {
    val signals = LinkedHashSet<String>()
    val priorityLibraries = LinkedHashSet<String>()
    val symbols = LinkedHashSet<String>()
    val systemLibraries = LinkedHashSet<String>()
    val prefix = String(bytes, 0, minOf(bytes.size, MAX_TRACE_BYTES), Charsets.ISO_8859_1)
    for (run in PRINTABLE_RUN.findAll(prefix)) {
      if (run.range.last == MAX_TRACE_BYTES - 1 || run.value.length > 512 || containsNativeCredential(run.value)) continue
      for (match in NATIVE_SIGNAL_TOKEN.findAll(run.value)) {
        if (signals.size >= 8) break
        signals.add(match.value)
      }
      for (match in NATIVE_LIBRARY_TOKEN.findAll(run.value)) {
        val lib = match.value
        if (priorityLibraries.size < 16 && NATIVE_PRIORITY_LIBRARY.matches(lib)) priorityLibraries.add(lib)
        if (systemLibraries.size < 16 && SYSTEM_LIBRARY.matches(lib)) systemLibraries.add(lib)
      }
      for (match in NATIVE_SYMBOL_TOKEN.findAll(run.value)) {
        if (symbols.size >= 16) break
        symbols.add(match.value)
      }
    }
    var remaining = 32
    fun takeBudget(source: LinkedHashSet<String>): List<String> {
      if (remaining <= 0 || source.isEmpty()) return emptyList()
      val selected = source.take(remaining)
      remaining -= selected.size
      return selected
    }
    val lines = ArrayList<String>()
    fun addTokens(label: String, values: LinkedHashSet<String>, chunkSize: Int) {
      for (chunk in takeBudget(values).chunked(chunkSize)) {
        lines.add("native-tombstone-$label: " + chunk.joinToString(", "))
      }
    }
    addTokens("signals", signals, 8)
    addTokens("libs", priorityLibraries, 6)
    addTokens("symbols", symbols, 3)
    addTokens("system", systemLibraries, 8)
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
    pendingJava: List<PendingJavaCrash>,
    exitSnapshots: List<HistoricalExitSnapshot>,
    nowMs: Long,
  ): CrashHistoryState {
    val minTimestamp = maxOf(previous.clearedBeforeMs, nowMs - RETENTION_MS)
    val byId = LinkedHashMap<String, NativeCrashRecord>()
    for (existing in previous.records) {
      if (existing.timestampMs >= minTimestamp && existing.timestampMs <= nowMs + 60_000L) {
        byId[existing.id] = existing
      }
    }

    val available = pendingJava
      .filter { it.timestampMs in minTimestamp..(nowMs + 60_000L) }
      .associateBy { "java:${it.timestampMs}:${it.pid}" }
    for ((id, crash) in available) {
      val existing = byId[id]
      if (existing?.source == "exit_info") continue
      val trace = sanitizeTraceSummary(crash.stackFrames.joinToString("\n"))
      byId[id] = NativeCrashRecord(
        id = id,
        source = "uncaught_java",
        timestampMs = crash.timestampMs,
        pid = crash.pid,
        reason = "java_crash",
        status = 0,
        foreground = null,
        pssBucket = null,
        exceptionClass = sanitizeExceptionClass(crash.exceptionClass),
        threadName = sanitizeThreadName(crash.threadName),
        detailTrace = trace ?: existing?.detailTrace,
        autoReported = existing?.autoReported == true,
        scene = crash.scene ?: existing?.scene,
        origin = crash.origin ?: existing?.origin,
        work = crash.work ?: existing?.work,
        summaryMs = existing?.summaryMs ?: nowMs,
      )
    }

    for (snapshot in exitSnapshots) {
      if (snapshot.timestampMs !in minTimestamp..(nowMs + 60_000L)) continue
      val reason = classifyExitReason(snapshot.reasonCode) ?: continue
      val existing = byId.values.firstOrNull {
        it.source == "exit_info" && it.timestampMs == snapshot.timestampMs && it.pid == snapshot.pid
      }
      val sanitizedProcessClass = sanitizeProcessClass(snapshot.processClass, reason)
      if (snapshot.traceRetry) {
        if (existing == null || !shouldRetryMissingTrace(existing, nowMs)) continue
        val trace = sanitizeTraceSummary(snapshot.traceSummary)?.let {
          when {
            hasProjectedEvidence(it, existing.reason == "signaled") -> it
            it.startsWith("native-trace: ") -> it.substringBefore('\n')
            else -> "native-trace: no_frames"
          }
        }
        val retained = when (trace) {
          null, NATIVE_TRACE_MISSING -> existing.detailTrace
          NATIVE_TRACE_FAILED -> existing.detailTrace.takeUnless { it == NATIVE_TRACE_MISSING } ?: trace
          else -> trace
        }
        byId[existing.id] = existing.copy(
          detailTrace = retained,
          processClass = existing.processClass ?: sanitizedProcessClass,
          traceRetries = existing.traceRetries + 1,
          lastTraceReadMs = nowMs,
          reportedMissingTrace = existing.reportedMissingTrace || existing.autoReported,
        )
        continue
      }
      val id = existing?.id ?: "exit:${snapshot.timestampMs}:${snapshot.pid}"
      val incomingTrace = sanitizeTraceSummary(snapshot.traceSummary)
      val mergedTrace = when {
        existing?.detailTrace != null && existing.detailTrace != NATIVE_TRACE_MISSING -> existing.detailTrace
        incomingTrace != null -> incomingTrace
        else -> existing?.detailTrace
      }
      val mergedLastTraceReadMs = existing?.lastTraceReadMs
        ?: if (mergedTrace == NATIVE_TRACE_MISSING) nowMs else null
      byId[id] = NativeCrashRecord(
        id = id,
        source = "exit_info",
        timestampMs = snapshot.timestampMs,
        pid = snapshot.pid,
        reason = reason,
        status = snapshot.status,
        foreground = if (snapshot.importance > 0) isForegroundImportance(snapshot.importance) else existing?.foreground,
        pssBucket = bucketMemoryKb(if (snapshot.pssKb > 0L) snapshot.pssKb else snapshot.rssKb) ?: existing?.pssBucket,
        exceptionClass = existing?.exceptionClass ?: snapshot.traceSummary
          ?.takeIf { reason == "java_crash" && it.startsWith("description: ") }
          ?.removePrefix("description: ")?.takeIf { JAVA_DESCRIPTION_CLASS.matches(it) && ':' !in it },
        threadName = existing?.threadName,
        detailTrace = mergedTrace,
        autoReported = existing?.autoReported == true,
        scene = snapshot.scene ?: existing?.scene,
        origin = snapshot.origin ?: existing?.origin,
        work = snapshot.work ?: existing?.work,
        anr = snapshot.anr ?: existing?.anr,
        resource = snapshot.resource ?: existing?.resource,
        processClass = existing?.processClass ?: sanitizedProcessClass,
        summaryMs = existing?.summaryMs ?: nowMs,
        traceRetries = existing?.traceRetries ?: 0,
        lastTraceReadMs = mergedLastTraceReadMs,
        reportedMissingTrace = existing?.reportedMissingTrace == true,
        traceAutoReported = existing?.traceAutoReported == true,
      )
    }

    val exits = byId.values.filter {
      it.source == "exit_info" && it.reason == "java_crash" && it.threadName == null
    }.toMutableList()
    val candidates = byId.values.filter { it.source == "uncaught_java" && it.pid > 0 }
    for (java in candidates.sortedByDescending { it.timestampMs }) {
      val match = exits.filter {
        it.pid == java.pid && (it.timestampMs - java.timestampMs) in -2_000L..MERGE_WINDOW_MS
      }.minByOrNull { kotlin.math.abs(it.timestampMs - java.timestampMs) } ?: continue
      exits.remove(match)
      byId.remove(java.id)
      byId.remove(match.id)
      val id = if (previous.records.any { it.id == match.id }) match.id else java.id
      byId[id] = match.copy(
        id = id,
        exceptionClass = java.exceptionClass,
        threadName = java.threadName,
        detailTrace = java.detailTrace ?: match.detailTrace,
        autoReported = match.autoReported || java.autoReported,
        scene = match.scene ?: java.scene,
        origin = match.origin ?: java.origin,
        work = match.work ?: java.work,
        summaryMs = java.summaryMs ?: match.summaryMs,
      )
    }

    val sorted = byId.values
      .sortedWith(compareByDescending<NativeCrashRecord> { it.timestampMs }.thenByDescending { it.pid })
      .take(MAX_STORED_RECORDS)
    return CrashHistoryState(
      clearedBeforeMs = previous.clearedBeforeMs,
      records = sorted,
    )
  }

  fun acknowledgeRecords(state: CrashHistoryState, ids: Set<String>): CrashHistoryState {
    if (ids.isEmpty()) return state
    return state.copy(
      records = state.records.map { record ->
        val nextAutoReported = record.autoReported || ids.contains(record.id)
        val nextReportedMissing = record.reportedMissingTrace || ids.contains("missing:${record.id}")
        val nextTraceAutoReported = record.traceAutoReported || ids.contains("trace:${record.id}")
        if (nextAutoReported == record.autoReported &&
          nextReportedMissing == record.reportedMissingTrace &&
          nextTraceAutoReported == record.traceAutoReported) {
          record
        } else {
          record.copy(
            autoReported = nextAutoReported,
            reportedMissingTrace = nextReportedMissing,
            traceAutoReported = nextTraceAutoReported,
          )
        }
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
      .put("scene", crash.scene)
      .put("origin", crash.origin)
      .put("work", crash.work)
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
        origin = obj.optString("origin", "").ifEmpty { null },
        work = obj.optString("work", "").ifEmpty { null },
        scene = obj.optString("scene", "").ifEmpty { null },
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
            foreground = item.opt("foreground") as? Boolean,
            summaryMs = item.optLong("summaryMs", 0).takeIf { it > 0 },
            origin = item.optString("origin", "").ifEmpty { null },
            work = item.optString("work", "").ifEmpty { null },
            anr = item.optString("anr", "").ifEmpty { null },
            resource = item.optString("resource", "").takeIf(RESOURCE_SUMMARY::matches),
            processClass = sanitizeProcessClass(item.optString("processClass", "").ifEmpty { null }, reason),
            scene = item.optString("scene", "").ifEmpty { null },
            pssBucket = item.optString("pssBucket", "").ifEmpty { null },
            exceptionClass = item.optString("exceptionClass", "").ifEmpty { null },
            threadName = item.optString("threadName", "").ifEmpty { null },
            detailTrace = item.optString("detailTrace", "").ifEmpty { null },
            autoReported = item.optBoolean("autoReported", false),
            traceRetries = item.optInt("traceRetries", 0).coerceIn(0, MAX_TRACE_RETRIES),
            lastTraceReadMs = item.optLong("lastTraceReadMs", 0L).takeIf { it > 0L },
            reportedMissingTrace = item.optBoolean("reportedMissingTrace", false),
            traceAutoReported = item.optBoolean("traceAutoReported", false),
          ),
        )
      }
    }
    CrashHistoryState(clearedBeforeMs = clearedBeforeMs, records = records)
  } catch (_: Throwable) {
    CrashHistoryState()
  }

  fun encodeRecordsForBridge(records: List<NativeCrashRecord>, nowMs: Long = System.currentTimeMillis()): String {
    val array = JSONArray()
    val batchFull = records.count { it.traceRetries > 0 && it.lastTraceReadMs == nowMs } >= MAX_RETRIES_PER_REFRESH
    for (record in records.take(MAX_STORED_RECORDS)) {
      val row = recordToJson(record, bridgeTimeMs = nowMs)
      if (batchFull && shouldRetryMissingTrace(record, nowMs)) {
        row.put("traceRetryAtMs", minOf(nowMs + 1_000L, record.timestampMs + TRACE_RETRY_WINDOW_MS))
      }
      array.put(row)
    }
    return array.toString()
  }

  private fun recordToJson(record: NativeCrashRecord, bridgeTimeMs: Long? = null): JSONObject {
    val obj = JSONObject()
      .put("id", record.id)
      .put("source", record.source)
      .put("timestampMs", record.timestampMs)
      .put("pid", record.pid)
      .put("reason", record.reason)
      .put("status", record.status)
      .put("foreground", record.foreground)
      .put("scene", record.scene)
      .put("origin", record.origin)
      .put("work", record.work)
      .put("anr", record.anr)
      .put("summaryMs", record.summaryMs)
      .put("autoReported", record.autoReported)
    if (record.pssBucket != null) obj.put("pssBucket", record.pssBucket)
    if (record.exceptionClass != null) obj.put("exceptionClass", record.exceptionClass)
    if (record.threadName != null) obj.put("threadName", record.threadName)
    if (record.detailTrace != null) obj.put("detailTrace", record.detailTrace)
    if (record.resource != null) obj.put("resource", record.resource)
    if (record.processClass != null) obj.put("processClass", record.processClass)
    if (bridgeTimeMs != null) {
      traceRetryAtMs(record, bridgeTimeMs)?.let { due ->
        obj.put("detailTrace", NATIVE_TRACE_MISSING)
        obj.put("traceRetryAtMs", due)
      }
      if (record.tracePendingReport(bridgeTimeMs)) obj.put("tracePendingReport", true)
    } else {
      if (record.traceRetries > 0) obj.put("traceRetries", record.traceRetries)
      if (record.lastTraceReadMs != null) obj.put("lastTraceReadMs", record.lastTraceReadMs)
      if (record.reportedMissingTrace) obj.put("reportedMissingTrace", true)
      if (record.traceAutoReported) obj.put("traceAutoReported", true)
    }
    return obj
  }
}
