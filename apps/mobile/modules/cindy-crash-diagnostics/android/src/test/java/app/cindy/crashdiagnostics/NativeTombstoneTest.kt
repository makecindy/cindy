package app.cindy.crashdiagnostics

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.zip.GZIPOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeTombstoneTest {
  private fun varint(n: Long): ByteArray {
    val bytes = ByteArrayOutputStream()
    var value = n
    while (value and -128L != 0L) {
      bytes.write(value.toInt() or 128)
      value = value ushr 7
    }
    bytes.write(value.toInt())
    return bytes.toByteArray()
  }

  private fun number(field: Int, value: Long) = varint(field * 8L) + varint(value)
  private fun message(field: Int, value: ByteArray) =
    varint(field * 8L + 2) + varint(value.size.toLong()) + value
  private fun text(field: Int, value: String) = message(field, value.toByteArray())
  private fun frame(pc: Long, file: String, id: String) = message(4,
    number(1, pc) + number(2, 0xdeadbeef) + number(3, 0xbeef) + text(4, "private") +
      text(6, file) + text(8, id))
  private fun thread(tid: Long, frames: ByteArray) = message(16,
    number(1, tid) + message(2, number(1, tid) + text(2, "private") + frames + text(5, "memory")))
  private val header = number(5, 42) + number(6, 71) + message(10, number(1, 11) + number(3, -6)) +
    text(14, "private") + thread(42, frame(16, "libart.so", "11223344"))
  private val data = header + thread(71,
    frame(256, "/data/private/base.apk!lib/arm64-v8a/libhermes.so", "AABBCCDD") +
      frame(257, "/private/user.so", "1234abcd") + frame(258, "libc.so", "private"))
  private val expected = """
    native-fault: tid=71 signal=11 code=-6
    #0 pc 100 libhermes.so (BuildId: aabbccdd)
    #1 pc 101 unknown (BuildId: 1234abcd)
    #2 pc 102 libc.so (BuildId: -)
  """.trimIndent()

  private fun parse(bytes: ByteArray, pid: Int, expectedSignal: Int?) =
    NativeTombstone.read(pid, expectedSignal) { bytes.inputStream() }.takeIf { it.startsWith("native-fault: ") }

  @Test
  fun onlyKeepsOrderedRelativeFramesFromTheFaultingThread() {
    assertEquals(expected, parse(data, 42, null))
    for (reason in listOf(2, 5)) {
      assertTrue(NativeTombstone.shouldRead(reason, 11))
      assertEquals(expected, NativeTombstone.read(42, 11.takeIf { reason == 2 }) { data.inputStream() })
    }
    assertEquals(expected, parse(data + byteArrayOf(-1), 42, 11))
    assertEquals(25, parse(header + thread(71, (1..50).fold(byteArrayOf()) { bytes, i ->
      bytes + frame(i.toLong(), "libc.so", "")
    }), 42, 11)!!.lines().size)
  }

  @Test
  fun doesNotAttributeAnrStaleProcessOrUnrelatedSignalToSegv() {
    assertTrue(NativeTombstone.shouldRead(5, 0))
    assertTrue(NativeTombstone.shouldRead(2, 11))
    assertFalse(NativeTombstone.shouldRead(2, 9))
    assertFalse(NativeTombstone.shouldRead(3, 11))
    assertNull(parse(data, 41, 11))
    assertNull(parse(data, 42, 9))
    assertNull(parse(header, 42, 11))
    assertEquals("native-trace: mismatch", NativeTombstone.read(42, 9) { data.inputStream() })
    assertEquals("native-trace: invalid_text", NativeTombstone.read(42, 11) { "ANR libhermes.so".byteInputStream() })
  }

  @Test
  fun boundedReaderRejectsTruncatedEntriesInvalidLengthsAndVarints() {
    for (end in data.indices) assertNull(parse(data.copyOf(end), 42, 11))
    for (bad in listOf(varint(-1), varint(Long.MAX_VALUE), ByteArray(16) { -128 }, byteArrayOf(127))) {
      assertNull(parse(header + varint(130) + bad, 42, 11))
    }
  }

  @Test
  fun streamsPastLargeUnrelatedThreadsAndStopsAfterTheMatchedEntry() {
    val before = thread(88, message(5, ByteArray(512 * 1024)))
    val input = object : ByteArrayInputStream(header + before + data.copyOfRange(header.size, data.size) + ByteArray(100_000)) {
      override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
        assertTrue(length <= 8192)
        return super.read(bytes, offset, minOf(length, 117))
      }
    }
    assertEquals(expected, NativeTombstone.read(42, 11) { input })
    assertTrue(input.available() > 90_000)
    val reordered = data.copyOfRange(header.size, data.size) + before + header
    assertEquals(expected, NativeTombstone.read(42, 11) { reordered.inputStream() })
  }

  @Test
  fun rechecksProcessThreadAndSignalBeforeUsingReopenedFrames() {
    val entry = data.copyOfRange(header.size, data.size)
    fun replay(second: ByteArray?): String {
      var opens = 0
      return NativeTombstone.read(42, 11) {
        if (opens++ == 0) (entry + header).inputStream() else second?.inputStream()
      }
    }
    fun second(pid: Long = 42, tid: Long = 71, signal: Long = 11, code: Long = -6) =
      entry + number(5, pid) + number(6, tid) + message(10, number(1, signal) + number(3, code))
    assertEquals(expected, replay(second()))
    assertEquals("native-trace: mismatch", replay(second(pid = 43)))
    assertEquals("native-trace: mismatch", replay(second(tid = 72)))
    assertEquals("native-trace: mismatch", replay(second(signal = 6)))
    assertEquals("native-trace: mismatch", replay(second(code = 1)))
    assertEquals("native-trace: failed", replay(null))
    assertEquals("native-trace: invalid_pid", replay(entry))
  }

  @Test
  fun retainsKnownLibrariesInFallbackWithoutExposingPathsOrPrivateSuffixes() {
    val bytes = "\u0000/data/private/libappmodules.so /data/private/libexpo-modules-core.so libGLESv3.so libmonochrome_64.so libmonochrome_private.so".toByteArray()
    assertEquals(
      "native-trace: invalid_wire\nnative-tombstone-libs: libappmodules.so, libexpo-modules-core.so\nnative-tombstone-system: libGLESv3.so, libmonochrome_64.so",
      NativeTombstone.read(42, null) { bytes.inputStream() },
    )
  }

  @Test
  fun distinguishesMissingFailedTruncatedAndInvalidStreamsWithoutReturningRawContent() {
    assertEquals("native-trace: missing", NativeTombstone.read(42, 11) { null })
    assertEquals("native-trace: missing", NativeTombstone.read(42, 11) { byteArrayOf().inputStream() })
    assertEquals("native-trace: failed", NativeTombstone.read(42, 11) { throw IOException("private") })
    assertEquals("native-trace: truncated", NativeTombstone.read(42, 11) { data.copyOf(data.size - 1).inputStream() })
    assertEquals("native-trace: invalid_wire", NativeTombstone.read(42, 11) { byteArrayOf(0).inputStream() })
    assertEquals("native-trace: no_frames", NativeTombstone.read(42, 11) { header.inputStream() })
    val fallback = NativeTombstone.read(42, null) { byteArrayOf(0).plus("libhermes.so".toByteArray()).inputStream() }
    assertEquals("native-trace: invalid_wire\nnative-tombstone-libs: libhermes.so", fallback)
  }

  private fun gzip(bytes: ByteArray): ByteArray {
    val out = ByteArrayOutputStream()
    GZIPOutputStream(out).use { it.write(bytes) }
    return out.toByteArray()
  }

  @Test
  fun parsesGzipWrappedTombstonesIncludingReplayAndRejectsCorruptOrOversizedGzip() {
    val gz = gzip(data)
    assertEquals(expected, NativeTombstone.read(42, 11) { gz.inputStream() })
    assertEquals(expected, NativeTombstone.read(42, null) {
      object : ByteArrayInputStream(gz) {
        override fun read(b: ByteArray, off: Int, len: Int): Int = super.read(b, off, minOf(len, 1))
      }
    })
    val reorderedGz = gzip(data.copyOfRange(header.size, data.size) + header)
    assertEquals(expected, NativeTombstone.read(42, 11) { reorderedGz.inputStream() })

    val truncatedProtoGz = gzip(data.copyOf(data.size - 1))
    assertEquals("native-trace: truncated", NativeTombstone.read(42, 11) { truncatedProtoGz.inputStream() })

    val corruptGz = byteArrayOf(0x1f, 0x8b.toByte(), 0x08, 0x00, 0x01, 0x02, 0x03)
    assertEquals("native-trace: invalid_gzip", NativeTombstone.read(42, 11) { corruptGz.inputStream() })
    assertEquals("native-trace: invalid_gzip", NativeTombstone.read(42, null) { corruptGz.inputStream() })
    assertEquals(
      "native-trace: invalid_gzip",
      NativeTombstone.read(42, 11) { gz.copyOf(gz.size - 10).inputStream() },
    )

    val bomb = gzip(message(14, ByteArray(4 * 1024 * 1024 + 64)))
    assertEquals("native-trace: invalid_gzip", NativeTombstone.read(42, 11) { bomb.inputStream() })

    val padOverhead = message(14, ByteArray(4 * 1024 * 1024 - data.size - 16)).size - (4 * 1024 * 1024 - data.size - 16)
    val exactPayload = message(14, ByteArray(4 * 1024 * 1024 - data.size - padOverhead)) + data
    assertEquals(4 * 1024 * 1024, exactPayload.size)
    assertEquals(expected, NativeTombstone.read(42, 11) { gzip(exactPayload).inputStream() })
  }

  @Test
  fun classifiesInvalidSubReasonsAndGatesSignaledFallbackStrictly() {
    val wrongPid = number(5, 41) + number(6, 71) + message(10, number(1, 11) + number(3, 1)) +
      text(14, "libhermes.so SIGSEGV")
    assertEquals("native-trace: invalid_pid", NativeTombstone.read(42, 11) { wrongPid.inputStream() })
    assertEquals("native-trace: invalid_pid", NativeTombstone.read(42, null) { wrongPid.inputStream() })
    assertEquals(
      "native-trace: invalid_pid",
      NativeTombstone.read(42, null) { (wrongPid + byteArrayOf(0)).inputStream() },
    )

    val zeroTidWrongSignal = number(5, 42) + message(10, number(1, 6) + number(3, -6)) + text(14, "libhermes.so SIGABRT")
    assertEquals("native-trace: mismatch", NativeTombstone.read(42, 11) { zeroTidWrongSignal.inputStream() })

    val zeroTidSegv = number(5, 42) + message(10, number(1, 11) + number(3, 1)) + text(14, "libhermes.so SIGSEGV")
    assertEquals(
      "native-trace: invalid_tid\nnative-tombstone-signals: SIGSEGV\nnative-tombstone-libs: libhermes.so",
      NativeTombstone.read(42, 11) { zeroTidSegv.inputStream() },
    )

    val missingSignal = number(5, 42) + number(6, 71) + text(14, "libhermes.so")
    assertEquals(
      "native-trace: invalid_signal",
      NativeTombstone.read(42, 11) { missingSignal.inputStream() },
    )
    val missingSignalConflict = number(5, 42) + number(6, 71) + text(14, "SIGABRT libhermes.so")
    assertEquals("native-trace: invalid_signal", NativeTombstone.read(42, 11) { missingSignalConflict.inputStream() })

    val anrDump = "----- pid 42 at 2026-12-25 -----\nDALVIK THREADS\nlibhermes.so\n".toByteArray()
    assertEquals("native-trace: invalid_text", NativeTombstone.read(42, 11) { anrDump.inputStream() })
    val anrWrongPid = "----- pid 99 at 2026-12-25 -----\nDALVIK THREADS\nlibhermes.so\n".toByteArray()
    assertEquals("native-trace: invalid_pid", NativeTombstone.read(42, 11) { anrWrongPid.inputStream() })

    val textTombstone = (
      "*** *** *** *** *** *** *** ***\n" +
      "Build fingerprint: 'google/panther/16'\n" +
      "ABI: 'arm64'\n" +
      "pid: 42, tid: 71, name: mqt_js >>> app.cindy <<<\n" +
      "signal 11 (SIGSEGV), code 1 (SEGV_MAPERR), fault addr 0x0\n" +
      "backtrace:\n" +
      "  #00 pc 0000000000000100 /data/app/~~abc/lib/arm64/libhermes.so\n"
    ).toByteArray()
    assertEquals(
      "native-trace: invalid_text",
      NativeTombstone.read(42, 11) {
        object : ByteArrayInputStream(textTombstone) {
          override fun read(b: ByteArray, off: Int, len: Int): Int = super.read(b, off, minOf(len, 64))
        }
      },
    )
    assertEquals("native-trace: invalid_pid", NativeTombstone.read(99, 11) { textTombstone.inputStream() })
    val textSigabrt = String(textTombstone).replace("signal 11 (SIGSEGV)", "signal 6 (SIGABRT)").toByteArray()
    assertEquals("native-trace: mismatch", NativeTombstone.read(42, 11) { textSigabrt.inputStream() })

    assertEquals("native-trace: invalid_text", NativeTombstone.read(42, 11) { "Build fingerprint: abc".byteInputStream() })

    val binarySegv = byteArrayOf(0) + "SIGSEGV /data/app/libhermes.so".toByteArray()
    assertEquals(
      "native-trace: invalid_wire",
      NativeTombstone.read(42, 11) { binarySegv.inputStream() },
    )
    val binaryNoSig = byteArrayOf(0) + "/data/app/libhermes.so".toByteArray()
    assertEquals("native-trace: invalid_wire", NativeTombstone.read(42, 11) { binaryNoSig.inputStream() })
    val binarySigabrt = byteArrayOf(0) + "SIGABRT /data/app/libhermes.so".toByteArray()
    assertEquals("native-trace: invalid_wire", NativeTombstone.read(42, 11) { binarySigabrt.inputStream() })

    val corruptAfterHeader = number(5, 42) + message(10, number(1, 11) + number(3, 1)) +
      text(14, "libhermes.so") + byteArrayOf(0x07)
    assertEquals(
      "native-trace: invalid_wire\nnative-tombstone-libs: libhermes.so",
      NativeTombstone.read(42, 11) { corruptAfterHeader.inputStream() },
    )
  }

  @Test
  fun preservesKnownModulesWithoutBuildIdsAndDropsUntrustedSuffixes() {
    val modules = listOf("appmodules", "expo-modules-core", "GLESv3", "vulkan", "gui", "ui", "monochrome",
      "monochrome_64", "monochrome_64_32", "webviewchromium", "hermesvm", "reactnative", "reanimated", "worklets")
    val frames = modules.fold(byteArrayOf()) { bytes, name -> bytes + frame(1, "/private/lib$name.so", "") }
    val trace = NativeTombstone.read(42, 11) {
      (header + thread(71, frames + frame(2, "libmonochrome_private.so", ""))).inputStream()
    }
    assertEquals(modules.mapIndexed { index, name -> "#$index pc 1 lib$name.so (BuildId: -)" }, trace.lines().drop(1))
  }

  @Test
  fun rejectsConflictingRawHeadersEvenBeforeTextDetectionOrAfterTokenBudget() {
    for (bad in listOf("----- pid 42 at now -----", "----- pid 99 -----", "prefix pid: 99", "pid: 42, pid: 99",
      "signal 6", "SIGABRT", "x".repeat(600) + " SIGBUS")) {
      val bytes = "\u0000SIGSEGV libhermes.so $bad".toByteArray()
      assertEquals(bad, "native-trace: invalid_wire", NativeTombstone.read(42, 11) { bytes.inputStream() })
    }
  }

  @Test
  fun requiresAnIndependentSegvSignalTokenWhenThePidIsMissing() {
    val bytes = "\u0000libhermesSIGSEGV.so Java_android_SEGV_MAPERR".toByteArray()
    assertEquals("native-trace: invalid_wire", NativeTombstone.read(42, 11) { bytes.inputStream() })
  }

  @Test
  fun rejectsConflictsEvenWithMatchingProtobufHeaders() {
    val partial = number(5, 42) + message(10, number(1, 11)) + text(14, "libhermes.so SIGABRT")
    assertEquals("native-trace: invalid_tid", NativeTombstone.read(42, 11) { partial.inputStream() })
  }

  @Test
  fun validatesGzipCrcAfterReadingTargetThread() {
    val corrupt = gzip(data)
    corrupt[corrupt.size - 8] = (corrupt[corrupt.size - 8].toInt() xor 1).toByte()
    assertEquals("native-trace: invalid_gzip", NativeTombstone.read(42, 11) { corrupt.inputStream() })
  }

  @Test
  fun rejectsOversizedGzipTailAfterReadingTargetThread() {
    val oversized = gzip(data + ByteArray(4 * 1024 * 1024))
    assertEquals("native-trace: invalid_gzip", NativeTombstone.read(42, 11) { oversized.inputStream() })
  }

  @Test
  fun rejectsCorruptGzipTokensBeyondThePrefix() {
    val corrupt = gzip("\u0000SIGSEGV libhermes.so".toByteArray() + ByteArray(10_000))
    corrupt[corrupt.size - 8] = (corrupt[corrupt.size - 8].toInt() xor 1).toByte()
    assertEquals("native-trace: invalid_gzip", NativeTombstone.read(42, 11) { corrupt.inputStream() })
  }

  @Test
  fun appliesTheSameBinaryTokenCorpusAsJavaScript() {
    val cases = org.json.JSONObject(javaClass.getResourceAsStream("/native-token-cases.json")!!.bufferedReader().use { it.readText() })
    for (key in listOf("allow", "deny")) {
      val tokens = cases.getJSONArray(key)
      for (i in 0 until tokens.length()) {
        val token = tokens.getString(i)
        val input = if (token.endsWith(".so")) "/system/lib64/$token" else token
        val result = CrashDiagnosticsLogic.extractNativeBinaryTokens(input.toByteArray())
        if (key == "allow") assertEquals(token, result?.substringAfter(": ")) else assertNull(token, result)
      }
    }
  }

  private val identified = number(5, 42) + message(10, number(1, 11))

  private fun checkCredentialRuns(signal: Int?) {
    for (suffix in listOf("_Z9FakeOnlyEv", "Java_app_cindy_FakeOnly")) {
      for (run in listOf("""{\"token\":\"$suffix\"}""", "ghp_FAKE_ONLY$suffix", "sk-FAKE_ONLY$suffix", "Bearer FAKE_ONLY$suffix",
        "api_key=FAKE_ONLY$suffix", "libhermes.so $suffix ghp_FAKE_ONLY", "prefix$suffix",
        "libhermes.so $suffix " + "x".repeat(512) + " ghp_FAKE_ONLY")) {
        val raw = identified + text(14, "\u0000$run\u0000libc.so")
        val result = NativeTombstone.read(42, signal) { raw.inputStream() }
        assertEquals("native-trace: invalid_tid\nnative-tombstone-system: libc.so", result)
      }
    }
  }

  @Test
  fun dropsEntireCredentialRunsBeforeTokenizingSignaled() = checkCredentialRuns(11)

  @Test
  fun dropsEntireCredentialRunsBeforeTokenizingNativeCrash() = checkCredentialRuns(null)

  @Test
  fun rejectsRunsCutByPrefixLimitAndKeepsCompleteNeighbors() {
    val head = "\u0000libart.so\u0000".toByteArray()
    val tail = "Java_app_cindy_FakeOnly ".toByteArray()
    val cut = head + ByteArray(8192 - head.size - tail.size) + tail + "ghp_FAKE_ONLY".toByteArray()
    assertEquals("native-trace: invalid_wire\nnative-tombstone-system: libart.so",
      NativeTombstone.read(42, null) { cut.inputStream() })
  }

  @Test
  fun requiresMatchingStructuredPidAndSignalInsteadOfRawHints() {
    val hints = text(14, "\u0000pid: 42 signal 11 SIGSEGV libhermes.so")
    for (bytes in listOf(byteArrayOf(0) + hints, number(5, 42) + hints, message(10, number(1, 11)) + hints,
      number(5, 43) + identified + hints, message(10, number(1, 6)) + identified + hints)) {
      assertFalse(NativeTombstone.read(42, 11) { bytes.inputStream() }.contains('\n'))
    }
    assertTrue(NativeTombstone.read(42, 11) { (identified + hints).inputStream() }.contains("libhermes.so"))
  }

  @Test
  fun neverEmitsFramesThatJavaScriptWouldRejectAsCredentials() {
    val bad = number(5, 42) + number(6, 71) + message(10, number(1, 11)) +
      thread(71, frame(256, "libhermesghp_FAKE_ONLY.so", ""))
    assertEquals("native-trace: no_frames", NativeTombstone.read(42, 11) { bad.inputStream() })
  }

  @Test
  fun splitsLongTokenBucketsIntoCompleteProjectableLines() {
    val libs = (1..16).map { "libhermes" + "x".repeat(40) + it + ".so" }
    val tokens = CrashDiagnosticsLogic.extractNativeBinaryTokens(libs.joinToString("\u0000").toByteArray())!!
    assertTrue(tokens.lines().all { it.length <= 512 })
    assertTrue(libs.all { it in tokens })
  }
}
