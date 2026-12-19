package app.cindy.crashdiagnostics

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CrashDiagnosticsLogicTest {
  @Test
  fun classifiesCrashAndAbnormalExitReasonsOnly() {
    assertEquals("java_crash", CrashDiagnosticsLogic.classifyExitReason(CrashDiagnosticsLogic.EXIT_REASON_CRASH))
    assertEquals("native_crash", CrashDiagnosticsLogic.classifyExitReason(CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE))
    assertEquals("anr", CrashDiagnosticsLogic.classifyExitReason(CrashDiagnosticsLogic.EXIT_REASON_ANR))
    assertEquals("low_memory", CrashDiagnosticsLogic.classifyExitReason(CrashDiagnosticsLogic.EXIT_REASON_LOW_MEMORY))
    assertEquals("excessive_resource", CrashDiagnosticsLogic.classifyExitReason(CrashDiagnosticsLogic.EXIT_REASON_EXCESSIVE_RESOURCE_USAGE))
    assertEquals("init_failure", CrashDiagnosticsLogic.classifyExitReason(CrashDiagnosticsLogic.EXIT_REASON_INITIALIZATION_FAILURE))
    assertEquals("signaled", CrashDiagnosticsLogic.classifyExitReason(CrashDiagnosticsLogic.EXIT_REASON_SIGNALED))
    assertNull(CrashDiagnosticsLogic.classifyExitReason(1))
    assertNull(CrashDiagnosticsLogic.classifyExitReason(10))
    assertNull(CrashDiagnosticsLogic.classifyExitReason(11))
  }

  @Test
  fun formatsJavaStackWithoutExceptionMessageAndRedactsSensitiveTraceLines() {
    val root = IllegalStateException("Bearer secret-token-123 user@example.com https://api.secret.test/v1/chat")
    val wrapped = RuntimeException("password=supersecret /Users/alice/private.txt", root)
    val frames = CrashDiagnosticsLogic.formatSafeJavaStack(wrapped)
    val joined = frames.joinToString("\n")

    assertTrue(joined.contains("java.lang.RuntimeException"))
    assertTrue(joined.contains("Caused by: java.lang.IllegalStateException"))
    assertFalse(joined.contains("secret-token"))
    assertFalse(joined.contains("supersecret"))
    assertFalse(joined.contains("user@example.com"))
    assertFalse(joined.contains("/Users/alice"))

    val trace = CrashDiagnosticsLogic.sanitizeTraceSummary(
      """
      Authorization: Bearer top-secret
      main tid=1 token=abc123456 at https://example.com/private?a=1
      contact alice@example.com path /data/user/0/app.cindy/files/secret.db
      backtrace: #00 pc 00001234 libc.so
      """.trimIndent(),
    )
    assertNotNull(trace)
    assertTrue(trace!!.contains("[redacted credential header]"))
    assertTrue(trace.contains("[redacted-url]"))
    assertTrue(trace.contains("[redacted-email]"))
    assertTrue(trace.contains("/[redacted-path]"))
    assertTrue(trace.contains("backtrace: #00 pc 00001234 libc.so"))
    assertFalse(trace.contains("top-secret"))
    assertFalse(trace.contains("abc123456"))
    assertFalse(trace.contains("alice@example.com"))
  }

  @Test
  fun mergesPendingJavaCrashWithMatchingExitInfoAndRespectsClearBoundary() {
    val now = 1_750_000_000_000L
    val pending = PendingJavaCrash(
      timestampMs = now - 5_000L,
      pid = 4201,
      exceptionClass = "java.lang.NullPointerException",
      threadName = "mqt_js_1",
      stackFrames = listOf("java.lang.NullPointerException", "  at app.cindy.Main.run(Main.kt:42)"),
    )
    val exit = HistoricalExitSnapshot(
      timestampMs = now - 4_200L,
      pid = 4201,
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
      status = 1,
      importance = 100,
      pssKb = 300_000L,
      rssKb = 350_000L,
      traceSummary = null,
    )
    val oldClearedExit = HistoricalExitSnapshot(
      timestampMs = now - 100_000L,
      pid = 3100,
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_ANR,
      status = 0,
      importance = 100,
      pssKb = 200_000L,
      rssKb = 200_000L,
      traceSummary = "main blocked",
    )

    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(clearedBeforeMs = now - 50_000L),
      pendingJavas = listOf(pending),
      exitSnapshots = listOf(exit, oldClearedExit),
      nowMs = now,
    )

    assertEquals(1, merged.records.size)
    val record = merged.records.single()
    assertEquals("exit_info", record.source)
    assertEquals("java_crash", record.reason)
    assertEquals("java.lang.NullPointerException", record.exceptionClass)
    assertEquals("mqt_js_#", record.threadName)
    assertEquals("256m-512m", record.pssBucket)
    assertTrue(record.foreground)
    assertTrue(record.detailTrace!!.contains("Main.kt:42"))
    assertFalse(record.autoReported)

    val acked = CrashDiagnosticsLogic.acknowledgeRecords(merged, setOf(record.id))
    assertTrue(acked.records.single().autoReported)

    val roundTripped = CrashDiagnosticsLogic.decodeCrashHistory(CrashDiagnosticsLogic.encodeCrashHistory(acked))
    assertEquals(acked, roundTripped)
  }

  @Test
  fun enforcesMaxRecordCountAndSevenDayRetention() {
    val now = 1_750_000_000_000L
    val exits = (1..7).map { idx ->
      HistoricalExitSnapshot(
        timestampMs = now - idx * 60_000L,
        pid = 1000 + idx,
        reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE,
        status = 11,
        importance = 100,
        pssKb = 600_000L,
        rssKb = 650_000L,
        traceSummary = "signal 11 frame #$idx",
      )
    } + HistoricalExitSnapshot(
      timestampMs = now - CrashDiagnosticsLogic.RETENTION_MS - 1_000L,
      pid = 999,
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_LOW_MEMORY,
      status = 9,
      importance = 400,
      pssKb = 1_200_000L,
      rssKb = 1_200_000L,
      traceSummary = null,
    )

    val state = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(),
      pendingJavas = emptyList(),
      exitSnapshots = exits,
      nowMs = now,
    )

    assertEquals(CrashDiagnosticsLogic.MAX_STORED_RECORDS, state.records.size)
    assertTrue(state.records.none { it.pid == 999 })
    assertEquals(1001, state.records.first().pid)
    assertEquals("512m-1g", state.records.first().pssBucket)
  }

  @Test
  fun extractsSafeTokensFromRealProtobufNativeTombstoneAndStripsJavaExitMessage() {
    val asciiDominatedProtobuf = (
      "\u0012\u0020build_fingerprint:google/panther/14" +
      "\u0022\u0025abort_message: private user prompt text" +
      "\u001a\u0007SIGSEGV\u0022\u000bSEGV_MAPERR" +
      "\u0012\u0024/data/app/~~abc/lib/arm64/libhermes.so(" +
      "\u0025_ZN6hermes2vm11Interpreter8execImplEv" +
      "\u0022\u0012Bearer secret-xyz"
    ).toByteArray(Charsets.UTF_8)

    val nativeSummary = CrashDiagnosticsLogic.extractExitTraceSummary(
      rawBytes = asciiDominatedProtobuf,
      description = "Native crash in /storage/emulated/0/Download/private-tax.pdf",
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE,
    )

    assertNotNull(nativeSummary)
    assertTrue(nativeSummary!!.contains("SIGSEGV"))
    assertTrue(nativeSummary.contains("SEGV_MAPERR"))
    assertTrue(nativeSummary.contains("libhermes.so"))
    assertTrue(nativeSummary.contains("_ZN6hermes2vm11Interpreter8execImplEv"))
    assertFalse(nativeSummary.contains("private user prompt text"))
    assertFalse(nativeSummary.contains("secret-xyz"))
    assertFalse(nativeSummary.contains("private-tax.pdf"))

    val javaSummary = CrashDiagnosticsLogic.extractExitTraceSummary(
      rawBytes = null,
      description = "java.lang.IllegalStateException: Failed on message from Alice",
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
    )
    assertEquals("description: java.lang.IllegalStateException", javaSummary)
    assertFalse(javaSummary!!.contains("Alice"))
  }

  @Test
  fun preservesMergedJavaStackAcrossSubsequentReadsWhenExitDescriptionIsNonNull() {
    val now = 1_750_000_000_000L
    val frames = listOf("java.lang.NullPointerException") +
      (1..23).map { index -> "  at app.cindy.Screen.step$index(Screen.kt:$index)" }
    val pending = PendingJavaCrash(
      timestampMs = now - 5_000L,
      pid = 5100,
      exceptionClass = "java.lang.NullPointerException",
      threadName = "main",
      stackFrames = frames,
    )
    val exit = HistoricalExitSnapshot(
      timestampMs = now - 4_500L,
      pid = 5100,
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
      status = 1,
      importance = 100,
      pssKb = 250_000L,
      rssKb = 260_000L,
      traceSummary = "description: java.lang.NullPointerException",
    )

    val firstRead = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(),
      pendingJavas = listOf(pending),
      exitSnapshots = listOf(exit),
      nowMs = now,
    )
    val secondRead = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = firstRead,
      pendingJavas = emptyList(),
      exitSnapshots = listOf(exit),
      nowMs = now + 10_000L,
    )

    val retained = secondRead.records.single()
    assertNotNull(retained.detailTrace)
    assertTrue(retained.detailTrace!!.contains("Screen.kt:1"))
    assertTrue(retained.detailTrace!!.contains("Screen.kt:23"))
    assertFalse(retained.detailTrace!!.startsWith("description:"))
  }

  @Test
  fun prioritizesSignalsEngineLibrariesAndSymbolsOverEarlierSystemLibraryNoise() {
    val systemNoise = (1..40).joinToString("\u0000") { idx -> "/system/lib64/libsys$idx.so" }
    val longSymbols = (1..10).joinToString("\u0000") { idx ->
      "_ZN6hermes2vm11Interpreter24veryLongDiagnosticSymbolNameForChunkTest${idx}Ev"
    }
    val payload = (
      systemNoise +
      "\u0000/system/lib64/libc.so\u0000/apex/com.android.art/lib64/libart.so" +
      "\u001a\u0007SIGSEGV\u0022\u000bSEGV_MAPERR" +
      "\u0012\u0024/data/app/~~abc/lib/arm64/libhermes.so(" +
      "\u0025_ZN6hermes2vm11Interpreter8execImplEv\u0000" +
      longSymbols
    ).toByteArray(Charsets.UTF_8)

    val summary = CrashDiagnosticsLogic.extractExitTraceSummary(
      rawBytes = payload,
      description = null,
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE,
    )

    assertNotNull(summary)
    assertTrue(summary!!.contains("SIGSEGV"))
    assertTrue(summary.contains("SEGV_MAPERR"))
    assertTrue(summary.contains("libhermes.so"))
    assertTrue(summary.contains("_ZN6hermes2vm11Interpreter8execImplEv"))
    assertTrue(summary.contains("_ZN6hermes2vm11Interpreter24veryLongDiagnosticSymbolNameForChunkTest10Ev"))
    assertTrue(summary.contains("libsys1.so"))
  }

  @Test
  fun keepsAllPendingJavaCrashesWhenNoExitSnapshotsExist() {
    val now = 1_759_600_000_000L
    val first = PendingJavaCrash(
      timestampMs = now - 45_000L,
      pid = 8864,
      exceptionClass = "android.app.RemoteServiceException",
      threadName = "main",
      stackFrames = listOf(
        "android.app.RemoteServiceException",
        "  at android.app.ActivityThread.deliverResults(ActivityThread.java:1)",
      ),
    )
    val second = PendingJavaCrash(
      timestampMs = now - 4_000L,
      pid = 9584,
      exceptionClass = "android.app.RemoteServiceException",
      threadName = "main",
      stackFrames = listOf(
        "android.app.RemoteServiceException",
        "  at android.os.Handler.dispatchMessage(Handler.java:2)",
      ),
    )

    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(),
      pendingJavas = listOf(first, second),
      exitSnapshots = emptyList(),
      nowMs = now,
    )

    assertEquals(2, merged.records.size)
    assertEquals(listOf(9584, 8864), merged.records.map { it.pid })
    assertTrue(merged.records.all { it.source == "uncaught_java" && it.reason == "java_crash" })
    assertTrue(
      merged.records.all {
        it.exceptionClass == "android.app.RemoteServiceException" && it.threadName == "main"
      },
    )
    assertTrue(merged.records[0].detailTrace!!.contains("Handler.java:2"))
    assertTrue(merged.records[1].detailTrace!!.contains("ActivityThread.java:1"))

    val repeated = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = merged,
      pendingJavas = emptyList(),
      exitSnapshots = emptyList(),
      nowMs = now + 5_000L,
    )
    assertEquals(merged.records, repeated.records)
  }

  @Test
  fun mergesDuplicateExitSummariesOfSameJavaCrashIntoOneRecordAcrossReads() {
    val crashAt = 1_759_591_405_178L
    val firstExitAt = crashAt + 4L
    val delayedExitAt = crashAt + 30_373L
    val secondCrashAt = crashAt + 49_293L
    val secondExitAt = secondCrashAt + 5L
    val now = secondExitAt + 30_000L
    val exceptionClass = "android.app.RemoteServiceException\$CrashedByAdbException"
    val firstPending = PendingJavaCrash(
      timestampMs = crashAt,
      pid = 20920,
      exceptionClass = exceptionClass,
      threadName = "main",
      stackFrames = listOf(exceptionClass) +
        (1..10).map { idx -> "  at android.app.ActivityThread.frame$idx(ActivityThread.java:$idx)" },
    )
    val secondPending = PendingJavaCrash(
      timestampMs = secondCrashAt,
      pid = 23423,
      exceptionClass = exceptionClass,
      threadName = "main",
      stackFrames = listOf(exceptionClass, "  at android.os.Looper.loop(Looper.java:2)"),
    )
    val exits = listOf(
      HistoricalExitSnapshot(
        timestampMs = delayedExitAt,
        pid = 20920,
        reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
        status = 0,
        importance = 100,
        pssKb = 300_000L,
        rssKb = 320_000L,
        traceSummary = "description: crash",
      ),
      HistoricalExitSnapshot(
        timestampMs = firstExitAt,
        pid = 20920,
        reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
        status = 0,
        importance = 100,
        pssKb = 300_000L,
        rssKb = 320_000L,
        traceSummary = "description: crash",
      ),
      HistoricalExitSnapshot(
        timestampMs = secondExitAt,
        pid = 23423,
        reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
        status = 0,
        importance = 100,
        pssKb = 310_000L,
        rssKb = 330_000L,
        traceSummary = "description: crash",
      ),
    )

    val firstRead = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(),
      pendingJavas = listOf(firstPending, secondPending),
      exitSnapshots = exits,
      nowMs = now,
    )

    assertEquals(2, firstRead.records.size)
    assertEquals(listOf(23423, 20920), firstRead.records.map { it.pid })
    assertTrue(firstRead.records.all { it.source == "exit_info" && it.reason == "java_crash" })
    assertTrue(firstRead.records.all { it.exceptionClass == exceptionClass && it.threadName == "main" })
    val firstCrashRecord = firstRead.records.first { it.pid == 20920 }
    assertEquals(firstExitAt, firstCrashRecord.timestampMs)
    assertTrue(firstCrashRecord.detailTrace!!.contains(" at android.app.ActivityThread.frame10(ActivityThread.java:10)"))

    val acked = CrashDiagnosticsLogic.acknowledgeRecords(firstRead, setOf(firstCrashRecord.id))
    val secondRead = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = acked,
      pendingJavas = emptyList(),
      exitSnapshots = exits,
      nowMs = now + 10_000L,
    )
    assertEquals(acked.records, secondRead.records)

    val thirdRead = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = secondRead,
      pendingJavas = emptyList(),
      exitSnapshots = exits,
      nowMs = now + 20_000L,
    )
    assertEquals(acked.records, thirdRead.records)
  }

  @Test
  fun doesNotMergeExitSummariesByPidAloneWithoutPendingJavaCrash() {
    val now = 1_750_000_000_000L
    val exits = listOf(
      HistoricalExitSnapshot(
        timestampMs = now - 30_000L,
        pid = 7000,
        reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
        status = 0,
        importance = 100,
        pssKb = 0L,
        rssKb = 0L,
        traceSummary = "description: crash",
      ),
      HistoricalExitSnapshot(
        timestampMs = now - 5_000L,
        pid = 7000,
        reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
        status = 0,
        importance = 100,
        pssKb = 0L,
        rssKb = 0L,
        traceSummary = "description: crash",
      ),
    )

    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(),
      pendingJavas = emptyList(),
      exitSnapshots = exits,
      nowMs = now,
    )

    assertEquals(2, merged.records.size)
  }

  @Test
  fun respectsClearBoundaryForAllPendingJavaCrashes() {
    val now = 1_750_000_000_000L
    fun pending(ts: Long, pid: Int) = PendingJavaCrash(
      timestampMs = ts,
      pid = pid,
      exceptionClass = "java.lang.IllegalStateException",
      threadName = "main",
      stackFrames = listOf("java.lang.IllegalStateException"),
    )

    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(clearedBeforeMs = now - 20_000L),
      pendingJavas = listOf(pending(now - 30_000L, 1001), pending(now - 5_000L, 1002)),
      exitSnapshots = emptyList(),
      nowMs = now,
    )

    assertEquals(listOf(1002), merged.records.map { it.pid })
  }

  @Test
  fun foldsLegacyUncaughtJavaRecordIntoLaterMatchedExitSnapshot() {
    val now = 1_750_000_000_000L
    val crashAt = now - 60_000L
    val legacy = NativeCrashRecord(
      id = "java:$crashAt:4100",
      source = "uncaught_java",
      timestampMs = crashAt,
      pid = 4100,
      reason = "java_crash",
      status = 0,
      foreground = true,
      pssBucket = null,
      exceptionClass = "java.lang.IllegalStateException",
      threadName = "main",
      detailTrace = "java.lang.IllegalStateException\n  at app.cindy.Main.run(Main.kt:7)",
      autoReported = true,
    )
    val exit = HistoricalExitSnapshot(
      timestampMs = crashAt + 3_000L,
      pid = 4100,
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_CRASH,
      status = 1,
      importance = 100,
      pssKb = 300_000L,
      rssKb = 320_000L,
      traceSummary = "description: java.lang.IllegalStateException",
    )

    val merged = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = CrashHistoryState(records = listOf(legacy)),
      pendingJavas = emptyList(),
      exitSnapshots = listOf(exit),
      nowMs = now,
    )

    val record = merged.records.single()
    assertEquals("exit:${crashAt + 3_000L}:4100", record.id)
    assertEquals("exit_info", record.source)
    assertEquals("java.lang.IllegalStateException", record.exceptionClass)
    assertEquals("main", record.threadName)
    assertTrue(record.detailTrace!!.contains("Main.kt:7"))
    assertTrue(record.autoReported)
  }
}
