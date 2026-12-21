package app.cindy.crashdiagnostics

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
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
    assertEquals("native-trace: invalid", NativeTombstone.read(42, 11) { "ANR libhermes.so".byteInputStream() })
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
    assertEquals("native-trace: invalid", replay(entry))
  }

  @Test
  fun retainsKnownLibrariesInFallbackWithoutExposingPathsOrPrivateSuffixes() {
    val bytes = "\u0000/data/private/libappmodules.so /data/private/libexpo-modules-core.so libGLESv3.so libmonochrome_64.so libmonochrome_private.so".toByteArray()
    assertEquals(
      "native-trace: invalid\nnative-tombstone-libs: libappmodules.so, libexpo-modules-core.so\nnative-tombstone-system: libGLESv3.so, libmonochrome_64.so",
      NativeTombstone.read(42, null) { bytes.inputStream() },
    )
  }

  @Test
  fun distinguishesMissingFailedTruncatedAndInvalidStreamsWithoutReturningRawContent() {
    assertEquals("native-trace: missing", NativeTombstone.read(42, 11) { null })
    assertEquals("native-trace: missing", NativeTombstone.read(42, 11) { byteArrayOf().inputStream() })
    assertEquals("native-trace: failed", NativeTombstone.read(42, 11) { throw IOException("private") })
    assertEquals("native-trace: truncated", NativeTombstone.read(42, 11) { data.copyOf(data.size - 1).inputStream() })
    assertEquals("native-trace: invalid", NativeTombstone.read(42, 11) { byteArrayOf(0).inputStream() })
    assertEquals("native-trace: no_frames", NativeTombstone.read(42, 11) { header.inputStream() })
    val fallback = NativeTombstone.read(42, null) { byteArrayOf(0).plus("libhermes.so".toByteArray()).inputStream() }
    assertEquals("native-trace: invalid\nnative-tombstone-libs: libhermes.so", fallback)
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
}
