import { waitForEngineReceipt } from './engine-workload-evidence.mjs';

/** One normal renderer tail flush is 1000ms. Include read time in a bounded
 * monotonic deadline and never turn an absent owner's receipt into success. */
export async function waitForEngineStreamReceipts(read, { signal } = {}, timing = {}) {
  const { value: projections, receipt } = await waitForEngineReceipt(
    read,
    { signal, complete: (rows) => rows.length > 0 && rows.every((row) => row.links.length > 0) },
    timing,
  );
  return { projections, receipt };
}

/** Exact persisted-message bridge. Renderer clocks and stream IDs stay native;
 * this proves ownership, not elapsed time across processes or physical display. */
export function projectEngineStreamCapture(
  rows,
  { identity, ownerSessionId, buildId, captureWindowId, scenarioId },
) {
  const missing = (reason) => ({
    events: [],
    links: [],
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
    return missing('Exact engine owner and authorized capture required');
  const scope = (row) =>
    row.schemaVersion === 'collection-v1' &&
    row.runId === identity.runId &&
    row.buildId === buildId &&
    row.scenarioId === scenarioId &&
    row.attributes?.captureWindowId === captureWindowId &&
    row.attributes.operationWindowId === captureWindowId;
  const main = (row) =>
    scope(row) &&
    row.processRole === 'main' &&
    row.processInstanceId === identity.processInstanceId &&
    row.clockDomain === 'monotonic:' + identity.processInstanceId &&
    row.operationId === identity.operationId &&
    row.attemptId === identity.attemptId;
  const anchors = rows.filter(
    (row) =>
      main(row) &&
      row.eventName === 'turn.product-terminal' &&
      row.source === 'session.terminal' &&
      ['done', 'error'].includes(row.attributes.eventType) &&
      row.attributes.producerId === 'engine:' + identity.processInstanceId &&
      row.attributes.ownerSessionId === ownerSessionId &&
      typeof row.attributes.sessionInstanceId === 'string' &&
      Number.isSafeInteger(row.attributes.turnGeneration),
  );
  const unique = new Map(
    anchors.map((row) => [
      JSON.stringify([
        row.monotonicMs,
        row.attributes.sessionInstanceId,
        row.attributes.turnGeneration,
      ]),
      row,
    ]),
  );
  if (unique.size !== 1) return missing('Unique exact engine owner terminal required');
  const anchor = [...unique.values()][0];
  const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const fingerprints = (row) =>
    hash(row.attributes?.sessionFingerprint) &&
    hash(row.attributes.messageFingerprint) &&
    row.attributes.fingerprintDomain === identity.processInstanceId;
  const triple = (row) =>
    JSON.stringify([
      row.attributes.sessionFingerprint,
      row.attributes.messageFingerprint,
      row.attributes.fingerprintDomain,
    ]);
  const bridges = rows.filter(
    (row) =>
      main(row) &&
      row.eventName === 'stream.owner-binding' &&
      row.source === 'desktop' &&
      row.attributes.producerId === 'desktop-main:' + identity.processInstanceId &&
      row.attributes.bindingStatus === 'bound' &&
      row.attributes.missingReason == null &&
      fingerprints(row) &&
      row.attributes.sessionInstanceId === anchor.attributes.sessionInstanceId &&
      row.attributes.turnGeneration === anchor.attributes.turnGeneration,
  );
  if (!bridges.length) return missing('No bound persisted-message bridge for exact engine owner');
  const byMessage = new Map(bridges.map((row) => [triple(row), row]));
  const renderer = (row) =>
    scope(row) &&
    row.source === 'desktop' &&
    row.processRole === 'renderer' &&
    typeof row.processInstanceId === 'string' &&
    row.processInstanceId.startsWith('renderer:') &&
    row.clockDomain === row.processInstanceId &&
    row.attributes.producerId === row.processInstanceId &&
    typeof row.operationId === 'string' &&
    row.operationId.startsWith('stream:') &&
    Number.isFinite(row.monotonicMs) &&
    fingerprints(row);
  const streamKey = (row) => JSON.stringify([row.processInstanceId, row.operationId, triple(row)]);
  const receives = new Map();
  for (const row of rows)
    if (renderer(row) && row.eventName === 'stream.recv') {
      const key = streamKey(row),
        prior = receives.get(key);
      if (!prior || row.monotonicMs < prior.monotonicMs) receives.set(key, row);
    }
  const counts = {
    scanned: rows.length,
    boundBridges: bridges.length,
    terminals: 0,
    unmatchedTerminals: 0,
    matchedStreams: 0,
    omittedStreams: 0,
  };
  const candidates = new Map();
  for (const terminal of rows) {
    if (terminal.eventName !== 'stream.terminal') continue;
    counts.terminals++;
    if (!renderer(terminal) || terminal.attributes.terminal !== true) {
      counts.unmatchedTerminals++;
      continue;
    }
    const bridge = byMessage.get(triple(terminal));
    const recv = receives.get(streamKey(terminal));
    if (!bridge || !recv || recv.monotonicMs > terminal.monotonicMs) {
      counts.unmatchedTerminals++;
      continue;
    }
    const key = streamKey(terminal);
    if (!candidates.has(key)) candidates.set(key, { bridge, recv, terminal });
  }
  counts.matchedStreams = candidates.size;
  counts.omittedStreams = Math.max(0, candidates.size - 8);
  const events = [anchor],
    index = new Map([[anchor, 0]]),
    links = [];
  const add = (row) => {
    if (!index.has(row)) {
      index.set(row, events.length);
      events.push(row);
    }
    return index.get(row);
  };
  for (const { bridge, recv, terminal } of [...candidates.values()].slice(0, 8))
    links.push({ anchor: 0, bridge: add(bridge), recv: add(recv), terminal: add(terminal) });
  return {
    events,
    links,
    counts,
    captureWindowId,
    ownerSessionId,
    status: !links.length ? 'missing' : counts.omittedStreams ? 'partial' : 'collected',
    reason: !links.length
      ? 'No exact renderer receive/terminal linked to owned message'
      : counts.omittedStreams
        ? 'Stream witness budget reached; standard raw archive retained'
        : null,
    semanticBoundary: 'exact-message-owner-not-cross-clock-latency',
  };
}

export function engineStreamCaptureDescriptor(projection, ref) {
  const reference = (index) => {
    const row = projection.events[index];
    return {
      ...ref,
      runId: row.runId,
      operationId: row.operationId ?? null,
      attemptId: row.attemptId ?? null,
      locator: { kind: 'json', pointer: '/events/' + index },
    };
  };
  const anchors = [
    ...new Set(projection.links.flatMap((link) => [link.anchor, link.bridge, link.recv])),
  ];
  return {
    pointId: 'desktop-stream.terminal',
    status: projection.status,
    reason: projection.reason,
    evidenceRefs: projection.links.map((link) => reference(link.terminal)),
    ...(anchors.length
      ? {
          association: {
            kind: 'engine-message-stream-binding',
            captureWindowId: projection.captureWindowId,
            ownerSessionId: projection.ownerSessionId,
            evidenceRefs: anchors.map(reference),
          },
        }
      : {}),
  };
}
