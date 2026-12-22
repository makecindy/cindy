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
    assertEquals("mqt_v_js" to 1234L, ThreadCpu.parseStat("77 (mqt_v_js) S 1 2 3 4 5 6 7 8 9 10 1000 234 0 0 20 0 1 0"))
    assertEquals("a) b (c" to 7L, ThreadCpu.parseStat("78 (a) b (c) R 1 2 3 4 5 6 7 8 9 10 3 4 0 0"))
    assertNull(ThreadCpu.parseStat("79 (short) S 1 2"))
    assertNull(ThreadCpu.parseStat("garbage"))
    val names = mapOf(
      "mqt_v_js" to "js", "mqt_js" to "js", "mqt_v_native" to "modules", "mqt_native_modu" to "modules",
      "RenderThread" to "render", "HeapTaskDaemon" to "gc", "OkHttp https://" to "net", "Chrome_IOThread" to "webview",
      "ThreadPoolForeg" to "webview", "AudioTrack" to "media", "binder:1234_2" to "binder", "Jit thread pool" to "other",
    )
    names.forEach { (comm, kind) -> assertEquals(comm, kind, ThreadCpu.kinds[ThreadCpu.classify(2, 1, comm)]) }
    assertEquals("ui", ThreadCpu.kinds[ThreadCpu.classify(1, 1, "mqt_v_js")])
  }

  @Test
  fun reportsDominantBackgroundThreadAndJsTimeSinceTheLastBackgroundSample() {
    val current = mapOf(
      1 to ThreadTicks(3, 110), 2 to ThreadTicks(1, 50), 3 to ThreadTicks(6, 400), 9 to ThreadTicks(7, 30),
    )
    assertEquals(ThreadSummary(null, null), ThreadCpu.summarize(null, current, 10))
    assertEquals(ThreadSummary(6, 400), ThreadCpu.summarize(mapOf(1 to 100L, 2 to 10L, 3 to 0L), current, 10))
    assertEquals(ThreadSummary(0, 0), ThreadCpu.summarize(current.mapValues { it.value.ticks }, current, 10))
    assertEquals(ThreadSummary(null, null), ThreadCpu.summarize(emptyMap(), null, 10))
    assertEquals(ThreadSummary(null, null), ThreadCpu.summarize(emptyMap(), current, 0))
  }

  @Test
  fun readsOnlyNumericTaskDirectories() {
    val root = Files.createTempDirectory("tasks").toFile()
    try {
      File(root, "10").apply { mkdirs() }.resolve("stat").writeText("10 (main) S 1 2 3 4 5 6 7 8 9 10 5 5 0 0")
      File(root, "11").apply { mkdirs() }.resolve("stat").writeText("11 (mqt_v_js) S 1 2 3 4 5 6 7 8 9 10 8 1 0 0")
      File(root, "12").mkdirs()
      File(root, "self").apply { mkdirs() }.resolve("stat").writeText("13 (mqt_v_js) S 1 2 3 4 5 6 7 8 9 10 99 0 0 0")
      assertEquals(mapOf(10 to ThreadTicks(3, 10), 11 to ThreadTicks(1, 9)), ThreadCpu.read(root, 10))
      assertNull(ThreadCpu.read(File(root, "missing"), 10))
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
  fun nativeResamplesKeepTheOriginalBackgroundAnchorAndStopAfterTheLimit() {
    assertEquals(40_000L, CrashScene.backgroundSince(null, "2uuuuuuu:60000", 100_000))
    assertEquals(199_000L, CrashScene.backgroundSince(40_000, "2uuuuuuu:1000", 200_000))
    assertEquals(40_000L, CrashScene.backgroundSince(40_000, "2uuuuuuu", 200_000))
    assertEquals(100_000L, CrashScene.backgroundSince(null, "2uuuuuuu", 100_000))
    assertEquals(100_000L, CrashScene.backgroundSince(null, "2uuuuuuu:900000", 100_000))
    assertEquals("2uuuuuuu:120000", CrashScene.resampleWork("2104u0u0", 40_000, 160_000, 1_800_000))
    assertEquals("3uuuuuuu:0", CrashScene.resampleWork("", 40_000, 40_000, 1_800_000))
    assertNull(CrashScene.resampleWork("2uuuuuuu", 40_000, 1_840_001, 1_800_000))
    assertNull(CrashScene.resampleWork("2uuuuuuu", 40_000, 39_999, 1_800_000))
  }
}
