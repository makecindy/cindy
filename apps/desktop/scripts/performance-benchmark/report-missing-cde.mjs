import { distribution } from './metrics.mjs';

const time = (value) => Number.isFinite(value) && value >= 0;
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const interval = (span) =>
  span && time(span.startMs) && time(span.endMs) && span.endMs >= span.startMs;
const sdk = { engine: 'pi', scope: 'isolated-sdk' };

function projectRecordedResponses(x, sha, add) {
  if (
    !x.reportId ||
    x.partial !== false ||
    x.droppedEvents !== 0 ||
    x.otel?.droppedSpans !== 0 ||
    x.otel.incompleteSpans !== 0 ||
    !Array.isArray(x.otel.resourceSpans)
  )
    return false;
  const groups = new Map();
  const seen = new Set();
  for (const [ri, resource] of x.otel.resourceSpans.entries()) {
    for (const [si, scope] of (resource.scopeSpans ?? []).entries()) {
      for (const [i, span] of (scope.spans ?? []).entries()) {
        if (span.name !== 'gen_ai.upstream.responses_request') continue;
        if (
          !/^[a-f\d]{32}$/i.test(span.traceId) ||
          !/^[a-f\d]{16}$/i.test(span.spanId) ||
          !Array.isArray(span.attributes) ||
          ![1, 2].includes(span.status?.code)
        )
          return false;
        const id = span.traceId + '/' + span.spanId;
        if (seen.has(id)) return false;
        seen.add(id);
        const attr = (key) => {
          const found = span.attributes.filter((a) => a.key === key);
          return found.length === 1 ? found[0].value?.doubleValue : undefined;
        };
        if (attr('gen_ai.request_start_observed') !== 1) continue;
        const bytes = attr('gen_ai.upstream.response_body_bytes');
        const delay = attr('gen_ai.upstream.dispatch_to_first_body_chunk_ms');
        const prefix = '/otel/resourceSpans/' + ri + '/scopeSpans/' + si + '/spans/' + i;
        const outcome = span.status.code === 1 ? 'completed' : 'non-success';
        for (const [metric, value, unit, valid] of [
          [
            'H7.body',
            bytes,
            'B',
            Number.isSafeInteger(bytes) && (bytes > 0 || (bytes === 0 && span.status.code === 1)),
          ],
          ['H7.firstByte', delay, 'ms', time(delay) && bytes > 0],
        ]) {
          if (!valid) continue;
          const key = metric + '/' + outcome;
          if (!groups.has(key)) groups.set(key, { metric, outcome, unit, points: [] });
          groups.get(key).points.push({ value, pointer: prefix + '/attributes' });
        }
      }
    }
  }
  for (const { metric, outcome, unit, points } of groups.values()) {
    add(
      metric,
      distribution(
        points.map((p) => p.value),
        unit,
      ),
      points.length === 1 ? points[0].pointer : '/otel/resourceSpans',
      {
        engine: 'shared',
        scope: 'responses-bridge',
        platform: x.platform,
        arch: x.arch,
        scenario: outcome,
        mode: 'recording',
      },
      sha,
      false,
    );
  }
  return groups.size > 0;
}

function projectByteTier(x, sha, add, diagnostic) {
  if (
    !Number.isInteger(x.index) ||
    x.index < (diagnostic ? 0 : 1) ||
    !Number.isSafeInteger(x.inputBytes) ||
    x.inputBytes < 1 ||
    x.id !== 'cde-c4-' + x.index + '-' + x.target ||
    x.terminal !== 'accepted-by-fixture' ||
    x.calls?.length !== 1 ||
    x.fetchEntries !== 1
  )
    return;
  const call = x.calls[0];
  if (
    call?.id !== x.id ||
    call.intact !== true ||
    !digest(x.serializedSha256) ||
    call.wireSha256 !== x.serializedSha256 ||
    x.serializedBytes !== call.wireBytes ||
    call.receivedUserBytes !== x.inputBytes ||
    !Array.isArray(x.totalSpans)
  )
    return;
  const matches = x.totalSpans.filter(
    (s) => s?.name === 'context_restore_to_payload_ready' && s.requestId === x.id,
  );
  if (matches.length !== 1 || !interval(matches[0])) return;
  const duration = matches[0].endMs - matches[0].startMs;
  if (Math.abs(duration - matches[0].elapsedMs) > 1e-6 || !time(matches[0].elapsedMs)) return;
  // One byte tier per independent source process. The same interval also backs C4.payload.
  add(
    'C2.prepare',
    { points: [[x.inputBytes, duration]] },
    '/totalSpans/' + x.totalSpans.indexOf(matches[0]),
    { ...sdk, scenario: 'pi-sdk-preparation', workloadId: 'bytes-' + x.inputBytes },
    sha,
    false,
  );
  return true;
}

export function projectMissing(x, sha, add, diagnostic = false) {
  if (x.otel && x.reportId) return projectRecordedResponses(x, sha, add);
  if (x?.countInputs && Array.isArray(x.totalSpans)) return projectByteTier(x, sha, add, diagnostic);
  const base = {
    platform: x.platform,
    arch: x.arch,
    runtimeVersion: x.sdkVersion,
    mode: 'fixture',
  };
  const span = x.appendToNextContext;
  if (
    interval(span) &&
    x.profileRole === 'functional' &&
    x.terminal === 'accepted-by-fixture' &&
    x.truncated === false &&
    x.compacted === false &&
    x.fetchEntries === 1 &&
    Number.isSafeInteger(x.toolBytes) &&
    x.toolBytes > 0 &&
    x.id === span.requestId &&
    x.responseId === x.id &&
    x.calls?.length === 1 &&
    x.calls[0]?.id === x.id &&
    x.calls[0].intact === true &&
    digest(x.toolSha256) &&
    span.restoredToolSha256 === x.toolSha256 &&
    x.calls[0].toolContentSha256 === x.toolSha256 &&
    x.calls[0].toolContentBytes === x.toolBytes
  ) {
    add(
      'D5.resume',
      distribution([span.endMs - span.startMs], 'ms'),
      '/appendToNextContext',
      { ...sdk, ...base, scenario: 'next-turn', workloadId: 'bytes-' + x.toolBytes },
      sha,
      false,
    );
    return true;
  }
  if (
    x.kind === 'pi-sdk-summary-http-cycle' &&
    x.version === 1 &&
    x.source === 'undici-sendHeaders-to-trailers' &&
    x.terminal === 'fixed-summary-verified' &&
    x.receipts?.length === 1 &&
    x.receipts[0]?.valid === true &&
    typeof x.operation === 'string' &&
    x.operation === x.receipts[0].operation &&
    digest(x.receipts[0].requestBodySha256) &&
    x.httpCycles?.length === 1 &&
    interval(x.httpCycles[0])
  ) {
    const { startMs, endMs } = x.httpCycles[0];
    add(
      'E2.response',
      distribution([endMs - startMs], 'ms'),
      '/httpCycles/0',
      { ...sdk, ...base, scenario: 'fixed-local-summary' },
      sha,
      false,
    );
    return true;
  }
  if (
    x.kind !== 'cindy-responses-body-fixture' ||
    x.version !== 1 ||
    x.requestsReceived !== 1 ||
    x.incompleteSpans !== 0 ||
    x.droppedSpans !== 0 ||
    !['stream', 'buffered', 'error-body', 'error-empty'].includes(x.scenario)
  )
    return;
  const scopes = x.resourceSpans;
  if (scopes?.length !== 1 || scopes[0]?.scopeSpans?.length !== 1) return;
  const spans = scopes[0].scopeSpans[0].spans;
  if (
    spans?.length !== 1 ||
    spans[0].name !== 'gen_ai.upstream.responses_request' ||
    !Array.isArray(spans[0].attributes)
  )
    return;
  const attrs = spans[0].attributes;
  const number = (key) => {
    const hits = attrs.filter((a) => a.key === key);
    return hits.length === 1 ? hits[0].value?.doubleValue : undefined;
  };
  const isError = x.scenario.startsWith('error');
  if (
    number('gen_ai.request_start_observed') !== 1 ||
    number('gen_ai.upstream.http_status') !== (isError ? 400 : 200) ||
    spans[0].status?.code !== (isError ? 2 : 1)
  )
    return;
  const bytes = number('gen_ai.upstream.response_body_bytes');
  const delay = number('gen_ai.upstream.dispatch_to_first_body_chunk_ms');
  const meta = {
    ...base,
    runtimeVersion: x.runtimeVersion,
    engine: 'shared',
    scope: 'responses-bridge-loopback',
    scenario: x.scenario,
    buildType: 'component',
  };
  const pointer = '/resourceSpans/0/scopeSpans/0/spans/0/attributes/';
  function metric(id, key, value, unit) {
    add(
      id,
      distribution([value], unit),
      pointer + attrs.findIndex((a) => a.key === key) + '/value/doubleValue',
      meta,
      sha,
      false,
    );
  }
  if (!Number.isSafeInteger(bytes) || bytes < 0 || (x.scenario === 'error-empty') !== (bytes === 0))
    return;
  metric('H7.body', 'gen_ai.upstream.response_body_bytes', bytes, 'B');
  if (bytes > 0 && time(delay))
    metric('H7.firstByte', 'gen_ai.upstream.dispatch_to_first_body_chunk_ms', delay, 'ms');
  return true;
}
