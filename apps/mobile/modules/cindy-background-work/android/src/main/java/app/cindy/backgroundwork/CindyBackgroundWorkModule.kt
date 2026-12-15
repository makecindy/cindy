package app.cindy.backgroundwork

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyBackgroundWorkModule : Module() {
  private val handler = Handler(Looper.getMainLooper())
  private var lastId = 0
  private val leases = mutableMapOf<Int, Lease>()

  private data class Lease(
    val context: HeadlessJsTaskContext,
    val taskId: Int,
    val deadline: Long,
    val timeout: Runnable,
    val serviceToken: Any,
    var completion: Promise? = null,
  )

  override fun definition() = ModuleDefinition {
    Name("CindyBackgroundWork")

    Events("onUploadProgress", "onUploadComplete")

    OnCreate {
      CindyBackgroundUploadManager.setObservers(
        onProgress = { transferId, sent, total ->
          runCatching {
            sendEvent(
              "onUploadProgress",
              mapOf(
                "transferId" to transferId,
                "totalBytesSent" to sent.toDouble(),
                "totalBytesExpectedToSend" to total.toDouble(),
              ),
            )
          }
        },
        onComplete = { result ->
          handler.post {
            ensureContinuationLeaseOnMain()
            runCatching {
              sendEvent("onUploadComplete", result.toMap())
            }
          }
        },
      )
    }

    AsyncFunction("begin") {
      beginLeaseOnMain()
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("waitUntilEnded") { id: Int, promise: Promise ->
      expireOverdue()
      val lease = leases[id]
      if (lease == null) promise.resolve(null)
      else {
        lease.completion?.resolve(null)
        lease.completion = promise
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("end") { id: Int -> end(id) }.runOnQueue(Queues.MAIN)

    AsyncFunction("startUpload") { options: Map<String, Any?>, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject("NO_CONTEXT", "React context unavailable", null)
        return@AsyncFunction
      }
      val transferId = options["transferId"] as? String
      val url = options["url"] as? String
      val fileUri = options["fileUri"] as? String
      if (transferId.isNullOrBlank() || url.isNullOrBlank() || fileUri.isNullOrBlank()) {
        promise.reject("INVALID_UPLOAD_ARGS", "Missing transferId, url, or fileUri", null)
        return@AsyncFunction
      }
      val method = (options["method"] as? String) ?: "PUT"
      val rawHeaders = options["headers"] as? Map<*, *>
      val headers = mutableMapOf<String, String>()
      if (rawHeaders != null) {
        for ((k, v) in rawHeaders) {
          if (k is String && v is String) headers[k] = v
        }
      }
      val disableRedirects = (options["disableRedirects"] as? Boolean) == true
      val notificationTitle = options["notificationTitle"] as? String
      val notificationText = options["notificationText"] as? String
      val spec = BackgroundUploadSpec(
        transferId = transferId,
        url = url,
        fileUri = fileUri,
        method = method,
        headers = headers,
        disableRedirects = disableRedirects,
        notificationTitle = notificationTitle,
        notificationText = notificationText,
      )
      CindyBackgroundUploadManager.startUpload(
        context = context,
        spec = spec,
        onSuccess = { result -> promise.resolve(result.toMap()) },
        onError = { code, message -> promise.reject(code, message, null) },
      )
    }

    AsyncFunction("getUploadResult") { transferId: String ->
      val context = appContext.reactContext ?: return@AsyncFunction mapOf("state" to "unknown")
      CindyBackgroundUploadManager.getUploadResult(context, transferId)
    }

    AsyncFunction("attachUpload") { transferId: String, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.resolve(null)
        return@AsyncFunction
      }
      CindyBackgroundUploadManager.attachUpload(context, transferId) { result ->
        promise.resolve(result?.toMap())
      }
    }

    AsyncFunction("cancelUpload") { transferId: String ->
      val context = appContext.reactContext ?: return@AsyncFunction
      CindyBackgroundUploadManager.cancelUpload(context, transferId)
    }

    AsyncFunction("acknowledgeUpload") { transferId: String ->
      val context = appContext.reactContext ?: return@AsyncFunction
      CindyBackgroundUploadManager.acknowledgeUpload(context, transferId)
    }

    AsyncFunction("listActiveUploadIds") {
      CindyBackgroundUploadManager.listActiveUploadIds()
    }

    AsyncFunction("finishBackgroundEvents") {
      CindyBackgroundUploadService.stopIfIdle()
    }

    OnActivityEntersForeground { expireOverdue() }

    OnDestroy {
      CindyBackgroundUploadManager.setObservers(null, null)
      handler.post { leases.keys.toList().forEach { end(it) } }
    }
  }

  private fun beginLeaseOnMain(): Map<String, Int> {
    expireOverdue()
    val react = appContext.reactContext as? ReactApplicationContext
    val serviceToken = Any()
    if (react == null || !react.hasActiveReactInstance() || !CindyBackgroundWorkService.acquire(react, serviceToken)) {
      return mapOf("id" to 0, "remainingMs" to 0)
    }
    val id = ++lastId
    val context = HeadlessJsTaskContext.getInstance(react)
    val data = Arguments.createMap().apply { putInt("id", id) }
    val taskId = try {
      context.startTask(HeadlessJsTaskConfig("CindyBackgroundWork", data, 20_000L, true))
    } catch (error: Exception) {
      CindyBackgroundWorkService.release(serviceToken)
      throw error
    }
    val timeout = Runnable { end(id) }
    leases[id] = Lease(context, taskId, SystemClock.elapsedRealtime() + 20_000L, timeout, serviceToken)
    handler.postDelayed(timeout, 20_000L)
    return mapOf("id" to id, "remainingMs" to 20_000)
  }

  private fun ensureContinuationLeaseOnMain() {
    expireOverdue()
    if (leases.isNotEmpty()) return
    runCatching { beginLeaseOnMain() }
  }

  private fun expireOverdue() {
    val now = SystemClock.elapsedRealtime()
    leases.filterValues { it.deadline <= now }.keys.toList().forEach { end(it) }
  }

  private fun end(id: Int) {
    val lease = leases.remove(id) ?: return
    handler.removeCallbacks(lease.timeout)
    try {
      runCatching { lease.context.finishTask(lease.taskId) }
      runCatching { lease.completion?.resolve(null) }
    } finally {
      CindyBackgroundWorkService.release(lease.serviceToken)
    }
  }
}
