import { bindIsolatedRecording, readTurn } from './turn-reply-receipts.mjs';
const ms = (x) => Number.isFinite(x) && x >= 0;
const sameSpan = (start, end, value) =>
  ms(start) && ms(end) && ms(value) && Math.abs(end - start - value) < 1e-6;
const digest = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);

// The caller supplies provenance only after hashing the plan, enclosing batch and exact raw file.
export function diagnosticSample(scene, x) {
  if (x.index !== 0) return false;
  if (scene === 'sdk-next-turn') {
    const call = x.calls?.[0];
    return (
      x.profileRole === 'diagnostic' &&
      x.id === 'cde-d5-0-' + x.toolBytes &&
      x.terminal === 'accepted-by-fixture' &&
      x.calls?.length === 1 &&
      call?.id === x.id &&
      x.responseId === x.id &&
      x.fetchEntries === 1 &&
      call.intact === true &&
      call.status === 200 &&
      digest(x.serializedSha256) &&
      call.wireSha256 === x.serializedSha256 &&
      call.wireBytes === x.serializedBytes &&
      x.truncated === false &&
      x.compacted === false
    );
  }
  if (scene === 'sdk-preparation') {
    const c = x.calls?.[0],
      spans = x.totalSpans?.filter(
        (s) => s.name === 'context_restore_to_payload_ready' && s.requestId === x.id,
      );
    return (
      x.id === 'cde-c4-0-' + x.target &&
      x.terminal === 'accepted-by-fixture' &&
      x.calls?.length === 1 &&
      c?.id === x.id &&
      c.intact === true &&
      c.receivedUserBytes === x.inputBytes &&
      digest(x.serializedSha256) &&
      c.wireSha256 === x.serializedSha256 &&
      c.wireBytes === x.serializedBytes &&
      x.fetchEntries === 1 &&
      spans?.length === 1 &&
      sameSpan(spans[0].startMs, spans[0].endMs, spans[0].elapsedMs)
    );
  }
  if (scene === 'sdk-result-append') {
    const e = x.encoderCalls?.[0];
    return (
      x.terminal === 'append-and-read-verified' &&
      x.persistedToolBytes === x.toolBytes &&
      x.encoderCalls?.length === 1 &&
      x.capturedNonTargetCalls === 0 &&
      x.stringifyCallsDuringAppend === 1 &&
      sameSpan(e.startMs, e.endMs, e.elapsedMs) &&
      digest(x.persistedLineSha256)
    );
  }
  return false;
}

export function projectScoped(x, sha, add, dist, proof) {
  const scene = proof?.scene;
  const write = (id, values, ptr, scenario, engine = 'shared', unit = 'ms') =>
    add(
      id,
      dist(values, unit),
      ptr,
      { engine, scenario, mode: 'fixture', scope: scene, ...proof?.build },
      sha,
      false,
    );
  const directory = x.lazyObservation?.A4;
  if (proof?.verifiedReply && x.otel && x.reportId === proof.reportId) {
    const id = bindIsolatedRecording(
      { attempt: proof.attempt, engine: proof.engine, stoppedReportId: x.reportId },
      x,
      null,
    );
    const turn = readTurn(id, x);
    if (turn.terminal === 'success') {
      const stages = Object.values(turn.hostStages ?? {})
        .flat()
        .filter(
          (s) =>
            ms(s?.startFromTurnMs) && ms(s?.endFromTurnMs) && s.endFromTurnMs >= s.startFromTurnMs,
        )
        .sort((a, b) => a.startFromTurnMs - b.startFromTurnMs);
      let end = -Infinity,
        total = 0;
      for (const s of stages) {
        total += Math.max(0, s.endFromTurnMs - Math.max(end, s.startFromTurnMs));
        end = Math.max(end, s.endFromTurnMs);
      }
      if (stages.length)
        write(
          'B4.union',
          [total],
          '/otel/resourceSpans',
          'observed-host-stages',
          proof.engine === 'claude-code' ? 'claude' : proof.engine,
        );
      const rows = x.events.filter(
        (e) => e.kind === 'reply-stream' && e.label === 'reply.stream.dom_commit',
      );
      if (
        rows.length &&
        rows.every(
          (e) =>
            Number.isSafeInteger(e.deltaCount) &&
            e.deltaCount > 0 &&
            Number.isSafeInteger(e.storeBatchCount) &&
            e.storeBatchCount > 0 &&
            ms(e.latestAgeMs) &&
            ms(e.durationMs) &&
            e.latestAgeMs <= e.durationMs,
        )
      ) {
        write(
          'G2.oldestAge',
          rows.map((e) => e.durationMs),
          '/events',
          'isolated-renderer-commit-window',
        );
        write(
          'G2.latestAge',
          rows.map((e) => e.latestAgeMs),
          '/events',
          'isolated-renderer-commit-window',
        );
      }
    }
  }
  if (
    proof?.verifiedLazy &&
    directory?.valid === true &&
    directory.requests === 1 &&
    directory.acceptedSockets === 1
  )
    write(
      'A4.catalog',
      [directory.rendererInvokeMs],
      '/lazyObservation/A4/rendererInvokeMs',
      'renderer-fetch-provider-models',
    );
  if (
    scene === 'host-stdio' &&
    x.role === 'diagnostic' &&
    x.index === 0 &&
    x.server?.pid > 0 &&
    Array.isArray(x.calls) &&
    Array.isArray(x.observedStdoutResponseIds)
  ) {
    const validCall = (c) =>
      c?.status === 'ok' &&
      Number.isSafeInteger(c.requestId) &&
      c.replyId === c.requestId &&
      x.calls.filter((peer) => peer.requestId === c.requestId).length === 1 &&
      x.observedStdoutResponseIds.filter((id) => id === c.requestId).length === 1 &&
      ms(c.elapsedMs);
    for (const [i, c] of x.calls.entries())
      if (['first', 'warm'].includes(c.label) && validCall(c)) {
        write('D1.rpc', [c.elapsedMs], '/calls/' + i + '/elapsedMs', c.label);
        if (c.label === 'first' && ms(x.startup?.createToFirstDoneMs))
          write(
            'D2.coldCall',
            [x.startup.createToFirstDoneMs],
            '/startup/createToFirstDoneMs',
            'process-create-to-first-result',
          );
      }
    for (const [i, g] of (x.groups ?? []).entries())
      if (
        ['parallel', 'serial'].includes(g.phase) &&
        [0, 1, 2, 3].every((n) => validCall(x.calls.find((c) => c.label === g.phase + '-' + n))) &&
        g.serverMaxInFlight === (g.phase === 'serial' ? 1 : 4)
      )
        write('D4.wall', [g.elapsedMs], '/groups/' + i + '/elapsedMs', g.phase);
  }
  if (
    scene === 'input-composition' &&
    x.scope === 'production-chatinput-headless-fixture' &&
    x.source === 'CDP-composition' &&
    x.partial === false &&
    x.documentVisible === true &&
    x.blockedRequests === 0 &&
    x.pageErrors?.length === 0 &&
    Number.isSafeInteger(x.inputCount) &&
    x.inputCount > 0 &&
    x.counts?.beforeinput === 2 * x.inputCount
  ) {
    for (const stage of ['preedit', 'replacement']) {
      const rows = x.measurements.filter((r) => r.stage === stage);
      if (rows.length === x.inputCount && rows.every((r) => ms(r.beforeInputToMutationMs)))
        write(
          'G4.input',
          rows.map((r) => r.beforeInputToMutationMs),
          '/measurements',
          'composition-beforeinput-' + stage,
        );
    }
  }
  if (
    proof?.verifiedReply &&
    x.ui?.submitted === true &&
    x.ui.supported === true &&
    x.ui.ambiguous === false &&
    x.ui.focusAtDom === true &&
    x.ui.visibleAtDom === true &&
    x.ui.inViewport === true &&
    x.ui.visibilityChanges === 0 &&
    x.dispatch === 'acknowledged' &&
    x.terminal === 'success' &&
    x.endState?.settled
  ) {
    const engine = x.engine === 'claude-code' ? 'claude' : x.engine;
    if (x.dispatchClock === 'renderer-before-input-enqueue')
      write(
        'B1.firstDom',
        [x.ui.submitToMarkerDomMs],
        '/ui/submitToMarkerDomMs',
        'submit-to-visible-marker',
        engine,
      );
    if (proof.cadence && x.ui.streamCadence?.domGapOverflow === false) {
      const c = x.ui.streamCadence,
        g = c.domGapsMs;
      if (
        g?.length >= 2 &&
        g.length === c.visibleRowTextChanges - 1 &&
        g.every(ms) &&
        Math.abs(c.domIntervalsPerSecond - (1000 * g.length) / g.reduce((a, b) => a + b, 0)) < 1e-6
      )
        write(
          'B2.cadence',
          [c.domIntervalsPerSecond],
          '/ui/streamCadence/domIntervalsPerSecond',
          'distinct-dom-interval-rate',
          engine,
          'Hz',
        );
    }
  }
}
