package app.cindy.crashdiagnostics

import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AnrEvidenceTest {
  private val dump = """
    ----- pid 101 at 2026 -----
    Cmd line: private body
    "main" prio=5 tid=1 Blocked
      at app.cindy.Block.waitForWork(Block.kt:21)
      - waiting to lock <0xdead> (a private.Object) held by thread 7
    "secret name" prio=5 tid=8 Waiting
      at private.Unrelated.worker(Worker.kt:13)
    "Bearer private" prio=5 tid=7 Runnable
      at app.cindy.Work.run(Work.kt:42)
      at app.cindy.Private.read(/data/private.kt:33)
    ----- end 101 -----
    ----- pid 102 at 2026 -----
    "another" prio=5 tid=7 Runnable
      at private.Other.work(Other.kt:99)
  """.trimIndent()

  private class ChunkedStream(private val data: ByteArray, private val chunk: Int) : InputStream() {
    private var offset = 0
    override fun read(): Int = if (offset >= data.size) -1 else data[offset++].toInt() and 0xFF
    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (offset >= data.size) return -1
      val count = minOf(len, chunk, data.size - offset)
      System.arraycopy(data, offset, b, off, count)
      offset += count
      return count
    }
  }

  @Test
  fun includesOnlyExplicitMonitorOwnerInSameProcess() {
    val evidence = AnrReader.extract(AnrReader.read(4096) { dump.byteInputStream() }, "Input dispatching timed out private", 101)
    assertEquals("trace=available|timeout=input|wait=monitor|owner=matched|state=blocked", evidence.summary)
    assertEquals("at app.cindy.Block.waitForWork(Block.kt:21)\nowner: at app.cindy.Work.run(Work.kt:42)", evidence.trace)
    assertFalse(evidence.toString().contains("private"))
    assertNull(AnrReader.extract(TraceRead(dump.toByteArray(), "available"), null, 102).trace)
    val reversed = listOf(
      "\"worker\" prio=5 tid=7 Runnable", "at app.cindy.Work.run(Work.kt:42)",
      "\"main\" prio=5 tid=1 Blocked", "- waiting to lock <0xdead> (a java.lang.Object) held by threadid=7",
    ).joinToString("\n")
    assertEquals("owner: at app.cindy.Work.run(Work.kt:42)", AnrReader.extract(TraceRead(reversed.toByteArray(), "available"), null).trace)
    val noOwner = AnrReader.extract(TraceRead(dump.replace("held by thread 7", "unknown").toByteArray(), "available"), null, 101)
    assertFalse(noOwner.trace!!.contains("owner:"))
    assertTrue(noOwner.summary.contains("|owner=unknown|"))
  }

  @Test
  fun distinguishesNoDataReadFailureAndExactByteLimit() {
    val missing = AnrReader.read(5) { null }
    val failed = AnrReader.read(5) { throw IOException("private") }
    val clipped = AnrReader.read(5) { "123456".byteInputStream() }
    assertEquals("trace=missing|timeout=service|wait=unknown|owner=unknown|state=unknown", AnrReader.extract(missing, "executing service private").summary)
    assertEquals("trace=failed|timeout=broadcast|wait=unknown|owner=unknown|state=unknown", AnrReader.extract(failed, "Broadcast of Intent private").summary)
    assertEquals("trace=truncated|timeout=unknown|wait=unknown|owner=unknown|state=no_main", AnrReader.extract(clipped, "JS stall").summary)
    assertEquals(5, clipped.bytes!!.size)
    assertEquals("available", AnrReader.read(5) { "12345".byteInputStream() }.state)
    val emptyStream = AnrReader.readAndExtract(4096, "bg anr", 101) { ByteArrayInputStream(ByteArray(0)) }
    assertEquals("trace=missing|timeout=unknown|wait=unknown|owner=unknown|state=unknown", emptyStream.summary)
    assertNull(emptyStream.trace)
  }

  @Test
  fun parsesWrappedAospDescriptionsAndVerifiedTraceHeaders() {
    val cases = listOf(
      "bg anr: executing service app.cindy/.BgService" to "service",
      "anr: Input dispatching timed out (private)" to "input",
      "user request after error: Input dispatching timed out (window)" to "input",
      "user requested after error: Input dispatching timed out (window)" to "input",
      "[ANR] Context.startForegroundService() did not then call Service.startForeground(): private" to "service",
      "bg anr: A foreground service of FOREGROUND_SERVICE_TYPE_SHORT_SERVICE did not stop within a timeout: private" to "service",
      "bg anr: Timeout of broadcast BroadcastRecord{private}" to "broadcast",
      "bg anr: ContentProvider not responding" to "provider",
      "bg anr: Timeout publishing content providers" to "provider",
      "bg anr: No response to onStartJob" to "job",
      "bg anr: No response to onStopJob" to "job",
      "bg anr: Timed out while trying to bind" to "job",
      "bg anr" to "unknown",
      "anr" to "unknown",
      "user requested after error" to "unknown",
      "reasonable explanation" to "unknown",
    )
    for ((description, expected) in cases) {
      val evidence = AnrReader.readAndExtract(4096, description, 101) { null }
      assertEquals("description=$description", "trace=missing|timeout=$expected|wait=unknown|owner=unknown|state=unknown", evidence.summary)
    }

    val withSubjectAndReason = """
      Subject: ANR in app.cindy.mobile
      Reason: Broadcast of Intent { act=private }
      ----- pid 101 at 2026 -----
      "main" prio=5 tid=1 Native
        at android.os.MessageQueue.nativePollOnce(Native method)
      ----- end 101 -----
    """.trimIndent()
    val firstProcess = AnrReader.readAndExtract(4096, "bg anr", 101) { ChunkedStream(withSubjectAndReason.toByteArray(), 7) }
    assertEquals("trace=available|timeout=broadcast|wait=idle|owner=unknown|state=native", firstProcess.summary)
    assertEquals("at android.os.MessageQueue.nativePollOnce(Native Method)", firstProcess.trace)

    val multiWithLeadingSubject = """
      Subject: Input dispatching timed out (other process)
      ----- pid 999 at 2026 -----
      "main" prio=5 tid=1 Runnable
        at other.App.spin(Other.kt:1)
      ----- end 999 -----
      ----- pid 101 at 2026 -----
      "main" prio=5 tid=1 Sleeping
        at java.lang.Thread.sleep(Native method)
      ----- end 101 -----
    """.trimIndent()
    val secondProcess = AnrReader.readAndExtract(4096, "bg anr", 101) { multiWithLeadingSubject.byteInputStream() }
    assertEquals("trace=available|timeout=unknown|wait=sleep|owner=unknown|state=sleeping", secondProcess.summary)
    assertEquals("at java.lang.Thread.sleep(Native Method)", secondProcess.trace)

    val overlongSubject = "Subject: executing service " + "x".repeat(5000) + "\n----- pid 101 at 2026 -----\n\"main\" prio=5 tid=1 Runnable\n  at app.cindy.Bg.go(Bg.kt:9)\n----- end 101 -----\n"
    val overlongResult = AnrReader.readAndExtract(16384, "bg anr", 101) { overlongSubject.byteInputStream() }
    assertEquals("trace=available|timeout=service|wait=unknown|owner=unknown|state=runnable", overlongResult.summary)
    assertEquals("at app.cindy.Bg.go(Bg.kt:9)", overlongResult.trace)
  }

  @Test
  fun normalizesArtJavaFramesDetectsBinderWaitAndPromotesSysTidMain() {
    val trace = """
      ----- pid 505 at 2026 -----
      "app.cindy.mobil" prio=5 tid=1 Native
        | group="main" sCount=1
        | sysTid=505 nice=-10
        native: #00 pc 0000000000089abc  /system/lib64/libbinder.so (android::IPCThreadState::talkWithDriver(bool)+284) (BuildId: aabbccdd)
        at android.os.BinderProxy.transactNative(Native method)
        at app.cindy.-${"$$"}Lambda${"$"}Foo${"$"}1.run(R8${"$$"}SyntheticClass:0)
        at app.cindy.Bridge.call(unavailable:128)
        at app.cindy.Bridge.outer(Bridge.kt:-1)
      ----- end 505 -----
    """.trimIndent()
    val evidence = AnrReader.readAndExtract(4096, "bg anr", 505) { trace.byteInputStream() }
    assertEquals("trace=available|timeout=unknown|wait=binder|owner=unknown|state=native", evidence.summary)
    assertEquals(
      listOf(
        "at android.os.BinderProxy.transactNative(Native Method)",
        "at app.cindy.-\$\$Lambda\$Foo\$1.run(Unknown Source)",
        "at app.cindy.Bridge.call(Unknown Source)",
        "at app.cindy.Bridge.outer(Bridge.kt)",
      ).joinToString("\n"),
      evidence.trace,
    )

    val gcTrace = """
      ----- pid 506 at 2026 -----
      "main" prio=5 tid=1 WaitingForGcToComplete
        at sun.misc.Unsafe.park(Native method)
      ----- end 506 -----
    """.trimIndent()
    assertEquals(
      "trace=available|timeout=unknown|wait=park|owner=unknown|state=gc",
      AnrReader.readAndExtract(4096, null, 506) { gcTrace.byteInputStream() }.summary,
    )
  }

  @Test
  fun extractsSanitizedNativeFramesOnDebuggerdFallbackAndIsolatesThreads() {
    val longSymbol = "std::__ndk1::vector<std::__ndk1::basic_string<char>>" + "_x".repeat(260)
    val nativeDump = """
      ----- pid 20882 at 2026 -----
      Cmd line: app.cindy.mobile
      "app.cindy.mobil" sysTid=20882
        #00 pc 0000000000089abc  /apex/com.android.runtime/lib64/bionic/libc.so (syscall+28) (BuildId: AABBCCDD11223344)
        #01 pc 0000000000000000  /system/lib64/libc.so (zero+0)
        #02 pc 0000000000045def  /data/app/~~abc/base.apk!lib/arm64-v8a/libhermes.so ($longSymbol+12) (BuildId: 11223344aabbccdd)
        #03 pc 0000000000012345  /data/local/tmp/private.so (secret+4)
        #04 pc 0000000000007777  /system/lib64/libbinder.so (talkWithDriver+12)
        #05 pc 0000000000009999  [vdso] (BuildId: 5566778899aabbcc)
      "Binder:20882_1" sysTid=20899
        #00 pc 00000000000fffff  /system/lib64/libart.so (otherThread+4) (BuildId: deadbeefdeadbeef)
      ----- end 20882 -----
    """.trimIndent()
    val evidence = AnrReader.readAndExtract(8192, "bg anr", 20882) { nativeDump.byteInputStream() }
    assertEquals("trace=available|timeout=unknown|wait=unknown|owner=unknown|state=native_dump", evidence.summary)
    assertEquals(
      listOf(
        "#0 pc 89abc libc.so (BuildId: aabbccdd11223344)",
        "#1 pc 45def libhermes.so (BuildId: 11223344aabbccdd)",
        "#2 pc 7777 libbinder.so (BuildId: -)",
        "#3 pc 9999 unknown (BuildId: 5566778899aabbcc)",
      ).joinToString("\n"),
      evidence.trace,
    )
    assertFalse(evidence.trace!!.contains("private"))
    assertFalse(evidence.trace!!.contains("libart.so"))
  }

  @Test
  fun stopsAtTargetEndDiscardsPartialTruncatedLinesAndReportsPidMismatch() {
    val withTrailingOther = """
      ----- pid 101 at 2026 -----
      "main" prio=5 tid=1 Runnable
        at app.cindy.Main.run(Main.kt:10)
      ----- end 101 -----
      ----- pid 102 at 2026 -----
    """.trimIndent() + "\n" + "x".repeat(8192)
    val finished = AnrReader.readAndExtract(256, null, 101) { withTrailingOther.byteInputStream() }
    assertEquals("trace=available|timeout=unknown|wait=unknown|owner=unknown|state=runnable", finished.summary)
    assertEquals("at app.cindy.Main.run(Main.kt:10)", finished.trace)

    val partialLockLine = """
      ----- pid 101 at 2026 -----
      "worker" prio=5 tid=7 Runnable
        at app.cindy.Wrong.run(Wrong.kt:1)
      "main" prio=5 tid=1 Blocked
        at app.cindy.Main.wait(Main.kt:2)
        - waiting to lock <0x1> (a java.lang.Object) held by thread 71
    """.trimIndent()
    val cutIndex = partialLockLine.indexOf("held by thread 71") + "held by thread 7".length
    val clipped = AnrReader.readAndExtract(cutIndex, null, 101) { partialLockLine.byteInputStream() }
    assertEquals("trace=truncated|timeout=unknown|wait=unknown|owner=unknown|state=blocked", clipped.summary)
    assertEquals("at app.cindy.Main.wait(Main.kt:2)", clipped.trace)

    val wrongPid = """
      ----- pid 999 at 2026 -----
      "main" prio=5 tid=1 Blocked
        at other.App.wait(Other.kt:1)
      ----- end 999 -----
    """.trimIndent()
    val mismatch = AnrReader.readAndExtract(4096, null, 101) { wrongPid.byteInputStream() }
    assertEquals("trace=available|timeout=unknown|wait=unknown|owner=unknown|state=pid_mismatch", mismatch.summary)
    assertNull(mismatch.trace)

    val failingStream = object : InputStream() {
      private val prefix = "----- pid 101 at 2026 -----\n\"main\" prio=5 tid=1 Runnable\n  at app.cindy.A.b(A.kt:1)\n".toByteArray()
      private var i = 0
      override fun read(): Int {
        if (i < prefix.size) return prefix[i++].toInt() and 0xFF
        throw IOException("disk read error")
      }
    }
    val failed = AnrReader.readAndExtract(4096, "bg anr: executing service app.cindy/.S", 101) { failingStream }
    assertEquals("trace=failed|timeout=service|wait=unknown|owner=unknown|state=unknown", failed.summary)
    assertNull(failed.trace)

    val overlongThreadTrace = listOf(
      "----- pid 101 at 2026 -----",
      "\"main\" prio=5 tid=1 Runnable",
      "  at app.cindy.Main.top(Main.kt:1)",
      "\"worker-" + "a".repeat(4500) + "\" prio=5 tid=9 Blocked",
      "  at app.cindy.Other.leak(Other.kt:9)",
      "  - waiting to lock <0x2> (a java.lang.Object) held by thread 7",
      "----- end 101 -----",
    ).joinToString("\n")
    val isolated = AnrReader.readAndExtract(16384, null, 101) { overlongThreadTrace.byteInputStream() }
    assertEquals("trace=available|timeout=unknown|wait=unknown|owner=unknown|state=runnable", isolated.summary)
    assertEquals("at app.cindy.Main.top(Main.kt:1)", isolated.trace)
  }

  @Test
  fun roundTripsExitProcessIdentityCpuAndWorkWithoutUsingReaderTime() {
    val now = 1_750_000_000_000L
    val origin = "1.2.3(1234)@12345678123412341234123456789abc"
    val encoded = CrashScene.encode("active>background", "home>session", now, 15, 100,
      origin, "25342132", now - 50_000, 1250, 11_000, 36_000, "chat")!!
    assertTrue(encoded.toByteArray().size <= 128)
    val observed = CrashScene.decode(encoded, now + 2000)!!
    assertEquals("$origin|start=${now - 50_000}|sample=$now", observed.origin)
    assertEquals("cpu=1000/5000|bg=15000|svc=chat|link=online|win=5000|q=4/8|rc=2|retry=1|io=100|to=2", observed.work)
    val exit = HistoricalExitSnapshot(now + 2000, 123, 9, 0, 400, 0, 0, null,
      scene = observed.scene, origin = observed.origin, work = observed.work)
    val summaryAt = now + 4000
    val state = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), listOf(exit), summaryAt)
    val saved = CrashDiagnosticsLogic.decodeCrashHistory(CrashDiagnosticsLogic.encodeCrashHistory(state))
    val later = CrashDiagnosticsLogic.mergeCrashHistory(saved, emptyList(), emptyList(), now + 172_800_000)
    assertEquals(observed.work, later.records.single().work)
    assertEquals(observed.origin, later.records.single().origin)
    assertEquals(summaryAt, later.records.single().summaryMs)
    val absent = CrashScene.decode(CrashScene.encode("active", "other", now, 0, 0, "private", "private"), now)!!
    assertTrue(absent.work!!.startsWith("cpu=u/u|bg=u|svc=unknown"))
    assertFalse(absent.toString().contains("private"))
  }
}
