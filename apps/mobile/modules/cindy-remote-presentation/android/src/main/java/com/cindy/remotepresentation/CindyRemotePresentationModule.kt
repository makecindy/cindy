package com.cindy.remotepresentation

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.functions.Coroutine
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import java.util.concurrent.atomic.AtomicLong
import android.text.Html
import androidx.core.content.FileProvider
import java.io.File
import java.util.UUID
import org.json.JSONObject
import java.io.ByteArrayOutputStream

private const val IMAGE_BYTES = 16 * 1024 * 1024
private const val IMAGE_PIXELS = 24_000_000L
private fun decodeClipboardPng(encoded: String): ByteArray {
  if (encoded.length > ((IMAGE_BYTES + 2) / 3) * 4) throw Exception("CLIPBOARD_TOO_LONG")
  val bytes = Base64.decode(encoded, Base64.DEFAULT)
  if (bytes.size > IMAGE_BYTES) throw Exception("CLIPBOARD_TOO_LONG")
  if (bytes.size < 33 || !bytes.copyOfRange(0, 16).contentEquals(
      byteArrayOf(-119,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82)))
    throw Exception("CLIPBOARD_UNSUPPORTED")
  fun dimension(offset: Int): Long = (offset until offset + 4).fold(0L) { value, index ->
    (value shl 8) or (bytes[index].toLong() and 255L)
  }
  val width = dimension(16)
  val height = dimension(20)
  if (width <= 0 || height <= 0 || width > IMAGE_PIXELS / height) throw Exception("CLIPBOARD_TOO_LONG")
  return bytes
}
private class ClipboardImageOutput : ByteArrayOutputStream(8192) {
  override fun write(value: Int) {
    if (count >= IMAGE_BYTES) throw Exception("CLIPBOARD_TOO_LONG")
    super.write(value)
  }
  override fun write(bytes: ByteArray, offset: Int, length: Int) {
    if (length > IMAGE_BYTES - count) throw Exception("CLIPBOARD_TOO_LONG")
    super.write(bytes, offset, length)
  }
  fun base64(): String = Base64.encodeToString(buf, 0, count, Base64.NO_WRAP)
}

class CindyRemotePresentationModule : Module() {
  private val clipboard: ClipboardManager
    get() = appContext.reactContext!!.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager

  private val clipboardGeneration = AtomicLong(0)
  private val clipboardEpoch = UUID.randomUUID().toString()
  private var observedClipboard: ClipboardManager? = null
  @Volatile private var lastSelfClipTimestamp: Long? = null
  private val clipboardListener = ClipboardManager.OnPrimaryClipChangedListener {
    val stamp = if (Build.VERSION.SDK_INT >= 26) observedClipboard?.primaryClipDescription?.timestamp else null
    if (stamp != null && stamp == lastSelfClipTimestamp) {
      lastSelfClipTimestamp = null
      return@OnPrimaryClipChangedListener
    }
    clipboardGeneration.incrementAndGet()
  }

  override fun definition() = ModuleDefinition {
    Name("CindyRemotePresentation")
    OnActivityEntersForeground {
      if (Build.VERSION.SDK_INT < 26) clipboardGeneration.incrementAndGet()
    }
    OnDestroy {
      Handler(Looper.getMainLooper()).post {
        observedClipboard?.removePrimaryClipChangedListener(clipboardListener)
        observedClipboard = null
      }
    }
    AsyncFunction("playback") { _: Boolean -> Unit }
    Function("thermalState") { thermalState() }
    AsyncFunction("clipboardVersion") { foreground(); clipboardVersion() }.runOnQueue(Queues.MAIN)
    AsyncFunction("readClipboard") Coroutine { ->
      val clip = withContext(Dispatchers.Main.immediate) {
        foreground()
        clipboard.primaryClip ?: throw Exception("CLIPBOARD_EMPTY")
      }
      val result = withContext(Dispatchers.IO) { readClipboard(clip) }
      withContext(Dispatchers.Main.immediate) { foreground() }
      result
    }
    AsyncFunction("syncClipboard") Coroutine { json: String, version: String -> writeClipboard(json, version) }
    AsyncFunction("writeClipboard") Coroutine { json: String -> writeClipboard(json, null); Unit }
  }

  private fun foreground() {
    if (appContext.currentActivity?.hasWindowFocus() != true) throw Exception("CLIPBOARD_NOT_ALLOWED")
  }

  private fun thermalState(): String? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
    val manager = appContext.reactContext?.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return null
    return when (manager.currentThermalStatus) {
      PowerManager.THERMAL_STATUS_NONE -> "nominal"
      PowerManager.THERMAL_STATUS_LIGHT -> "fair"
      PowerManager.THERMAL_STATUS_MODERATE -> "serious"
      PowerManager.THERMAL_STATUS_SEVERE,
      PowerManager.THERMAL_STATUS_CRITICAL,
      PowerManager.THERMAL_STATUS_EMERGENCY,
      PowerManager.THERMAL_STATUS_SHUTDOWN -> "critical"
      else -> "unknown"
    }
  }

  private fun clipboardVersion(): String {
    val manager = clipboard
    if (observedClipboard == null) {
      manager.addPrimaryClipChangedListener(clipboardListener)
      observedClipboard = manager
    }
    val stamp = if (Build.VERSION.SDK_INT >= 26) manager.primaryClipDescription?.timestamp else null
    return "$clipboardEpoch:${clipboardGeneration.get()}:$stamp"
  }

  private fun readClipboard(clip: ClipData): String {
    if (clip.itemCount != 1) throw Exception("CLIPBOARD_UNSUPPORTED")
    val item = clip.getItemAt(0)
    val result = JSONObject()
    item.text?.toString()?.takeIf { it.isNotEmpty() }?.let { result.put("text", it) }
    item.htmlText?.takeIf { it.isNotEmpty() }?.let { result.put("html", it) }
    item.uri?.let { uri -> if (uri.scheme == "http" || uri.scheme == "https") result.put("url", uri.toString()) }
    item.uri?.takeIf { it.scheme == "content" }?.let { uri ->
      val resolver = appContext.reactContext!!.contentResolver
      if (resolver.getType(uri)?.startsWith("image/") == true) {
        val bytes = resolver.openInputStream(uri)?.use { input ->
          val output = ClipboardImageOutput()
          val buffer = ByteArray(8192)
          while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            output.write(buffer, 0, count)
          }
          output.toByteArray()
        } ?: throw Exception("CLIPBOARD_UNSUPPORTED")
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0 || bounds.outWidth.toLong() * bounds.outHeight > IMAGE_PIXELS)
          throw Exception("CLIPBOARD_TOO_LONG")
        val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw Exception("CLIPBOARD_UNSUPPORTED")
        try {
          val output = ClipboardImageOutput()
          if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) throw Exception("CLIPBOARD_TOO_LONG")
          bitmap.recycle()
          result.put("png", output.base64())
        } finally { bitmap.recycle() }
      }
    }
    if (result.length() == 0) throw Exception("CLIPBOARD_UNSUPPORTED")
    return result.toString().also { if (it.length > 32 * 1024 * 1024) throw Exception("CLIPBOARD_TOO_LONG") }
  }

  private suspend fun writeClipboard(json: String, expectedVersion: String?): String = withContext(Dispatchers.IO) {
    withContext(Dispatchers.Main.immediate) {
      foreground()
      if (expectedVersion != null && clipboardVersion() != expectedVersion) throw Exception("CLIPBOARD_CHANGED")
    }
    if (json.length > 32 * 1024 * 1024) throw Exception("CLIPBOARD_TOO_LONG")
    val content = JSONObject(json)
    val html = content.optString("html", null)
    val text = content.optString("text", null) ?: html?.let { Html.fromHtml(it, Html.FROM_HTML_MODE_LEGACY).toString() }
    val uri = content.optString("url", null)?.let { Uri.parse(it) }
    val png = content.optString("png", null)
    val pendingPrefix = "${android.os.Process.myPid()}-${android.os.Process.getStartElapsedRealtime()}-"
    var imageFile: File? = null
    var committed = false
    try {
      val clip = when {
        png != null -> {
          val bytes = decodeClipboardPng(png)
          val context = appContext.reactContext!!
          val directory = File(context.cacheDir, "remote-clipboard").apply { mkdirs() }
          imageFile = File(directory, "$pendingPrefix${UUID.randomUUID()}.png.pending")
          imageFile!!.writeBytes(bytes)
          val publishedFile = File(directory, imageFile!!.name.removeSuffix(".pending"))
          val imageUri = FileProvider.getUriForFile(context, "${context.packageName}.remoteclipboard", publishedFile)
          val mimeTypes = listOfNotNull(
            "image/png",
            text?.let { "text/plain" },
            html?.let { "text/html" },
          ).toTypedArray()
          ClipData("Cindy", mimeTypes, ClipData.Item(text, html, null, imageUri))
        }
        text != null && html != null -> ClipData.newHtmlText("Cindy", text, html)
        text != null -> ClipData.newPlainText("Cindy", text)
        uri != null -> ClipData.newRawUri("Cindy", uri)
        else -> throw Exception("CLIPBOARD_UNSUPPORTED")
      }
      withContext(Dispatchers.Main.immediate) {
        foreground()
        if (expectedVersion != null && clipboardVersion() != expectedVersion) throw Exception("CLIPBOARD_CHANGED")
        imageFile?.let { pending ->
          val published = File(pending.parentFile, pending.name.removeSuffix(".pending"))
          if (!pending.renameTo(published)) throw Exception("CLIPBOARD_UNAVAILABLE")
          imageFile = published
        }
        clipboard.setPrimaryClip(clip)
        committed = true
        lastSelfClipTimestamp = if (Build.VERSION.SDK_INT >= 26) clipboard.primaryClipDescription?.timestamp else null
        clipboardGeneration.incrementAndGet()
        runCatching {
          val current = clipboard.primaryClip ?: return@runCatching
          val retained = (0 until current.itemCount).mapNotNull { current.getItemAt(it).uri }.toSet()
          val context = appContext.reactContext!!
          val images = File(context.cacheDir, "remote-clipboard").listFiles()
            ?.filter { it.extension == "png" || it.name.endsWith(".png.pending") }
            ?.sortedByDescending { it.lastModified() } ?: emptyList()
          var graceFiles = 0
          for (file in images) {
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.remoteclipboard", file)
            if (uri in retained) continue
            if (file.name.endsWith(".png.pending")) {
              if (!file.name.startsWith(pendingPrefix) && System.currentTimeMillis() - file.lastModified() > 3_600_000) file.delete()
              continue
            }
            if (System.currentTimeMillis() - file.lastModified() <= 3_600_000 && graceFiles < 3) {
              graceFiles++
            } else file.delete()
          }
        }
        clipboardVersion()
      }
    } finally {
      if (!committed) imageFile?.delete()
    }
  }
}
