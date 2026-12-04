// Pair recordings contain separate task chains without exported plaintext session IDs.
// Keep request attribution at the proven group + request span, never guess a sid.
export function concurrentRequestSpans({ docs, facts, engine }) {
  const group = facts.concurrent?.group,
    pair = facts.concurrent?.pair ?? [];
  const trace = docs.get('pair-otel.json');
  if (!group || pair.length !== 2 || new Set(pair.map((p) => p.sid)).size !== 2 || !trace)
    return [];
  const receipt = [...docs.values()].filter(
    (d) =>
      d.data.receipt === group &&
      d.data.reportId === trace.data.reportId &&
      d.data.sha256 === facts.concurrent.traceSha256 &&
      d.data.partial === false &&
      d.data.dropped === 0 &&
      d.data.incomplete === 0 &&
      d.data.droppedSpans === 0,
  );
  if (
    receipt.length !== 1 ||
    trace.data.partial ||
    trace.data.droppedEvents ||
    trace.data.coverage?.otel?.status !== 'complete'
  )
    return [];
  for (const [i, p] of pair.entries()) {
    const ui = docs.get('pair-ui-' + i + '.json')?.data,
      native = docs.get('pair-native-' + i + '.json')?.data;
    if (
      !ui ||
      !native ||
      ui.group !== group ||
      native.group !== group ||
      ui.sid !== p.sid ||
      native.sid !== p.sid ||
      ui.attemptId !== p.attemptId ||
      native.attemptId !== p.attemptId ||
      ui.engine !== engine ||
      !ui.clientId ||
      !/^[a-f0-9]{64}$/.test(native.native?.sha256 ?? '') ||
      !native.native?.line
    )
      return [];
    if (engine === 'pi' ? native.native.provider !== 'cindy' : native.native.engine !== engine)
      return [];
  }
  const rows = [];
  for (const [i, r] of (trace.data.otel?.resourceSpans ?? []).entries())
    for (const [j, scope] of r.scopeSpans.entries())
      for (const [k, span] of scope.spans.entries())
        rows.push({
          d: trace,
          span,
          p: '/otel/resourceSpans/' + i + '/scopeSpans/' + j + '/spans/' + k,
        });
  const attr = (s, k) => Object.values(s.attributes?.find((a) => a.key === k)?.value ?? {})[0];
  const tasks = rows.filter((r) => r.span.name === 'task.turn');
  if (
    tasks.length !== 2 ||
    new Set(tasks.map((r) => r.span.traceId)).size !== 2 ||
    tasks.some((r) => Number(attr(r.span, 'task.terminal_event_observed')) !== 1)
  )
    return [];
  const result = [];
  for (const task of tasks) {
    const linked = new Set([task.span.spanId]);
    for (let prev = -1; prev !== linked.size;) {
      prev = linked.size;
      for (const r of rows)
        if (r.span.traceId === task.span.traceId && linked.has(r.span.parentSpanId))
          linked.add(r.span.spanId);
    }
    for (const r of rows)
      if (
        r.span.traceId === task.span.traceId &&
        linked.has(r.span.spanId) &&
        r.span.name === 'gen_ai.upstream.responses_request' &&
        Number(attr(r.span, 'gen_ai.upstream.task_link_known')) === 1
      )
        result.push({
          ...r,
          attemptId: 'concurrent-group:' + group + '/request:' + r.span.spanId,
          collectionScope: '已验证双会话组内的独立请求；不分配到具体 sid',
        });
  }
  return result;
}
