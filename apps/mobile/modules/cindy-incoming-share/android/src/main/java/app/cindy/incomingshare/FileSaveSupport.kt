package app.cindy.incomingshare

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.Locale

internal object FileSaveSupport {
  const val FALLBACK_MIME = "application/octet-stream"
  private const val BUFFER_SIZE = 256 * 1024
  private val MIME_PATTERN = Regex("^[a-z0-9][a-z0-9!#\$&^_.+-]*/[a-z0-9][a-z0-9!#\$&^_.+-]*$")

  data class SaveRequest(val title: String, val mimeType: String)

  fun normalizeMimeType(raw: String?): String {
    val value = raw?.substringBefore(';')?.trim()?.lowercase().orEmpty()
    if (value.isEmpty() || value == "*/*" || !MIME_PATTERN.matches(value)) return FALLBACK_MIME
    return value
  }

  fun resolveSaveRequest(
    rawMimeType: String?,
    rawFileName: String?,
    mimeForExtension: (String) -> String?,
  ): SaveRequest {
    val title = normalizeFileName(rawFileName)
    return SaveRequest(title, resolveMimeType(rawMimeType, title, mimeForExtension))
  }

  fun resolveMimeType(raw: String?, fileName: String?, mimeForExtension: (String) -> String?): String {
    val normalized = normalizeMimeType(raw)
    if (normalized != FALLBACK_MIME) return normalized
    val name = fileName?.trim().orEmpty()
    val dot = name.lastIndexOf('.')
    if (dot <= 0 || dot == name.length - 1) return FALLBACK_MIME
    // Match the document provider, which lowercases the extension with the default locale.
    val extension = name.substring(dot + 1).lowercase(Locale.getDefault())
    return normalizeMimeType(mimeForExtension(extension))
  }

  fun normalizeFileName(raw: String?): String {
    val cleaned = buildString(raw?.length ?: 0) {
      for (ch in raw.orEmpty()) {
        append(if (ch.code < 0x20 || ch in "\\/:*?\"<>|") '_' else ch)
      }
    }.trim()
    return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "file" else cleaned
  }

  fun resolveSourceFile(rootDir: File, path: String?): File {
    val raw = path?.takeIf { it.isNotBlank() } ?: throw IllegalArgumentException("Missing source path")
    val root = rootDir.canonicalFile
    val file = File(raw).canonicalFile
    if (file.parentFile?.parentFile != root || !file.isFile) {
      throw IllegalArgumentException("Source file must be inside the share cache")
    }
    return file
  }

  fun deleteCreatedDocument(resolver: ContentResolver, uri: Uri) {
    deleteCreatedDocument(
      deleteViaDocuments = { DocumentsContract.deleteDocument(resolver, uri) },
      deleteViaResolver = { resolver.delete(uri, null, null) > 0 },
    )
  }

  fun deleteCreatedDocument(
    deleteViaDocuments: () -> Boolean,
    deleteViaResolver: () -> Boolean,
  ): Boolean {
    val deleted = runCatching(deleteViaDocuments).getOrDefault(false)
    return deleted || runCatching(deleteViaResolver).getOrDefault(false)
  }

  fun launchSave(
    scope: CoroutineScope,
    source: File,
    openOutput: () -> OutputStream?,
    openInput: () -> InputStream,
    deleteTarget: () -> Unit,
    onSaved: suspend () -> Unit,
    onFailed: suspend (Exception) -> Unit,
    onClosed: suspend () -> Unit,
  ): Job = scope.launch(start = CoroutineStart.ATOMIC) {
    var saved = false
    try {
      ensureActive()
      val output = openOutput() ?: throw IOException("Unable to open the selected destination")
      output.use { stream ->
        openInput().use { input ->
          val expected = source.length()
          val copied = copy(input, stream)
          if (copied != expected) throw IOException("Source file changed while saving")
        }
      }
      ensureActive()
      saved = true
      withContext(NonCancellable) { onSaved() }
    } catch (error: CancellationException) {
      withContext(NonCancellable) { onClosed() }
      throw error
    } catch (error: Exception) {
      withContext(NonCancellable) { onFailed(error) }
    } finally {
      if (!saved) {
        withContext(NonCancellable) { deleteTarget() }
      }
    }
  }

  fun copy(input: InputStream, output: OutputStream): Long {
    val buffer = ByteArray(BUFFER_SIZE)
    var total = 0L
    while (true) {
      val read = input.read(buffer)
      if (read < 0) break
      if (read == 0) continue
      output.write(buffer, 0, read)
      total += read
    }
    output.flush()
    return total
  }
}
