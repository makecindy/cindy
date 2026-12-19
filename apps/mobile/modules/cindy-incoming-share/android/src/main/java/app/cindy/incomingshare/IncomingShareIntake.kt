package app.cindy.incomingshare

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.URI
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class IncomingShareCancellation {
  private val cancelled = AtomicBoolean(false)
  private val activeStream = AtomicReference<InputStream?>(null)

  fun isCancelled(): Boolean = cancelled.get()

  fun track(stream: InputStream) {
    activeStream.set(stream)
    if (cancelled.get()) closeActiveStream()
  }

  fun clear(stream: InputStream) {
    activeStream.compareAndSet(stream, null)
  }

  fun cancel() {
    cancelled.set(true)
    closeActiveStream()
  }

  private fun closeActiveStream() {
    val stream = activeStream.getAndSet(null) ?: return
    Thread({
      try { stream.close() } catch (_: Exception) { }
    }, "CindyShareClose").apply { isDaemon = true }.start()
  }
}

data class IncomingShareStreamSource(
  val uriString: String,
  val displayName: String?,
  val mimeType: String?,
  val isAllowedScheme: Boolean,
  val isPrivateFile: Boolean,
  val openStream: () -> InputStream?,
)

data class IncomingSharePayloadItem(
  val type: String,
  val value: String,
  val mimeType: String?,
)

sealed class IntakeResult {
  data class Success(val payloadsJson: String, val createdDirs: List<File>) : IntakeResult()
  data object TooMany : IntakeResult()
  data object Empty : IntakeResult()
  data object Cancelled : IntakeResult()
  data class Failed(val reason: String) : IntakeResult()
}

object IncomingShareIntake {
  const val ACTION_SEND = "android.intent.action.SEND"
  const val ACTION_SEND_MULTIPLE = "android.intent.action.SEND_MULTIPLE"
  const val ACTION_VIEW = "android.intent.action.VIEW"
  const val MAX_ITEMS = 20
  const val MAX_COPY_BYTES = 2L * 1024 * 1024 * 1024
  const val MIN_FREE_BYTES = 256L * 1024 * 1024
  private const val COPY_BUFFER_BYTES = 64 * 1024
  private const val HEADER_SNIFF_BYTES = 16

  private val IMAGE_EXTS = setOf(
    "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff",
  )
  private val VIDEO_EXTS = setOf("mp4", "mov", "m4v", "mkv", "webm", "3gp", "avi")
  private val AUDIO_EXTS = setOf("mp3", "m4a", "wav", "aac", "ogg", "flac", "opus")

  private val MIME_TO_EXT = mapOf(
    "image/jpeg" to "jpg",
    "image/jpg" to "jpg",
    "image/png" to "png",
    "image/gif" to "gif",
    "image/webp" to "webp",
    "image/heic" to "heic",
    "image/heif" to "heif",
    "image/bmp" to "bmp",
    "image/tiff" to "tiff",
    "image/svg+xml" to "svg",
    "video/mp4" to "mp4",
    "video/quicktime" to "mov",
    "video/webm" to "webm",
    "video/x-matroska" to "mkv",
    "audio/mpeg" to "mp3",
    "audio/mp4" to "m4a",
    "audio/wav" to "wav",
    "audio/x-wav" to "wav",
    "audio/aac" to "aac",
    "audio/ogg" to "ogg",
    "audio/flac" to "flac",
    "application/pdf" to "pdf",
    "application/rtf" to "rtf",
    "text/rtf" to "rtf",
    "application/epub+zip" to "epub",
    "application/zip" to "zip",
    "application/x-zip-compressed" to "zip",
    "application/gzip" to "gz",
    "application/x-gzip" to "gz",
    "application/x-tar" to "tar",
    "application/x-7z-compressed" to "7z",
    "application/x-rar-compressed" to "rar",
    "application/vnd.rar" to "rar",
    "application/json" to "json",
    "application/ld+json" to "json",
    "application/xml" to "xml",
    "application/xhtml+xml" to "xhtml",
    "application/javascript" to "js",
    "application/x-javascript" to "js",
    "application/typescript" to "ts",
    "application/yaml" to "yaml",
    "application/x-yaml" to "yaml",
    "application/toml" to "toml",
    "application/sql" to "sql",
    "application/x-sh" to "sh",
    "application/x-python-code" to "py",
    "application/csv" to "csv",
    "text/plain" to "txt",
    "text/markdown" to "md",
    "text/csv" to "csv",
    "text/html" to "html",
    "application/msword" to "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document" to "docx",
    "application/vnd.ms-excel" to "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" to "xlsx",
    "application/vnd.ms-powerpoint" to "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation" to "pptx",
    "application/vnd.oasis.opendocument.text" to "odt",
    "application/vnd.oasis.opendocument.spreadsheet" to "ods",
    "application/vnd.oasis.opendocument.presentation" to "odp",
  )

  private val EXT_TO_MIME = mapOf(
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "png" to "image/png",
    "gif" to "image/gif",
    "webp" to "image/webp",
    "heic" to "image/heic",
    "heif" to "image/heif",
    "bmp" to "image/bmp",
    "tif" to "image/tiff",
    "tiff" to "image/tiff",
    "svg" to "image/svg+xml",
    "mp4" to "video/mp4",
    "mov" to "video/quicktime",
    "m4v" to "video/mp4",
    "mkv" to "video/x-matroska",
    "webm" to "video/webm",
    "3gp" to "video/3gpp",
    "mp3" to "audio/mpeg",
    "m4a" to "audio/mp4",
    "wav" to "audio/wav",
    "aac" to "audio/aac",
    "ogg" to "audio/ogg",
    "flac" to "audio/flac",
    "opus" to "audio/opus",
    "pdf" to "application/pdf",
    "rtf" to "application/rtf",
    "epub" to "application/epub+zip",
    "zip" to "application/zip",
    "gz" to "application/gzip",
    "tar" to "application/x-tar",
    "7z" to "application/x-7z-compressed",
    "rar" to "application/vnd.rar",
    "json" to "application/json",
    "xml" to "application/xml",
    "yaml" to "application/yaml",
    "yml" to "application/yaml",
    "toml" to "application/toml",
    "sql" to "application/sql",
    "txt" to "text/plain",
    "md" to "text/markdown",
    "csv" to "text/csv",
    "html" to "text/html",
    "doc" to "application/msword",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt" to "application/vnd.ms-powerpoint",
    "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "odt" to "application/vnd.oasis.opendocument.text",
    "ods" to "application/vnd.oasis.opendocument.spreadsheet",
    "odp" to "application/vnd.oasis.opendocument.presentation",
  )

  fun isSupportedAction(action: String?): Boolean =
    action == ACTION_SEND || action == ACTION_SEND_MULTIPLE || action == ACTION_VIEW

  fun <T> collectActionUris(
    action: String?,
    dataUri: T?,
    singleStreamUri: T?,
    multipleStreamUris: List<T>?,
    clipUris: List<T>,
  ): List<T> {
    val uris = LinkedHashSet<T>()
    when (action) {
      ACTION_SEND -> if (singleStreamUri != null) uris.add(singleStreamUri)
      ACTION_SEND_MULTIPLE -> multipleStreamUris?.forEach { uris.add(it) }
      ACTION_VIEW -> if (dataUri != null) uris.add(dataUri)
    }
    clipUris.forEach { uris.add(it) }
    return uris.toList()
  }

  fun isOwnContentAuthority(
    rawAuthority: String?,
    ownPackageName: String,
    resolvedProviderPackage: String? = null,
  ): Boolean {
    val own = ownPackageName.trim()
    val authority = rawAuthority?.substringAfterLast('@')?.trim()
    if (own.isEmpty() || authority.isNullOrEmpty()) return true
    if (authority.equals(own, ignoreCase = true)) return true
    if (authority.startsWith("$own.", ignoreCase = true)) return true
    if (resolvedProviderPackage != null && resolvedProviderPackage.equals(own, ignoreCase = true)) return true
    return false
  }

  fun isInsidePrivateDirs(candidate: File, privateDirs: Collection<File>): Boolean {
    val targetPath = try {
      candidate.canonicalFile.path
    } catch (_: Exception) {
      return true
    }
    for (dir in privateDirs) {
      val dirPath = try {
        dir.canonicalFile.path
      } catch (_: Exception) {
        continue
      }
      if (targetPath == dirPath || targetPath.startsWith(dirPath + File.separator)) {
        return true
      }
    }
    return false
  }

  fun sanitizeFileName(raw: String?): String {
    if (raw.isNullOrBlank()) return UUID.randomUUID().toString()
    val afterSlash = raw.substringAfterLast('/').substringAfterLast('\\')
    val afterColon = if (afterSlash.contains(':')) afterSlash.substringAfterLast(':') else afterSlash
    val cleaned = buildString(afterColon.length) {
      for (ch in afterColon) {
        if (ch.code < 0x20 || ch.code == 0x7F) append('_') else append(ch)
      }
    }.trim()
    if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
      return UUID.randomUUID().toString()
    }
    return cleaned
  }

  fun extractExtension(fileName: String): String {
    val dot = fileName.lastIndexOf('.')
    if (dot <= 0 || dot == fileName.length - 1) return ""
    return fileName.substring(dot + 1).lowercase(Locale.ROOT)
  }

  fun sniffMagicFormat(header: ByteArray, length: Int): Pair<String, String>? {
    if (length >= 8 &&
      header[0] == 0x89.toByte() && header[1] == 0x50.toByte() &&
      header[2] == 0x4E.toByte() && header[3] == 0x47.toByte() &&
      header[4] == 0x0D.toByte() && header[5] == 0x0A.toByte() &&
      header[6] == 0x1A.toByte() && header[7] == 0x0A.toByte()
    ) {
      return "png" to "image/png"
    }
    if (length >= 3 &&
      header[0] == 0xFF.toByte() && header[1] == 0xD8.toByte() && header[2] == 0xFF.toByte()
    ) {
      return "jpg" to "image/jpeg"
    }
    if (length >= 6 &&
      header[0] == 'G'.code.toByte() && header[1] == 'I'.code.toByte() &&
      header[2] == 'F'.code.toByte() && header[3] == '8'.code.toByte() &&
      (header[4] == '7'.code.toByte() || header[4] == '9'.code.toByte()) &&
      header[5] == 'a'.code.toByte()
    ) {
      return "gif" to "image/gif"
    }
    if (length >= 12 &&
      header[0] == 'R'.code.toByte() && header[1] == 'I'.code.toByte() &&
      header[2] == 'F'.code.toByte() && header[3] == 'F'.code.toByte() &&
      header[8] == 'W'.code.toByte() && header[9] == 'E'.code.toByte() &&
      header[10] == 'B'.code.toByte() && header[11] == 'P'.code.toByte()
    ) {
      return "webp" to "image/webp"
    }
    if (length >= 2 && header[0] == 'B'.code.toByte() && header[1] == 'M'.code.toByte()) {
      return "bmp" to "image/bmp"
    }
    if (length >= 4 && (
        (header[0] == 'I'.code.toByte() && header[1] == 'I'.code.toByte() &&
          header[2] == 0x2A.toByte() && header[3] == 0x00.toByte()) ||
          (header[0] == 'M'.code.toByte() && header[1] == 'M'.code.toByte() &&
            header[2] == 0x00.toByte() && header[3] == 0x2A.toByte())
        )
    ) {
      return "tiff" to "image/tiff"
    }
    if (length >= 12 &&
      header[4] == 'f'.code.toByte() && header[5] == 't'.code.toByte() &&
      header[6] == 'y'.code.toByte() && header[7] == 'p'.code.toByte()
    ) {
      val brand = String(header, 8, 4, Charsets.US_ASCII)
      if (brand in setOf("heic", "heix", "hevc", "hevx", "mif1", "msf1")) {
        return "heic" to "image/heic"
      }
      if (brand in setOf("isom", "iso2", "mp41", "mp42", "M4V ", "qt  ")) {
        return "mp4" to "video/mp4"
      }
    }
    if (length >= 5 &&
      header[0] == '%'.code.toByte() && header[1] == 'P'.code.toByte() &&
      header[2] == 'D'.code.toByte() && header[3] == 'F'.code.toByte() &&
      header[4] == '-'.code.toByte()
    ) {
      return "pdf" to "application/pdf"
    }
    return null
  }

  private fun normalizeConcreteMime(mime: String?): String? {
    val clean = mime?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT) ?: return null
    if (clean.isEmpty() || clean == "*/*" || clean.endsWith("/*") || clean == "application/octet-stream") {
      return null
    }
    return clean
  }

  private fun classifyShareType(mimeType: String?, ext: String, magicMime: String?): String {
    val lowerMime = mimeType?.lowercase(Locale.ROOT)
    val effectiveMime = if (lowerMime != null && lowerMime != "application/octet-stream" && !lowerMime.endsWith("/*") && lowerMime != "*/*") {
      lowerMime
    } else {
      magicMime
    }
    return when {
      effectiveMime?.startsWith("image/") == true -> "image"
      effectiveMime?.startsWith("video/") == true -> "video"
      effectiveMime?.startsWith("audio/") == true -> "audio"
      ext in IMAGE_EXTS -> "image"
      ext in VIDEO_EXTS -> "video"
      ext in AUDIO_EXTS -> "audio"
      else -> "file"
    }
  }

  fun fileToFileUri(file: File): String {
    val path = file.absolutePath.replace(File.separatorChar, '/')
    val normalized = if (path.startsWith("/")) path else "/$path"
    val encoded = normalized.split('/').joinToString("/") { segment -> encodePathSegment(segment) }
    return "file://$encoded"
  }

  private fun encodePathSegment(segment: String): String {
    if (segment.isEmpty()) return ""
    val bytes = segment.toByteArray(Charsets.UTF_8)
    val sb = StringBuilder(bytes.size)
    for (b in bytes) {
      val v = b.toInt() and 0xFF
      val unreserved = (v in 'A'.code..'Z'.code) ||
        (v in 'a'.code..'z'.code) ||
        (v in '0'.code..'9'.code) ||
        v == '-'.code || v == '.'.code || v == '_'.code || v == '~'.code
      if (unreserved) {
        sb.append(v.toChar())
      } else {
        sb.append('%')
        sb.append("0123456789ABCDEF"[v ushr 4])
        sb.append("0123456789ABCDEF"[v and 0x0F])
      }
    }
    return sb.toString()
  }

  fun isStandaloneHttpUrl(value: String): Boolean {
    val trimmed = value.trim()
    if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() }) return false
    return try {
      val uri = URI(trimmed)
      val scheme = uri.scheme?.lowercase(Locale.ROOT)
      (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()
    } catch (_: Exception) {
      false
    }
  }

  fun rollbackDirs(dirs: Collection<File>) {
    for (dir in dirs) {
      try {
        dir.deleteRecursively()
      } catch (_: Exception) {
      }
    }
  }

  fun process(
    containerDir: File,
    streams: List<IncomingShareStreamSource>,
    extraText: String?,
    extraSubject: String?,
    isCancelled: () -> Boolean = { false },
    extensionForMime: (String) -> String? = { MIME_TO_EXT[it] },
    availableBytes: () -> Long = { containerDir.usableSpace },
    maxCopyBytes: Long = MAX_COPY_BYTES,
    onStreamOpened: (InputStream) -> Unit = {},
    onStreamClosed: (InputStream) -> Unit = {},
  ): IntakeResult {
    if (streams.size > MAX_ITEMS) return IntakeResult.TooMany

    val createdDirs = mutableListOf<File>()
    val payloads = mutableListOf<IncomingSharePayloadItem>()
    val streamNames = mutableSetOf<String>()
    val streamUris = mutableSetOf<String>()
    var copiedBytes = 0L

    try {
      if (streams.isNotEmpty() && !containerDir.exists() && !containerDir.mkdirs() && !containerDir.exists()) {
        return IntakeResult.Failed("container_create_failed")
      }

      val buffer = ByteArray(COPY_BUFFER_BYTES)
      for (source in streams) {
        if (isCancelled()) {
          rollbackDirs(createdDirs)
          return IntakeResult.Cancelled
        }
        if (!source.isAllowedScheme || source.isPrivateFile) {
          rollbackDirs(createdDirs)
          return IntakeResult.Failed("disallowed_uri")
        }

        val itemDir = File(containerDir, "cindy-share-${UUID.randomUUID()}")
        if (!itemDir.mkdirs()) {
          rollbackDirs(createdDirs)
          return IntakeResult.Failed("item_dir_failed")
        }
        createdDirs.add(itemDir)

        val initialName = sanitizeFileName(source.displayName)
        var targetFile = File(itemDir, initialName)
        val header = ByteArray(HEADER_SNIFF_BYTES)
        var headerLen = 0

        val stream = source.openStream()
        if (stream == null) {
          rollbackDirs(createdDirs)
          return IntakeResult.Failed("open_stream_failed")
        }
        try {
          onStreamOpened(stream)
          stream.use { input ->
            FileOutputStream(targetFile).use { output ->
              while (true) {
                if (isCancelled()) {
                  rollbackDirs(createdDirs)
                  return IntakeResult.Cancelled
                }
                val read = input.read(buffer)
                if (read <= 0) break
                if (isCancelled()) {
                  rollbackDirs(createdDirs)
                  return IntakeResult.Cancelled
                }
                if (read.toLong() > maxCopyBytes - copiedBytes ||
                  availableBytes() < MIN_FREE_BYTES + read
                ) {
                  rollbackDirs(createdDirs)
                  return IntakeResult.Failed("copy_budget_exceeded")
                }
                if (headerLen < HEADER_SNIFF_BYTES) {
                  val copyLen = minOf(read, HEADER_SNIFF_BYTES - headerLen)
                  System.arraycopy(buffer, 0, header, headerLen, copyLen)
                  headerLen += copyLen
                }
                output.write(buffer, 0, read)
                copiedBytes += read
              }
            }
          }
        } finally {
          onStreamClosed(stream)
        }

        if (isCancelled()) {
          rollbackDirs(createdDirs)
          return IntakeResult.Cancelled
        }

        val concreteMime = normalizeConcreteMime(source.mimeType)
        val magic = sniffMagicFormat(header, headerLen)
        var ext = extractExtension(initialName)
        if (ext.isEmpty()) {
          val inferredExt = concreteMime?.let { MIME_TO_EXT[it] ?: extensionForMime(it) }
            ?.lowercase(Locale.ROOT)
            ?.trimStart('.')
            ?.takeIf { it.isNotEmpty() }
            ?: magic?.first
          if (inferredExt != null) {
            val renamed = File(itemDir, "$initialName.$inferredExt")
            if (targetFile.renameTo(renamed)) {
              targetFile = renamed
              ext = inferredExt
            }
          }
        }

        val resolvedMime = concreteMime
          ?: EXT_TO_MIME[ext]
          ?: magic?.second
          ?: "application/octet-stream"
        val shareType = classifyShareType(concreteMime, ext, magic?.second)

        streamUris.add(source.uriString)
        streamNames.add(targetFile.name)
        source.displayName?.trim()?.takeIf { it.isNotEmpty() }?.let { streamNames.add(it) }

        payloads.add(
          IncomingSharePayloadItem(
            type = shareType,
            value = fileToFileUri(targetFile),
            mimeType = resolvedMime,
          ),
        )
      }

      val cleanText = extraText?.trim()?.takeIf { it.isNotEmpty() }
      val cleanSubject = extraSubject?.trim()?.takeIf { it.isNotEmpty() }

      val redundantText = streams.isNotEmpty() && cleanText != null && (
        cleanText in streamUris ||
          cleanText in streamNames ||
          cleanText.startsWith("content://") ||
          cleanText.startsWith("file://")
        )
      val effectiveText = if (redundantText) null else cleanText
      val effectiveSubject = if (
        cleanSubject != null &&
        (effectiveText == null || !effectiveText.contains(cleanSubject)) &&
        !(streams.isNotEmpty() && cleanSubject in streamNames)
      ) {
        cleanSubject
      } else {
        null
      }

      if (streams.isEmpty()) {
        if (effectiveSubject == null && effectiveText != null && isStandaloneHttpUrl(effectiveText)) {
          payloads.add(IncomingSharePayloadItem("url", effectiveText, "text/uri-list"))
        } else {
          val combined = listOfNotNull(effectiveSubject, effectiveText).joinToString("\n\n")
          if (combined.isNotEmpty()) {
            payloads.add(IncomingSharePayloadItem("text", combined, "text/plain"))
          }
        }
      } else {
        val combined = listOfNotNull(effectiveSubject, effectiveText).joinToString("\n\n")
        if (combined.isNotEmpty()) {
          payloads.add(IncomingSharePayloadItem("text", combined, "text/plain"))
        }
      }

      if (payloads.isEmpty()) {
        rollbackDirs(createdDirs)
        return IntakeResult.Empty
      }

      val array = JSONArray()
      for (item in payloads) {
        val obj = JSONObject()
          .put("type", item.type)
          .put("value", item.value)
        if (item.mimeType != null) obj.put("mimeType", item.mimeType)
        array.put(obj)
      }
      return IntakeResult.Success(array.toString(), createdDirs)
    } catch (error: Throwable) {
      rollbackDirs(createdDirs)
      return if (isCancelled()) IntakeResult.Cancelled else IntakeResult.Failed(error.javaClass.simpleName)
    }
  }
}
