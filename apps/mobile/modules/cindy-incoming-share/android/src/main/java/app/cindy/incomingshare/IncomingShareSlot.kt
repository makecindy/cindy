package app.cindy.incomingshare

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

/**
 * Minimal synchronous key-value storage contract matching UserDefaults.synchronize()
 * semantics so slot logic stays fully testable on the JVM without Android instrumentation.
 */
interface SlotPreferences {
  fun getString(key: String): String?
  fun putString(key: String, value: String): Boolean
  fun remove(key: String): Boolean
}

class AndroidSlotPreferences(private val prefs: SharedPreferences) : SlotPreferences {
  override fun getString(key: String): String? = prefs.getString(key, null)

  override fun putString(key: String, value: String): Boolean =
    prefs.edit().putString(key, value).commit()

  override fun remove(key: String): Boolean =
    prefs.edit().remove(key).commit()
}

/**
 * Atomic, versioned incoming-share slot with cross-thread and cross-process locking
 * plus durable account-boundary rejection tombstones. Mirrors IncomingShareSlot.swift.
 */
class IncomingShareSlot(
  val containerDir: File,
  private val slotPrefs: SlotPreferences,
  private val rejectionPrefs: SlotPreferences,
) {
  companion object {
    const val KEY = "expo-sharing"
    const val REJECTED_KEY = "cindy-rejected-incoming-share"
    const val CONTAINER_DIR_NAME = "cindy-incoming-share"
    private const val SLOT_PREFS_NAME = "cindy_incoming_share_slot"
    private const val REJECTION_PREFS_NAME = "cindy_incoming_share_rejections"
    private const val LOCK_FILE_NAME = ".cindy-incoming-share.lock"

    // Java FileChannel.lock() throws OverlappingFileLockException if two threads in the
    // same JVM lock the same file simultaneously. Coordinate intra-process threads first.
    private val inProcessLocks = ConcurrentHashMap<String, ReentrantLock>()
    // Serializes rejection tombstone updates across JS and IO threads. Always acquired
    // after any slot lock (never before) so lock order is fixed.
    private val rejectionLocks = ConcurrentHashMap<String, ReentrantLock>()

    fun forContext(context: Context): IncomingShareSlot {
      val appContext = context.applicationContext
      val container = File(appContext.filesDir, CONTAINER_DIR_NAME)
      val slot = AndroidSlotPreferences(
        appContext.getSharedPreferences(SLOT_PREFS_NAME, Context.MODE_PRIVATE),
      )
      val rejections = AndroidSlotPreferences(
        appContext.getSharedPreferences(REJECTION_PREFS_NAME, Context.MODE_PRIVATE),
      )
      return IncomingShareSlot(container, slot, rejections)
    }

    /**
     * Wraps a serialized payload array into a version-1 snapshot with a per-share UUID.
     * Matches IncomingShareSlot.makeSnapshot(_:) on iOS.
     */
    fun makeSnapshot(payloadsJson: String): String {
      val payloads = try {
        JSONArray(payloadsJson)
      } catch (error: Exception) {
        throw IllegalArgumentException("Invalid incoming share payload array", error)
      }
      return JSONObject()
        .put("version", 1)
        .put("id", UUID.randomUUID().toString())
        .put("createdAt", System.currentTimeMillis())
        .put("payloads", payloads)
        .toString()
    }
  }

  private val lockFile: File
    get() = File(containerDir, LOCK_FILE_NAME)

  private fun lockKey(): String = try {
    lockFile.canonicalPath
  } catch (_: IOException) {
    lockFile.absolutePath
  }

  private fun threadLock(): ReentrantLock =
    inProcessLocks.computeIfAbsent(lockKey()) { ReentrantLock() }

  private fun <T> withRejectionLock(operation: () -> T): T {
    val lock = rejectionLocks.computeIfAbsent(lockKey()) { ReentrantLock() }
    lock.lock()
    return try {
      operation()
    } finally {
      lock.unlock()
    }
  }

  private fun <T> withLock(wait: Boolean, retryTimeoutMs: Long = 0L, operation: () -> T): T {
    if (!containerDir.exists() && !containerDir.mkdirs() && !containerDir.exists()) {
      throw IOException("Could not create incoming share directory")
    }
    val hasDeadline = !wait && retryTimeoutMs > 0L
    val deadlineNanos = if (hasDeadline) {
      System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(retryTimeoutMs)
    } else {
      0L
    }
    val jvmLock = threadLock()
    if (wait) {
      jvmLock.lock()
    } else if (retryTimeoutMs > 0L) {
      val acquired = try {
        jvmLock.tryLock(retryTimeoutMs, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        false
      }
      if (!acquired) throw IOException("Incoming share slot is busy")
    } else if (!jvmLock.tryLock()) {
      throw IOException("Incoming share slot is busy")
    }
    try {
      // Never unlink the lock file: every caller must lock the same inode.
      RandomAccessFile(lockFile, "rw").use { raf ->
        val channel = raf.channel
        val fileLock = if (wait) {
          channel.lock()
        } else {
          var acquiredLock = channel.tryLock()
          while (acquiredLock == null && hasDeadline) {
            val remainingNanos = deadlineNanos - System.nanoTime()
            if (remainingNanos <= 0L) break
            try {
              Thread.sleep(minOf(5L, maxOf(1L, TimeUnit.NANOSECONDS.toMillis(remainingNanos))))
            } catch (_: InterruptedException) {
              Thread.currentThread().interrupt()
              break
            }
            acquiredLock = channel.tryLock()
          }
          acquiredLock ?: throw IOException("Incoming share slot is locked")
        }
        try {
          return operation()
        } finally {
          try {
            fileLock.release()
          } catch (_: IOException) {
            // Best effort on close.
          }
        }
      }
    } finally {
      jvmLock.unlock()
    }
  }

  private fun currentRejection(): String? = withRejectionLock {
    rejectionPrefs.getString(REJECTED_KEY)
  }

  private fun isRejected(expected: String): Boolean =
    currentRejection() == expected

  private fun persistRejection(expected: String) {
    withRejectionLock {
      if (!rejectionPrefs.putString(REJECTED_KEY, expected)) {
        throw IOException("Failed to persist incoming share rejection")
      }
    }
  }

  private fun replaceRejection(current: String, next: String): Boolean = withRejectionLock {
    if (rejectionPrefs.getString(REJECTED_KEY) != current) return@withRejectionLock false
    if (!rejectionPrefs.putString(REJECTED_KEY, next)) {
      throw IOException("Failed to persist incoming share rejection")
    }
    true
  }

  private fun removeRejection(rejected: String): Boolean = withRejectionLock {
    val current = rejectionPrefs.getString(REJECTED_KEY) ?: return@withRejectionLock true
    if (current != rejected) return@withRejectionLock false
    if (!rejectionPrefs.remove(REJECTED_KEY)) {
      rejectionPrefs.putString(REJECTED_KEY, rejected)
      throw IOException("Failed to clear incoming share rejection")
    }
    true
  }

  private fun clearLocked(expected: String): Boolean {
    if (slotPrefs.getString(KEY) != expected) return false
    if (!slotPrefs.remove(KEY)) {
      throw IOException("Failed to clear incoming share slot")
    }
    return true
  }

  fun write(payloadsJson: String): String {
    val snapshot = makeSnapshot(payloadsJson)
    withLock(wait = true) {
      if (!slotPrefs.putString(KEY, snapshot)) {
        throw IOException("Failed to write incoming share snapshot")
      }
    }
    return snapshot
  }

  fun read(wait: Boolean): String? = withLock(wait = wait) {
    val snapshot = slotPrefs.getString(KEY)
    var rejected = currentRejection() ?: return@withLock snapshot
    if (rejected.isEmpty() && snapshot != null) {
      // Pin the recovered bytes before cleanup so later, different shares remain eligible.
      val pinned = try {
        replaceRejection("", snapshot)
      } catch (_: IOException) {
        return@withLock null
      }
      if (!pinned) return@withLock null
      rejected = snapshot
    }
    if (snapshot != null && snapshot == rejected) {
      // Retry clearing, but never expose rejected bytes even if clearing still fails.
      try {
        clearLocked(snapshot)
      } catch (_: IOException) {
        return@withLock null
      }
    }
    val keptNewerFence = try {
      !removeRejection(rejected)
    } catch (_: IOException) {
      // Leave marker in place so subsequent reads retry durable removal.
      false
    }
    if (keptNewerFence) return@withLock null
    if (snapshot == rejected) null else snapshot
  }

  fun clear(expected: String, wait: Boolean = false, retryTimeoutMs: Long = 0L): Boolean =
    withLock(wait = wait, retryTimeoutMs = retryTimeoutMs) {
      clearLocked(expected)
    }

  fun discard(expected: String, wait: Boolean = false, retryTimeoutMs: Long = 0L): Boolean {
    // Persist the exact tombstone before touching the locked slot store.
    persistRejection(expected)
    val cleared = clear(expected, wait = wait, retryTimeoutMs = retryTimeoutMs)
    // A false comparison means the old bytes are already absent or replaced; finish rejection
    // only if no newer fence superseded it concurrently.
    removeRejection(expected)
    return cleared
  }

  fun completeDiscard(expected: String, wait: Boolean = true, retryTimeoutMs: Long = 0L): Boolean {
    if (!isRejected(expected)) return false
    val cleared = withLock(wait = wait, retryTimeoutMs = retryTimeoutMs) {
      if (!isRejected(expected)) false else clearLocked(expected)
    }
    removeRejection(expected)
    return cleared
  }

  fun rejectUnreadable() {
    // Empty sentinel rejects the first readable slot after an unreadable account transition.
    persistRejection("")
  }
}
