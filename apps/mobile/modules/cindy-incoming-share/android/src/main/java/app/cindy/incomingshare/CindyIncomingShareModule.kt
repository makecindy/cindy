package app.cindy.incomingshare

import android.content.ClipData
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import java.io.File
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.exception.CodedException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException

class CindyIncomingShareModule : Module() {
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
  }
}
