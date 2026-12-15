package app.cindy.backgroundwork

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

data class BackgroundUploadResult(
  val transferId: String,
  val status: Int,
  val body: String?,
  val errorCode: String?,
  val errorMessage: String?,
  val completedAtMs: Long,
) {
  fun toMap(): Map<String, Any?> {
    val map = mutableMapOf<String, Any?>(
      "transferId" to transferId,
      "status" to status,
      "completedAtMs" to completedAtMs.toDouble(),
    )
    if (body != null) map["body"] = body
    if (errorCode != null) map["errorCode"] = errorCode
    if (errorMessage != null) map["errorMessage"] = errorMessage
    return map
  }

  fun toJson(): JSONObject = JSONObject().apply {
    put("transferId", transferId)
    put("status", status)
    if (body != null) put("body", body)
    if (errorCode != null) put("errorCode", errorCode)
    if (errorMessage != null) put("errorMessage", errorMessage)
    put("completedAtMs", completedAtMs)
  }

  companion object {
    fun fromJson(obj: JSONObject): BackgroundUploadResult? {
      val transferId = obj.optString("transferId", "")
      if (transferId.isEmpty()) return null
      return BackgroundUploadResult(
        transferId = transferId,
        status = obj.optInt("status", 0),
        body = if (obj.has("body") && !obj.isNull("body")) obj.optString("body") else null,
        errorCode = if (obj.has("errorCode") && !obj.isNull("errorCode")) obj.optString("errorCode") else null,
        errorMessage = if (obj.has("errorMessage") && !obj.isNull("errorMessage")) obj.optString("errorMessage") else null,
        completedAtMs = obj.optLong("completedAtMs", 0L),
      )
    }
  }
}

data class BackgroundUploadSpec(
  val transferId: String,
  val url: String,
  val fileUri: String,
  val method: String,
  val headers: Map<String, String>,
  val disableRedirects: Boolean,
  val notificationTitle: String?,
  val notificationText: String?,
)

object CindyBackgroundUploadManager {
  private const val MAX_RESPONSE_BODY_BYTES = 4_096
  private const val STREAM_CHUNK_BYTES = 64 * 1024
  private const val PROGRESS_THROTTLE_MS = 150L
  private const val RESULT_TTL_MS = 24L * 60L * 60L * 1_000L

  private val lock = Any()
  private val executor = Executors.newFixedThreadPool(3)
  private val activeCalls = mutableMapOf<String, Call>()
  private val pendingActive = mutableSetOf<String>()
  private val waiters = mutableMapOf<String, MutableList<(BackgroundUploadResult) -> Unit>>()
  private val cancelledIds = mutableSetOf<String>()
  private val results = mutableMapOf<String, BackgroundUploadResult>()
  private var initializedDir: File? = null

  @Volatile
  private var progressObserver: ((String, Long, Long) -> Unit)? = null

  @Volatile
  private var completeObserver: ((BackgroundUploadResult) -> Unit)? = null

  private val defaultClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(30, TimeUnit.SECONDS)
    .writeTimeout(60, TimeUnit.SECONDS)
    .readTimeout(60, TimeUnit.SECONDS)
    .retryOnConnectionFailure(true)
    .build()

  private val noRedirectClient: OkHttpClient = defaultClient.newBuilder()
    .followRedirects(false)
    .followSslRedirects(false)
    .build()

  fun setObservers(
    onProgress: ((String, Long, Long) -> Unit)?,
    onComplete: ((BackgroundUploadResult) -> Unit)?,
  ) {
    progressObserver = onProgress
    completeObserver = onComplete
  }

  fun hasActiveUploads(): Boolean = synchronized(lock) {
    pendingActive.isNotEmpty() || activeCalls.isNotEmpty()
  }

  fun startUpload(
    context: Context,
    spec: BackgroundUploadSpec,
    onSuccess: (BackgroundUploadResult) -> Unit,
    onError: (String, String) -> Unit,
  ) {
    if (!isValidTransferId(spec.transferId)) {
      onError("INVALID_TRANSFER_ID", "Invalid transferId")
      return
    }
    if (!spec.url.startsWith("https://") && !spec.url.startsWith("http://")) {
      onError("INVALID_UPLOAD_URL", "Invalid upload URL")
      return
    }

    val appContext = context.applicationContext
    val dir = ensureStorageDir(appContext)

    synchronized(lock) {
      pruneStaleLocked(dir)
      val existing = results[spec.transferId]
      if (existing != null) {
        onSuccess(existing)
        return
      }
      if (pendingActive.contains(spec.transferId) || activeCalls.containsKey(spec.transferId)) {
        waiters.getOrPut(spec.transferId) { mutableListOf() }.add(onSuccess)
        return
      }
      cancelledIds.remove(spec.transferId)
      pendingActive.add(spec.transferId)
      waiters.getOrPut(spec.transferId) { mutableListOf() }.add(onSuccess)
    }

    CindyBackgroundUploadService.start(appContext, spec.notificationTitle, spec.notificationText)

    executor.execute {
      val stagedFile = stagedFile(dir, spec.transferId)
      try {
        stageFile(appContext, spec.fileUri, stagedFile)
      } catch (error: Exception) {
        synchronized(lock) {
          pendingActive.remove(spec.transferId)
          waiters.remove(spec.transferId)
        }
        stagedFile.delete()
        CindyBackgroundUploadService.stopIfIdle()
        onError("UPLOAD_START_FAILED", error.message ?: "Failed to stage upload file")
        return@execute
      }

      if (synchronized(lock) { cancelledIds.contains(spec.transferId) }) {
        finishCancelled(spec.transferId, stagedFile)
        return@execute
      }

      val contentTypeHeader = spec.headers.entries
        .firstOrNull { it.key.equals("content-type", ignoreCase = true) }
        ?.value
      val requestBody = StreamingFileRequestBody(
        file = stagedFile,
        contentType = contentTypeHeader,
        onProgress = { sent, total ->
          progressObserver?.invoke(spec.transferId, sent, total)
        },
      )
      val builder = Request.Builder()
        .url(spec.url)
        .method(if (spec.method.isBlank()) "PUT" else spec.method, requestBody)
      for ((key, value) in spec.headers) {
        builder.header(key, value)
      }
      val client = if (spec.disableRedirects) noRedirectClient else defaultClient
      val call = client.newCall(builder.build())

      val cancelledBeforeExecute = synchronized(lock) {
        if (cancelledIds.contains(spec.transferId)) {
          true
        } else {
          activeCalls[spec.transferId] = call
          false
        }
      }
      if (cancelledBeforeExecute) {
        call.cancel()
        finishCancelled(spec.transferId, stagedFile)
        return@execute
      }

      val result = try {
        call.execute().use { response ->
          val snippet = readSnippet(response.body?.byteStream())
          BackgroundUploadResult(
            transferId = spec.transferId,
            status = response.code,
            body = snippet,
            errorCode = null,
            errorMessage = null,
            completedAtMs = System.currentTimeMillis(),
          )
        }
      } catch (error: IOException) {
        BackgroundUploadResult(
          transferId = spec.transferId,
          status = 0,
          body = null,
          errorCode = if (call.isCanceled()) "UPLOAD_CANCELLED" else "IO_ERROR",
          errorMessage = error.message ?: "Upload failed",
          completedAtMs = System.currentTimeMillis(),
        )
      } catch (error: Exception) {
        BackgroundUploadResult(
          transferId = spec.transferId,
          status = 0,
          body = null,
          errorCode = "UPLOAD_ERROR",
          errorMessage = error.message ?: "Upload failed",
          completedAtMs = System.currentTimeMillis(),
        )
      }

      stagedFile.delete()
      var wasCancelled = false
      val pendingWaiters: List<(BackgroundUploadResult) -> Unit>
      synchronized(lock) {
        activeCalls.remove(spec.transferId)
        pendingActive.remove(spec.transferId)
        wasCancelled = cancelledIds.remove(spec.transferId)
        if (!wasCancelled) {
          results[spec.transferId] = result
          persistResultsLocked(dir)
        }
        pendingWaiters = waiters.remove(spec.transferId) ?: emptyList()
      }
      CindyBackgroundUploadService.stopIfIdle()
      if (wasCancelled) {
        val cancelledResult = BackgroundUploadResult(
          transferId = spec.transferId,
          status = 0,
          body = null,
          errorCode = "UPLOAD_CANCELLED",
          errorMessage = "Upload cancelled",
          completedAtMs = System.currentTimeMillis(),
        )
        for (waiter in pendingWaiters) waiter(cancelledResult)
        return@execute
      }
      for (waiter in pendingWaiters) waiter(result)
      completeObserver?.invoke(result)
    }
  }

  fun getUploadResult(context: Context, transferId: String): Map<String, Any?> {
    if (!isValidTransferId(transferId)) return mapOf("state" to "unknown")
    val dir = ensureStorageDir(context.applicationContext)
    synchronized(lock) {
      pruneStaleLocked(dir)
      val completed = results[transferId]
      if (completed != null) {
        return completed.toMap() + ("state" to "completed")
      }
      if (pendingActive.contains(transferId) || activeCalls.containsKey(transferId)) {
        return mapOf("state" to "active", "transferId" to transferId)
      }
      return mapOf("state" to "unknown", "transferId" to transferId)
    }
  }

  fun attachUpload(
    context: Context,
    transferId: String,
    callback: (BackgroundUploadResult?) -> Unit,
  ) {
    if (!isValidTransferId(transferId)) {
      callback(null)
      return
    }
    val dir = ensureStorageDir(context.applicationContext)
    synchronized(lock) {
      pruneStaleLocked(dir)
      val completed = results[transferId]
      if (completed != null) {
        callback(completed)
        return
      }
      if (pendingActive.contains(transferId) || activeCalls.containsKey(transferId)) {
        waiters.getOrPut(transferId) { mutableListOf() }.add { result -> callback(result) }
        return
      }
      callback(null)
    }
  }

  fun cancelUpload(context: Context, transferId: String) {
    if (!isValidTransferId(transferId)) return
    val dir = ensureStorageDir(context.applicationContext)
    val call: Call?
    val pendingWaiters: List<(BackgroundUploadResult) -> Unit>
    synchronized(lock) {
      cancelledIds.add(transferId)
      call = activeCalls.remove(transferId)
      pendingActive.remove(transferId)
      results.remove(transferId)
      persistResultsLocked(dir)
      pendingWaiters = waiters.remove(transferId) ?: emptyList()
    }
    call?.cancel()
    stagedFile(dir, transferId).delete()
    CindyBackgroundUploadService.stopIfIdle()
    if (pendingWaiters.isNotEmpty()) {
      val cancelled = BackgroundUploadResult(
        transferId = transferId,
        status = 0,
        body = null,
        errorCode = "UPLOAD_CANCELLED",
        errorMessage = "Upload cancelled",
        completedAtMs = System.currentTimeMillis(),
      )
      for (waiter in pendingWaiters) waiter(cancelled)
    }
  }

  fun acknowledgeUpload(context: Context, transferId: String) {
    if (!isValidTransferId(transferId)) return
    val dir = ensureStorageDir(context.applicationContext)
    synchronized(lock) {
      if (results.remove(transferId) != null) {
        persistResultsLocked(dir)
      }
    }
    stagedFile(dir, transferId).delete()
  }

  fun listActiveUploadIds(): List<String> = synchronized(lock) {
    (pendingActive + activeCalls.keys).sorted()
  }

  private fun finishCancelled(transferId: String, stagedFile: File) {
    val pendingWaiters: List<(BackgroundUploadResult) -> Unit>
    synchronized(lock) {
      activeCalls.remove(transferId)
      pendingActive.remove(transferId)
      cancelledIds.remove(transferId)
      pendingWaiters = waiters.remove(transferId) ?: emptyList()
    }
    stagedFile.delete()
    CindyBackgroundUploadService.stopIfIdle()
    if (pendingWaiters.isNotEmpty()) {
      val cancelled = BackgroundUploadResult(
        transferId = transferId,
        status = 0,
        body = null,
        errorCode = "UPLOAD_CANCELLED",
        errorMessage = "Upload cancelled",
        completedAtMs = System.currentTimeMillis(),
      )
      for (waiter in pendingWaiters) waiter(cancelled)
    }
  }

  private fun ensureStorageDir(context: Context): File = synchronized(lock) {
    val existing = initializedDir
    if (existing != null) return existing
    val base = context.noBackupFilesDir ?: context.filesDir
    val dir = File(base, "cindy-bg-uploads")
    if (!dir.exists()) dir.mkdirs()
    initializedDir = dir
    loadPersistedResultsLocked(dir)
    pruneStaleLocked(dir, reclaimOrphanedTemps = true)
    dir
  }

  private fun stagedFile(dir: File, transferId: String): File = File(dir, "upload-$transferId.bin")

  private fun resultsFile(dir: File): File = File(dir, "results.json")

  private fun stageFile(context: Context, fileUri: String, target: File) {
    val input = when {
      fileUri.startsWith("content://") -> {
        context.contentResolver.openInputStream(Uri.parse(fileUri))
          ?: throw IOException("UPLOAD_FILE_MISSING")
      }
      fileUri.startsWith("file://") -> {
        val path = Uri.parse(fileUri).path ?: throw IOException("INVALID_FILE_URI")
        val file = File(path)
        if (!file.exists() || !file.isFile) throw IOException("UPLOAD_FILE_MISSING")
        FileInputStream(file)
      }
      fileUri.startsWith("/") -> {
        val file = File(fileUri)
        if (!file.exists() || !file.isFile) throw IOException("UPLOAD_FILE_MISSING")
        FileInputStream(file)
      }
      else -> throw IOException("INVALID_FILE_URI")
    }
    val temp = File(target.parentFile, "${target.name}.tmp")
    try {
      input.use { src ->
        FileOutputStream(temp).use { dst ->
          val buffer = ByteArray(STREAM_CHUNK_BYTES)
          while (true) {
            val read = src.read(buffer)
            if (read <= 0) break
            dst.write(buffer, 0, read)
          }
          dst.flush()
        }
      }
      if (target.exists()) target.delete()
      if (!temp.renameTo(target)) {
        temp.copyTo(target, overwrite = true)
      }
    } finally {
      temp.delete()
    }
  }

  private fun readSnippet(stream: java.io.InputStream?): String? {
    if (stream == null) return null
    val out = ByteArray(MAX_RESPONSE_BODY_BYTES)
    var total = 0
    while (total < MAX_RESPONSE_BODY_BYTES) {
      val read = stream.read(out, total, MAX_RESPONSE_BODY_BYTES - total)
      if (read <= 0) break
      total += read
    }
    if (total == 0) return null
    return String(out, 0, total, Charsets.UTF_8)
  }

  private fun loadPersistedResultsLocked(dir: File) {
    val file = resultsFile(dir)
    if (!file.exists()) return
    runCatching {
      val root = JSONObject(file.readText(Charsets.UTF_8))
      val keys = root.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        val obj = root.optJSONObject(key) ?: continue
        val parsed = BackgroundUploadResult.fromJson(obj) ?: continue
        results[key] = parsed
      }
    }
  }

  private fun persistResultsLocked(dir: File) {
    val file = resultsFile(dir)
    val temp = File(dir, "results.json.tmp")
    runCatching {
      val root = JSONObject()
      for ((key, value) in results) {
        root.put(key, value.toJson())
      }
      temp.writeText(root.toString(), Charsets.UTF_8)
      if (file.exists()) file.delete()
      if (!temp.renameTo(file)) {
        temp.copyTo(file, overwrite = true)
        temp.delete()
      }
    }
  }

  private fun pruneStaleLocked(dir: File, reclaimOrphanedTemps: Boolean = false) {
    val cutoff = System.currentTimeMillis() - RESULT_TTL_MS
    var changed = false
    val iterator = results.entries.iterator()
    while (iterator.hasNext()) {
      val entry = iterator.next()
      if (entry.value.completedAtMs < cutoff) {
        iterator.remove()
        changed = true
      }
    }
    if (changed) persistResultsLocked(dir)
    val files = dir.listFiles() ?: return
    for (file in files) {
      val name = file.name
      if (!name.startsWith("upload-")) continue
      val temporary = name.endsWith(".bin.tmp")
      val suffix = if (temporary) ".bin.tmp" else ".bin"
      if (!name.endsWith(suffix)) continue
      val transferId = name.removePrefix("upload-").removeSuffix(suffix)
      if (!isValidTransferId(transferId)) continue
      if (pendingActive.contains(transferId) || activeCalls.containsKey(transferId)) continue
      if ((temporary && reclaimOrphanedTemps) || file.lastModified() < cutoff) {
        file.delete()
      }
    }
  }

  private fun isValidTransferId(value: String): Boolean {
    if (value.isEmpty() || value.length > 128) return false
    return value.all { ch ->
      ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z' || ch == '.' || ch == '_' || ch == '-'
    }
  }

  private class StreamingFileRequestBody(
    private val file: File,
    private val contentType: String?,
    private val onProgress: (Long, Long) -> Unit,
  ) : RequestBody() {
    override fun contentType() = contentType?.toMediaTypeOrNull()

    override fun contentLength(): Long = file.length()

    override fun writeTo(sink: BufferedSink) {
      val total = file.length()
      var sent = 0L
      var lastEmit = 0L
      FileInputStream(file).use { input ->
        val buffer = ByteArray(STREAM_CHUNK_BYTES)
        while (true) {
          val read = input.read(buffer)
          if (read <= 0) break
          sink.write(buffer, 0, read)
          sent += read
          val now = SystemClock.elapsedRealtime()
          if (sent >= total || now - lastEmit >= PROGRESS_THROTTLE_MS) {
            lastEmit = now
            onProgress(sent, total)
          }
        }
      }
    }
  }
}
