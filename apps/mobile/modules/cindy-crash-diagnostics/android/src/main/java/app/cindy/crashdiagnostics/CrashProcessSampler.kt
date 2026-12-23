package app.cindy.crashdiagnostics

import android.app.ActivityManager
import android.content.Context
import android.os.Process
import android.os.SystemClock

internal object CrashProcessSampler {
  private var previousElapsed: Long? = null
  private var previousCpu: Long? = null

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
  fun sample(context: Context, states: String, actions: String, origin: String, work: String): String? {
    if (states.isEmpty()) {
      previousElapsed = null
      previousCpu = null
      return null
    }
    val elapsed = SystemClock.elapsedRealtime()
    val now = System.currentTimeMillis()
    val cpu = Process.getElapsedCpuTime()
    val span = previousElapsed?.let { elapsed - it }?.takeIf { it > 0 }
    val delta = previousCpu?.let { cpu - it }?.takeIf { span != null && cpu >= 0 && it >= 0 }
    previousElapsed = elapsed
    previousCpu = cpu.takeIf { it >= 0 }
    val backgroundMs = work.substringAfter(':', "").toLongOrNull()?.takeIf {
      it in 0..elapsed && states.substringAfterLast('>') == "background"
    }
    val runtime = Runtime.getRuntime()
    return CrashScene.encode(
      states, actions, now, runtime.totalMemory() - runtime.freeMemory(), runtime.maxMemory(),
      origin, work.substringBefore(':'), now - (elapsed - Process.getStartElapsedRealtime()), delta, span,
      backgroundMs, service(context),
    )
  }
}
