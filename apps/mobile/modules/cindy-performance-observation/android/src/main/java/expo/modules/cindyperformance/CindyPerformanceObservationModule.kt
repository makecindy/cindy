package expo.modules.cindyperformance

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.UUID

class CindyPerformanceObservationModule : Module(), Choreographer.FrameCallback {
  private val instance = UUID.randomUUID().toString()
  private val main = Handler(Looper.getMainLooper())
  private var running = false
  private var previous: Long? = null
  private var frames = 0
  private var maximum = 0.0
  override fun doFrame(time: Long) {
    if (!running) return
    previous?.let { maximum = maxOf(maximum, (time - it) / 1_000_000.0) }
    previous = time; frames++
    Choreographer.getInstance().postFrameCallback(this)
  }
  private fun stop() { running = false; previous = null; Choreographer.getInstance().removeFrameCallback(this) }
  override fun definition() = ModuleDefinition {
    Name("CindyPerformanceObservation")
    Function("start") { main.post { if (!running) { running = true; previous = null; frames = 0; maximum = 0.0; Choreographer.getInstance().postFrameCallback(this@CindyPerformanceObservationModule) } } }
    Function("stop") { main.post { stop() } }
    AsyncFunction("snapshot") {
      val memory = Debug.MemoryInfo(); Debug.getMemoryInfo(memory)
      val runtime = Runtime.getRuntime()
      val result = mutableMapOf<String, Any>("processInstanceId" to instance,
        "nativeHeapBytes" to Debug.getNativeHeapAllocatedSize(),
        "javaHeapBytes" to runtime.totalMemory() - runtime.freeMemory())
      java.io.File("/proc/self/task").list()?.let { result["threads"] = it.size }
      appContext.reactContext?.let { context ->
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        result["buildId"] = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode.toString() else info.versionCode.toString()
      }
      // PSS is not RSS; do not label it residentBytes.
      result["pssBytes"] = memory.totalPss.toLong() * 1024
      if (Build.VERSION.SDK_INT >= 30) {
        val context = appContext.reactContext
        val manager = context?.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        try { manager?.getHistoricalProcessExitReasons(context?.packageName, 0, 1)?.firstOrNull()?.let {
          result["lastExitReason"] = it.reason; result["lastExitUnixMs"] = it.timestamp
        } } catch (_: SecurityException) { /* Keep memory data; exit history remains unsupported. */ }
      }
      result
    }
    AsyncFunction("frameSnapshot") { promise: expo.modules.kotlin.Promise ->
      main.post {
        val result = mutableMapOf<String, Any>("frames" to frames, "maxFrameIntervalMs" to maximum)
        appContext.currentActivity?.windowManager?.defaultDisplay?.refreshRate?.let { result["refreshHz"] = it }
        frames = 0; maximum = 0.0; promise.resolve(result)
      }
    }
    OnDestroy { main.post { stop() } }
  }
}
