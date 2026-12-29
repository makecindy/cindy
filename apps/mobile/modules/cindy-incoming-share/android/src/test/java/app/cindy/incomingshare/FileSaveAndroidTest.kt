package app.cindy.incomingshare

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.nio.file.Files
import java.util.ArrayDeque
import kotlin.coroutines.CoroutineContext

class FileSaveAndroidTest {
  private lateinit var cacheDir: File
  private lateinit var shareRoot: File

  private class ManualDispatcher : CoroutineDispatcher() {
    private val queue = ArrayDeque<Runnable>()

    override fun dispatch(context: CoroutineContext, block: Runnable) {
      queue.addLast(block)
    }

    fun runCurrent() {
      while (queue.isNotEmpty()) queue.removeFirst().run()
    }
  }

  private class FakeDocumentProvider(private val target: File) {
    var deleteDocumentResult = true
    var deleteDocumentCalls = 0
    var resolverDeleteCalls = 0

    fun deleteDocument(): Boolean {
      deleteDocumentCalls += 1
      return deleteDocumentResult
    }

    fun resolverDelete(): Boolean {
      resolverDeleteCalls += 1
      return target.delete()
    }
  }

  private fun failingOutput(): OutputStream = object : OutputStream() {
    override fun write(b: Int) {
      throw IOException("disk full")
    }
  }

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
  fun infersConcreteMimeTypeFromFileNameBeforeFallingBackToOctetStream() {
    val mimeForExtension = { extension: String ->
      when (extension) {
        "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        "png" -> "image/png"
        else -> null
      }
    }
    assertEquals(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      FileSaveSupport.resolveMimeType("application/octet-stream", "report.xlsx", mimeForExtension),
    )
    assertEquals(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      FileSaveSupport.resolveMimeType(null, "季度报告.XLSX", mimeForExtension),
    )
    assertEquals(
      "image/png",
      FileSaveSupport.resolveMimeType("", "photo.png", mimeForExtension),
    )
    assertEquals(
      "application/pdf",
      FileSaveSupport.resolveMimeType("application/pdf", "report.xlsx", mimeForExtension),
    )
    assertEquals(
      FileSaveSupport.FALLBACK_MIME,
      FileSaveSupport.resolveMimeType("application/octet-stream", "release.crx", mimeForExtension),
    )
    assertEquals(
      FileSaveSupport.FALLBACK_MIME,
      FileSaveSupport.resolveMimeType("application/octet-stream", ".xlsx", mimeForExtension),
    )
    assertEquals(
      FileSaveSupport.FALLBACK_MIME,
      FileSaveSupport.resolveMimeType("application/octet-stream", "xlsx", mimeForExtension),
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

  @Test
  fun writeFailureFallsBackToResolverDeleteAndRemovesCreatedTarget() {
    val source = File(cacheDir, "source.pdf").apply { writeBytes(ByteArray(8) { it.toByte() }) }
    val target = File(cacheDir, "created.pdf").apply { writeText("partial") }
    val provider = FakeDocumentProvider(target).apply { deleteDocumentResult = false }
    val dispatcher = ManualDispatcher()
    val scope = CoroutineScope(SupervisorJob() + dispatcher)
    var failure: Exception? = null
    var saved = 0

    FileSaveSupport.launchSave(
      scope = scope,
      source = source,
      openOutput = { failingOutput() },
      openInput = { source.inputStream() },
      deleteTarget = {
        FileSaveSupport.deleteCreatedDocument(
          deleteViaDocuments = provider::deleteDocument,
          deleteViaResolver = provider::resolverDelete,
        )
      },
      onSaved = { saved += 1 },
      onFailed = { failure = it },
      onClosed = {},
    )
    dispatcher.runCurrent()

    assertNotNull(failure)
    assertEquals(0, saved)
    assertEquals(1, provider.deleteDocumentCalls)
    assertEquals(1, provider.resolverDeleteCalls)
    assertFalse(target.exists())
  }

  @Test
  fun cancellationBeforeIoDispatchStillCleansCreatedTargetAndReportsClosed() {
    val source = File(cacheDir, "source.pdf").apply { writeBytes(ByteArray(8) { it.toByte() }) }
    val target = File(cacheDir, "created.pdf").apply { writeText("") }
    val dispatcher = ManualDispatcher()
    val scope = CoroutineScope(SupervisorJob() + dispatcher)
    var closed = 0
    var saved = 0
    var failure: Exception? = null
    var opened = 0

    FileSaveSupport.launchSave(
      scope = scope,
      source = source,
      openOutput = {
        opened += 1
        target.outputStream()
      },
      openInput = { source.inputStream() },
      deleteTarget = { target.delete() },
      onSaved = { saved += 1 },
      onFailed = { failure = it },
      onClosed = { closed += 1 },
    )
    scope.cancel()
    dispatcher.runCurrent()

    assertEquals(0, opened)
    assertEquals(1, closed)
    assertEquals(0, saved)
    assertNull(failure)
    assertFalse(target.exists())
  }

  @Test
  fun successfulSaveKeepsTheCreatedTarget() {
    val payload = ByteArray(4096) { index -> (index % 251).toByte() }
    val source = File(cacheDir, "source.bin").apply { writeBytes(payload) }
    val target = File(cacheDir, "saved.bin")
    val dispatcher = ManualDispatcher()
    val scope = CoroutineScope(SupervisorJob() + dispatcher)
    var saved = 0
    var closed = 0
    var failure: Exception? = null
    var deleted = 0

    FileSaveSupport.launchSave(
      scope = scope,
      source = source,
      openOutput = { target.outputStream() },
      openInput = { source.inputStream() },
      deleteTarget = {
        deleted += 1
        target.delete()
      },
      onSaved = { saved += 1 },
      onFailed = { failure = it },
      onClosed = { closed += 1 },
    )
    dispatcher.runCurrent()

    assertEquals(1, saved)
    assertEquals(0, closed)
    assertNull(failure)
    assertEquals(0, deleted)
    assertTrue(target.exists())
    assertArrayEquals(payload, target.readBytes())
  }
}
