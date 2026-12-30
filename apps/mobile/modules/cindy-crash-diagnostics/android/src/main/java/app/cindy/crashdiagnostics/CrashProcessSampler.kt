package app.cindy.crashdiagnostics

import android.app.ActivityManager
import android.content.Context
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File

internal object CrashProcessSampler {
  private const val TAG = "CindyCrashDiag"
  private var previousElapsed: Long? = null
  private var previousCpu: Long? = null
  private val tickMs: Long by lazy {
    try {
      Os.sysconf(OsConstants._SC_CLK_TCK).takeIf { it in 1..10_000 }?.let { 1000L / it } ?: 0L
    } catch (_: Exception) {
      0L
    }
  }

  private val threads = ThreadSampler(
    { tickMs },
    { ThreadCpu.read(File("/proc/self/task"), File("/proc/self/stat"), Process.myPid(), expoQueues = ::expoQueues) },
    { error -> Log.w(TAG, "stage=thread-sample error=${error.javaClass.simpleName}") },
  )

  private fun expoQueues(): Set<Int> = try {
    val root = generateSequence(Thread.currentThread().threadGroup) { it.parent }.last()
    val found = arrayOfNulls<Thread>(root.activeCount() * 2 + 16)
    root.enumerate(found)
    found.filterIsInstance<HandlerThread>().filter { it.name == "expo.modules.AsyncFunctionQueue" }.map { it.threadId }.toSet()
  } catch (_: RuntimeException) {
    emptySet()
  }

  private fun threads(background: Boolean, native: Boolean): ThreadEvidence? {
    if (background) return threads.sample(native)
    threads.reset()
    return null
  }

  @Suppress("DEPRECATION")
  private fun service(context: Context): String = try {
    val own = context.getSystemService(ActivityManager::class.java)?.getRunningServices(32)
      ?.filter { it.pid == Process.myPid() }
    val found = own?.mapNotNull {
      when (it.service.className) {
        "app.cindy.notifications.ChatConnectionService" -> "chat"
        "app.cindy.backgroundwork.CindyBackgroundWorkService" -> "work"
        "app.cindy.backgroundwork.CindyBackgroundUploadService" -> "upload"
        else -> null
      }
    }
    when {
      found == null -> "unknown"
      found.isEmpty() -> "none"
      found.size == 1 -> found.first()
      else -> "multiple"
    }
  } catch (_: RuntimeException) {
    "unknown"
  }

  @Synchronized
  fun sample(context: Context, states: String, actions: String, origin: String, work: String, native: Boolean = false): String? {
    if (states.isEmpty()) {
      previousElapsed = null
      previousCpu = null
      threads.reset()
      return null
    }
    val elapsed = SystemClock.elapsedRealtime()
    val now = System.currentTimeMillis()
    val cpu = Process.getElapsedCpuTime()
    val span = previousElapsed?.let { elapsed - it }?.takeIf { it > 0 }
    val delta = previousCpu?.let { cpu - it }?.takeIf { span != null && cpu >= 0 && it >= 0 }
    previousElapsed = elapsed
    previousCpu = cpu.takeIf { it >= 0 }
    val background = states.substringAfterLast('>') == "background"
    val backgroundMs = work.substringAfter(':', "").toLongOrNull()?.takeIf { it in 0..elapsed && background }
    val runtime = Runtime.getRuntime()
    return CrashScene.encode(
      states, actions, now, runtime.totalMemory() - runtime.freeMemory(), runtime.maxMemory(),
      origin, work.substringBefore(':'), now - (elapsed - Process.getStartElapsedRealtime()), delta, span,
      backgroundMs, service(context), threads(background, native),
    )
  }
}
