package app.cindy.crashdiagnostics

import java.io.ByteArrayOutputStream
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

  @Test
  fun onlyKeepsOrderedRelativeFramesFromTheFaultingThread() {
    assertEquals(expected, NativeTombstone.parse(data, 42, null))
    for (reason in listOf(2, 5)) {
      assertEquals(expected, CrashDiagnosticsLogic.extractExitTraceSummary(data, null, reason, pid = 42, status = 11))
    }
    assertEquals(expected, NativeTombstone.parse(data + byteArrayOf(-1), 42, 11))
    assertEquals(25, NativeTombstone.parse(header + thread(71, (1..50).fold(byteArrayOf()) { bytes, i ->
      bytes + frame(i.toLong(), "libc.so", "")
    }), 42, 11)!!.lines().size)
  }

  @Test
  fun doesNotAttributeAnrStaleProcessOrUnrelatedSignalToSegv() {
    assertTrue(NativeTombstone.shouldRead(5, 0))
    assertTrue(NativeTombstone.shouldRead(2, 11))
    assertFalse(NativeTombstone.shouldRead(2, 9))
    assertFalse(NativeTombstone.shouldRead(3, 11))
    assertNull(NativeTombstone.parse(data, 41, 11))
    assertNull(NativeTombstone.parse(data, 42, 9))
    assertNull(NativeTombstone.parse(header, 42, 11))
    assertNull(CrashDiagnosticsLogic.extractExitTraceSummary(data, null, 2, pid = 42, status = 9))
    assertNull(CrashDiagnosticsLogic.extractExitTraceSummary("ANR libhermes.so".toByteArray(), null, 2, pid = 42, status = 11))
  }

  @Test
  fun boundedReaderRejectsTruncatedEntriesInvalidLengthsAndVarints() {
    for (end in data.indices) assertNull(NativeTombstone.parse(data.copyOf(end), 42, 11))
    for (bad in listOf(varint(-1), varint(Long.MAX_VALUE), ByteArray(16) { -128 }, byteArrayOf(127))) {
      assertNull(NativeTombstone.parse(header + varint(130) + bad, 42, 11))
    }
  }
}
