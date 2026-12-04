import path from 'node:path';
import { readdir, readFile, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { performanceCatalog } from '../../../../../packages/maker-shared/src/performance/generated/catalog.mjs';
import { pointNames } from '../../../../../packages/maker-shared/src/performance/generated/sdk.mjs';
const catalog = new Map(performanceCatalog.map((p) => [p.id, p]));
/** Shared3s receipt deadline. The predicate never substitutes a prior owner. */
export async function waitForEngineReceipt(read, { signal, complete }, timing = {}) {
  const now = timing.now ?? (() => performance.now());
  const wait = timing.wait ?? ((ms) => delay(ms, undefined, { signal }));
  const started = now(),
    deadline = started + 3000;
  let value,
    polls = 0;
  const finish = (status) => ({
    value,
    receipt: { status, polls, elapsedMs: now() - started, budgetMs: 3000 },
  });
  for (;;) {
    signal?.throwIfAborted();
    if (polls > 0 && now() >= deadline) return finish('timeout');
    value = await read();
    polls++;
    signal?.throwIfAborted();
    if (complete(value)) return finish('complete');
    const remaining = deadline - now();
    if (remaining <= 0) return finish('timeout');
    await wait(Math.min(100, remaining));
  }
}

export async function waitForEngineProductTurn(
  read,
  { signal, rendererTurnToken, ...query },
  timing,
) {
  const { value: joined, receipt } = await waitForEngineReceipt(
    async () => matchEngineProductTurn(await read(), query),
    {
      signal,
      complete: (result) =>
        Boolean(
          result.identity.operationId &&
          result.sdkOwner &&
          (!rendererTurnToken ||
            result.events.some(
              (e) =>
                e.eventName === 'turn.renderer-terminal' &&
                e.attributes?.turnToken === rendererTurnToken,
            )),
        ),
    },
    timing,
  );
  return { joined, receipt };
}

/** Last proven identity is only a cleanup proof for the same business owner.
 * It must never be returned as the identity of a new, unproven operation. */
export function retainProductCleanupOwner(previous, joined, { runId, ownerSessionId }, ref) {
  const fallback =
    previous?.identity?.runId === runId && previous?.sdkOwner?.ownerSessionId === ownerSessionId
      ? previous
      : null;
  const row = joined?.events?.[joined.sdkOwnerIndex],
    identity = joined?.identity;
  if (
    !row ||
    !identity ||
    !ref ||
    identity.runId !== runId ||
    joined.sdkOwner?.ownerSessionId !== ownerSessionId ||
    row.eventName !== 'turn.product-terminal' ||
    row.attributes?.ownerSessionId !== ownerSessionId ||
    row.attributes.sessionInstanceId !== joined.sdkOwner.sessionInstanceId ||
    row.attributes.turnGeneration !== joined.sdkOwner.turnGeneration ||
    !Number.isSafeInteger(row.attributes.turnGeneration) ||
    typeof row.attributes.sessionInstanceId !== 'string' ||
    !['runId', 'operationId', 'attemptId', 'processInstanceId'].every(
      (key) => typeof identity[key] === 'string' && identity[key] && row[key] === identity[key],
    )
  )
    return fallback;
  if (fallback && fallback.identity.processInstanceId !== identity.processInstanceId) return null;
  return {
    identity,
    sdkOwner: joined.sdkOwner,
    evidenceRef: {
      ...ref,
      runId: identity.runId,
      operationId: identity.operationId,
      attemptId: identity.attemptId,
      locator: { kind: 'json', pointer: '/events/' + joined.sdkOwnerIndex },
    },
    boundary: 'last-proven-owner-for-cleanup-not-current-turn',
  };
}
/** Read only complete production SDK records from the explicitly authorized window. */
export async function readEngineWindow(directory, { runId, windowId, readStats }) {
  return readEngineRecords(directory, { runId, windowId, captureQueue: false, readStats });
}
/** Queue lifetime scope may predate the pair. Select its actual capture, never
 * widen the per-operation reader or rewrite the queue's birth window. */
export async function readEngineQueueCapture(directory, { runId, windowId }) {
  return readEngineRecords(directory, { runId, windowId, captureQueue: true });
}
/** Per-input coordinator receipts use exact owner/client identity inside this capture. */
export async function readInputQueueCapture(directory, { runId, windowId }) {
  return readEngineRecords(directory, {
    runId,
    windowId,
    captureQueue: true,
    captureNames: ['input.queue'],
  });
}
export async function readEngineStreamCapture(directory, { runId, windowId }) {
  return readEngineRecords(directory, {
    runId,
    windowId,
    captureQueue: true,
    captureNames: [
      'stream.owner-binding',
      'stream.recv',
      'stream.terminal',
      'turn.product-terminal',
    ],
  });
}
async function readEngineRecords(
  directory,
  {
    runId,
    windowId,
    captureQueue,
    readStats,
    captureNames = ['queue.batch', 'turn.prepare', 'turn.product-terminal'],
  },
) {
  let bytes = 0;
  let captureRecords = 0;
  const events = [];
  for (const name of (
    await readdir(directory).catch((e) => {
      if (e.code === 'ENOENT') return [];
      throw e;
    })
  ).sort()) {
    if (!/^window-\d+\.jsonl$/.test(name)) continue;
    const file = path.join(directory, name);
    bytes += (await stat(file)).size;
    if (bytes > 64 * 1024 * 1024) throw Error('SDK window read budget exceeded');
    const source = await readFile(file, 'utf8'),
      lines = source.split('\n');
    if (readStats) {
      readStats.bytesRead = (readStats.bytesRead ?? 0) + Buffer.byteLength(source, 'utf8');
      readStats.filesRead = (readStats.filesRead ?? 0) + 1;
    }
    lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (
        row.schemaVersion === 'collection-v1' &&
        row.runId === runId &&
        (captureQueue
          ? row.attributes?.captureWindowId
          : (row.attributes?.operationWindowId ?? row.attributes?.windowId)) === windowId
      ) {
        if (++captureRecords > 20000) throw Error('SDK window event budget exceeded');
        if (!captureQueue || captureNames.includes(row.eventName)) events.push(row);
      }
    }
  }
  return events;
}
/** Native product events carry session instance/generation. Never infer owner from wall time. */
export function matchEngineTurn(events, { runId, sessionInstanceId, turnGeneration }) {
  const empty = {
    runId,
    operationId: null,
    attemptId: null,
    processInstanceId: null,
    missingReason: 'Exact native session generation / SDK join unavailable',
  };
  if (typeof sessionInstanceId !== 'string' || !Number.isSafeInteger(turnGeneration))
    return { identity: empty, events: [] };
  const anchors = events.filter(
    (e) =>
      e.runId === runId &&
      e.attributes?.sessionInstanceId === sessionInstanceId &&
      e.attributes?.turnGeneration === turnGeneration &&
      e.operationId &&
      e.attemptId,
  );
  const keys = new Map(
    anchors.map((e) => [JSON.stringify([e.operationId, e.attemptId, e.processInstanceId]), e]),
  );
  if (keys.size !== 1)
    return {
      identity: {
        ...empty,
        missingReason: keys.size ? 'Ambiguous SDK owner; not guessed' : empty.missingReason,
      },
      events: [],
    };
  const anchor = [...keys.values()][0],
    identity = {
      runId,
      operationId: anchor.operationId,
      attemptId: anchor.attemptId,
      processInstanceId: anchor.processInstanceId,
      missingReason: null,
    };
  return {
    identity,
    events: events.filter(
      (e) =>
        e.runId === runId &&
        e.operationId === identity.operationId &&
        e.processInstanceId === identity.processInstanceId,
    ),
  };
}
/** Product renderer events intentionally omit internal session identity. Only an
 * explicit main-side owner binding can bridge it; never infer it from timing,
 * tool-name coincidence or the number of sessions in the window. */
const terminalKey = (row) =>
  JSON.stringify([
    row.runId,
    row.processInstanceId,
    row.operationId,
    row.attemptId,
    row.attributes?.ownerSessionId,
    row.attributes?.sessionInstanceId,
    row.attributes?.turnGeneration,
  ]);
export function productTerminalBaseline(events, runId) {
  return [
    ...new Set(
      events
        .filter((row) => row.runId === runId && row.eventName === 'turn.product-terminal')
        .map(terminalKey),
    ),
  ];
}
export function matchEngineProductTurn(events, { runId, windowId, ownerSessionId, baseline = [] }) {
  const empty = matchEngineTurn([], { runId });
  if (typeof windowId !== 'string' || !windowId) return empty;
  events = events.filter(
    (row) => (row.attributes?.operationWindowId ?? row.attributes?.windowId) === windowId,
  );
  const seen = new Set(baseline);
  const candidates = events.filter(
    (row) =>
      row.runId === runId &&
      row.processRole === 'main' &&
      row.eventName === 'turn.product-terminal' &&
      typeof ownerSessionId === 'string' &&
      ownerSessionId.length > 0 &&
      row.attributes?.ownerSessionId === ownerSessionId &&
      typeof row.attributes?.sessionInstanceId === 'string' &&
      Number.isSafeInteger(row.attributes?.turnGeneration) &&
      ['done', 'error'].includes(row.attributes?.eventType) &&
      row.operationId &&
      row.attemptId &&
      row.processInstanceId &&
      !seen.has(terminalKey(row)),
  );
  const unique = new Map(candidates.map((row) => [terminalKey(row), row]));
  if (unique.size !== 1)
    return {
      ...empty,
      identity: {
        ...empty.identity,
        missingReason: unique.size
          ? 'Ambiguous new SDK owner terminal; not guessed'
          : 'Explicit main-side owner terminal binding unavailable',
      },
    };
  const terminal = [...unique.values()][0];
  const joined = matchEngineTurn(events, {
    runId,
    sessionInstanceId: terminal.attributes.sessionInstanceId,
    turnGeneration: terminal.attributes.turnGeneration,
  });
  if (!joined.identity.operationId) return joined;
  return {
    ...joined,
    sdkOwner: {
      ownerSessionId: terminal.attributes.ownerSessionId,
      sessionInstanceId: terminal.attributes.sessionInstanceId,
      turnGeneration: terminal.attributes.turnGeneration,
    },
    sdkOwnerIndex: joined.events.indexOf(terminal),
  };
}
/** Confirm recovery using main SDK identity, never redacted renderer fields. */
export function sameProductRecoveryOwner(prior, current) {
  if (!prior || !current || !prior.sdkOwner || !current.sdkOwner) return false;
  const nonempty = (value) => typeof value === 'string' && value.length > 0;
  for (const key of ['runId', 'ownerId', 'processInstanceId', 'clockDomain'])
    if (!nonempty(prior[key]) || prior[key] !== current[key]) return false;
  if (
    !nonempty(prior.operationId) ||
    !nonempty(current.operationId) ||
    prior.operationId === current.operationId
  )
    return false;
  const before = prior.sdkOwner,
    after = current.sdkOwner;
  return (
    before.ownerSessionId === prior.ownerId &&
    after.ownerSessionId === current.ownerId &&
    nonempty(before.sessionInstanceId) &&
    before.sessionInstanceId === after.sessionInstanceId &&
    Number.isSafeInteger(before.turnGeneration) &&
    Number.isSafeInteger(after.turnGeneration) &&
    after.turnGeneration > before.turnGeneration &&
    current.confirmed === true &&
    current.outcome === 'success' &&
    prior.restoration?.confirmed === true &&
    prior.restoration.ownerId === prior.ownerId &&
    prior.restoration.runId === prior.runId &&
    prior.restoration.processInstanceId === prior.processInstanceId &&
    prior.restoration.clockDomain === prior.clockDomain &&
    Number.isFinite(prior.restoration.monotonicMs) &&
    Number.isFinite(current.monotonicMs) &&
    current.monotonicMs >= prior.restoration.monotonicMs
  );
}
/** The locator must name the exact claimed send attempt, not merely the first row. */
export function engineIdentityEvidence(events, ref, identity) {
  const index = events.findIndex((row) =>
    ['runId', 'operationId', 'attemptId', 'processInstanceId'].every(
      (key) => typeof identity[key] === 'string' && row[key] === identity[key],
    ),
  );
  return index < 0
    ? []
    : [
        {
          ...ref,
          runId: identity.runId,
          operationId: identity.operationId,
          attemptId: identity.attemptId,
          locator: { kind: 'json', pointer: '/events/' + index },
        },
      ];
}
/** Minimal actual attempt ancestors, never the entire window copied onto every point.
 * Complete SDK rows remain in the immutable archive. A witness budget produces partial,
 * not a silently successful sample or a larger action limit. */
export function engineObservationRefs(events, ref, expected = []) {
  const key = (row) =>
    JSON.stringify([row.runId, row.operationId, row.processInstanceId, row.attemptId]);
  const parent = (row) => row.parentSpanId ?? row.attributes?.parentAttemptId ?? null;
  const attempts = new Map();
  events.forEach((row, index) => {
    if (!row.attemptId) return;
    const id = key(row),
      prior = attempts.get(id);
    // Keep an actual edge witness when the first event only names the attempt.
    if (!prior || (!parent(prior.row) && parent(row))) attempts.set(id, { row, index });
  });
  const reference = ({ row, index }) => ({
    ...ref,
    operationId: row.operationId ?? null,
    attemptId: row.attemptId ?? null,
    locator: { kind: 'json', pointer: '/events/' + index },
  });
  let usedBytes = 0;
  return expected.map((expectation) => {
    const point = catalog.get(expectation.pointId),
      names = point
        ? pointNames(point).filter(
            (name) => !expectation.eventNames || expectation.eventNames.includes(name),
          )
        : [];
    const matches = events
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => names.includes(row.eventName));
    if (!matches.length)
      return {
        pointId: expectation.pointId,
        status: 'missing',
        reason: 'No exact owner SDK record in bounded capture',
        evidenceRefs: [],
      };
    // Collapse repeated identical semantic witnesses, preserving attempt/phase and missing-field states.
    const unique = new Map();
    for (const entry of matches) {
      const row = entry.row;
      const shape = JSON.stringify([
        key(row),
        row.eventName,
        (expectation.fields ?? []).map((field) => {
          const metric = row.measurements?.find((m) => m.name === field);
          return metric
            ? [field, metric.status, metric.unit, metric.reason ?? null]
            : [field, row.attributes?.[field] ?? null];
        }),
        row.attributes?.outcome ?? null,
        row.attributes?.status ?? null,
        row.attributes?.errorClass ?? null,
      ]);
      if (!unique.has(shape)) unique.set(shape, entry);
    }
    const witnesses = [...unique.values()].slice(0, 8),
      ancestors = new Map();
    let limited = unique.size > witnesses.length;
    for (const witness of witnesses) {
      // A result often omits the parent carried by its same-attempt start.
      // Use that actual edge witness; never invent a parent from shared operationId.
      let edge = attempts.get(key(witness.row)) ?? witness;
      const seen = new Set();
      for (let depth = 0; parent(edge.row); depth++) {
        if (depth >= 16) {
          limited = true;
          break;
        }
        const id = key(edge.row);
        if (seen.has(id)) {
          limited = true;
          break;
        }
        seen.add(id);
        ancestors.set(edge.index, edge);
        const next = attempts.get(key({ ...edge.row, attemptId: parent(edge.row) }));
        if (!next) break; // Missing parent remains missing; do not synthesize a root.
        ancestors.set(next.index, next);
        edge = next;
      }
    }
    const ownIndexes = new Set(witnesses.map((w) => w.index));
    const association = [...ancestors.values()].filter((w) => !ownIndexes.has(w.index));
    let result = {
      pointId: expectation.pointId,
      status: limited ? 'partial' : 'collected',
      reason: limited ? 'SDK witness budget reached; complete raw archive retained' : null,
      evidenceRefs: witnesses.map(reference),
      matchedRecords: matches.length,
      distinctWitnesses: unique.size,
    };
    if (association.length)
      result.association = {
        kind: 'same-operation-attempt-lineage',
        evidenceRefs: association.map(reference),
      };
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (usedBytes + bytes > 32768) {
      result = {
        pointId: expectation.pointId,
        status: 'partial',
        reason: 'SDK action reference budget reached; complete raw archive retained',
        evidenceRefs: [],
        matchedRecords: matches.length,
      };
    }
    usedBytes += Buffer.byteLength(JSON.stringify(result));
    return result;
  });
}

/** Both locators point at captured source rows. Never manufacture time or owner in a ref. */
export function nativeRecoveryEvidence(evidence) {
  return {
    restorationEvidence: {
      ...evidence,
      operationId: null,
      attemptId: null,
      locator: { kind: 'json', pointer: '/restoration' },
      confirmation: { kind: 'fault-restored', confirmedPointer: '/restoration/confirmed' },
    },
    terminalEvidence: {
      ...evidence,
      operationId: null,
      attemptId: null,
      locator: { kind: 'json', pointer: '' },
      confirmation: {
        kind: 'native-terminal',
        confirmedPointer: '/terminal',
        outcomePointer: '/outcome',
      },
    },
  };
}
