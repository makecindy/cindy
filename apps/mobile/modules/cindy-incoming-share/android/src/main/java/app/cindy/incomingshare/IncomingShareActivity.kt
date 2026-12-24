package app.cindy.incomingshare

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.util.Log
import android.view.Gravity
import android.webkit.MimeTypeMap
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.core.content.IntentCompat
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

class IncomingShareActivity : Activity() {
  companion object {
    private const val TAG = "CindyShare"
    private const val PROGRESS_DELAY_MS = 250L
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private val cancellation = IncomingShareCancellation()
  private val completed = AtomicBoolean(false)
  private var worker: Thread? = null
  private var activeDialog: AlertDialog? = null
  private var showProgressRunnable: Runnable? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val incoming = intent
    if (incoming == null || !IncomingShareIntake.isSupportedAction(incoming.action)) {
      finish()
      return
    }

    val extracted = extractIntentInputs(incoming)
    scheduleProgressDialog()

    worker = Thread({
      processShare(extracted)
    }, "CindyShareIntake").apply { start() }
  }

  override fun onDestroy() {
    showProgressRunnable?.let { mainHandler.removeCallbacks(it) }
    showProgressRunnable = null
    if (!completed.get()) {
      cancelShare()
    }
    dismissDialog()
    super.onDestroy()
  }

  private fun cancelShare() {
    cancellation.cancel()
    worker?.interrupt()
  }

  private data class ExtractedInputs(
    val uris: List<Uri>,
    val intentMimeType: String?,
    val extraText: String?,
    val extraSubject: String?,
  )

  private fun extractIntentInputs(intent: Intent): ExtractedInputs {
    val action = intent.action
    val singleStreamUri = if (action == Intent.ACTION_SEND) {
      IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      null
    }
    val multipleStreamUris = if (action == Intent.ACTION_SEND_MULTIPLE) {
      IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.filterNotNull()
    } else {
      null
    }

    val clipUris = mutableListOf<Uri>()
    var clipText: String? = null
    val clipData = intent.clipData
    if (clipData != null) {
      for (index in 0 until clipData.itemCount) {
        val item = clipData.getItemAt(index) ?: continue
        if (item.uri != null) {
          clipUris.add(item.uri)
        } else if (clipText == null && !item.text.isNullOrBlank()) {
          clipText = item.text.toString()
        }
      }
    }

    val uris = IncomingShareIntake.collectActionUris(
      action = action,
      dataUri = intent.data,
      singleStreamUri = singleStreamUri,
      multipleStreamUris = multipleStreamUris,
      clipUris = clipUris,
    )

    val isViewAction = action == Intent.ACTION_VIEW
    val extraText = if (isViewAction) {
      null
    } else {
      intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        ?: intent.getStringExtra(Intent.EXTRA_TEXT)
        ?: clipText
    }
    val extraSubject = if (isViewAction) {
      null
    } else {
      intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
        ?: intent.getStringExtra(Intent.EXTRA_SUBJECT)
    }

    return ExtractedInputs(
      uris = uris,
      intentMimeType = intent.type,
      extraText = extraText,
      extraSubject = extraSubject,
    )
  }

  private fun privateAppDirectories(): List<File> = buildList {
    applicationInfo?.dataDir?.let { add(File(it)) }
    filesDir?.let { add(it) }
    cacheDir?.let { add(it) }
    noBackupFilesDir?.let { add(it) }
    codeCacheDir?.let { add(it) }
  }

  private fun resolveDisplayName(uri: Uri): String? {
    if ("content".equals(uri.scheme, ignoreCase = true)) {
      try {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
          if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) {
              val value = cursor.getString(idx)
              if (!value.isNullOrBlank()) return value
            }
          }
        }
      } catch (_: Exception) {
      }
    }
    return uri.lastPathSegment
  }

  private fun processShare(inputs: ExtractedInputs) {
    val privateDirs = privateAppDirectories()
    val sources = inputs.uris.map { uri ->
      val scheme = uri.scheme?.lowercase() ?: ""
      val allowedScheme = scheme == "content" || scheme == "file"
      val ownContentAuthority = if (scheme == "content") {
        val bareAuthority = uri.authority?.substringAfterLast('@')?.trim()
        val providerPackage = if (!bareAuthority.isNullOrEmpty()) {
          try {
            packageManager.resolveContentProvider(bareAuthority, 0)?.packageName
          } catch (_: Exception) {
            null
          }
        } else {
          null
        }
        IncomingShareIntake.isOwnContentAuthority(uri.authority, packageName, providerPackage)
      } else {
        false
      }
      val fileTarget = if (scheme == "file" && !uri.path.isNullOrBlank()) File(uri.path!!) else null
      val privateFile = ownContentAuthority || (scheme == "file" && (
        fileTarget == null ||
          !fileTarget.isFile ||
          IncomingShareIntake.isInsidePrivateDirs(fileTarget, privateDirs)
        ))
      val resolvedMime = try {
        if (scheme == "content" && !ownContentAuthority) contentResolver.getType(uri) else null
      } catch (_: Exception) {
        null
      } ?: inputs.intentMimeType
      IncomingShareStreamSource(
        uriString = uri.toString(),
        displayName = if (ownContentAuthority) null else resolveDisplayName(uri),
        mimeType = resolvedMime,
        isAllowedScheme = allowedScheme,
        isPrivateFile = privateFile,
        openStream = {
          try {
            if (scheme == "content" && !ownContentAuthority) {
              contentResolver.openInputStream(uri)
            } else if (scheme == "file" && !privateFile && fileTarget != null) {
              fileTarget.inputStream()
            } else {
              null
            }
          } catch (_: Exception) {
            null
          }
        },
      )
    }

    val slot = IncomingShareSlot.forContext(this)
    val result = IncomingShareIntake.process(
      containerDir = slot.containerDir,
      streams = sources,
      extraText = inputs.extraText,
      extraSubject = inputs.extraSubject,
      isCancelled = { cancellation.isCancelled() },
      extensionForMime = { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) },
      onStreamOpened = { cancellation.track(it) },
      onStreamClosed = { cancellation.clear(it) },
    )

    when (result) {
      is IntakeResult.Success -> {
        if (cancellation.isCancelled()) {
          IncomingShareIntake.rollbackDirs(result.createdDirs)
          runOnUiSafe { finish() }
          return
        }
        try {
          slot.write(result.payloadsJson)
        } catch (error: Exception) {
          Log.w(TAG, "Failed to persist incoming share snapshot", error)
          IncomingShareIntake.rollbackDirs(result.createdDirs)
          runOnUiSafe { showFeedbackDialog(prefix = "failed") }
          return
        }
        completed.set(true)
        runOnUiSafe { launchHostApp() }
      }
      IntakeResult.TooMany -> {
        completed.set(true)
        runOnUiSafe { showFeedbackDialog(prefix = "tooMany") }
      }
      IntakeResult.Cancelled -> {
        completed.set(true)
        runOnUiSafe { finish() }
      }
      IntakeResult.Empty -> {
        completed.set(true)
        Log.w(TAG, "No shareable payload in incoming Android share")
        runOnUiSafe { showFeedbackDialog(prefix = "failed") }
      }
      is IntakeResult.Failed -> {
        completed.set(true)
        Log.w(TAG, "Incoming Android share failed: ${result.reason}")
        runOnUiSafe { showFeedbackDialog(prefix = "failed") }
      }
    }
  }

  private fun resolveHostScheme(): String {
    val resId = resources.getIdentifier("cindy_incoming_share_scheme", "string", packageName)
    if (resId != 0) {
      val configured = getString(resId).trim()
      if (configured.isNotEmpty()) return configured
    }
    return "cindy"
  }

  private fun launchHostApp() {
    cancelProgressDialog()
    val scheme = resolveHostScheme()
    val deepLink = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://expo-sharing")).apply {
      setPackage(packageName)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    try {
      startActivity(deepLink)
      finish()
    } catch (error: Exception) {
      Log.w(TAG, "Could not launch host app via deep link", error)
      showFeedbackDialog(prefix = "received")
    }
  }

  private fun scheduleProgressDialog() {
    val runnable = Runnable {
      if (isFinishing || isDestroyed || completed.get() || cancellation.isCancelled()) return@Runnable
      val density = resources.displayMetrics.density
      val pad = (24 * density).toInt()
      val layout = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(pad, pad, pad, pad)
      }
      val spinner = ProgressBar(this).apply { isIndeterminate = true }
      val label = TextView(this).apply {
        text = IncomingShareStrings.get(this@IncomingShareActivity, "receiving")
        setPadding((16 * density).toInt(), 0, 0, 0)
      }
      layout.addView(spinner)
      layout.addView(label)

      val dialog = AlertDialog.Builder(this)
        .setView(layout)
        .setCancelable(true)
        .setNegativeButton(IncomingShareStrings.get(this, "cancel")) { _, _ ->
          cancelShare()
          finish()
        }
        .setOnCancelListener {
          cancelShare()
          finish()
        }
        .create()
      activeDialog = dialog
      dialog.show()
    }
    showProgressRunnable = runnable
    mainHandler.postDelayed(runnable, PROGRESS_DELAY_MS)
  }

  private fun cancelProgressDialog() {
    showProgressRunnable?.let { mainHandler.removeCallbacks(it) }
    showProgressRunnable = null
    dismissDialog()
  }

  private fun showFeedbackDialog(prefix: String) {
    cancelProgressDialog()
    if (isFinishing || isDestroyed) return
    val dialog = AlertDialog.Builder(this)
      .setTitle(IncomingShareStrings.get(this, "${prefix}Title"))
      .setMessage(IncomingShareStrings.get(this, "${prefix}Message"))
      .setCancelable(false)
      .setPositiveButton(IncomingShareStrings.get(this, "done")) { _, _ -> finish() }
      .create()
    activeDialog = dialog
    dialog.show()
  }

  private fun dismissDialog() {
    try {
      activeDialog?.dismiss()
    } catch (_: Exception) {
    }
    activeDialog = null
  }

  private fun runOnUiSafe(block: () -> Unit) {
    mainHandler.post {
      if (!isFinishing && !isDestroyed) block()
    }
  }
}
