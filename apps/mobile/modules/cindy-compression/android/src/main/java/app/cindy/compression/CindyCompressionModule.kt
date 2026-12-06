package app.cindy.compression

import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.GZIPInputStream

class CindyCompressionModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyCompression")

    AsyncFunction("gunzipBase64") { base64: String, maxChars: Int ->
      gunzipBase64(base64, maxChars)
    }.runOnQueue(Queues.DEFAULT)
  }

  private fun gunzipBase64(base64: String, maxChars: Int): String {
    if (maxChars < 0) {
      throw CodedException(LIMIT_EXCEEDED_CODE, "decompressed text exceeds limit", null)
    }
    val compressed = try {
      Base64.decode(base64, Base64.DEFAULT)
    } catch (_: IllegalArgumentException) {
      throw CodedException("INVALID_BASE64", "invalid base64 payload", null)
    }
    if (compressed.isEmpty()) {
      throw CodedException("GZIP_DECODE_FAILED", "gzip decode failed", null)
    }

    // Any valid or invalid UTF-8 stream uses at most 3 bytes per UTF-16 code unit.
    val maxUtf8Bytes = minOf(maxChars, Int.MAX_VALUE / 3) * 3
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(CHUNK_SIZE)
    var totalBytes = 0

    try {
      GZIPInputStream(ByteArrayInputStream(compressed), CHUNK_SIZE).use { gzip ->
        while (true) {
          val read = gzip.read(buffer)
          if (read < 0) break
          if (read == 0) continue
          if (read > maxUtf8Bytes - totalBytes) {
            throw CodedException(LIMIT_EXCEEDED_CODE, "decompressed text exceeds limit", null)
          }
          output.write(buffer, 0, read)
          totalBytes += read
        }
      }
    } catch (error: CodedException) {
      throw error
    } catch (_: Throwable) {
      throw CodedException("GZIP_DECODE_FAILED", "gzip decode failed", null)
    }

    val text = String(output.toByteArray(), Charsets.UTF_8)
    if (text.length > maxChars) {
      throw CodedException(LIMIT_EXCEEDED_CODE, "decompressed text exceeds limit", null)
    }
    return text
  }

  private companion object {
    const val CHUNK_SIZE = 32 * 1024
    const val LIMIT_EXCEEDED_CODE = "DECOMPRESSED_LIMIT_EXCEEDED"
  }
}
