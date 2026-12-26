package app.cindy.crashdiagnostics

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CrashExitEvidenceTest {
  private val now = 1_750_000_000_000L

  private fun exit(pid: Int, time: Long, reason: Int, scene: String? = null) =
    HistoricalExitSnapshot(time, pid, reason, 9, 400, 0, 320_000, null, scene = scene)

  @Test
  fun keepsOnlyMainAnrFramesAndDropsDescriptionsPathsAndOtherThreads() {
    val trace = """
      Cmd line: private conversation
      "main" prio=5 tid=1 Blocked
        at app.cindy.Main.render(Main.kt:42)
        at app.cindy.Main.read(/data/private/secret.java:5)
        - waiting to lock private-input
        at android.os.Looper.loop(Looper.java:22)
      "Bearer private-thread" tid=5
        at app.cindy.Hidden.run(Hidden.kt:8)
    """.trimIndent()
    val summary = CrashDiagnosticsLogic.extractExitTraceSummary(
      trace.toByteArray(), "private input", CrashDiagnosticsLogic.EXIT_REASON_ANR,
    )
    assertEquals("at app.cindy.Main.render(Main.kt:42)\nat android.os.Looper.loop(Looper.java:22)", summary)
    assertNull(CrashDiagnosticsLogic.extractExitTraceSummary(null, "private input", 3))
    assertNull(CrashDiagnosticsLogic.extractExitTraceSummary("arbitrary text".toByteArray(), null, 6))
    val error = RuntimeException("private body")
    error.stackTrace = arrayOf(StackTraceElement("app.cindy.Main", "read", "/files/private.kt", 1))
    assertFalse(CrashDiagnosticsLogic.formatSafeJavaStack(error).joinToString().contains("private"))
    assertEquals("unknown", CrashDiagnosticsLogic.sanitizeThreadName("private-user"))
  }

  @Test
  fun bindsOnlyTheExitingProcessSummaryAndPreservesMissingDataAcrossRestarts() {
    val encoded = CrashScene.encode("active>background", "home>session", now - 4000, 91, 100)!!
    assertTrue(encoded.toByteArray().size <= 128)
    val scene = CrashScene.atExit(encoded, now)
    assertEquals("active>background|home>session|heap=critical|age=4s", scene)
    assertEquals("active>background|home>session|heap=critical|age=u", CrashScene.atExit(encoded, now - 5000))
    assertNull(CrashScene.atExit("c1:$now:active:private:high", now))
    assertNull(CrashScene.encode("active", "/private/input", now, 0, 0))
    val kills = listOf(exit(12, now, 2, scene), exit(12, now - 4000, 3), exit(13, now - 5000, 9))
    val first = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), kills, now)
    val restored = CrashDiagnosticsLogic.decodeCrashHistory(CrashDiagnosticsLogic.encodeCrashHistory(first))
    val second = CrashDiagnosticsLogic.mergeCrashHistory(restored, emptyList(), kills, now + 5000)
    assertEquals(first, second)
    assertEquals(listOf(scene, null, null), second.records.map { it.scene })
    assertTrue(second.records.all { it.detailTrace == null && it.pssBucket == "256m-512m" })
    assertEquals(listOf("signaled", "low_memory", "excessive_resource"), second.records.map { it.reason })
  }

  @Test
  fun validatesTimeSceneAndWorkIndependentlyFromProcessIdentity() {
    val version = "1.2.3(42)@12345678123412341234123456789abc"
    val start = now - 10_000
    val raw = CrashScene.encode("background", "session", now, 0, 100, version, startedMs = start)!!
    val rolledBack = CrashScene.decode(raw, now - 1000)!!
    assertEquals("$version|start=$start|sample=u", rolledBack.origin)
    assertEquals("background|session|heap=low|age=u", rolledBack.scene)
    assertTrue(rolledBack.work!!.startsWith("cpu=u/u"))
    val parts = raw.split(':').toMutableList()
    parts[2] = (now + 1000).toString(36)
    val reversed = CrashScene.decode(parts.joinToString(":"), now + 2000)!!
    assertEquals("$version|start=u|sample=$now", reversed.origin)
    assertEquals(rolledBack.scene, reversed.scene)
    parts[1] = "/private"
    parts[2] = "-1"
    parts[3] = "9"
    parts[7] = "private"
    val invalid = CrashScene.decode(parts.joinToString(":"), now)!!
    assertEquals(ProcessEvidence(null, "$version|start=u|sample=u", null), invalid)
    parts[6] = "/private"
    assertNull(CrashScene.decode(parts.joinToString(":"), now))
  }

  @Test
  fun keepsBurstOfJavaFailuresDistinctAndAcknowledgedWhenSystemRecordsArriveLater() {
    val crashes = (1..20).map {
      PendingJavaCrash(now - it * 1000, 100 + it, "java.lang.OutOfMemoryError", "main",
        listOf("at app.cindy.Main.step$it(Main.kt:$it)"), "active|session|heap=high|age=2s")
    }
    val pending = crashes.map {
      CrashDiagnosticsLogic.decodePendingJavaCrash(CrashDiagnosticsLogic.encodePendingJavaCrash(it))!!
    }
    val first = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), pending, emptyList(), now)
    assertEquals(20, first.records.size)
    assertTrue(first.records.all { it.foreground == null })
    val ids = first.records.map { it.id }
    val acked = CrashDiagnosticsLogic.acknowledgeRecords(first, ids.take(10).toSet())
    val exits = pending.map { exit(it.pid, it.timestampMs + 100, 4) }
    val second = CrashDiagnosticsLogic.mergeCrashHistory(acked, emptyList(), exits, now)
    val third = CrashDiagnosticsLogic.mergeCrashHistory(second, emptyList(), exits, now)
    assertEquals(second, third)
    assertEquals(ids, third.records.map { it.id })
    assertEquals(10, third.records.count { it.autoReported })
    assertTrue(third.records.all { it.source == "exit_info" && it.scene != null })
    assertTrue(third.records.first().detailTrace!!.contains("Main.step1("))
  }

  @Test
  fun attachesPendingStackOnceToClosestMatchingProcessOnly() {
    val crash = PendingJavaCrash(now - 1000, 90, "java.lang.Error", "main", listOf("at app.cindy.Main.run(Main.kt:42)"))
    val records = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), listOf(crash), listOf(
      exit(90, now, 4), exit(91, now - 1000, 4), exit(90, now - 980, 4),
    ), now).records
    assertEquals(now - 980, records.single { it.detailTrace != null }.timestampMs)
  }
}
