import { inputProjectionReady } from './engine-score-capture.mjs';
import { compositionOverlapStart } from './desktop-workload-input.mjs';
const finite = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const text = (x) => typeof x === 'string' && x.length > 0;
const duration = (a, b) => (finite(a) && finite(b) && b >= a ? b - a : null);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b),
    i = Math.floor(s.length / 2);
  return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2;
};
const definition = {
  'project.firstFeedback': 'renderer-dispatch-to-first-visible-owned-text-v1',
  'project.hostOverhead': 'local-host-preparation-interval-union-v1',
  'project.toolRoundTrip': 'native-tool-request-to-host-result-v1',
  'concurrent.input': 'trusted-beforeinput-to-visible-editor-during-owned-stream-v1',
  'concurrent.cancel': 'renderer-cancel-to-same-runtime-generation-terminal-v1',
  'concurrent.queueResidence': 'coordinator-same-owner-client-enqueue-to-dequeue-v1',
  'fault.stop': 'renderer-hang-cancel-to-same-runtime-generation-terminal-v1',
  'fault.recover': 'controlled-restore-and-clear-error-to-owned-input-projection-ready-v1',
};
/** Inputs are actual hash-associated action originals, not supplied score objects. */
export function extractEngineScoreMeasurements(raw, journeyId) {
  const measurements = [],
    checks = [];
  const e = raw?.scoreEvidence,
    r = e?.renderer,
    n = raw?.native ?? raw?.terminal;
  const add = (metricId, values, extra = {}) => {
    if (values.length && values.every(finite))
      measurements.push({
        metricId,
        value: median(values),
        unit: 'ms',
        confirmed: true,
        definition: definition[metricId],
        samples: values,
        ...extra,
      });
  };
  const check = (id, passed) =>
    checks.push({ id, passed: passed === true, expected: true, actual: passed === true });
  if (raw?.confirmed !== true || raw.accepted !== true || e?.schemaVersion !== 1)
    return { measurements, correctness: { status: 'unknown', checks } };
  const binding = (e?.sdkEvents ?? []).filter(
    (x) =>
      x.eventName === 'turn.renderer-terminal' &&
      x.schemaVersion === 'collection-v1' &&
      x.runId === raw.runId &&
      x.operationId === raw.operationId &&
      x.attemptId === raw.attemptId &&
      x.processInstanceId === raw.processInstanceId &&
      x.attributes?.eventType === n?.terminal?.type &&
      x.attributes?.ownerSessionId === raw.ownerId &&
      x.attributes.boundary === 'native-runtime-turn-v1' &&
      x.attributes.turnToken === r?.turnToken,
  );
  const opaqueOwnerOk =
    /^[a-f0-9]{64}$/.test(r?.turnToken ?? '') &&
    r.turnToken === n?.rendererOwnerToken &&
    r.turnToken === n?.terminal?.rendererOwnerToken &&
    binding.length === 1;
  const ownerOk = text(raw.ownerId) && r?.ownerId === raw.ownerId && opaqueOwnerOk;
  const rendererOk =
    ownerOk && finite(r.timeOrigin) && r.clockDomain === 'renderer:' + r.timeOrigin;
  if (journeyId === 'engine-project' && rendererOk && text(r.visibleMessageId)) {
    const d = duration(r.dispatchAt, r.firstVisibleDomAt);
    if (d !== null) add('project.firstFeedback', [d]);
  }
  if (
    (journeyId === 'engine-concurrent' || journeyId === 'fault-recovery') &&
    (journeyId !== 'fault-recovery' || raw.kind === 'fault-hang') &&
    rendererOk &&
    n?.terminal?.cancelled === true
  ) {
    const d = duration(r.cancelAt, r.terminalAt);
    if (d !== null && r.cancelAt >= r.dispatchAt)
      add(journeyId === 'engine-concurrent' ? 'concurrent.cancel' : 'fault.stop', [d]);
  }
  const rows = Array.isArray(e?.sdkEvents)
    ? e.sdkEvents.filter(
        (x) =>
          x.schemaVersion === 'collection-v1' &&
          ['runId', 'operationId', 'processInstanceId'].every(
            (k) => text(raw[k]) && x[k] === raw[k],
          ) &&
          finite(x.monotonicMs) &&
          text(x.clockDomain) &&
          text(x.attemptId),
      )
    : [];
  if (journeyId === 'engine-project') {
    const stages = [
      'host_before_provider',
      'input_acceptance',
      'review_intent',
      'pi_input_conversion',
      'claude_input_conversion',
      'codex_input_conversion',
    ];
    const prep = rows.filter(
      (x) =>
        x.eventName === 'turn.prepare' &&
        stages.includes(x.attributes?.stage) &&
        x.attributes.ownerSessionId === raw.ownerId,
    );
    const intervals = [],
      groups = new Map();
    let complete = true;
    for (const row of prep) {
      const key = JSON.stringify([row.clockDomain, row.attemptId, row.attributes.stage]);
      const xs = groups.get(key) ?? [];
      xs.push(row);
      groups.set(key, xs);
    }
    for (const xs of groups.values()) {
      const a = xs.filter((x) => x.attributes.outcome === 'start'),
        b = xs.filter((x) => ['success', 'failure'].includes(x.attributes.outcome));
      if (
        a.length !== 1 ||
        b.length !== 1 ||
        duration(a[0].monotonicMs, b[0].monotonicMs) === null
      ) {
        complete = false;
        continue;
      }
      intervals.push([a[0].monotonicMs, b[0].monotonicMs, a[0].clockDomain]);
    }
    if (
      complete &&
      intervals.length &&
      new Set(intervals.map((x) => x[2])).size === 1 &&
      prep.some((x) => x.attributes.stage === 'input_acceptance') &&
      prep.some((x) => /_input_conversion$/.test(x.attributes.stage))
    ) {
      intervals.sort((a, b) => a[0] - b[0]);
      let total = 0,
        start = intervals[0][0],
        end = intervals[0][1];
      for (const [a, b] of intervals.slice(1)) {
        if (a <= end) end = Math.max(end, b);
        else {
          total += end - start;
          start = a;
          end = b;
        }
      }
      total += end - start;
      add('project.hostOverhead', [total], {
        stages: [...new Set(prep.map((x) => x.attributes.stage))],
      });
    }
    const values = [];
    for (const req of rows.filter(
      (x) =>
        x.eventName === 'tool.request' &&
        x.attributes?.boundary === 'native-tool-request-to-host-result' &&
        text(x.attributes.callId),
    )) {
      const same = (x) =>
        x.clockDomain === req.clockDomain &&
        x.attemptId === req.attemptId &&
        x.attributes?.callId === req.attributes.callId;
      const starts = rows.filter((x) => x.eventName === 'tool.request' && same(x)),
        ends = rows.filter((x) => x.eventName === 'tool.result' && same(x));
      if (starts.length === 1 && ends.length === 1) {
        const d = duration(req.monotonicMs, ends[0].monotonicMs);
        if (d !== null) values.push(d);
      }
    }
    if (values.length === rows.filter((x) => x.eventName === 'tool.request').length)
      add('project.toolRoundTrip', values, { transport: 'native-tool-request-to-host-result' });
  }
  if (journeyId === 'engine-concurrent') {
    const input = raw.interaction?.input;
    const overlapStart = input ? compositionOverlapStart(input) : null;
    if (
      input?.ownerId === raw.ownerId &&
      rendererOk &&
      input?.committedTextMatches === true &&
      input.overlapsStream === true &&
      finite(overlapStart) &&
      Array.isArray(input.stream) &&
      input.dropped === 0
    ) {
      const values = (input.inputTimings ?? [])
        .filter(
          (t) =>
            t.confirmed === true &&
            t.trusted === true &&
            t.endpoint === 'beforeinput-to-visible-editor-dom' &&
            t.timeOrigin === r?.timeOrigin &&
            t.clockDomain === 'renderer:' + t.timeOrigin &&
            duration(t.start, t.end) !== null &&
            input.stream.some((x) => finite(x.at) && x.at >= overlapStart && x.at <= input.end),
        )
        .map((t) => t.end - t.start);
      if (values.length === input.inputTimings?.length) add('concurrent.input', values);
    }
    const q = e.queueInput;
    if (
      q?.ownerId === raw.ownerId &&
      q.queuedWhileBusy === true &&
      q.pendingConfirmed === true &&
      q.settledReady?.confirmed === true &&
      text(q.clientId)
    ) {
      const qs = (q.sdkEvents ?? []).filter(
        (x) =>
          x.schemaVersion === 'collection-v1' &&
          x.eventName === 'input.queue' &&
          x.runId === raw.runId &&
          x.attributes?.ownerSessionId === raw.ownerId &&
          x.attributes.clientId === q.clientId &&
          x.attributes.boundary === 'coordinator-queue-mutation',
      );
      const a = qs.filter((x) => x.attributes.phase === 'enqueued'),
        b = qs.filter((x) => x.attributes.phase === 'dequeued');
      if (
        a.length === 1 &&
        b.length === 1 &&
        text(a[0].processInstanceId) &&
        a[0].processInstanceId === b[0].processInstanceId &&
        text(a[0].clockDomain) &&
        a[0].clockDomain === b[0].clockDomain
      ) {
        const d = duration(a[0].monotonicMs, b[0].monotonicMs);
        if (d !== null) add('concurrent.queueResidence', [d]);
      }
    }
  }
  if (journeyId === 'fault-recovery') {
    const recovery = e.recoveryReady;
    if (
      recovery?.confirmed === true &&
      recovery.boundary === 'restore-clear-error-to-owned-input-ready-v1' &&
      recovery.ownerId === raw.ownerId &&
      text(recovery.clockDomain) &&
      recovery.clockDomain === raw.restoration?.clockDomain &&
      raw.restoration?.confirmed === true &&
      duration(recovery.start, raw.restoration.monotonicMs) !== null &&
      duration(raw.restoration.monotonicMs, recovery.end) !== null &&
      recovery.before?.queueHost === recovery.after?.queueHost &&
      !inputProjectionReady(recovery.before, raw.ownerId) &&
      inputProjectionReady(recovery.after, raw.ownerId)
    ) {
      const d = duration(recovery.start, recovery.end);
      if (d !== null) add('fault.recover', [d]);
    }
  }
  if (raw.expected) {
    check('expected-product-outcome', raw.outcome === raw.expected);
  } else check('product-terminal-success', raw.outcome === 'success');
  if (
    raw.stepProof &&
    [
      'project-read',
      'project-search',
      'project-edit',
      'structured-output',
      'recovery-read',
      'recovery-success',
    ].includes(raw.stepKind)
  )
    check('project-step-proof', raw.stepProof.confirmed === true);
  check('owned-native-terminal', ownerOk);
  return {
    measurements,
    correctness: { status: checks.every((c) => c.passed) ? 'passed' : 'failed', checks },
  };
}
