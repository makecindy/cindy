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
      pendingJava = listOf(pending),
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
    assertEquals(true, record.foreground)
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
    val exits = (1..CrashDiagnosticsLogic.MAX_STORED_RECORDS + 3).map { idx ->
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
      pendingJava = emptyList(),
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
      pendingJava = listOf(pending),
      exitSnapshots = listOf(exit),
      nowMs = now,
    )
    val secondRead = CrashDiagnosticsLogic.mergeCrashHistory(
      previous = firstRead,
      pendingJava = emptyList(),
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
    assertFalse(summary.contains("libsys1.so"))
    assertTrue(summary.contains("libc.so"))
  }

  @Test
  fun retriesMissingNativeTracesWithinBoundsWithoutDowngradingOrLosingMetadata() {
    val t0 = 1_750_000_000_000L
    val initial = HistoricalExitSnapshot(
      timestampMs = t0 - 2_000L,
      pid = 7001,
      reasonCode = CrashDiagnosticsLogic.EXIT_REASON_SIGNALED,
      status = 11,
      importance = 100,
      pssKb = 300_000L,
      rssKb = 320_000L,
      traceSummary = CrashDiagnosticsLogic.NATIVE_TRACE_MISSING,
      scene = "active|session|heap=low|age=1s",
      processClass = "main",
    )
    val s0 = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), listOf(initial), t0)
    val r0 = s0.records.single()
    assertEquals(CrashDiagnosticsLogic.NATIVE_TRACE_MISSING, r0.detailTrace)
    assertEquals(0, r0.traceRetries)
    assertEquals(t0, r0.lastTraceReadMs)
    assertFalse(CrashDiagnosticsLogic.shouldRetryMissingTrace(r0, t0 + 59_999L))
    assertFalse(CrashDiagnosticsLogic.shouldRetryMissingTrace(r0, t0 - 10_000L))
    assertTrue(CrashDiagnosticsLogic.shouldRetryMissingTrace(r0, t0 + 60_000L))
    assertFalse(CrashDiagnosticsLogic.shouldRetryMissingTrace(r0, initial.timestampMs + CrashDiagnosticsLogic.TRACE_RETRY_WINDOW_MS + 1L))

    val retrySnapshot = HistoricalExitSnapshot(
      timestampMs = initial.timestampMs,
      pid = initial.pid,
      reasonCode = initial.reasonCode,
      status = initial.status,
      importance = 0,
      pssKb = 0L,
      rssKb = 0L,
      traceSummary = CrashDiagnosticsLogic.NATIVE_TRACE_MISSING,
      traceRetry = true,
    )
    val s1 = CrashDiagnosticsLogic.mergeCrashHistory(s0, emptyList(), listOf(retrySnapshot), t0 + 60_000L)
    val r1 = s1.records.single()
    assertEquals(1, r1.traceRetries)
    assertEquals(true, r1.foreground)
    assertEquals("256m-512m", r1.pssBucket)
    assertEquals("active|session|heap=low|age=1s", r1.scene)
    assertEquals("main", r1.processClass)

    val s2 = CrashDiagnosticsLogic.mergeCrashHistory(
      s1, emptyList(), listOf(retrySnapshot.copy(traceSummary = CrashDiagnosticsLogic.NATIVE_TRACE_FAILED)), t0 + 120_000L,
    )
    assertEquals(2, s2.records.single().traceRetries)
    assertEquals(CrashDiagnosticsLogic.NATIVE_TRACE_FAILED, s2.records.single().detailTrace)
    val pending = org.json.JSONArray(CrashDiagnosticsLogic.encodeRecordsForBridge(s2.records, t0 + 120_000L))
    assertEquals(CrashDiagnosticsLogic.NATIVE_TRACE_MISSING, pending.getJSONObject(0).getString("detailTrace"))

    val s3 = CrashDiagnosticsLogic.mergeCrashHistory(s2, emptyList(), listOf(retrySnapshot), t0 + 180_000L)
    assertEquals(3, s3.records.single().traceRetries)
    assertEquals(CrashDiagnosticsLogic.NATIVE_TRACE_FAILED, s3.records.single().detailTrace)
    assertFalse(CrashDiagnosticsLogic.shouldRetryMissingTrace(s3.records.single(), t0 + 300_000L))

    val frames = "native-fault: tid=7001 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)"
    val resolved = CrashDiagnosticsLogic.mergeCrashHistory(
      s1, emptyList(), listOf(retrySnapshot.copy(traceSummary = frames)), t0 + 120_000L,
    )
    val resolvedRecord = resolved.records.single()
    assertEquals(frames, resolvedRecord.detailTrace)
    assertEquals(true, resolvedRecord.foreground)
    assertEquals("256m-512m", resolvedRecord.pssBucket)
    assertFalse(resolvedRecord.tracePendingReport(t0 + 120_000L))
    assertFalse(CrashDiagnosticsLogic.shouldRetryMissingTrace(resolvedRecord, t0 + 600_000L))

    val noDowngrade = CrashDiagnosticsLogic.mergeCrashHistory(
      resolved,
      emptyList(),
      listOf(
        retrySnapshot.copy(traceSummary = CrashDiagnosticsLogic.NATIVE_TRACE_MISSING),
        initial.copy(traceSummary = "native-trace: invalid_wire"),
      ),
      t0 + 240_000L,
    )
    assertEquals(frames, noDowngrade.records.single().detailTrace)

    val orphanRetry = CrashDiagnosticsLogic.mergeCrashHistory(
      CrashHistoryState(), emptyList(), listOf(retrySnapshot), t0 + 60_000L,
    )
    assertTrue(orphanRetry.records.isEmpty())
  }

  @Test
  fun handlesLegacyMissingRecordsAndMonotonicThreeBitAcknowledgements() {
    val t0 = 1_750_000_000_000L
    val legacyJson = """
      {"clearedBeforeMs":0,"records":[
        {"id":"exit:${t0 - 10_000L}:8001","source":"exit_info","timestampMs":${t0 - 10_000L},"pid":8001,"reason":"signaled","status":11,"foreground":true,"summaryMs":$t0,"detailTrace":"native-trace: missing","autoReported":true},
        {"id":"exit:${t0 - 90L * 3_600_000L}:8002","source":"exit_info","timestampMs":${t0 - 90L * 3_600_000L},"pid":8002,"reason":"signaled","status":11,"foreground":true,"summaryMs":${t0 - 89L * 3_600_000L},"detailTrace":"native-trace: missing","autoReported":true}
      ]}
    """.trimIndent()
    val decoded = CrashDiagnosticsLogic.decodeCrashHistory(legacyJson)
    val freshLegacy = decoded.records.first { it.pid == 8001 }
    val staleLegacy = decoded.records.first { it.pid == 8002 }
    assertTrue(CrashDiagnosticsLogic.shouldRetryMissingTrace(freshLegacy, t0 + 60_000L))
    assertFalse(CrashDiagnosticsLogic.shouldRetryMissingTrace(staleLegacy, t0 + 60_000L))

    val frames = "native-fault: tid=8001 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)"
    val upgraded = CrashDiagnosticsLogic.mergeCrashHistory(
      decoded,
      emptyList(),
      listOf(
        HistoricalExitSnapshot(
          timestampMs = freshLegacy.timestampMs,
          pid = 8001,
          reasonCode = CrashDiagnosticsLogic.EXIT_REASON_SIGNALED,
          status = 11,
          importance = 100,
          pssKb = 0L,
          rssKb = 0L,
          traceSummary = frames,
          processClass = "main",
          traceRetry = true,
        ),
      ),
      t0 + 60_000L,
    )
    val upRec = upgraded.records.first { it.pid == 8001 }
    assertTrue(upRec.autoReported)
    assertTrue(upRec.reportedMissingTrace)
    assertTrue(upRec.tracePendingReport(t0 + 120_000L))
    assertEquals("main", upRec.processClass)
    assertTrue(CrashDiagnosticsLogic.encodeRecordsForBridge(upgraded.records).contains("\"tracePendingReport\":true"))

    val ackedTrace = CrashDiagnosticsLogic.acknowledgeRecords(upgraded, setOf("trace:${upRec.id}"))
    assertTrue(ackedTrace.records.first { it.pid == 8001 }.autoReported)
    assertFalse(ackedTrace.records.first { it.pid == 8001 }.tracePendingReport(t0 + 120_000L))

    val outOfOrderStart = CrashDiagnosticsLogic.mergeCrashHistory(
      CrashHistoryState(),
      emptyList(),
      listOf(
        HistoricalExitSnapshot(
          timestampMs = t0 - 5_000L,
          pid = 8003,
          reasonCode = CrashDiagnosticsLogic.EXIT_REASON_SIGNALED,
          status = 11,
          importance = 100,
          pssKb = 300_000L,
          rssKb = 300_000L,
          traceSummary = CrashDiagnosticsLogic.NATIVE_TRACE_MISSING,
        ),
      ),
      t0,
    )
    val id3 = outOfOrderStart.records.single().id
    val resolvedBeforeAck = CrashDiagnosticsLogic.mergeCrashHistory(
      outOfOrderStart,
      emptyList(),
      listOf(
        HistoricalExitSnapshot(
          timestampMs = t0 - 5_000L,
          pid = 8003,
          reasonCode = CrashDiagnosticsLogic.EXIT_REASON_SIGNALED,
          status = 11,
          importance = 0,
          pssKb = 0L,
          rssKb = 0L,
          traceSummary = frames,
          traceRetry = true,
        ),
      ),
      t0 + 60_000L,
    )
    val traceAckFirst = CrashDiagnosticsLogic.acknowledgeRecords(resolvedBeforeAck, setOf("trace:$id3"))
    val mainAckLater = CrashDiagnosticsLogic.acknowledgeRecords(traceAckFirst, setOf(id3, "missing:$id3"))
    assertTrue(mainAckLater.records.single().autoReported)
    assertFalse(mainAckLater.records.single().tracePendingReport(t0 + 120_000L))
  }

  @Test
  fun classifiesProcessClassForLowMemorySignaledAndNativeCrashOnly() {
    val pkg = "app.cindy.mobile"
    assertEquals("main", CrashDiagnosticsLogic.processClass(pkg, pkg))
    assertEquals("webview", CrashDiagnosticsLogic.processClass("$pkg:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0", pkg))
    assertEquals("webview", CrashDiagnosticsLogic.processClass("$pkg:privileged_process0", pkg))
    assertEquals("webview", CrashDiagnosticsLogic.processClass("$pkg:WebViewHelper", pkg))
    assertEquals("other", CrashDiagnosticsLogic.processClass("$pkg:remote", pkg))
    assertEquals("unknown", CrashDiagnosticsLogic.processClass("", pkg))
    assertEquals("unknown", CrashDiagnosticsLogic.processClass(null, pkg))

    val now = 1_750_000_000_000L
    val exits = listOf(
      HistoricalExitSnapshot(now - 1000, 1, CrashDiagnosticsLogic.EXIT_REASON_LOW_MEMORY, 0, 400, 100_000, 100_000, null, processClass = "webview"),
      HistoricalExitSnapshot(now - 2000, 2, CrashDiagnosticsLogic.EXIT_REASON_SIGNALED, 11, 100, 300_000, 300_000, null, processClass = "main"),
      HistoricalExitSnapshot(now - 3000, 3, CrashDiagnosticsLogic.EXIT_REASON_CRASH_NATIVE, 11, 100, 300_000, 300_000, null, processClass = "other"),
      HistoricalExitSnapshot(now - 4000, 4, CrashDiagnosticsLogic.EXIT_REASON_ANR, 0, 100, 300_000, 300_000, null, processClass = "main"),
      HistoricalExitSnapshot(now - 5000, 5, CrashDiagnosticsLogic.EXIT_REASON_LOW_MEMORY, 0, 400, 100_000, 100_000, null, processClass = "Bearer secret"),
    )
    val merged = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), exits, now)
    assertEquals("webview", merged.records.first { it.pid == 1 }.processClass)
    assertEquals("main", merged.records.first { it.pid == 2 }.processClass)
    assertEquals("other", merged.records.first { it.pid == 3 }.processClass)
    assertNull(merged.records.first { it.pid == 4 }.processClass)
    assertNull(merged.records.first { it.pid == 5 }.processClass)

    val roundTrip = CrashDiagnosticsLogic.decodeCrashHistory(CrashDiagnosticsLogic.encodeCrashHistory(merged))
    assertEquals(merged, roundTrip)
  }

  @Test
  fun retriesMarkerOnlyReadsAndReportsOnlyTheFinalEvidenceOrFailure() {
    val now = System.currentTimeMillis()
    val initial = HistoricalExitSnapshot(now - 2_000, 42, 2, 11, 100, 0, 0, "native-trace: missing")
    val fresh = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), listOf(initial), now)
    val id = fresh.records.single().id
    val reported = CrashDiagnosticsLogic.acknowledgeRecords(fresh, setOf(id, "missing:$id"))
    fun retry(state: CrashHistoryState, trace: String, attempt: Int) = CrashDiagnosticsLogic.mergeCrashHistory(
      state, emptyList(), listOf(initial.copy(traceSummary = trace, traceRetry = true)), now + attempt * 60_000L,
    )
    fun bridge(state: CrashHistoryState, at: Long = now) =
      org.json.JSONArray(CrashDiagnosticsLogic.encodeRecordsForBridge(state.records, at)).getJSONObject(0)
    for (marker in listOf("invalid_wire", "invalid_pid", "truncated", "no_frames", "invalid_gzip")) {
      val first = retry(reported, "native-trace: $marker", 1)
      val restored = CrashDiagnosticsLogic.decodeCrashHistory(CrashDiagnosticsLogic.encodeCrashHistory(first))
      assertTrue(CrashDiagnosticsLogic.shouldRetryMissingTrace(restored.records.single(), now + 120_000))
      assertFalse(restored.records.single().tracePendingReport(now + 60_000L))
      assertEquals("native-trace: missing", bridge(restored).getString("detailTrace"))
      assertEquals(now + 120_000, bridge(restored).getLong("traceRetryAtMs"))
      val second = retry(restored, "native-trace: missing", 2)
      val last = retry(second, "native-trace: missing", 3)
      assertFalse(CrashDiagnosticsLogic.shouldRetryMissingTrace(last.records.single(), now + 240_000))
      assertEquals("native-trace: $marker", bridge(last).getString("detailTrace"))
      assertTrue(bridge(last).getBoolean("tracePendingReport"))
      assertFalse(bridge(last).has("traceRetryAtMs"))
      assertFalse(bridge(CrashDiagnosticsLogic.acknowledgeRecords(last, setOf("trace:$id"))).has("tracePendingReport"))
      val expired = CrashDiagnosticsLogic.mergeCrashHistory(restored, emptyList(), emptyList(),
        now + CrashDiagnosticsLogic.TRACE_RETRY_WINDOW_MS)
      assertTrue(bridge(expired, now + CrashDiagnosticsLogic.TRACE_RETRY_WINDOW_MS).getBoolean("tracePendingReport"))
      for (trace in listOf("native-trace: invalid_wire\nnative-tombstone-signals: SIGSEGV",
        "native-fault: tid=42 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: aabbccdd)")) {
        val resolved = retry(restored, trace, 2)
        assertEquals(trace, bridge(resolved).getString("detailTrace"))
        assertTrue(bridge(resolved).getBoolean("tracePendingReport"))
        assertFalse(bridge(resolved).has("traceRetryAtMs"))
        assertEquals(trace, retry(resolved, "native-trace: invalid_text", 3).records.single().detailTrace)
      }
    }
  }

  @Test
  fun ignoresUnprojectableEvidenceUntilANativeFrameOrTokenSurvives() {
    val now = 1_750_000_000_000L
    val exit = HistoricalExitSnapshot(now - 1_000, 42, 2, 11, 100, 0, 0, "native-trace: missing")
    val fresh = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), listOf(exit), now)
    for (trace in listOf("native-trace: invalid_wire\nnative-tombstone-symbols: Java_private_Test",
      "native-trace: invalid_signal\nnative-tombstone-libs: libhermes.so",
      "native-trace: no_frames\n[redacted]",
      "native-fault: tid=42 signal=11 code=1\n#0 pc 100 libhermesghp_FAKE_ONLY.so (BuildId: -)")) {
      val first = CrashDiagnosticsLogic.mergeCrashHistory(fresh, emptyList(),
        listOf(exit.copy(traceRetry = true, traceSummary = trace)), now + 60_000)
      val record = first.records.single()
      assertTrue(CrashDiagnosticsLogic.shouldRetryMissingTrace(record, now + 120_000))
      assertFalse(record.detailTrace!!.contains('\n'))
    }
  }

  @Test
  fun schedulesRemainingDueRecordsAfterAFullRetryBatchButDoesNotPollAbsentRecords() {
    val start = 1_750_000_000_000L
    val exits = (1..5).map { HistoricalExitSnapshot(start - 1000, it, 2, 11, 100, 0, 0, "native-trace: missing") }
    val stored = CrashDiagnosticsLogic.mergeCrashHistory(CrashHistoryState(), emptyList(), exits, start)
    val now = start + 60_000
    val retries = exits.take(4).map {
      it.copy(traceRetry = true, traceSummary = "native-fault: tid=1 signal=11 code=1\n#0 pc 100 libhermes.so (BuildId: -)")
    }
    val updated = CrashDiagnosticsLogic.mergeCrashHistory(stored, emptyList(), retries, now)
    val remaining = updated.records.single { it.pid == 5 }
    assertEquals(0, remaining.traceRetries)
    fun due(at: Long): Long {
      val rows = org.json.JSONArray(CrashDiagnosticsLogic.encodeRecordsForBridge(updated.records, at))
      return (0 until rows.length()).map { rows.getJSONObject(it) }.single { it.getInt("pid") == 5 }
        .getLong("traceRetryAtMs")
    }
    assertTrue(due(now) > now)
    assertTrue(due(now + 60_000) <= now + 60_000)
  }
}
