package app.cindy.crashdiagnostics

import android.content.Context
import android.os.Build
import android.os.Process
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicBoolean

object CrashDiagnosticsStore {
  private const val TAG = "CindyCrashDiag"
  private const val DIR_NAME = "cindy-crash-diagnostics"
  private const val PENDING_JAVA_FILE = "pending-java-crash.json"
  private const val HISTORY_FILE = "crash-history.json"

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
      context.noBackupFilesDir ?: context.filesDir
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
    writeFileAtomically(target, bytes, logErrors = false)
  }

  fun readAndRefreshRecords(context: Context): String = synchronized(lock) {
    val dir = storageDir(context)
    val historyFile = File(dir, HISTORY_FILE)
    val pendingFile = File(dir, PENDING_JAVA_FILE)
    val previous = readHistoryState(historyFile)
    val pendingJava = readPendingJavaCrash(pendingFile)
    val exitSnapshots = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Api30ExitReasonReader.readSnapshots(context)
    } else {
      emptyList()
    }
    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = previous,
      pendingJava = pendingJava,
      exitSnapshots = exitSnapshots,
      nowMs = System.currentTimeMillis(),
    )
    val historyWritten = writeFileAtomically(
      historyFile,
      CrashDiagnosticsLogic.encodeCrashHistory(merged).toByteArray(Charsets.UTF_8),
      logErrors = true,
    )
    if (historyWritten && pendingFile.exists()) {
      try {
        pendingFile.delete()
      } catch (error: Throwable) {
        Log.w(TAG, "stage=pending-delete error=${error.javaClass.simpleName}")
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
        logErrors = true,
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
        } catch (error: Throwable) {
          Log.w(TAG, "stage=clear-pending-delete error=${error.javaClass.simpleName}")
        }
      }
      val staleTempFiles = dir.listFiles { file -> file.name.endsWith(".tmp") }
      if (staleTempFiles != null) {
        for (stale in staleTempFiles) {
          try {
            stale.delete()
          } catch (_: Throwable) {
          }
        }
      }
      val clearedState = CrashHistoryState(
        clearedBeforeMs = System.currentTimeMillis(),
        records = emptyList(),
      )
      writeFileAtomically(
        File(dir, HISTORY_FILE),
        CrashDiagnosticsLogic.encodeCrashHistory(clearedState).toByteArray(Charsets.UTF_8),
        logErrors = true,
      )
    }
  }

  private fun readHistoryState(file: File): CrashHistoryState {
    if (!file.exists()) return CrashHistoryState()
    return try {
      CrashDiagnosticsLogic.decodeCrashHistory(file.readText(Charsets.UTF_8))
    } catch (error: Throwable) {
      Log.w(TAG, "stage=history-read error=${error.javaClass.simpleName}")
      CrashHistoryState()
    }
  }

  private fun readPendingJavaCrash(file: File): PendingJavaCrash? {
    if (!file.exists()) return null
    return try {
      if (file.length() > CrashDiagnosticsLogic.MAX_PENDING_FILE_BYTES) null
      else CrashDiagnosticsLogic.decodePendingJavaCrash(file.readText(Charsets.UTF_8))
    } catch (error: Throwable) {
      Log.w(TAG, "stage=pending-read error=${error.javaClass.simpleName}")
      null
    }
  }

  private fun writeFileAtomically(target: File, bytes: ByteArray, logErrors: Boolean): Boolean {
    val threadTag = Process.myTid()
    val tmp = File(target.parentFile, "${target.name}.$threadTag.tmp")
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
    } catch (error: Throwable) {
      if (logErrors) {
        Log.w(TAG, "stage=atomic-write error=${error.javaClass.simpleName}")
      }
      try {
        tmp.delete()
      } catch (_: Throwable) {
      }
      false
    }
  }
}
