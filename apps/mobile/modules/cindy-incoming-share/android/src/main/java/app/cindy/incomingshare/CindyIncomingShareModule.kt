package app.cindy.incomingshare

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import java.io.File
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.exception.CodedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException

class CindyIncomingShareModule : Module() {
  private data class PendingSave(val promise: Promise, val source: File)

  private var pendingSave: PendingSave? = null
  private val saveRequestCode = 48174
  private val saveScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  private fun slot(): IncomingShareSlot =
    IncomingShareSlot.forContext(requireNotNull(appContext.reactContext))

  private fun failure(error: IOException): CodedException {
    val code = when (error.message) {
      "Incoming share slot is busy", "Incoming share slot is locked" -> "INCOMING_SHARE_BUSY"
      else -> "INCOMING_SHARE_ACK_FAILED"
    }
    return CodedException(code, "Incoming share operation failed", null)
  }

  override fun definition() = ModuleDefinition {
    Name("CindyIncomingShare")

    AsyncFunction("shareFiles") Coroutine { urls: List<String> ->
      require(urls.size in 2..20)
      val context = requireNotNull(appContext.reactContext)
      val files = withContext(Dispatchers.IO) {
        val root = File(context.cacheDir, "remote-media-share").canonicalFile
        urls.mapTo(ArrayList<Uri>()) { raw ->
          val uri = Uri.parse(raw)
          require(uri.scheme == "file")
          val file = File(requireNotNull(uri.path)).canonicalFile
          require(file.parentFile?.parentFile == root && file.isFile)
          FileProvider.getUriForFile(context, context.packageName + ".SharingFileProvider", file)
        }
      }
      withContext(Dispatchers.Main) {
        val activity = requireNotNull(appContext.currentActivity)
        val intent = Intent(Intent.ACTION_SEND_MULTIPLE).apply {
          type = files.map { context.contentResolver.getType(it) }.distinct().singleOrNull() ?: "*/*"
          putParcelableArrayListExtra(Intent.EXTRA_STREAM, files)
          clipData = ClipData.newRawUri(null, files.first()).also { clip ->
            files.drop(1).forEach { clip.addItem(ClipData.Item(it)) }
          }
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivity(Intent.createChooser(intent, null))
      }
    }

    Function("readSnapshot") {
      try {
        slot().read(wait = false)
      } catch (error: IOException) {
        throw failure(error)
      }
    }

    AsyncFunction("readSnapshotAsync") Coroutine { ->
      withContext(Dispatchers.IO) {
        try {
          slot().read(wait = true)
        } catch (error: IOException) {
          throw failure(error)
        }
      }
    }

    Function("clearSnapshot") { expected: String ->
      try {
        slot().clear(expected, wait = false, retryTimeoutMs = 150L)
      } catch (error: IOException) {
        throw failure(error)
      }
    }

    AsyncFunction("clearSnapshotAsync") Coroutine { expected: String ->
      withContext(Dispatchers.IO) {
        try {
          slot().clear(expected, wait = true)
        } catch (error: IOException) {
          throw failure(error)
        }
      }
    }

    Function("discardSnapshot") { expected: String ->
      slot().discard(expected, wait = false, retryTimeoutMs = 150L)
    }

    AsyncFunction("completeDiscardSnapshotAsync") Coroutine { expected: String ->
      withContext(Dispatchers.IO) {
        slot().completeDiscard(expected, wait = true)
      }
    }

    Function("rejectUnreadableSnapshot") {
      slot().rejectUnreadable()
    }

    Function("getShareContainerUri") {
      Uri.fromFile(slot().containerDir).toString()
    }

    AsyncFunction("saveFileAs") { sourceUri: String, fileName: String, mimeType: String?, promise: Promise ->
      when {
        pendingSave != null -> promise.reject("ERR_FILE_SAVE_BUSY", "Another file save is already in progress", null)
        else -> {
          try {
            val context = requireNotNull(appContext.reactContext)
            val uri = Uri.parse(sourceUri)
            require(uri.scheme == "file") { "Expected a local file" }
            val source = FileSaveSupport.resolveSourceFile(
              File(context.cacheDir, "remote-media-share"),
              uri.path,
            )
            val activity = requireNotNull(appContext.currentActivity)
            pendingSave = PendingSave(promise, source)
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
              addCategory(Intent.CATEGORY_OPENABLE)
              type = FileSaveSupport.normalizeMimeType(mimeType)
              putExtra(Intent.EXTRA_TITLE, FileSaveSupport.normalizeFileName(fileName))
            }
            activity.startActivityForResult(intent, saveRequestCode)
          } catch (error: Exception) {
            pendingSave = null
            promise.reject("ERR_FILE_SAVE_OPEN", "Unable to open the save picker", error)
          }
        }
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, result ->
      if (result.requestCode != saveRequestCode) return@OnActivityResult
      val pending = pendingSave ?: return@OnActivityResult
      pendingSave = null
      if (result.resultCode != Activity.RESULT_OK) {
        pending.promise.resolve("cancelled")
        return@OnActivityResult
      }
      val target = result.data?.data
      if (target == null) {
        pending.promise.reject("ERR_FILE_SAVE_FAILED", "Save destination was not returned", null)
        return@OnActivityResult
      }
      val context = appContext.reactContext
      if (context == null) {
        pending.promise.reject("ERR_FILE_SAVE_FAILED", "App context is unavailable", null)
        return@OnActivityResult
      }
      saveScope.launch {
        var saved = false
        try {
          val output = context.contentResolver.openOutputStream(target, "w")
            ?: throw IOException("Unable to open the selected destination")
          output.use { stream ->
            pending.source.inputStream().use { input ->
              val expected = pending.source.length()
              val copied = FileSaveSupport.copy(input, stream)
              if (copied != expected) throw IOException("Source file changed while saving")
            }
          }
          saved = true
          withContext(Dispatchers.Main) { pending.promise.resolve("saved") }
        } catch (error: CancellationException) {
          throw error
        } catch (error: Exception) {
          withContext(Dispatchers.Main) {
            pending.promise.reject("ERR_FILE_SAVE_FAILED", "Unable to save the file", error)
          }
        } finally {
          if (!saved) {
            withContext(NonCancellable) {
              FileSaveSupport.deleteCreatedDocument(context.contentResolver, target)
            }
          }
        }
      }
    }

    OnDestroy {
      pendingSave?.promise?.reject("ERR_FILE_SAVE_CLOSED", "File save was closed", null)
      pendingSave = null
      saveScope.cancel()
    }
  }
}
