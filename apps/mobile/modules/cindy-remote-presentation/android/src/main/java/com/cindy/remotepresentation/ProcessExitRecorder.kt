package com.cindy.remotepresentation

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import androidx.annotation.RequiresApi
import java.io.InputStream
import org.json.JSONArray
import org.json.JSONObject

internal object ProcessExitRecorder {
  private const val PREFS = "cindy_process_exits"
  private const val SEEN_AT = "seenAt"
  private const val JAVA_CRASH = "javaCrash"
  private const val MAX_EXITS = 8
  private const val MAX_FRAMES = 30
  private const val MAX_FRAME_CHARS = 300
  private const val MAX_TRACE_BYTES = 512 * 1024
  private const val LOOKBACK_MS = 7L * 24 * 60 * 60 * 1000

  @Volatile private var installed = false

  fun install(context: Context) {
    if (installed) return
    synchronized(this) {
      if (installed) return
      installed = true
      val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      val previous = Thread.getDefaultUncaughtExceptionHandler()
      Thread.setDefaultUncaughtExceptionHandler { thread, error ->
        try {
          prefs.edit().putString(JAVA_CRASH, javaCrash(thread, error).toString()).commit()
        } catch (_: Throwable) {
        }
        previous?.uncaughtException(thread, error)
      }
    }
  }

  fun take(context: Context): List<Map<String, Any?>> {
    val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val exits = mutableListOf<Map<String, Any?>>()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val seenAt = prefs.getLong(SEEN_AT, System.currentTimeMillis() - LOOKBACK_MS)
      val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
      val infos = try {
        manager?.getHistoricalProcessExitReasons(context.packageName, 0, MAX_EXITS).orEmpty()
      } catch (_: Exception) {
        emptyList()
      }.filter { it.timestamp > seenAt }.sortedBy { it.timestamp }
      if (infos.isNotEmpty()) prefs.edit().putLong(SEEN_AT, infos.last().timestamp).apply()
      infos.mapTo(exits) { describe(it) }
    }
    prefs.getString(JAVA_CRASH, null)?.let { raw ->
      prefs.edit().remove(JAVA_CRASH).apply()
      try {
        val record = JSONObject(raw)
        val frames = record.optJSONArray("frames") ?: JSONArray()
        exits += mapOf(
          "at" to record.optDouble("at"),
          "reason" to "java-exception",
          "thread" to record.optString("thread"),
          "frames" to (0 until frames.length()).map { frames.optString(it) },
        )
      } catch (_: Exception) {
      }
    }
    return exits
  }

  private fun javaCrash(thread: Thread, error: Throwable): JSONObject {
    val frames = JSONArray()
    var current: Throwable? = error
    var depth = 0
    while (depth < 4 && frames.length() < MAX_FRAMES) {
      val throwable = current ?: break
      val prefix = if (depth == 0) "" else "Caused by: "
      frames.put(clip("$prefix${throwable.javaClass.name}: ${throwable.message.orEmpty()}"))
      for (element in throwable.stackTrace) {
        if (frames.length() >= MAX_FRAMES) break
        frames.put(clip("at $element"))
      }
      val cause = throwable.cause
      current = if (cause === throwable) null else cause
      depth++
    }
    return JSONObject()
      .put("at", System.currentTimeMillis().toDouble())
      .put("thread", thread.name)
      .put("frames", frames)
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun describe(info: ApplicationExitInfo): Map<String, Any?> = mapOf(
    "at" to info.timestamp.toDouble(),
    "reason" to reasonName(info.reason),
    "status" to info.status,
    "importance" to info.importance,
    "process" to info.processName,
    "pssKb" to info.pss.toDouble(),
    "rssKb" to info.rss.toDouble(),
    "description" to info.description,
    "frames" to frames(info),
  )

  @RequiresApi(Build.VERSION_CODES.R)
  private fun frames(info: ApplicationExitInfo): List<String> {
    val anr = info.reason == ApplicationExitInfo.REASON_ANR
    if (!anr && info.reason != ApplicationExitInfo.REASON_CRASH_NATIVE) return emptyList()
    val bytes = try {
      info.traceInputStream?.use { readCapped(it) }
    } catch (_: Exception) {
      null
    } ?: return emptyList()
    return if (anr) mainThreadFrames(String(bytes, Charsets.UTF_8)) else tombstoneStrings(bytes)
  }

  private fun readCapped(input: InputStream): ByteArray {
    val buffer = ByteArray(MAX_TRACE_BYTES)
    var size = 0
    while (size < buffer.size) {
      val read = input.read(buffer, size, buffer.size - size)
      if (read < 0) break
      size += read
    }
    return buffer.copyOf(size)
  }

  internal fun mainThreadFrames(trace: String): List<String> {
    val lines = trace.lineSequence().toList()
    val start = lines.indexOfFirst { it.startsWith("\"main\"") }
    if (start < 0) return emptyList()
    return lines.drop(start)
      .takeWhile { it.isNotBlank() }
      .map { clip(it.trim()) }
      .take(MAX_FRAMES)
  }

  internal fun tombstoneStrings(bytes: ByteArray): List<String> {
    val found = LinkedHashSet<String>()
    val run = StringBuilder()
    fun flush() {
      val value = run.toString()
      run.setLength(0)
      if (value.length >= 4 && value.any { it.isLetter() } && !value.matches(Regex("[0-9a-fA-F]{16,}")))
        found += clip(value)
    }
    for (byte in bytes) {
      val code = byte.toInt() and 0xff
      if (code in 0x20..0x7e) run.append(code.toChar()) else flush()
      if (found.size >= MAX_FRAMES) break
    }
    if (found.size < MAX_FRAMES) flush()
    return found.take(MAX_FRAMES)
  }

  private fun clip(value: String): String = if (value.length <= MAX_FRAME_CHARS) value else value.take(MAX_FRAME_CHARS)

  private fun reasonName(reason: Int): String = when (reason) {
    ApplicationExitInfo.REASON_ANR -> "anr"
    ApplicationExitInfo.REASON_CRASH -> "crash"
    ApplicationExitInfo.REASON_CRASH_NATIVE -> "crash-native"
    ApplicationExitInfo.REASON_LOW_MEMORY -> "low-memory"
    ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "excessive-resource-usage"
    ApplicationExitInfo.REASON_SIGNALED -> "signaled"
    ApplicationExitInfo.REASON_EXIT_SELF -> "exit-self"
    ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "initialization-failure"
    ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "permission-change"
    ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "dependency-died"
    ApplicationExitInfo.REASON_USER_REQUESTED -> "user-requested"
    ApplicationExitInfo.REASON_USER_STOPPED -> "user-stopped"
    ApplicationExitInfo.REASON_OTHER -> "other"
    14 -> "freezer"
    15 -> "package-state-change"
    16 -> "package-updated"
    else -> "unknown-$reason"
  }
}
