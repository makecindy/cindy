// Supplemental projections for adapt(). Do not return early from the original adapter.
import { isDeepStrictEqual } from 'node:util';
const digest = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/i.test(s);
const valid = (n) => Number.isFinite(n) && n >= 0;
const one = (a) => (a.length === 1 ? a[0] : null);
export function projectMissing(x, sha, add, _diagnostic, proof) {
  if (!x || typeof x !== 'object' || !digest(sha)) return false;
  const emit = (id, n, p, m, eligible = true) => {
    if (!valid(n)) return false;
    add(id, { unit: 'ms', count: 1, median: n, p95: n, max: n }, p, m, sha, eligible);
    return true;
  };
  if (x.schema === 'abg-discovery-callable-v1') {
    const r = x.observed,
      s = x.source;
    if (
      s?.status !== 'passed' ||
      s.before !== s.after ||
      !digest(s.before) ||
      !digest(x.sampleSha256) ||
      !digest(x.probeSha256) ||
      x.clock !== 'driver-performance.now-ms' ||
      r?.scenario !== 'success' ||
      r.fixtureCallable !== true ||
      r.running !== true ||
      r.entryBegan !== true ||
      r.entryResponses !== 1 ||
      r.creates !== 1 ||
      r.pageErrors !== 0 ||
      !valid(r.discoveryStartMs) ||
      !valid(r.callableObservedMs) ||
      r.callableObservedMs - r.discoveryStartMs !== r.discoveryToCallableMs
    )
      return false;
    return emit(
      'A2.ready',
      r.discoveryToCallableMs,
      '/observed/discoveryToCallableMs',
      {
        engine: 'shared',
        scope: x.scope,
        scenario: 'plugin-discovery-to-first-callable-confirmation',
        runtimeVersion: s.browser,
        revision: s.revision,
        dirtyFingerprint: s.before,
        workloadId: s.fixtureSha256,
        mode: 'headless-fixture',
      },
      false,
    );
  }
  if (
    x.role === 'measured' &&
    Number.isInteger(x.index) &&
    x.index > 0 &&
    valid(x.startup?.createToListedMs)
  ) {
    const s = x.startup,
      events = x.server?.events;
    if (
      !Array.isArray(events) ||
      !Array.isArray(x.observedStdoutResponseIds) ||
      !Number.isInteger(x.server?.pid) ||
      x.server.pid <= 0
    )
      return false;
    const list = events.filter((e) => e.method === 'tools/list');
    if (
      list.length !== 2 ||
      list[0].stage !== 'received' ||
      list[1].stage !== 'sent' ||
      !Number.isInteger(list[0].id) ||
      list[0].id !== list[1].id ||
      x.observedStdoutResponseIds.filter((i) => i === list[0].id).length !== 1 ||
      !valid(s.createToInitializeMs) ||
      !valid(s.listMs) ||
      Math.abs(s.createToListedMs - s.createToInitializeMs - s.listMs) > 0.001
    )
      return false;
    return emit('A3.list', s.createToListedMs, '/startup/createToListedMs', {
      engine: 'shared',
      scope: 'host-stdio',
      scenario: 'process-create-to-tools-list-return',
      workloadId: 'single-imported-stdio-fixture',
      viewport: 'inapplicable',
    });
  }
  if (
    Array.isArray(x.measurements) &&
    x.inputs?.['apps/desktop/src/main/maker-host/__tests__/a4ProviderReadiness.test.ts']
  ) {
    if (
      x.passed !== true ||
      x.unsafeRequests !== 0 ||
      !['pi', 'codex', 'claude-code'].includes(x.agent) ||
      !isDeepStrictEqual(x.inputs, x.after) ||
      !Object.values(x.inputs).every(digest)
    )
      return false;
    const m = one(
      x.measurements.filter((r) => r.stage === 'provider_directory' && r.condition === 'cold'),
    );
    if (
      m?.valid !== true ||
      m.requests !== 1 ||
      m.cumulativeSockets !== 1 ||
      !Array.isArray(m.connectMs) ||
      m.connectMs.length !== 1
    )
      return false;
    return emit(
      'A4.connect',
      m.connectMs[0],
      '/measurements/' + x.measurements.indexOf(m) + '/connectMs/0',
      {
        engine: 'shared',
        cacheState: 'cold',
        runtimeVersion: x.node,
        scenario: 'provider-directory',
        scope: 'loopback-undici-connect',
        workloadId: 'isolated-directory-fixture',
        viewport: 'inapplicable',
      },
      false,
    );
  }
  // Reviewed fixture binds the exact row and verifies layout effect, not root React commit.
  // Do not classify arbitrary fixture-success documents, or claim a real Pi model attempt.
  if (
    (x.reportId === 'fixture-success' &&
      sha === 'b7c035f0a82a11942bbe3adc009328f26f647957b1a1c34a912b05e936f3d1ae') ||
    (x.reportId === 'fixture-stable-row' && proof?.verifiedFinalLayout === true)
  ) {
    if (
      x.partial !== false ||
      x.coverage?.otel?.status !== 'complete' ||
      x.droppedEvents !== 0 ||
      x.otel?.droppedSpans !== 0 ||
      x.otel?.incompleteSpans !== 0
    )
      return false;
    const spans = (x.otel.resourceSpans ?? []).flatMap((r, ri) =>
      (r.scopeSpans ?? []).flatMap((s, si) =>
        (s.spans ?? []).map((v, i) => ({
          v,
          p: '/otel/resourceSpans/' + ri + '/scopeSpans/' + si + '/spans/' + i,
        })),
      ),
    );
    const root = one(spans.filter((s) => s.v.name === 'task.turn'));
    if (root?.v.status?.code !== 1) return false;
    const children = spans.filter(
      (s) => s.v.traceId === root.v.traceId && s.v.parentSpanId === root.v.spanId,
    );
    const stage = (n) => children.filter((s) => s.v.name === 'agent.ui.final_' + n);
    if (
      stage('ambiguous').length ||
      !['broadcast', 'settled_row', 'product_terminal', 'ingress_receipt', 'layout_receipt'].every(
        (k) => one(stage(k))?.v.status?.code === 1,
      )
    )
      return false;
    const [row] = stage('layout_receipt'),
      attr = one(row.v.attributes.filter((a) => a.key === 'agent.ui.renderer_lag_ms'));
    if (!attr) return false;
    return emit(
      'B3.layout',
      attr.value?.doubleValue ?? attr.value?.intValue,
      row.p + '/attributes/' + row.v.attributes.indexOf(attr) + '/value',
      {
        engine: 'shared',
        scenario: 'final-snapshot-renderer-ingress-to-row-layout-effect',
        mode: 'headless-fixture',
        scope: 'product-renderer-synthetic-host',
        workloadId: 'single-row-explicit-fixture-wait',
      },
      false,
    );
  }
  return false;
}
