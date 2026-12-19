package app.cindy.crashdiagnostics

import java.io.IOException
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

  @Test
  fun includesOnlyExplicitMonitorOwnerInSameProcess() {
    val evidence = AnrReader.extract(AnrReader.read(4096) { dump.byteInputStream() }, "Input dispatching timed out private", 101)
    assertEquals("trace=available|timeout=input|wait=monitor|owner=matched", evidence.summary)
    assertEquals("at app.cindy.Block.waitForWork(Block.kt:21)\nowner: at app.cindy.Work.run(Work.kt:42)", evidence.trace)
    assertFalse(evidence.toString().contains("private"))
    assertNull(AnrReader.extract(TraceRead(dump.toByteArray(), "available"), null, 102).trace)
    val reversed = listOf(
      "\"worker\" prio=5 tid=7 Runnable", "at app.cindy.Work.run(Work.kt:42)",
      "\"main\" prio=5 tid=1 Blocked", "- waiting to lock <0xdead> (a java.lang.Object) held by thread 7",
    ).joinToString("\n")
    assertEquals("owner: at app.cindy.Work.run(Work.kt:42)", AnrReader.extract(TraceRead(reversed.toByteArray(), "available"), null).trace)
    val noOwner = AnrReader.extract(TraceRead(dump.replace("held by thread 7", "unknown").toByteArray(), "available"), null, 101)
    assertFalse(noOwner.trace!!.contains("owner:"))
    assertTrue(noOwner.summary.endsWith("owner=unknown"))
  }

  @Test
  fun distinguishesNoDataReadFailureAndExactByteLimit() {
    val missing = AnrReader.read(5) { null }
    val failed = AnrReader.read(5) { throw IOException("private") }
    val clipped = AnrReader.read(5) { "123456".byteInputStream() }
    assertEquals("trace=missing|timeout=service|wait=unknown|owner=unknown", AnrReader.extract(missing, "executing service private").summary)
    assertEquals("trace=failed|timeout=broadcast|wait=unknown|owner=unknown", AnrReader.extract(failed, "Broadcast of Intent private").summary)
    assertEquals("trace=truncated|timeout=unknown|wait=unknown|owner=unknown", AnrReader.extract(clipped, "JS stall").summary)
    assertEquals(5, clipped.bytes!!.size)
    assertEquals("available", AnrReader.read(5) { "12345".byteInputStream() }.state)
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
