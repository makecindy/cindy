/** Process capture-window evidence only. Queue emission within this interval is
 * not attribution of its batched work to the chosen turn or business owner. */
export function projectEngineQueueCapture(
  rows,
  { identity, ownerSessionId, buildId, captureWindowId, scenarioId },
) {
  const missing = (reason) => ({
    events: [],
    status: 'missing',
    reason,
    counts: { scanned: rows.length },
  });
  if (
    ![
      identity.runId,
      identity.operationId,
      identity.attemptId,
      identity.processInstanceId,
      ownerSessionId,
      buildId,
      captureWindowId,
      scenarioId,
    ].every((v) => typeof v === 'string' && v.length)
  )
    return missing('Exact main owner and authorized capture required');
  const common = (row) =>
    row.schemaVersion === 'collection-v1' &&
    row.runId === identity.runId &&
    row.buildId === buildId &&
    row.processRole === 'main' &&
    row.processInstanceId === identity.processInstanceId &&
    row.clockDomain === 'monotonic:' + identity.processInstanceId &&
    row.attributes?.producerId === 'engine:' + identity.processInstanceId &&
    row.attributes?.captureWindowId === captureWindowId &&
    Number.isFinite(row.monotonicMs);
  const owner = (row) =>
    common(row) &&
    row.scenarioId === scenarioId &&
    row.operationId === identity.operationId &&
    row.attemptId === identity.attemptId &&
    row.attributes.ownerSessionId === ownerSessionId &&
    row.attributes.operationWindowId === captureWindowId;
  const terminals = rows.filter(
    (row) =>
      owner(row) &&
      row.eventName === 'turn.product-terminal' &&
      ['done', 'error'].includes(row.attributes.eventType),
  );
  const unique = new Map(
    terminals.map((row) => [
      JSON.stringify([
        row.monotonicMs,
        row.attributes.sessionInstanceId,
        row.attributes.turnGeneration,
      ]),
      row,
    ]),
  );
  if (unique.size !== 1) return missing('Unique exact owner terminal required');
  const terminal = [...unique.values()][0];
  if (
    typeof terminal.attributes.sessionInstanceId !== 'string' ||
    !Number.isSafeInteger(terminal.attributes.turnGeneration)
  )
    return missing('Actual runtime generation required');
  const prepares = rows
    .filter(
      (row) =>
        owner(row) &&
        row.eventName === 'turn.prepare' &&
        row.attributes.stage === 'input_acceptance' &&
        row.attributes.outcome === 'start' &&
        row.attributes.sessionInstanceId === terminal.attributes.sessionInstanceId &&
        row.attributes.turnGeneration === terminal.attributes.turnGeneration &&
        row.monotonicMs < terminal.monotonicMs,
    )
    .sort((a, b) => a.monotonicMs - b.monotonicMs);
  if (!prepares.length) return missing('Same owner prepare before terminal required');
  const prepare = prepares[0],
    counts = {
      scanned: rows.length,
      queueRows: 0,
      scopeRejected: 0,
      outsideBounds: 0,
      withinBounds: 0,
      queueIds: 0,
      omittedQueueIds: 0,
    };
  const queues = new Map();
  for (const row of rows) {
    if (row.eventName !== 'queue.batch') continue;
    counts.queueRows++;
    if (
      !common(row) ||
      row.operationId != null ||
      row.attemptId != null ||
      typeof row.attributes.queueId !== 'string' ||
      !row.attributes.queueId
    ) {
      counts.scopeRejected++;
      continue;
    }
    if (row.monotonicMs < prepare.monotonicMs || row.monotonicMs > terminal.monotonicMs) {
      counts.outsideBounds++;
      continue;
    }
    counts.withinBounds++;
    const prior = queues.get(row.attributes.queueId);
    if (!prior || row.monotonicMs < prior.monotonicMs) queues.set(row.attributes.queueId, row);
  }
  counts.queueIds = queues.size;
  counts.omittedQueueIds = Math.max(0, queues.size - 8);
  return {
    events: [
      prepare,
      terminal,
      ...[...queues.values()].sort((a, b) => a.monotonicMs - b.monotonicMs).slice(0, 8),
    ],
    status: !queues.size ? 'missing' : counts.omittedQueueIds ? 'partial' : 'collected',
    reason: !queues.size
      ? 'No queue emission in exact main owner capture interval'
      : counts.omittedQueueIds
        ? 'Queue witness budget reached; standard raw archive retained'
        : null,
    counts,
    captureWindowId,
    ownerSessionId,
    semanticBoundary: 'process-queue-emission-not-per-turn-cost',
  };
}

export function engineQueueCaptureDescriptor(projection, ref) {
  const reference = (row, index) => ({
    ...ref,
    runId: row.runId,
    operationId: row.operationId ?? null,
    attemptId: row.attemptId ?? null,
    locator: { kind: 'json', pointer: '/events/' + index },
  });
  return {
    pointId: 'engine-queue-batch',
    status: projection.status,
    reason: projection.reason,
    evidenceRefs: projection.events.slice(2).map((row, index) => reference(row, index + 2)),
    ...(projection.events.length >= 2
      ? {
          association: {
            kind: 'main-queue-capture-window',
            captureWindowId: projection.captureWindowId,
            ownerSessionId: projection.ownerSessionId,
            evidenceRefs: projection.events.slice(0, 2).map(reference),
          },
        }
      : {}),
  };
}
