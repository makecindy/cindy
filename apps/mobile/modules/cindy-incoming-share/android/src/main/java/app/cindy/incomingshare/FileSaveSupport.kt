package app.cindy.incomingshare

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import java.io.InputStream
import java.io.OutputStream

internal object FileSaveSupport {
  const val FALLBACK_MIME = "application/octet-stream"
  private const val BUFFER_SIZE = 256 * 1024
  private val MIME_PATTERN = Regex("^[a-z0-9][a-z0-9!#\$&^_.+-]*/[a-z0-9][a-z0-9!#\$&^_.+-]*$")

  fun normalizeMimeType(raw: String?): String {
    val value = raw?.substringBefore(';')?.trim()?.lowercase().orEmpty()
    if (value.isEmpty() || value == "*/*" || !MIME_PATTERN.matches(value)) return FALLBACK_MIME
    return value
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
    runCatching { DocumentsContract.deleteDocument(resolver, uri) }
      .recoverCatching { resolver.delete(uri, null, null) }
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
