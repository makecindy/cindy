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
    assertEquals(ThreadStat("mqt_v_js", 1234L, 9_001L, 234L), ThreadCpu.parseStat(stat(77, "mqt_v_js", 1000, 234, 9_001)))
    assertEquals(ThreadStat("a) b (c", 7L, 5L, 4L), ThreadCpu.parseStat(stat(78, "a) b (c", 3, 4, 5)))
    assertEquals(ThreadStat("main", 42L, null, 12L), ThreadCpu.parseStat("10 (main) S 1 2 3 4 5 6 7 8 9 10 30 12 0 0"))
    assertNull(ThreadCpu.parseStat("79 (short) S 1 2"))
    assertNull(ThreadCpu.parseStat("garbage"))
    val names = mapOf(
      "mqt_v_js" to "js", "mqt_js" to "js", "mqt_v_native" to "modules", "mqt_native_modu" to "modules",
      "RenderThread" to "render", "HeapTaskDaemon" to "gc", "OkHttp TaskRunn" to "net",
      "example.com/..." to "net", "e.com/... write" to "net", "p a.example.com" to "other",
      "cindy-agent-net" to "net", "agent-net-dns" to "net", "Chrome_IOThread" to "webview",
      "ThreadPoolForeg" to "webview", "AudioTrack" to "media", "binder:1234_2" to "binder", "Jit thread pool" to "art",
      "TapHttpAsyncTas" to "tap", "pool-3-thread-1" to "pool", "DefaultDispatch" to "kotlin", "DefaultExecutor" to "kotlin",
      "ncFunctionQueue" to "expo", "glide-source-th" to "image", "CindyCrashScene" to "cindy", "cindy-gunzip" to "cindy",
      "unlisted" to "other",
    )
    names.forEach { (comm, kind) -> assertEquals(comm, kind, ThreadCpu.kinds[ThreadCpu.classify(2, 1, comm)]) }
    assertEquals("ui", ThreadCpu.kinds[ThreadCpu.classify(1, 1, "mqt_v_js")])
  }

  @Test
  fun separatesNativeThreadsThatInheritTheirCreatorName() {
    val root = Files.createTempDirectory("proc").toFile()
    try {
      val tasks = File(root, "task")
      fun thread(tid: Int, comm: String, start: Long) =
        File(tasks, "$tid").apply { mkdirs() }.resolve("stat").writeText(stat(tid, comm, 1, 1, start))
      thread(10, "app.cindy.phone", 100)
      thread(11, "app.cindy.phone", 200)
      thread(12, "ncFunctionQueue", 150)
      thread(13, "ncFunctionQueue", 300)
      thread(16, "ncFunctionQueue", 150)
      thread(17, "expo-updates-1", 170)
      thread(18, "expo-updates-1", 320)
      thread(14, "DefaultDispatch", 160)
      thread(15, "DefaultDispatch", 310)
      val process = File(root, "stat").apply { writeText(stat(10, "app.cindy.phone", 6, 6, 100)) }
      fun kinds(queues: Set<Int>) =
        ThreadCpu.read(tasks, process, 10, expoQueues = { queues })!!.threads.mapValues { ThreadCpu.kinds[it.value.kind] }
      val reloaded = mapOf(
        10 to "ui", 11 to "inherit", 12 to "expo", 13 to "expo", 14 to "kotlin", 15 to "kotlin", 16 to "inherit",
        17 to "expo", 18 to "expo",
      )
      assertEquals(reloaded, kinds(setOf(12, 13)))
      assertEquals(reloaded + (16 to "expo"), kinds(emptySet()))
    } finally {
      root.deleteRecursively()
    }
  }

  @Test
  fun tellsOneSpinningThreadFromManySmallOnesAndSystemTimeFromUserTime() {
    val idle = snapshot(0, 1 to ThreadTicks(3, 0, 1), 2 to ThreadTicks(12, 0, 2), 3 to ThreadTicks(12, 0, 3))
    val spin = snapshot(1_000, 1 to ThreadTicks(3, 20, 1), 2 to ThreadTicks(12, 970, 2, system = 600), 3 to ThreadTicks(12, 10, 3))
    assertEquals(BusiestThread(3, 2), ThreadCpu.busiest(idle, spin, 12))
    val spread = snapshot(1_000, 1 to ThreadTicks(3, 0, 1), 2 to ThreadTicks(12, 490, 2), 3 to ThreadTicks(12, 510, 3))
    assertEquals(BusiestThread(2, 0), ThreadCpu.busiest(idle, spread, 12))
    val used = snapshot(500, 2 to ThreadTicks(12, 500, 2, system = 500))
    val reused = snapshot(1_500, 2 to ThreadTicks(12, 1_000, 9, system = 800))
    assertEquals(BusiestThread(3, 3), ThreadCpu.busiest(used, reused, 12))
    assertNull(ThreadCpu.busiest(used.copy(complete = false), reused, 12))
    assertNull(ThreadCpu.busiest(null, spin, 12))
    assertNull(ThreadCpu.busiest(idle, spin, null))
    assertNull(ThreadCpu.busiest(idle, idle, 0))
    assertNull(ThreadCpu.busiest(idle, spin.copy(processTicks = null), 12))
  }

  @Test
  fun reportsNoBusiestThreadWhenItIsOutsideTheDominantKindOrMayBeMissing() {
    val before = snapshot(0)
    val mixed = snapshot(1_000, 1 to ThreadTicks(13, 300, 1), 2 to ThreadTicks(13, 300, 2), 3 to ThreadTicks(6, 400, 3, system = 400))
    assertEquals(13, ThreadCpu.summarize(before, mixed, 10).dominant)
    assertNull(ThreadCpu.busiest(before, mixed, 13))
    val pool = (1..5).map { it to ThreadTicks(13, 149, it.toLong()) }.toTypedArray()
    val exited = snapshot(1_000, *pool)
    assertEquals(13, ThreadCpu.summarize(before, exited, 10).dominant)
    assertNull(ThreadCpu.busiest(before, exited, 13))
    val spinning = snapshot(1_000, 1 to ThreadTicks(13, 800, 1, system = 100), 2 to ThreadTicks(6, 50, 2))
    assertEquals(BusiestThread(3, 0), ThreadCpu.busiest(before, spinning, 13))
  }

  @Test
  fun reportsNoBusiestThreadWhenProcessCpuDidNotAdvanceBeyondTickRounding() {
    val before = snapshot(100, 1 to ThreadTicks(13, 49, 1), 2 to ThreadTicks(13, 49, 2))
    for (ticks in 1L..4L) {
      val after = snapshot(100, 1 to ThreadTicks(13, 49, 1), 2 to ThreadTicks(13, 49 + ticks, 2))
      assertEquals(ThreadSummary(13, 0), ThreadCpu.summarize(before, after, 10))
      assertNull(ThreadCpu.busiest(before, after, 13))
    }
  }

  @Test
  fun reportsNoBusiestThreadWhenAMissedOrExitedThreadCouldOutrankIt() {
    val quiet = (2..100).map { it to ThreadTicks(10, 0, it.toLong()) }.toTypedArray()
    val before = snapshot(0, 1 to ThreadTicks(13, 0, 1), *quiet)
    val missed = snapshot(30, 1 to ThreadTicks(13, 10, 1), *quiet, complete = false)
    assertEquals(13, ThreadCpu.summarize(before, missed, 10).dominant)
    assertNull(ThreadCpu.busiest(before, missed, 13))
    assertNull(ThreadCpu.busiest(before, missed.copy(complete = true), 13))
    val busy = snapshot(1_000, 1 to ThreadTicks(13, 1_000, 1), *quiet)
    assertEquals(BusiestThread(3, 0), ThreadCpu.busiest(before, busy, 13))
    assertNull(ThreadCpu.busiest(before, busy.copy(complete = false), 13))
  }

  @Test
  fun reportsTiedBusiestThreadsOnlyWhenTheyAgreeRegardlessOfOrder() {
    val user = 1 to ThreadTicks(13, 500, 1)
    val kernel = 2 to ThreadTicks(13, 500, 2, system = 400)
    assertNull(ThreadCpu.busiest(snapshot(0), snapshot(1_000, user, kernel), 13))
    assertNull(ThreadCpu.busiest(snapshot(0), snapshot(1_000, kernel, user), 13))
    assertEquals(BusiestThread(2, 0), ThreadCpu.busiest(snapshot(0), snapshot(1_000, user, 2 to ThreadTicks(13, 500, 2)), 13))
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
      assertEquals(ThreadSnapshot(mapOf(10 to ThreadTicks(3, 10, 100, 5), 11 to ThreadTicks(1, 9, 101, 1)), 42, true), full)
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
    val threads = ThreadEvidence(ThreadSummary(18, 61_000), native = true, busiest = BusiestThread(3, 1))
    val encoded = CrashScene.encode(
      "active>background", "home>session>settings>plugins", now - 30_000, 1, 100, version, "2uuuuuuu", now - 900_000,
      cpuMs = 45_000, intervalMs = 60_000, backgroundMs = 600_000, service = "none", threads = threads,
    )!!
    assertTrue(encoded.startsWith("c4:"))
    assertTrue(encoded.toByteArray(Charsets.US_ASCII).size <= 128)
    val work = CrashScene.decode(encoded, now)!!.work!!
    assertEquals(
      "cpu=15000/60000|bg=300000|svc=none|link=online|win=u|q=u/u|rc=u|retry=u|io=u|to=u|thr=cindy|js=60000|by=native|top=75/25",
      work,
    )
    assertTrue(work.length <= 160)
    val unknown = CrashScene.encode("background", "home", now, 1, 100, threads = ThreadEvidence(ThreadSummary(null, null), false))!!
    assertTrue(CrashScene.decode(unknown, now)!!.work!!.endsWith("|thr=u|js=u|by=js|top=u/u"))
    val legacy = CrashScene.encode("active", "home", now, 1, 100, counters = "2uuuuuuu")!!
    assertTrue(legacy.startsWith("c2:"))
    assertFalse(CrashScene.decode(legacy, now)!!.work!!.contains("thr="))
    assertNull(CrashScene.decode(legacy.replaceFirst("c2:", "c4:"), now)!!.work)
    assertNull(CrashScene.decode(encoded.replaceFirst("c4:", "c2:"), now)!!.work)
    assertNull(CrashScene.decode(encoded.replaceFirst("c4:", "c3:"), now)!!.work)
    val released = "c3:" + legacy.removePrefix("c2:") + "a3n"
    assertTrue(CrashScene.decode(released, now)!!.work!!.endsWith("|thr=other|js=100|by=native"))
    val longest = CrashScene.encode(
      "active", "home", now, 1, 100, version, "19999999", now - 900_000, 9_000_000, 9_000_000, 9_000_000, "multiple",
      ThreadEvidence(ThreadSummary(ThreadCpu.kinds.indexOf("webview"), 9_000_000), true, BusiestThread(3, 3)),
    )!!
    assertTrue(CrashScene.decode(longest, now)!!.work!!.length <= 160)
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

  private inner class ThreadedSampling(vararg snapshots: ThreadSnapshot) {
    private val pending = snapshots.toMutableList()
    val clock = FakeScheduler()
    val failures = ArrayList<String>()
    val threads = ThreadSampler({ 10L }, { pending.removeAt(0) }, { failures.add(it.javaClass.simpleName) })
    var work: String? = null

    private fun publish(native: Boolean) {
      val scene = CrashScene.encode(
        "active>background", "home", now, 1, 100, cpuMs = 45_000, intervalMs = 60_000, threads = threads.sample(native),
      )
      work = CrashScene.decode(scene, now)!!.work
    }

    fun background() = clock.resampler.update("active>background", "2uuuuuuu:0", { publish(false) }, { publish(true) })
  }

  private val corrupt = snapshot(1_000, 1 to ThreadTicks(99, 1_000, 1))
  private val recovered = snapshot(2_000, 1 to ThreadTicks(13, 1_000, 1), 2 to ThreadTicks(6, 1_000, 2))

  @Test
  fun keepsTheSceneAndTheNextResampleWhenThreadStatisticsFailOnAJsUpdate() {
    val sampling = ThreadedSampling(snapshot(0), corrupt, recovered)
    sampling.background()
    sampling.background()
    assertEquals(1, sampling.failures.size)
    assertTrue(sampling.work!!.startsWith("cpu=15000/60000|"))
    assertFalse(sampling.work!!.contains("thr="))
    assertEquals(1, sampling.clock.tasks.size)
    assertTrue(sampling.clock.runNext())
    assertTrue(sampling.work!!.endsWith("|thr=net|js=0|by=native|top=75/0"))
  }

  @Test
  fun keepsTheSceneAndTheNextResampleWhenThreadStatisticsFailOnANativeResample() {
    val sampling = ThreadedSampling(snapshot(0), corrupt, recovered)
    sampling.background()
    assertTrue(sampling.clock.runNext())
    assertEquals(1, sampling.failures.size)
    assertTrue(sampling.work!!.startsWith("cpu=15000/60000|"))
    assertFalse(sampling.work!!.contains("thr="))
    assertEquals(1, sampling.clock.tasks.size)
    assertTrue(sampling.clock.runNext())
    assertTrue(sampling.work!!.endsWith("|thr=net|js=0|by=native|top=75/0"))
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
