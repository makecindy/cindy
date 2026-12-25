package app.cindy.crashdiagnostics

import java.io.File
import java.nio.file.Files
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BackgroundCpuEvidenceTest {
  private val now = 1_750_000_000_000L
  private val app = "app.cindy.mobile"

  @Test
  fun summarizesPlatformCpuKillsWithoutCopyingFreeText() {
    assertEquals(
      "main|cpu=31%|win=300s|bg=601s|limit=25%",
      CrashDiagnosticsLogic.summarizeExcessiveResource("excessive cpu 93000 during 300000 dur=601234 limit=25", app, app),
    )
    assertEquals(
      "webview|cpu=12%|win=301s|bg=1200s|limit=10%",
      CrashDiagnosticsLogic.summarizeExcessiveResource(
        "[EXCESSIVE CPU USAGE] excessive cpu 36120 during 301000 dur=1200000 limit=10",
        "$app:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0", app,
      ),
    )
    assertEquals("other|cpu", CrashDiagnosticsLogic.summarizeExcessiveResource("vendor cpu guard /data/user/0/private", "$app:remote", app))
    assertEquals("main|binder", CrashDiagnosticsLogic.summarizeExcessiveResource("Too many Binders sent to SYSTEM", app, app))
    assertEquals("unknown|other", CrashDiagnosticsLogic.summarizeExcessiveResource("Bearer private", null, app))
    assertEquals("main|none", CrashDiagnosticsLogic.summarizeExcessiveResource(null, app, app))
    assertEquals("main|cpu", CrashDiagnosticsLogic.summarizeExcessiveResource("excessive cpu 1 during 0 dur=1 limit=25", app, app))
    listOf("main|cpu=31%|win=300s|bg=601s|limit=25%", "webview|cpu", "unknown|none").forEach {
      assertTrue(CrashDiagnosticsLogic.RESOURCE_SUMMARY.matches(it))
    }
  }

  @Test
  fun carriesResourceSummaryAcrossHistoryAndBridgeButDropsTamperedValues() {
    val snapshot = HistoricalExitSnapshot(
      now, 42, CrashDiagnosticsLogic.EXIT_REASON_EXCESSIVE_RESOURCE_USAGE, 0, 400, 300_000, 320_000, null,
      resource = "main|cpu=31%|win=300s|bg=601s|limit=25%",
    )
    val merged = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), listOf(snapshot), now)
    val bridged = JSONArray(CrashDiagnosticsLogic.encodeRecordsForBridge(merged.records)).getJSONObject(0)
    assertEquals("main|cpu=31%|win=300s|bg=601s|limit=25%", bridged.getString("resource"))
    val restored = CrashDiagnosticsLogic.decodeCrashHistory(CrashDiagnosticsLogic.encodeCrashHistory(merged))
    assertEquals(merged, restored)
    val again = CrashDiagnosticsLogic.mergeCrashHistory(restored, emptyList(), listOf(snapshot.copy(resource = null)), now + 1000)
    assertEquals(snapshot.resource, again.records.single().resource)
    val tampered = CrashDiagnosticsLogic.encodeCrashHistory(merged).replace("main|cpu=31%", "Bearer private|cpu=31%")
    assertNull(CrashDiagnosticsLogic.decodeCrashHistory(tampered).records.single().resource)
    val other = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), listOf(snapshot.copy(reasonCode = 3, resource = null)), now)
    assertFalse(JSONArray(CrashDiagnosticsLogic.encodeRecordsForBridge(other.records)).getJSONObject(0).has("resource"))
  }

  @Test
  fun classifiesThreadsByStableNamePrefixAndParsesCpuTicks() {
    assertEquals(ThreadStat("mqt_v_js", 1234L, 9_001L), ThreadCpu.parseStat(stat(77, "mqt_v_js", 1000, 234, 9_001)))
    assertEquals(ThreadStat("a) b (c", 7L, 5L), ThreadCpu.parseStat(stat(78, "a) b (c", 3, 4, 5)))
    assertEquals(ThreadStat("main", 42L, null), ThreadCpu.parseStat("10 (main) S 1 2 3 4 5 6 7 8 9 10 30 12 0 0"))
    assertNull(ThreadCpu.parseStat("79 (short) S 1 2"))
    assertNull(ThreadCpu.parseStat("garbage"))
    val names = mapOf(
      "mqt_v_js" to "js", "mqt_js" to "js", "mqt_v_native" to "modules", "mqt_native_modu" to "modules",
      "RenderThread" to "render", "HeapTaskDaemon" to "gc", "OkHttp https://" to "net",
      "cindy-agent-net" to "net", "agent-net-dns" to "net", "Chrome_IOThread" to "webview",
      "ThreadPoolForeg" to "webview", "AudioTrack" to "media", "binder:1234_2" to "binder", "Jit thread pool" to "other",
    )
    names.forEach { (comm, kind) -> assertEquals(comm, kind, ThreadCpu.kinds[ThreadCpu.classify(2, 1, comm)]) }
    assertEquals("ui", ThreadCpu.kinds[ThreadCpu.classify(1, 1, "mqt_v_js")])
  }

  private val unknown = ThreadSummary(null, null)

  private fun stat(tid: Int, comm: String, user: Long, system: Long, start: Long) =
    "$tid ($comm) S 1 2 3 4 5 6 7 8 9 10 $user $system 0 0 20 0 1 0 $start 0 0"

  private fun snapshot(process: Long?, vararg threads: Pair<Int, ThreadTicks>, complete: Boolean = true) =
    ThreadSnapshot(threads.toMap(), process, complete)

  @Test
  fun reportsDominantBackgroundThreadAndJsTimeOnlyWhenThreadsCoverProcessCpu() {
    val before = snapshot(110, 1 to ThreadTicks(3, 100), 2 to ThreadTicks(1, 10), 3 to ThreadTicks(6, 0))
    val after = snapshot(
      590, 1 to ThreadTicks(3, 110), 2 to ThreadTicks(1, 50), 3 to ThreadTicks(6, 400), 9 to ThreadTicks(7, 30),
    )
    assertEquals(ThreadSummary(6, 400), ThreadCpu.summarize(before, after, 10))
    assertEquals(ThreadSummary(0, 0), ThreadCpu.summarize(after, after, 10))
    assertEquals(unknown, ThreadCpu.summarize(null, after, 10))
    assertEquals(unknown, ThreadCpu.summarize(before, null, 10))
    assertEquals(unknown, ThreadCpu.summarize(before, after, 0))
    assertEquals(unknown, ThreadCpu.summarize(before.copy(processTicks = null), after, 10))
    assertEquals(unknown, ThreadCpu.summarize(before, after.copy(processTicks = 100), 10))
  }

  @Test
  fun reportsUnknownInsteadOfIdleWhenABusyThreadExitsInsideTheWindow() {
    val before = snapshot(1_000, 1 to ThreadTicks(3, 100), 7 to ThreadTicks(1, 400))
    assertEquals(unknown, ThreadCpu.summarize(before, snapshot(4_000, 1 to ThreadTicks(3, 101)), 10))
    assertEquals(ThreadSummary(0, 0), ThreadCpu.summarize(before, snapshot(1_000, 1 to ThreadTicks(3, 100)), 10))
  }

  @Test
  fun keepsOnlyEvidenceThatStillHoldsWhenSomeCpuIsUnexplained() {
    val before = snapshot(0, 1 to ThreadTicks(3, 0, 1), 2 to ThreadTicks(1, 0, 2))
    assertEquals(ThreadSummary(3, null), ThreadCpu.summarize(before, snapshot(1_000, 1 to ThreadTicks(3, 800, 1)), 10))
    val close = snapshot(1_000, 1 to ThreadTicks(3, 480, 1), 3 to ThreadTicks(6, 470, 3))
    assertEquals(unknown, ThreadCpu.summarize(before, close, 10))
  }

  @Test
  fun allowsTickRoundingAcrossQuietThreadsWithoutReportingUnknown() {
    val quiet = snapshot(100, 1 to ThreadTicks(3, 10), 2 to ThreadTicks(1, 10), 3 to ThreadTicks(6, 10), 4 to ThreadTicks(10, 10))
    assertEquals(ThreadSummary(0, 0), ThreadCpu.summarize(quiet, quiet.copy(processTicks = 103), 10))
    assertEquals(unknown, ThreadCpu.summarize(quiet, quiet.copy(processTicks = 160), 10))
  }

  @Test
  fun reportsUnknownWhenABusyThreadExitsAmongAHundredQuietOnes() {
    val quiet = (2..100).map { it to ThreadTicks(10, 50, it.toLong()) }.toTypedArray()
    val before = snapshot(0, 1 to ThreadTicks(1, 0, 1), 101 to ThreadTicks(6, 0, 101), *quiet)
    assertEquals(unknown, ThreadCpu.summarize(before, snapshot(100, 1 to ThreadTicks(1, 1, 1), *quiet), 10))
    assertEquals(unknown, ThreadCpu.summarize(before, snapshot(120, 1 to ThreadTicks(1, 60, 1), *quiet), 10))
    assertEquals(ThreadSummary(1, 9_900), ThreadCpu.summarize(before, snapshot(1_000, 1 to ThreadTicks(1, 990, 1), *quiet), 10))
  }

  @Test
  fun treatsAReusedThreadIdAsANewThread() {
    val before = snapshot(0, 2 to ThreadTicks(1, 0, 10), 3 to ThreadTicks(6, 100, 50))
    val after = snapshot(950, 2 to ThreadTicks(1, 450, 10), 3 to ThreadTicks(6, 500, 900))
    assertEquals(ThreadSummary(6, 4_500), ThreadCpu.summarize(before, after, 10))
    val regressed = snapshot(950, 2 to ThreadTicks(1, 450, 10), 3 to ThreadTicks(6, 50, 50))
    assertEquals(unknown, ThreadCpu.summarize(before, regressed, 10))
  }

  @Test
  fun doesNotTreatAThreadMissedByAnIncompleteSnapshotAsNewborn() {
    val missed = snapshot(1_000, 1 to ThreadTicks(3, 100), complete = false)
    val back = snapshot(1_010, 1 to ThreadTicks(3, 110), 5 to ThreadTicks(1, 5_000))
    assertEquals(ThreadSummary(3, 0), ThreadCpu.summarize(missed, back, 10))
    assertEquals(unknown, ThreadCpu.summarize(missed, back.copy(processTicks = 1_510), 10))
    assertEquals(unknown, ThreadCpu.summarize(missed.copy(complete = true), back, 10))
  }

  @Test
  fun marksTruncatedOrUnreadableSnapshotsIncompleteAndReadsProcessTotals() {
    val root = Files.createTempDirectory("proc").toFile()
    try {
      val tasks = File(root, "task")
      File(tasks, "10").apply { mkdirs() }.resolve("stat").writeText(stat(10, "main", 5, 5, 100))
      File(tasks, "11").apply { mkdirs() }.resolve("stat").writeText(stat(11, "mqt_v_js", 8, 1, 101))
      File(tasks, "self").apply { mkdirs() }.resolve("stat").writeText(stat(13, "mqt_v_js", 99, 0, 102))
      val process = File(root, "stat").apply { writeText("10 (app.cindy) S 1 2 3 4 5 6 7 8 9 10 30 12 0 0") }
      val full = ThreadCpu.read(tasks, process, 10)
      assertEquals(ThreadSnapshot(mapOf(10 to ThreadTicks(3, 10, 100), 11 to ThreadTicks(1, 9, 101)), 42, true), full)
      val truncated = ThreadCpu.read(tasks, process, 10, limit = 1)!!
      assertFalse(truncated.complete)
      assertEquals(1, truncated.threads.size)
      assertEquals(ThreadSummary(0, 0), ThreadCpu.summarize(truncated, full, 10))
      File(tasks, "12").mkdirs()
      val missed = ThreadCpu.read(tasks, process, 10)!!
      assertFalse(missed.complete)
      File(tasks, "12/stat").writeText(stat(12, "mqt_v_js", 400, 100, 103))
      val reappeared = ThreadCpu.read(tasks, process, 10)!!
      assertTrue(reappeared.complete)
      assertEquals(ThreadSummary(0, 0), ThreadCpu.summarize(missed, reappeared, 10))
      Files.createSymbolicLink(File(tasks, "14").toPath(), File(root, "exited").toPath())
      val raced = ThreadCpu.read(tasks, process, 10)!!
      assertTrue(raced.complete)
      assertEquals(setOf(10, 11, 12), raced.threads.keys)
      assertNull(ThreadCpu.read(tasks, File(root, "missing"), 10)!!.processTicks)
      assertNull(ThreadCpu.read(File(root, "missing"), process, 10))
    } finally {
      root.deleteRecursively()
    }
  }

  @Test
  fun encodesBackgroundThreadEvidenceWithinTheSummaryLimitAndStillDecodesOlderSummaries() {
    val version = "12345.12345.12345.12345(123456789012)@12345678123412341234123456789abc"
    val threads = ThreadEvidence(ThreadSummary(10, 61_000), native = true)
    val encoded = CrashScene.encode(
      "active>background", "home>session>settings>plugins", now - 30_000, 1, 100, version, "2uuuuuuu", now - 900_000,
      cpuMs = 45_000, intervalMs = 60_000, backgroundMs = 600_000, service = "none", threads = threads,
    )!!
    assertTrue(encoded.startsWith("c3:"))
    assertTrue(encoded.toByteArray(Charsets.US_ASCII).size <= 128)
    val work = CrashScene.decode(encoded, now)!!.work!!
    assertEquals(
      "cpu=15000/60000|bg=300000|svc=none|link=online|win=u|q=u/u|rc=u|retry=u|io=u|to=u|thr=other|js=60000|by=native",
      work,
    )
    assertTrue(work.length <= 160)
    val unknown = CrashScene.encode("background", "home", now, 1, 100, threads = ThreadEvidence(ThreadSummary(null, null), false))!!
    assertTrue(CrashScene.decode(unknown, now)!!.work!!.endsWith("|thr=u|js=u|by=js"))
    val legacy = CrashScene.encode("active", "home", now, 1, 100, counters = "2uuuuuuu")!!
    assertTrue(legacy.startsWith("c2:"))
    assertFalse(CrashScene.decode(legacy, now)!!.work!!.contains("thr="))
    assertNull(CrashScene.decode(legacy.replaceFirst("c2:", "c3:"), now)!!.work)
    assertNull(CrashScene.decode(encoded.replaceFirst("c3:", "c2:"), now)!!.work)
  }

  private class FakeScheduler {
    var now = 0L
    val tasks = ArrayList<Pair<Long, () -> Unit>>()
    var cancels = 0
    val resampled = ArrayList<String>()
    var published = 0
    val resampler = SceneResampler(60_000, 1_800_000, { now }, { delay, task -> tasks.add(delay to task) }, {
      cancels++
      tasks.clear()
    })

    fun update(states: String, work: String) = resampler.update(states, work, { published++ }, { resampled.add(it) })

    fun runNext(): Boolean {
      val (delay, task) = tasks.removeFirstOrNull() ?: return false
      now += delay
      task()
      return true
    }
  }

  @Test
  fun resamplesEveryMinuteInTheBackgroundUntilForegroundResetOrTheLimit() {
    val clock = FakeScheduler()
    clock.now = 100_000
    clock.update("active", "2uuuuuuu")
    assertTrue(clock.tasks.isEmpty())
    clock.update("active>background", "2104u0u0:0")
    assertEquals(2, clock.published)
    assertTrue(clock.runNext())
    assertTrue(clock.runNext())
    assertEquals(listOf("2uuuuuuu:60000", "2uuuuuuu:120000"), clock.resampled)
    val stale = clock.tasks.single().second
    clock.update("active>background>active", "2uuuuuuu")
    assertTrue(clock.tasks.isEmpty())
    stale()
    assertEquals(2, clock.resampled.size)
    clock.update("active>background", "0uuuuuuu:0")
    while (clock.runNext()) Unit
    assertEquals(32, clock.resampled.size)
    assertEquals("0uuuuuuu:1800000", clock.resampled.last())
    clock.update("", "")
    assertTrue(clock.tasks.isEmpty())
  }

  @Test
  fun restartsTheBackgroundWindowWhenJsReportsAFreshBackgroundSession() {
    val clock = FakeScheduler()
    clock.update("background", "2uuuuuuu:0")
    while (clock.runNext()) Unit
    assertEquals(30, clock.resampled.size)
    clock.update("background>active>background", "2uuuuuuu:0")
    assertTrue(clock.runNext())
    assertEquals("2uuuuuuu:60000", clock.resampled.last())
    clock.update("background>active>background", "2uuuuuuu")
    assertTrue(clock.runNext())
    assertEquals("2uuuuuuu:120000", clock.resampled.last())
  }

  @Test
  fun keepsTheEarliestBackgroundStartWhenJsUndercountsSleep() {
    val clock = FakeScheduler()
    clock.now = 100_000
    clock.update("active>background", "2uuuuuuu:0")
    clock.now += 600_000
    clock.update("active>background", "2uuuuuuu:60000")
    assertTrue(clock.runNext())
    assertEquals("2uuuuuuu:660000", clock.resampled.last())
    while (clock.runNext()) Unit
    assertEquals(20, clock.resampled.size)
    assertEquals("2uuuuuuu:1800000", clock.resampled.last())
    clock.update("background>active>background", "2uuuuuuu:300000")
    clock.update("background>active>background", "2uuuuuuu:0")
    assertTrue(clock.runNext())
    assertEquals("2uuuuuuu:60000", clock.resampled.last())
  }

  @Test
  fun restartsTheWindowOnEveryFreshBackgroundSessionEvenWhenTheTrailAndReportRepeat() {
    val clock = FakeScheduler()
    clock.update("active>background", "2uuuuuuu:0")
    clock.update("background>active>background", "2uuuuuuu:0")
    repeat(5) { assertTrue(clock.runNext()) }
    assertEquals("2uuuuuuu:300000", clock.resampled.last())
    clock.update("background>active>background", "2uuuuuuu:0")
    assertTrue(clock.runNext())
    assertEquals("2uuuuuuu:60000", clock.resampled.last())
    clock.update("background>active>background", "2uuuuuuu:0")
    assertTrue(clock.runNext())
    assertEquals("2uuuuuuu:60000", clock.resampled.last())
  }

  @Test
  fun measuresBackgroundTimeAndTheLimitAcrossDeepSleep() {
    val clock = FakeScheduler()
    clock.update("background", "2uuuuuuu:0")
    assertTrue(clock.runNext())
    clock.now += 600_000
    assertTrue(clock.runNext())
    assertEquals(listOf("2uuuuuuu:60000", "2uuuuuuu:720000"), clock.resampled)
    clock.now += 1_200_000
    assertTrue(clock.runNext())
    assertEquals(2, clock.resampled.size)
    assertTrue(clock.tasks.isEmpty())
  }

  @Test
  fun nativeResamplesKeepTheOriginalBackgroundAnchorAndStopAfterTheLimit() {
    assertEquals(40_000L, CrashScene.backgroundSince(null, "2uuuuuuu:60000", 100_000))
    assertEquals(40_000L, CrashScene.backgroundSince(40_000, "2uuuuuuu:1000", 200_000))
    assertEquals(20_000L, CrashScene.backgroundSince(40_000, "2uuuuuuu:180000", 200_000))
    assertEquals(40_000L, CrashScene.backgroundSince(40_000, "2uuuuuuu", 200_000))
    assertEquals(100_000L, CrashScene.backgroundSince(null, "2uuuuuuu", 100_000))
    assertEquals(100_000L, CrashScene.backgroundSince(null, "2uuuuuuu:900000", 100_000))
    assertEquals("2uuuuuuu:120000", CrashScene.resampleWork("2104u0u0", 40_000, 160_000, 1_800_000))
    assertEquals("3uuuuuuu:0", CrashScene.resampleWork("", 40_000, 40_000, 1_800_000))
    assertNull(CrashScene.resampleWork("2uuuuuuu", 40_000, 1_840_001, 1_800_000))
    assertNull(CrashScene.resampleWork("2uuuuuuu", 40_000, 39_999, 1_800_000))
  }
}
