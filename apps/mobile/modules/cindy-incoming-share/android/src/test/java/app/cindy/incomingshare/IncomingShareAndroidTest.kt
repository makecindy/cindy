package app.cindy.incomingshare

import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.URLDecoder
import java.nio.file.Files
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class IncomingShareAndroidTest {
  private lateinit var tempRoot: File

  private class FakeSlotPreferences : SlotPreferences {
    val store = mutableMapOf<String, String>()
    var failPut = false
    var failRemove = false

    override fun getString(key: String): String? = store[key]

    override fun putString(key: String, value: String): Boolean {
      if (failPut) return false
      store[key] = value
      return true
    }

    override fun remove(key: String): Boolean {
      if (failRemove) return false
      store.remove(key)
      return true
    }
  }

  @Before
  fun setUp() {
    tempRoot = Files.createTempDirectory("cindy-android-share-test-").toFile()
  }

  @After
  fun tearDown() {
    tempRoot.deleteRecursively()
  }

  @Test
  fun slotAssignsDistinctIdsAndMatchesExactBytesOnClear() {
    val slotPrefs = FakeSlotPreferences()
    val rejectionPrefs = FakeSlotPreferences()
    val slot = IncomingShareSlot(File(tempRoot, "container"), slotPrefs, rejectionPrefs)

    val payloads = """[{"type":"text","value":"same text","mimeType":"text/plain"}]"""
    val first = slot.write(payloads)
    val firstObj = JSONObject(first)
    assertEquals(1, firstObj.getInt("version"))
    assertTrue(firstObj.getLong("createdAt") > 0L)
    assertEquals(first, slot.read(wait = false))

    val second = slot.write(payloads)
    val secondObj = JSONObject(second)
    assertNotEquals(firstObj.getString("id"), secondObj.getString("id"))

    assertFalse(slot.clear(first))
    assertEquals(second, slot.read(wait = false))
    assertTrue(slot.clear(second))
    assertNull(slot.read(wait = false))
  }

  @Test
  fun slotDiscardFencesFailedClearAndRecoversForNextShare() {
    val slotPrefs = FakeSlotPreferences()
    val rejectionPrefs = FakeSlotPreferences()
    val slot = IncomingShareSlot(File(tempRoot, "container"), slotPrefs, rejectionPrefs)

    val first = slot.write("""[{"type":"text","value":"account A secret"}]""")
    slotPrefs.failRemove = true

    var threw = false
    try {
      slot.discard(first)
    } catch (_: IOException) {
      threw = true
    }
    assertTrue("discard must throw when slot clear fails", threw)
    assertEquals(first, rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))
    assertNull(slot.read(wait = false))

    slotPrefs.failRemove = false
    assertNull(slot.read(wait = false))
    assertNull(slotPrefs.getString(IncomingShareSlot.KEY))
    assertNull(rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))

    val second = slot.write("""[{"type":"text","value":"account B share"}]""")
    assertEquals(second, slot.read(wait = false))
  }

  @Test
  fun slotRejectUnreadableFencesFirstRecoveredSnapshotWithoutTouchingSlotDir() {
    val slotPrefs = FakeSlotPreferences()
    val rejectionPrefs = FakeSlotPreferences()
    val container = File(tempRoot, "uncreated-container")
    val slot = IncomingShareSlot(container, slotPrefs, rejectionPrefs)

    val old = IncomingShareSlot.makeSnapshot("""[{"type":"text","value":"account A unobserved"}]""")
    slotPrefs.store[IncomingShareSlot.KEY] = old

    slot.rejectUnreadable()
    assertFalse("rejectUnreadable must not touch container I/O", container.exists())
    assertEquals("", rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))

    slotPrefs.failRemove = true
    assertNull(slot.read(wait = false))
    assertEquals(old, rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))

    val newer = IncomingShareSlot.makeSnapshot("""[{"type":"text","value":"account B fresh"}]""")
    slotPrefs.store[IncomingShareSlot.KEY] = newer
    slotPrefs.failRemove = false
    assertEquals(newer, slot.read(wait = false))
    assertNull(rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))
  }

  @Test
  fun slotCompleteDiscardPreservesNewerUnknownAccountFence() {
    val slotPrefs = FakeSlotPreferences()
    val rejectionPrefs = FakeSlotPreferences()
    val slot = IncomingShareSlot(File(tempRoot, "fence-container"), slotPrefs, rejectionPrefs)

    val shareA = slot.write("""[{"type":"text","value":"share A"}]""")
    slotPrefs.failRemove = true
    var threw = false
    try {
      slot.discard(shareA)
    } catch (_: IOException) {
      threw = true
    }
    assertTrue("discard must throw when slot clear fails", threw)
    assertEquals(shareA, rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))

    slotPrefs.failRemove = false
    val shareB = slot.write("""[{"type":"text","value":"share B"}]""")
    slot.rejectUnreadable()
    assertEquals("", rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))

    assertFalse(slot.completeDiscard(shareA, wait = true))
    assertEquals("", rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))
    assertEquals(shareB, slotPrefs.getString(IncomingShareSlot.KEY))

    assertNull(slot.read(wait = false))
    assertNull(slotPrefs.getString(IncomingShareSlot.KEY))
    assertNull(rejectionPrefs.getString(IncomingShareSlot.REJECTED_KEY))
  }

  @Test
  fun slotCoordinatesSameProcessThreadsWithoutOverlappingFileLockException() {
    val slotPrefs = FakeSlotPreferences()
    val rejectionPrefs = FakeSlotPreferences()
    val slot = IncomingShareSlot(File(tempRoot, "lock-test"), slotPrefs, rejectionPrefs)
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val waitingReadResult = AtomicReference<String?>()
    val waitingReadError = AtomicReference<Throwable?>()

    val blockingPrefs = object : SlotPreferences {
      override fun getString(key: String): String? {
        entered.countDown()
        release.await(5, TimeUnit.SECONDS)
        return slotPrefs.getString(key)
      }
      override fun putString(key: String, value: String): Boolean = slotPrefs.putString(key, value)
      override fun remove(key: String): Boolean = slotPrefs.remove(key)
    }
    val snapshot = slot.write("""[{"type":"text","value":"locked"}]""")
    val holderSlot = IncomingShareSlot(File(tempRoot, "lock-test"), blockingPrefs, rejectionPrefs)

    val holderThread = Thread { holderSlot.read(wait = true) }
    holderThread.start()
    assertTrue(entered.await(5, TimeUnit.SECONDS))

    var busyError: Throwable? = null
    try {
      slot.read(wait = false)
    } catch (error: Throwable) {
      busyError = error
    }
    assertTrue("Expected IOException when busy, got $busyError", busyError is IOException)

    val waiterThread = Thread {
      try {
        waitingReadResult.set(slot.read(wait = true))
      } catch (error: Throwable) {
        waitingReadError.set(error)
      }
    }
    waiterThread.start()
    release.countDown()
    holderThread.join(5000)
    waiterThread.join(5000)

    assertNull("Blocking read should not throw", waitingReadError.get())
    assertEquals(snapshot, waitingReadResult.get())
  }

  @Test
  fun intakeKeepsFileStreamEvenWhenIntentMimeIsTextPlainAndPreservesCaption() {
    val container = File(tempRoot, "intake-text-file")
    val bytes = "hello markdown".toByteArray(Charsets.UTF_8)
    val result = IncomingShareIntake.process(
      containerDir = container,
      streams = listOf(
        IncomingShareStreamSource(
          uriString = "content://com.example.files/notes.md",
          displayName = "notes.md",
          mimeType = "text/plain",
          isAllowedScheme = true,
          isPrivateFile = false,
          openStream = { ByteArrayInputStream(bytes) },
        ),
      ),
      extraText = "Please review this note",
      extraSubject = null,
    )

    assertTrue(result is IntakeResult.Success)
    val payloads = JSONArray((result as IntakeResult.Success).payloadsJson)
    assertEquals(2, payloads.length())
    val fileItem = payloads.getJSONObject(0)
    assertEquals("file", fileItem.getString("type"))
    assertTrue(fileItem.getString("value").startsWith("file:///"))
    assertTrue(fileItem.getString("value").endsWith("/notes.md"))
    val copiedFile = File(result.createdDirs.single(), "notes.md")
    assertEquals("hello markdown", copiedFile.readText(Charsets.UTF_8))

    val captionItem = payloads.getJSONObject(1)
    assertEquals("text", captionItem.getString("type"))
    assertEquals("Please review this note", captionItem.getString("value"))
  }

  @Test
  fun intakeIsolatesSameNameFilesAndSanitizesTraversalNames() {
    val container = File(tempRoot, "intake-names")
    val result = IncomingShareIntake.process(
      containerDir = container,
      streams = listOf(
        IncomingShareStreamSource(
          uriString = "content://a/1",
          displayName = "../../etc/report.pdf",
          mimeType = "application/pdf",
          isAllowedScheme = true,
          isPrivateFile = false,
          openStream = { ByteArrayInputStream("%PDF-1".toByteArray()) },
        ),
        IncomingShareStreamSource(
          uriString = "content://a/2",
          displayName = "primary:Documents/report.pdf",
          mimeType = "application/pdf",
          isAllowedScheme = true,
          isPrivateFile = false,
          openStream = { ByteArrayInputStream("%PDF-2".toByteArray()) },
        ),
      ),
      extraText = "report.pdf",
      extraSubject = null,
    )

    assertTrue(result is IntakeResult.Success)
    val success = result as IntakeResult.Success
    assertEquals(2, success.createdDirs.size)
    assertNotEquals(success.createdDirs[0].name, success.createdDirs[1].name)
    assertEquals("%PDF-1", File(success.createdDirs[0], "report.pdf").readText())
    assertEquals("%PDF-2", File(success.createdDirs[1], "report.pdf").readText())

    val payloads = JSONArray(success.payloadsJson)
    assertEquals(2, payloads.length())
  }

  @Test
  fun intakeInfersExtensionAndImageTypeFromMagicBytesWhenMimeIsGeneric() {
    val container = File(tempRoot, "intake-magic")
    val pngHeader = byteArrayOf(
      0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
      0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    )
    val result = IncomingShareIntake.process(
      containerDir = container,
      streams = listOf(
        IncomingShareStreamSource(
          uriString = "content://wechat/blob42",
          displayName = "photo_without_ext",
          mimeType = "application/octet-stream",
          isAllowedScheme = true,
          isPrivateFile = false,
          openStream = { ByteArrayInputStream(pngHeader) },
        ),
      ),
      extraText = null,
      extraSubject = null,
    )

    assertTrue(result is IntakeResult.Success)
    val payloads = JSONArray((result as IntakeResult.Success).payloadsJson)
    assertEquals(1, payloads.length())
    val item = payloads.getJSONObject(0)
    assertEquals("image", item.getString("type"))
    assertEquals("image/png", item.getString("mimeType"))
    assertTrue(item.getString("value").endsWith("/photo_without_ext.png"))
  }

  @Test
  fun intakeRejectsPrivateFilesAndRollsBackEarlierCopiedItems() {
    val privateDir = File(tempRoot, "private-app-data").apply { mkdirs() }
    val secretFile = File(privateDir, "databases/tokens.db").apply {
      parentFile!!.mkdirs()
      writeText("secret")
    }
    val traversalFile = File(tempRoot, "public/../private-app-data/databases/tokens.db")
    assertTrue(IncomingShareIntake.isInsidePrivateDirs(secretFile, listOf(privateDir)))
    assertTrue(IncomingShareIntake.isInsidePrivateDirs(traversalFile, listOf(privateDir)))
    assertFalse(IncomingShareIntake.isInsidePrivateDirs(File(tempRoot, "sdcard/ok.pdf"), listOf(privateDir)))

    val container = File(tempRoot, "intake-rollback")
    val result = IncomingShareIntake.process(
      containerDir = container,
      streams = listOf(
        IncomingShareStreamSource(
          uriString = "content://ok/first.pdf",
          displayName = "first.pdf",
          mimeType = "application/pdf",
          isAllowedScheme = true,
          isPrivateFile = false,
          openStream = { ByteArrayInputStream("%PDF-ok".toByteArray()) },
        ),
        IncomingShareStreamSource(
          uriString = "file://${secretFile.absolutePath}",
          displayName = "tokens.db",
          mimeType = "application/octet-stream",
          isAllowedScheme = true,
          isPrivateFile = true,
          openStream = { secretFile.inputStream() },
        ),
      ),
      extraText = null,
      extraSubject = null,
    )

    assertTrue(result is IntakeResult.Failed)
    assertEquals(0, container.listFiles()?.size ?: 0)
  }

  @Test
  fun intakeCancelsMidStreamAndRollsBack() {
    val container = File(tempRoot, "intake-cancel")
    val cancelled = AtomicBoolean(false)
    val cancellingStream = object : InputStream() {
      var calls = 0
      override fun read(): Int = 0
      override fun read(b: ByteArray, off: Int, len: Int): Int {
        calls += 1
        if (calls == 1) {
          b[off] = 65
          cancelled.set(true)
          return 1
        }
        return -1
      }
    }

    val result = IncomingShareIntake.process(
      containerDir = container,
      streams = listOf(
        IncomingShareStreamSource(
          uriString = "content://ok/large.bin",
          displayName = "large.bin",
          mimeType = "application/octet-stream",
          isAllowedScheme = true,
          isPrivateFile = false,
          openStream = { cancellingStream },
        ),
      ),
      extraText = null,
      extraSubject = null,
      isCancelled = { cancelled.get() },
    )

    assertEquals(IntakeResult.Cancelled, result)
    assertEquals(0, container.listFiles()?.size ?: 0)
  }

  @Test
  fun intakeStopsBeforeCopyBudgetOrFreeSpaceReserveIsExhausted() {
    val container = File(tempRoot, "intake-byte-budget")
    val source = IncomingShareStreamSource(
      uriString = "content://outside/unbounded",
      displayName = "unbounded.bin",
      mimeType = "application/octet-stream",
      isAllowedScheme = true,
      isPrivateFile = false,
      openStream = { ByteArrayInputStream(ByteArray(5)) },
    )
    val budgetResult = IncomingShareIntake.process(
      container, listOf(source, source), null, null,
      maxCopyBytes = 8,
    )
    assertTrue(budgetResult is IntakeResult.Failed)
    assertEquals(0, container.listFiles()?.size ?: 0)

    val spaceResult = IncomingShareIntake.process(
      container, listOf(source), null, null,
      availableBytes = { IncomingShareIntake.MIN_FREE_BYTES + 4 },
    )
    assertTrue(spaceResult is IntakeResult.Failed)
    assertEquals(0, container.listFiles()?.size ?: 0)
  }

  @Test
  fun cancellationClosesBlockedProviderReadAndRollsBack() {
    val container = File(tempRoot, "intake-blocked-provider")
    val cancellation = IncomingShareCancellation()
    val reading = CountDownLatch(1)
    val released = CountDownLatch(1)
    val result = AtomicReference<IntakeResult?>()
    val source = IncomingShareStreamSource(
      uriString = "content://cloud/blocked",
      displayName = "blocked.bin",
      mimeType = "application/octet-stream",
      isAllowedScheme = true,
      isPrivateFile = false,
      openStream = {
        object : InputStream() {
          override fun read(): Int = throw IOException("use buffered read")
          override fun read(b: ByteArray, off: Int, len: Int): Int {
            reading.countDown()
            released.await()
            throw IOException("provider closed")
          }
          override fun close() { released.countDown() }
        }
      },
    )
    val worker = Thread {
      result.set(IncomingShareIntake.process(
        container, listOf(source), null, null,
        isCancelled = { cancellation.isCancelled() },
        onStreamOpened = { cancellation.track(it) },
        onStreamClosed = { cancellation.clear(it) },
      ))
    }
    worker.start()
    try {
      assertTrue("provider read did not start", reading.await(2, TimeUnit.SECONDS))
      cancellation.cancel()
      worker.join(2000)
      assertFalse("cancelled share still blocks its worker", worker.isAlive)
      assertEquals(IntakeResult.Cancelled, result.get())
      assertEquals(0, container.listFiles()?.size ?: 0)
    } finally {
      released.countDown()
      worker.join(2000)
    }
  }

  @Test
  fun intakeEnforcesTwentyItemLimitAndHandlesUrlAndSubjectWithoutFetching() {
    val container = File(tempRoot, "intake-limits")
    val tooManyStreams = (1..21).map { idx ->
      IncomingShareStreamSource(
        uriString = "content://item/$idx",
        displayName = "file-$idx.txt",
        mimeType = "text/plain",
        isAllowedScheme = true,
        isPrivateFile = false,
        openStream = { ByteArrayInputStream("x".toByteArray()) },
      )
    }
    assertEquals(
      IntakeResult.TooMany,
      IncomingShareIntake.process(container, tooManyStreams, null, null),
    )
    assertFalse(container.exists())

    val urlOnly = IncomingShareIntake.process(container, emptyList(), "https://example.invalid/article?id=1", null)
    assertTrue(urlOnly is IntakeResult.Success)
    val urlPayloads = JSONArray((urlOnly as IntakeResult.Success).payloadsJson)
    assertEquals("url", urlPayloads.getJSONObject(0).getString("type"))
    assertEquals("text/uri-list", urlPayloads.getJSONObject(0).getString("mimeType"))
    assertEquals("https://example.invalid/article?id=1", urlPayloads.getJSONObject(0).getString("value"))

    val titled = IncomingShareIntake.process(container, emptyList(), "https://example.invalid/article", "Article Title")
    assertTrue(titled is IntakeResult.Success)
    val titledPayloads = JSONArray((titled as IntakeResult.Success).payloadsJson)
    assertEquals("text", titledPayloads.getJSONObject(0).getString("type"))
    assertEquals("Article Title\n\nhttps://example.invalid/article", titledPayloads.getJSONObject(0).getString("value"))
  }

  @Test
  fun fileUriEncodingPreservesUnicodeSpacesAndPercentSigns() {
    val file = File(tempRoot, "讨论稿 100% %20.pdf")
    val uri = IncomingShareIntake.fileToFileUri(file)
    assertTrue(uri.startsWith("file:///"))
    assertFalse(uri.contains(" "))
    val decoded = URLDecoder.decode(uri.removePrefix("file://"), "UTF-8")
    assertEquals(file.absolutePath, decoded)
  }

  @Test
  fun stringsResolveChineseScriptsPortugueseAndFallbackToEnglish() {
    val sampleJson = """
      {
        "en": {"failedTitle": "Couldn't receive", "tooManyTitle": "Too many"},
        "zh-Hans": {"failedTitle": "未能接收分享"},
        "zh-Hant": {"failedTitle": "無法接收分享"},
        "pt-BR": {"failedTitle": "BR"},
        "pt-PT": {"failedTitle": "PT"},
        "ja": {"failedTitle": "JA"}
      }
    """.trimIndent()
    val tables = IncomingShareStrings.parseStringsJson(sampleJson)
    assertEquals("未能接收分享", IncomingShareStrings.get(tables, Locale.SIMPLIFIED_CHINESE, "failedTitle"))
    assertEquals("無法接收分享", IncomingShareStrings.get(tables, Locale.TRADITIONAL_CHINESE, "failedTitle"))
    assertEquals("無法接收分享", IncomingShareStrings.get(tables, Locale.forLanguageTag("zh-HK"), "failedTitle"))
    assertEquals("BR", IncomingShareStrings.get(tables, Locale.forLanguageTag("pt-BR"), "failedTitle"))
    assertEquals("PT", IncomingShareStrings.get(tables, Locale.forLanguageTag("pt-PT"), "failedTitle"))
    assertEquals("JA", IncomingShareStrings.get(tables, Locale.JAPANESE, "failedTitle"))
    assertEquals("Couldn't receive", IncomingShareStrings.get(tables, Locale.forLanguageTag("sv-SE"), "failedTitle"))
    assertNotNull(IncomingShareStrings.get(tables, Locale.SIMPLIFIED_CHINESE, "tooManyTitle"))
    assertEquals("Too many", IncomingShareStrings.get(tables, Locale.SIMPLIFIED_CHINESE, "tooManyTitle"))

    assertEquals("incoming-share/incoming-share-strings.json", IncomingShareStrings.ASSET_PATH)
    val repoStrings = File("../../../plugins/incoming-share-strings.json")
    if (repoStrings.isFile) {
      val parsed = IncomingShareStrings.parseStringsJson(repoStrings.readText(Charsets.UTF_8))
      assertEquals("未能接收分享", IncomingShareStrings.get(parsed, Locale.SIMPLIFIED_CHINESE, "failedTitle"))
      assertEquals("Too many items", IncomingShareStrings.get(parsed, Locale.US, "tooManyTitle"))
    }
  }

  @Test
  fun clearWithBoundedRetryAbsorbsBriefLockContention() {
    val container = File(tempRoot, "retry-slot")
    val acquired = java.util.concurrent.CountDownLatch(1)
    val basePrefs = FakeSlotPreferences()
    var holdNextRead = false
    val slotPrefs = object : SlotPreferences by basePrefs {
      override fun getString(key: String): String? {
        if (holdNextRead) {
          holdNextRead = false
          acquired.countDown()
          Thread.sleep(30)
        }
        return basePrefs.getString(key)
      }
    }
    val rejectionPrefs = FakeSlotPreferences()
    val slot = IncomingShareSlot(container, slotPrefs, rejectionPrefs)
    val snapshot = slot.write("""[{"type":"text","value":"brief contention"}]""")

    holdNextRead = true
    val reader = Thread { slot.read(wait = true) }
    reader.start()
    assertTrue(acquired.await(2, java.util.concurrent.TimeUnit.SECONDS))
    assertTrue(slot.clear(snapshot, wait = false, retryTimeoutMs = 300L))
    reader.join(2_000)
    assertNull(slot.read(wait = true))
  }

  @Test
  fun actionSupportAndUriCollectionCoverViewAndShareIntentsWithoutDuplicates() {
    assertTrue(IncomingShareIntake.isSupportedAction(IncomingShareIntake.ACTION_SEND))
    assertTrue(IncomingShareIntake.isSupportedAction(IncomingShareIntake.ACTION_SEND_MULTIPLE))
    assertTrue(IncomingShareIntake.isSupportedAction(IncomingShareIntake.ACTION_VIEW))
    assertFalse(IncomingShareIntake.isSupportedAction("android.intent.action.MAIN"))
    assertFalse(IncomingShareIntake.isSupportedAction(null))

    assertEquals(
      listOf("content://files/report.pdf", "content://files/appendix.md"),
      IncomingShareIntake.collectActionUris(
        action = IncomingShareIntake.ACTION_VIEW,
        dataUri = "content://files/report.pdf",
        singleStreamUri = "content://ignored/stream.pdf",
        multipleStreamUris = null,
        clipUris = listOf("content://files/report.pdf", "content://files/appendix.md"),
      ),
    )

    assertEquals(
      listOf("content://files/a.png"),
      IncomingShareIntake.collectActionUris(
        action = IncomingShareIntake.ACTION_SEND,
        dataUri = "content://ignored/data.png",
        singleStreamUri = "content://files/a.png",
        multipleStreamUris = null,
        clipUris = listOf("content://files/a.png"),
      ),
    )

    assertEquals(
      listOf("content://files/1.txt", "content://files/2.txt"),
      IncomingShareIntake.collectActionUris(
        action = IncomingShareIntake.ACTION_SEND_MULTIPLE,
        dataUri = null,
        singleStreamUri = null,
        multipleStreamUris = listOf("content://files/1.txt", "content://files/2.txt"),
        clipUris = emptyList(),
      ),
    )
  }

  @Test
  fun intakeRejectsDisallowedHttpSchemeFromExplicitViewIntent() {
    val container = File(tempRoot, "intake-view-http")
    val result = IncomingShareIntake.process(
      containerDir = container,
      streams = listOf(
        IncomingShareStreamSource(
          uriString = "https://example.invalid/document.pdf",
          displayName = "document.pdf",
          mimeType = "application/pdf",
          isAllowedScheme = false,
          isPrivateFile = false,
          openStream = { ByteArrayInputStream("%PDF-1".toByteArray()) },
        ),
      ),
      extraText = null,
      extraSubject = null,
    )
    assertTrue(result is IntakeResult.Failed)
    assertEquals(0, container.listFiles()?.size ?: 0)
  }

  @Test
  fun contentAuthorityGuardBlocksOwnPackageProvidersAndAllowsExternalProviders() {
    val ownPkg = "com.xd.cindycn"
    assertTrue(IncomingShareIntake.isOwnContentAuthority(ownPkg, ownPkg))
    assertTrue(IncomingShareIntake.isOwnContentAuthority("$ownPkg.FileSystemFileProvider", ownPkg))
    assertTrue(IncomingShareIntake.isOwnContentAuthority("0@$ownPkg.SharingFileProvider", ownPkg))
    assertTrue(IncomingShareIntake.isOwnContentAuthority("com.example.alias", ownPkg, ownPkg))
    assertTrue(IncomingShareIntake.isOwnContentAuthority("", ownPkg))
    assertTrue(IncomingShareIntake.isOwnContentAuthority(null, ownPkg))
    assertTrue(IncomingShareIntake.isOwnContentAuthority("com.external.files", ""))
    assertFalse(IncomingShareIntake.isOwnContentAuthority("com.tencent.mm.external.fileprovider", ownPkg, "com.tencent.mm"))
    assertFalse(IncomingShareIntake.isOwnContentAuthority("0@com.android.providers.downloads.documents", ownPkg, "com.android.providers.downloads"))
  }
}
