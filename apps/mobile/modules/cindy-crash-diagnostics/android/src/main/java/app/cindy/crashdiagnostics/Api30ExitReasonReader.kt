package app.cindy.crashdiagnostics

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import java.io.ByteArrayOutputStream

@RequiresApi(Build.VERSION_CODES.R)
internal object Api30ExitReasonReader {
  private const val TAG = "CindyCrashDiag"
  private const val MAX_EXIT_REASONS = 10
  private const val MAX_RAW_TRACE_BYTES = 192 * 1024

  fun readSnapshots(context: Context): List<HistoricalExitSnapshot> {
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
    val snapshots = ArrayList<HistoricalExitSnapshot>()
    for (info in reasons) {
      if (CrashDiagnosticsLogic.classifyExitReason(info.reason) == null) continue
      val trace = readBoundedTrace(info)
      snapshots.add(
        HistoricalExitSnapshot(
          timestampMs = info.timestamp,
          pid = info.pid,
          reasonCode = info.reason,
          status = info.status,
          importance = info.importance,
          pssKb = info.pss,
          rssKb = info.rss,
          traceSummary = trace,
        ),
      )
    }
    return snapshots
  }

  private fun readBoundedTrace(info: ApplicationExitInfo): String? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    val rawBytes = try {
      info.traceInputStream?.use { stream ->
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        var remaining = MAX_RAW_TRACE_BYTES
        while (remaining > 0) {
          val read = stream.read(buffer, 0, minOf(buffer.size, remaining))
          if (read <= 0) break
          out.write(buffer, 0, read)
          remaining -= read
        }
        out.toByteArray()
      }
    } catch (error: Throwable) {
      Log.w(TAG, "stage=exit-trace-read error=${error.javaClass.simpleName}")
      null
    }
    val description = try {
      info.description
    } catch (error: Throwable) {
      Log.w(TAG, "stage=exit-description-read error=${error.javaClass.simpleName}")
      null
    }
    return CrashDiagnosticsLogic.extractExitTraceSummary(
      rawBytes = rawBytes,
      description = description,
      reasonCode = info.reason,
    )
  }
}
