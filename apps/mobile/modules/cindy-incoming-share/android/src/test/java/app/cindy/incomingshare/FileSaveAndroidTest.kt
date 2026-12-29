package app.cindy.incomingshare

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files

class FileSaveAndroidTest {
  private lateinit var cacheDir: File
  private lateinit var shareRoot: File

  @Before
  fun setUp() {
    cacheDir = Files.createTempDirectory("cindy-save-test-").toFile()
    shareRoot = File(cacheDir, "remote-media-share")
  }

  @Test
  fun normalizesMimeTypesAndFallsBackToOctetStream() {
    assertEquals("application/pdf", FileSaveSupport.normalizeMimeType("application/pdf"))
    assertEquals("text/plain", FileSaveSupport.normalizeMimeType(" Text/Plain; charset=utf-8 "))
    assertEquals(
      FileSaveSupport.FALLBACK_MIME,
      FileSaveSupport.normalizeMimeType(null),
    )
    assertEquals(
      FileSaveSupport.FALLBACK_MIME,
      FileSaveSupport.normalizeMimeType(""),
    )
    assertEquals(
      FileSaveSupport.FALLBACK_MIME,
      FileSaveSupport.normalizeMimeType("*/*"),
    )
    assertEquals(
      FileSaveSupport.FALLBACK_MIME,
      FileSaveSupport.normalizeMimeType("not a mime"),
    )
  }

  @Test
  fun sanitizesDocumentTitlesWithoutLosingTheVisibleName() {
    assertEquals("release.crx", FileSaveSupport.normalizeFileName("release.crx"))
    assertEquals("季度报告.pdf", FileSaveSupport.normalizeFileName("季度报告.pdf"))
    assertEquals("a_b_c.txt", FileSaveSupport.normalizeFileName("a/b\\c.txt"))
    assertEquals("file", FileSaveSupport.normalizeFileName(".."))
    assertEquals("file", FileSaveSupport.normalizeFileName(null))
  }

  @Test
  fun onlyAcceptsSourcesInsideTheShareCache() {
    val accepted = File(File(shareRoot, "save-1-abc"), "report.pdf")
    accepted.parentFile.mkdirs()
    accepted.writeBytes(byteArrayOf(1, 2, 3))
    assertEquals(accepted.canonicalFile, FileSaveSupport.resolveSourceFile(shareRoot, accepted.path))

    val outside = File(cacheDir, "outside.pdf")
    outside.writeBytes(byteArrayOf(1))
    assertThrows(IllegalArgumentException::class.java) {
      FileSaveSupport.resolveSourceFile(shareRoot, outside.path)
    }
    assertThrows(IllegalArgumentException::class.java) {
      FileSaveSupport.resolveSourceFile(shareRoot, File(shareRoot, "top-level.pdf").path)
    }
    assertThrows(IllegalArgumentException::class.java) {
      FileSaveSupport.resolveSourceFile(shareRoot, File(shareRoot, "save-1-abc/../escape.pdf").path)
    }
  }

  @Test
  fun streamsTheOriginalBytesIntoTheSelectedDestination() {
    val payload = ByteArray(700_000) { index -> (index % 251).toByte() }
    val output = ByteArrayOutputStream()
    val copied = FileSaveSupport.copy(ByteArrayInputStream(payload), output)
    assertEquals(payload.size.toLong(), copied)
    assertArrayEquals(payload, output.toByteArray())
  }
}
