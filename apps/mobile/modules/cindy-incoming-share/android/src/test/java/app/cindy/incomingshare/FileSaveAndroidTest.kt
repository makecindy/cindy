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
import java.util.Locale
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

  private class FakeMimeMap(private val extensions: Map<String, String>) {
    fun mimeForExtension(extension: String): String? = extensions[extension]

    fun extensionForMime(mimeType: String): String? =
      extensions.entries.firstOrNull { it.value == mimeType }?.key
  }

  private fun documentProviderDisplayName(
    mimeType: String,
    displayName: String,
    locale: Locale,
    mimeMap: FakeMimeMap,
  ): String {
    val lastDot = displayName.lastIndexOf('.')
    val ext = if (lastDot >= 0) displayName.substring(lastDot + 1) else null
    val mimeTypeFromExt = (if (ext != null) mimeMap.mimeForExtension(ext.lowercase(locale)) else null)
      ?: FileSaveSupport.FALLBACK_MIME
    val extFromMimeType = if (mimeType == FileSaveSupport.FALLBACK_MIME) null else mimeMap.extensionForMime(mimeType)
    return if (mimeType == mimeTypeFromExt || ext == extFromMimeType || extFromMimeType == null) {
      displayName
    } else {
      "$displayName.$extFromMimeType"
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
  fun saveRequestResolvesConcreteMimeAndTitleAndProviderKeepsOriginalName() {
    val spreadsheet = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    val mimeMap = FakeMimeMap(
      mapOf(
        "xlsx" to spreadsheet,
        "png" to "image/png",
        "avi" to "video/avi",
      ),
    )
    val report = FileSaveSupport.resolveSaveRequest(
      FileSaveSupport.FALLBACK_MIME, "report.xlsx"
    ) { mimeMap.mimeForExtension(it) }
    assertEquals("report.xlsx", report.title)
    assertEquals(spreadsheet, report.mimeType)
    assertEquals("report.xlsx", documentProviderDisplayName(report.mimeType, report.title, Locale.US, mimeMap))

    val upper = FileSaveSupport.resolveSaveRequest(null, "季度报告.XLSX") { mimeMap.mimeForExtension(it) }
    assertEquals("季度报告.XLSX", upper.title)
    assertEquals(spreadsheet, upper.mimeType)
    assertEquals(
      "季度报告.XLSX",
      documentProviderDisplayName(upper.mimeType, upper.title, Locale.forLanguageTag("tr-TR"), mimeMap),
    )

    val photo = FileSaveSupport.resolveSaveRequest("", "photo.png") { mimeMap.mimeForExtension(it) }
    assertEquals("photo.png", photo.title)
    assertEquals("image/png", photo.mimeType)

    val explicit = FileSaveSupport.resolveSaveRequest("application/pdf", "report.xlsx") {
      mimeMap.mimeForExtension(it)
    }
    assertEquals("report.xlsx", explicit.title)
    assertEquals("application/pdf", explicit.mimeType)

    val unknown = FileSaveSupport.resolveSaveRequest(
      FileSaveSupport.FALLBACK_MIME, "release.crx"
    ) { mimeMap.mimeForExtension(it) }
    assertEquals("release.crx", unknown.title)
    assertEquals(FileSaveSupport.FALLBACK_MIME, unknown.mimeType)
    assertEquals("release.crx", documentProviderDisplayName(unknown.mimeType, unknown.title, Locale.US, mimeMap))

    val dotOnly = FileSaveSupport.resolveSaveRequest(
      FileSaveSupport.FALLBACK_MIME, ".xlsx"
    ) { mimeMap.mimeForExtension(it) }
    assertEquals(FileSaveSupport.FALLBACK_MIME, dotOnly.mimeType)
    assertEquals(".xlsx", dotOnly.title)

    val noExtension = FileSaveSupport.resolveSaveRequest(
      FileSaveSupport.FALLBACK_MIME, "xlsx"
    ) { mimeMap.mimeForExtension(it) }
    assertEquals(FileSaveSupport.FALLBACK_MIME, noExtension.mimeType)
    assertEquals("xlsx", noExtension.title)
  }

  @Test
  fun saveRequestPreservesUppercaseExtensionWhenTurkishLocaleBreaksProviderMimeLookup() {
    val mimeMap = FakeMimeMap(mapOf("avi" to "video/avi"))
    val turkish = Locale.forLanguageTag("tr-TR")
    val previous = Locale.getDefault()
    try {
      Locale.setDefault(turkish)
      val localized = FileSaveSupport.resolveSaveRequest(
        FileSaveSupport.FALLBACK_MIME, "clip.AVI"
      ) { mimeMap.mimeForExtension(it) }
      assertEquals("clip.AVI", localized.title)
      assertEquals(FileSaveSupport.FALLBACK_MIME, localized.mimeType)
      assertEquals(
        "clip.AVI",
        documentProviderDisplayName(localized.mimeType, localized.title, turkish, mimeMap),
      )

      val lowercase = FileSaveSupport.resolveSaveRequest(
        FileSaveSupport.FALLBACK_MIME, "clip.avi"
      ) { mimeMap.mimeForExtension(it) }
      assertEquals("clip.avi", lowercase.title)
      assertEquals("video/avi", lowercase.mimeType)
      assertEquals(
        "clip.avi",
        documentProviderDisplayName(lowercase.mimeType, lowercase.title, turkish, mimeMap),
      )

      Locale.setDefault(Locale.US)
      val english = FileSaveSupport.resolveSaveRequest(
        FileSaveSupport.FALLBACK_MIME, "clip.AVI"
      ) { mimeMap.mimeForExtension(it) }
      assertEquals("clip.AVI", english.title)
      assertEquals("video/avi", english.mimeType)
      assertEquals(
        "clip.AVI",
        documentProviderDisplayName(english.mimeType, english.title, Locale.US, mimeMap),
      )
    } finally {
      Locale.setDefault(previous)
    }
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
  @Test
  fun cancellationAfterFirstChunkClosesStreamsAndDeletesOnlyCreatedTarget() {
    val source = File(cacheDir, "source.bin").apply { writeBytes(ByteArray(3 * 256 * 1024)) }
    val target = File(cacheDir, "created.bin")
    val unrelated = File(cacheDir, "unrelated.bin").apply { writeText("keep") }
    val provider = FakeDocumentProvider(target).apply { deleteDocumentResult = false }
    val dispatcher = ManualDispatcher()
    val scope = CoroutineScope(SupervisorJob() + dispatcher)
    var inputClosed = false
    var outputClosed = false
    var writes = 0
    var saved = 0
    var failed = 0
    var closed = 0
    FileSaveSupport.launchSave(
      scope, source,
      openOutput = {
        object : OutputStream() {
          private val delegate = target.outputStream()
          override fun write(b: Int) = delegate.write(b)
          override fun write(b: ByteArray, off: Int, len: Int) {
            delegate.write(b, off, len)
            writes += 1
            if (writes == 1) scope.cancel()
          }
          override fun close() { outputClosed = true; delegate.close() }
        }
      },
      openInput = {
        object : java.io.FilterInputStream(source.inputStream()) {
          override fun close() { inputClosed = true; super.close() }
        }
      },
      deleteTarget = {
        FileSaveSupport.deleteCreatedDocument(provider::deleteDocument, provider::resolverDelete)
      },
      onSaved = { saved += 1 },
      onFailed = { failed += 1 },
      onClosed = { closed += 1 },
    )
    dispatcher.runCurrent()
    assertEquals(1, writes)
    assertTrue(inputClosed)
    assertTrue(outputClosed)
    assertFalse(target.exists())
    assertEquals(1, provider.deleteDocumentCalls)
    assertEquals(1, provider.resolverDeleteCalls)
    assertEquals("keep", unrelated.readText())
    assertEquals(0, saved)
    assertEquals(0, failed)
    assertEquals(1, closed)
  }

}
