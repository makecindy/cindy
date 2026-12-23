package app.cindy.crashdiagnostics

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi

@RequiresApi(Build.VERSION_CODES.R)
internal object Api30ExitReasonReader {
  private const val TAG = "CindyCrashDiag"
  private const val MAX_EXIT_REASONS = CrashDiagnosticsLogic.MAX_STORED_RECORDS
  private const val MAX_ANR_TRACE_BYTES = 192 * 1024

  fun publishScene(context: Context, value: String?) {
    try {
      context.getSystemService(ActivityManager::class.java)?.setProcessStateSummary(value?.toByteArray(Charsets.US_ASCII))
    } catch (_: RuntimeException) {
    }
  }

  fun readSnapshots(context: Context, previous: CrashHistoryState): List<HistoricalExitSnapshot> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return emptyList()
    val manager = try {
      context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
    } catch (error: Throwable) {
      Log.w(TAG, "stage=activity-manager error=${error.javaClass.simpleName}")
      null
    } ?: return emptyList()
    val reasons = try {
      manager.getHistoricalProcessExitReasons(context.packageName, 0, MAX_EXIT_REASONS)
    } catch (error: Throwable) {
      Log.w(TAG, "stage=historical-exit-reasons error=${error.javaClass.simpleName}")
      emptyList()
    }
    val cutoff = maxOf(previous.clearedBeforeMs, System.currentTimeMillis() - CrashDiagnosticsLogic.RETENTION_MS)
    val snapshots = ArrayList<HistoricalExitSnapshot>()
    for (info in reasons) {
      if (CrashDiagnosticsLogic.classifyExitReason(info.reason) == null) continue
      if (info.timestamp < cutoff) continue
      val cached = previous.records.firstOrNull {
        it.source == "exit_info" && it.timestampMs == info.timestamp && it.pid == info.pid
      }
      if (cached != null) continue
      val description = try { info.description } catch (_: RuntimeException) { null }
      val anr = if (info.reason == ApplicationExitInfo.REASON_ANR) {
        AnrReader.extract(AnrReader.read(MAX_ANR_TRACE_BYTES) { info.traceInputStream }, description, info.pid)
      } else null
      val summary = when {
        anr != null -> anr.trace
        NativeTombstone.shouldRead(info.reason, info.status) -> {
          val expected = info.status.takeIf { info.reason == ApplicationExitInfo.REASON_SIGNALED }
          NativeTombstone.read(info.pid, expected) { info.traceInputStream }
        }
        else -> CrashDiagnosticsLogic.extractExitTraceSummary(null, description, info.reason)
      }
      val resource = if (info.reason == ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE) {
        val process = try { info.processName } catch (_: RuntimeException) { null }
        CrashDiagnosticsLogic.summarizeExcessiveResource(description, process, context.packageName)
      } else null
      val scene = try {
        CrashScene.decode(info.processStateSummary?.let { String(it, Charsets.US_ASCII) }, info.timestamp)
      } catch (_: RuntimeException) {
        null
      }
      snapshots.add(
        HistoricalExitSnapshot(
          timestampMs = info.timestamp,
          pid = info.pid,
          reasonCode = info.reason,
          status = info.status,
          importance = info.importance,
          pssKb = info.pss,
          rssKb = info.rss,
          traceSummary = summary,
          scene = scene?.scene,
          origin = scene?.origin,
          work = scene?.work,
          anr = anr?.summary,
          resource = resource,
        ),
      )
    }
    return snapshots
  }
}
