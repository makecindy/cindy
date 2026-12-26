package app.cindy.crashdiagnostics

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicBoolean

object CrashDiagnosticsStore {
  private const val TAG = "CindyCrashDiag"
  private const val DIR_NAME = "cindy-crash-diagnostics"
  private const val PENDING_JAVA_FILE = "pending-java-crash.json"
  private const val HISTORY_FILE = "crash-history.json"
  private const val RESAMPLE_INTERVAL_MS = 60_000L
  private const val RESAMPLE_LIMIT_MS = 30L * 60_000L

  private val installed = AtomicBoolean(false)
  private val lock = Any()
  @Volatile private var latestScene: String? = null
  private var resampleHandler: Handler? = null
  private val resampler = SceneResampler(
    RESAMPLE_INTERVAL_MS, RESAMPLE_LIMIT_MS, SystemClock::elapsedRealtime,
    post = { delayMs, task ->
      val handler = resampleHandler ?: HandlerThread("CindyCrashScene", Process.THREAD_PRIORITY_BACKGROUND)
        .also { it.start() }.let { Handler(it.looper) }.also { resampleHandler = it }
      handler.postDelayed({ task() }, delayMs)
    },
    cancel = { resampleHandler?.removeCallbacksAndMessages(null) },
  )

  fun updateScene(context: Context, states: String, actions: String, origin: String = "", work: String = "") {
    val app = context.applicationContext ?: context
    resampler.update(
      states, work,
      publish = { publishScene(context, CrashProcessSampler.sample(context, states, actions, origin, work)) },
      resample = { next -> publishScene(app, CrashProcessSampler.sample(app, states, actions, origin, next, native = true)) },
    )
  }

  private fun publishScene(context: Context, scene: String?) {
    latestScene = scene
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Api30ExitReasonReader.publishScene(context, scene)
  }

  private fun pendingFiles(dir: File): List<File> = dir.listFiles { file ->
    file.name == PENDING_JAVA_FILE || (file.name.startsWith("pending-java-") && file.name.endsWith(".json"))
  }?.sortedByDescending { it.lastModified() }.orEmpty()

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
    val now = System.currentTimeMillis()
    val evidence = CrashScene.decode(latestScene, now)
    val crash = PendingJavaCrash(
      timestampMs = now,
      scene = evidence?.scene,
      origin = evidence?.origin,
      work = evidence?.work,
      pid = Process.myPid(),
      exceptionClass = CrashDiagnosticsLogic.sanitizeExceptionClass(throwable.javaClass.name),
      threadName = CrashDiagnosticsLogic.sanitizeThreadName(thread.name),
      stackFrames = CrashDiagnosticsLogic.formatSafeJavaStack(throwable),
    )
    val encoded = CrashDiagnosticsLogic.encodePendingJavaCrash(crash)
    val bytes = encoded.toByteArray(Charsets.UTF_8)
    if (bytes.size > CrashDiagnosticsLogic.MAX_PENDING_FILE_BYTES) return
    val dir = storageDir(context)
    val target = File(dir, "pending-java-$now-${crash.pid}.json")
    if (writeFileAtomically(target, bytes, logErrors = false)) {
      pendingFiles(dir).drop(CrashDiagnosticsLogic.MAX_STORED_RECORDS).forEach { it.delete() }
    }
  }

  fun readAndRefreshRecords(context: Context): String = synchronized(lock) {
    val dir = storageDir(context)
    val historyFile = File(dir, HISTORY_FILE)
    val pending = pendingFiles(dir)
    val previous = readHistoryState(historyFile)
    val crashes = pending.take(CrashDiagnosticsLogic.MAX_STORED_RECORDS).mapNotNull(::readPendingJavaCrash)
    val nowMs = System.currentTimeMillis()
    val exitSnapshots = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Api30ExitReasonReader.readSnapshots(context, previous, nowMs)
    } else {
      emptyList()
    }
    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = previous,
      pendingJava = crashes,
      exitSnapshots = exitSnapshots,
      nowMs = nowMs,
    )
    val historyWritten = (merged == previous && pending.isEmpty()) || writeFileAtomically(
      historyFile,
      CrashDiagnosticsLogic.encodeCrashHistory(merged).toByteArray(Charsets.UTF_8),
      logErrors = true,
    )
    if (historyWritten) pending.forEach { pendingFile ->
      try {
        pendingFile.delete()
      } catch (error: Throwable) {
        Log.w(TAG, "stage=pending-delete error=${error.javaClass.simpleName}")
      }
    }
    CrashDiagnosticsLogic.encodeRecordsForBridge(merged.records, nowMs)
  }

  fun acknowledgeAutoReported(context: Context, ids: List<String>) {
    synchronized(lock) {
      if (ids.isEmpty()) return
      val dir = storageDir(context)
      val historyFile = File(dir, HISTORY_FILE)
      val previous = readHistoryState(historyFile)
      val updated = CrashDiagnosticsLogic.acknowledgeRecords(previous, ids.toSet())
      if (updated == previous) return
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
      updateScene(context, "", "")
      for (pendingFile in pendingFiles(dir)) {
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
