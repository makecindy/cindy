package app.cindy.crashdiagnostics

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.Process
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicBoolean

object CrashDiagnosticsStore {
  private const val DIR_NAME = "cindy-crash-diagnostics"
  private const val PENDING_JAVA_FILE = "pending-java-crash.json"
  private const val HISTORY_FILE = "crash-history.json"
  private const val MAX_EXIT_REASONS = 10
  private const val MAX_RAW_TRACE_BYTES = 32 * 1024

  private val installed = AtomicBoolean(false)
  private val lock = Any()

  fun installUncaughtHandler(context: Context) {
    if (!installed.compareAndSet(false, true)) return
    val appContext = context.applicationContext ?: context
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
      try {
        writeUncaughtJavaCrash(appContext, thread, throwable)
      } catch (_: Throwable) {
      } finally {
        previous?.uncaughtException(thread, throwable)
      }
    }
  }

  private fun storageDir(context: Context): File {
    val root = try {
      context.noBackupFilesDir
    } catch (_: Throwable) {
      context.filesDir
    }
    val dir = File(root, DIR_NAME)
    if (!dir.exists()) dir.mkdirs()
    return dir
  }

  private fun writeUncaughtJavaCrash(context: Context, thread: Thread, throwable: Throwable) {
    val crash = PendingJavaCrash(
      timestampMs = System.currentTimeMillis(),
      pid = Process.myPid(),
      exceptionClass = CrashDiagnosticsLogic.sanitizeExceptionClass(throwable.javaClass.name),
      threadName = CrashDiagnosticsLogic.sanitizeThreadName(thread.name),
      stackFrames = CrashDiagnosticsLogic.formatSafeJavaStack(throwable),
    )
    val encoded = CrashDiagnosticsLogic.encodePendingJavaCrash(crash)
    val bytes = encoded.toByteArray(Charsets.UTF_8)
    if (bytes.size > CrashDiagnosticsLogic.MAX_PENDING_FILE_BYTES) return
    val target = File(storageDir(context), PENDING_JAVA_FILE)
    writeFileAtomically(target, bytes)
  }

  fun readAndRefreshRecords(context: Context): String = synchronized(lock) {
    val dir = storageDir(context)
    val historyFile = File(dir, HISTORY_FILE)
    val pendingFile = File(dir, PENDING_JAVA_FILE)
    val previous = readHistoryState(historyFile)
    val pendingJava = readPendingJavaCrash(pendingFile)
    val exitSnapshots = readHistoricalExitSnapshots(context)
    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = previous,
      pendingJava = pendingJava,
      exitSnapshots = exitSnapshots,
      nowMs = System.currentTimeMillis(),
    )
    val historyWritten = writeFileAtomically(
      historyFile,
      CrashDiagnosticsLogic.encodeCrashHistory(merged).toByteArray(Charsets.UTF_8),
    )
    if (historyWritten && pendingFile.exists()) {
      try {
        pendingFile.delete()
      } catch (_: Throwable) {
      }
    }
    CrashDiagnosticsLogic.encodeRecordsForBridge(merged.records)
  }

  fun acknowledgeAutoReported(context: Context, ids: List<String>) {
    synchronized(lock) {
      if (ids.isEmpty()) return
      val dir = storageDir(context)
      val historyFile = File(dir, HISTORY_FILE)
      val previous = readHistoryState(historyFile)
      val updated = CrashDiagnosticsLogic.acknowledgeRecords(previous, ids.toSet())
      writeFileAtomically(
        historyFile,
        CrashDiagnosticsLogic.encodeCrashHistory(updated).toByteArray(Charsets.UTF_8),
      )
    }
  }

  fun clearHistory(context: Context) {
    synchronized(lock) {
      val dir = storageDir(context)
      val pendingFile = File(dir, PENDING_JAVA_FILE)
      if (pendingFile.exists()) {
        try {
          pendingFile.delete()
        } catch (_: Throwable) {
        }
      }
      val clearedState = CrashHistoryState(
        clearedBeforeMs = System.currentTimeMillis(),
        records = emptyList(),
      )
      writeFileAtomically(
        File(dir, HISTORY_FILE),
        CrashDiagnosticsLogic.encodeCrashHistory(clearedState).toByteArray(Charsets.UTF_8),
      )
    }
  }

  private fun readHistoryState(file: File): CrashHistoryState {
    if (!file.exists()) return CrashHistoryState()
    return try {
      CrashDiagnosticsLogic.decodeCrashHistory(file.readText(Charsets.UTF_8))
    } catch (_: Throwable) {
      CrashHistoryState()
    }
  }

  private fun readPendingJavaCrash(file: File): PendingJavaCrash? {
    if (!file.exists()) return null
    return try {
      if (file.length() > CrashDiagnosticsLogic.MAX_PENDING_FILE_BYTES) null
      else CrashDiagnosticsLogic.decodePendingJavaCrash(file.readText(Charsets.UTF_8))
    } catch (_: Throwable) {
      null
    }
  }

  private fun readHistoricalExitSnapshots(context: Context): List<HistoricalExitSnapshot> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return emptyList()
    val manager = try {
      context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
    } catch (_: Throwable) {
      null
    } ?: return emptyList()
    val reasons = try {
      manager.getHistoricalProcessExitReasons(context.packageName, 0, MAX_EXIT_REASONS)
    } catch (_: Throwable) {
      emptyList()
    }
    val currentPid = Process.myPid()
    val snapshots = ArrayList<HistoricalExitSnapshot>()
    for (info in reasons) {
      if (info.pid == currentPid) continue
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

  private fun readBoundedTrace(info: android.app.ApplicationExitInfo): String? {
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
    } catch (_: Throwable) {
      null
    }
    val description = try {
      info.description
    } catch (_: Throwable) {
      null
    }
    return CrashDiagnosticsLogic.extractExitTraceSummary(
      rawBytes = rawBytes,
      description = description,
      reasonCode = info.reason,
    )
  }

  private fun writeFileAtomically(target: File, bytes: ByteArray): Boolean {
    val tmp = File(target.parentFile, "${target.name}.tmp")
    return try {
      FileOutputStream(tmp).use { output ->
        output.write(bytes)
        output.flush()
      }
      if (!tmp.renameTo(target)) {
        FileOutputStream(target).use { output ->
          output.write(bytes)
          output.flush()
        }
        tmp.delete()
      }
      true
    } catch (_: Throwable) {
      try {
        tmp.delete()
      } catch (_: Throwable) {
      }
      false
    }
  }
}
